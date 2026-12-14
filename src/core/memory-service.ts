import type {
  EmbeddingProvider,
  Observation,
  ObservationDraft,
  ObservationCompressor,
  SearchHit,
  SearchInput,
  SessionInput,
  SessionSummary,
  ToolEventInput,
} from './types.js';
import { redactSensitiveText } from './redaction.js';
import { estimateTokens } from './token-estimator.js';
import { compressionSavings, RuleBasedCompressor } from '../providers/compressor.js';
import { cosineDistance } from '../providers/embeddings.js';
import { EMBEDDING_ERROR_MAX, type EmbeddingFailureRecord, type MemoryRepository } from '../storage/memory-repository.js';

const STOP_WORDS = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'did', 'do', 'for', 'from', 'has', 'have', 'how', 'i', 'in', 'is', 'it', 'of', 'on', 'or', 'the', 'this', 'to', 'was', 'were', 'what', 'when', 'where', 'which', 'who', 'why', 'with']);
const MEMORY_TOOLS = /^(?:mem_|memory_(?:search|get|index)|agent_memory_(?:search|get|index))/i;
const MAX_TOOL_NAME_LENGTH = 200;
// AMK-004 bounds. Prompts are truncated, not rejected, so a SessionStart hook never fails on a long prompt.
// The MCP boundary still rejects oversize prompts. Summaries are truncated per field.
const SESSION_PROMPT_MAX = 8_000;
const SUMMARY_TEXT_MAX = 2_000;
const SUMMARY_LIST_MAX = 50;
const SUMMARIZER_OBSERVATION_LIMIT = 200;
const SUMMARIZER_TEXT_BUDGET = 64_000;

export function toFtsQuery(text: string): string {
  const words = text.toLocaleLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
  const terms = [...new Set(words.filter((word) => word.length > 1 || /^\d+$/.test(word)))].filter((word) => !STOP_WORDS.has(word));
  return terms.map((word) => `"${word.replaceAll('"', '""')}"`).join(' OR ');
}

function rrf(rank: number, k: number): number { return 1 / (k + rank); }

/**
 * Keeps the newest observations whose text fits the summariser budget, in chronological order.
 * Dropped observations stay in storage; only the summariser input is limited.
 */
function withinSummarizerBudget(observations: Observation[]): Observation[] {
  const kept: Observation[] = [];
  let used = 0;
  for (const item of [...observations].reverse()) {
    const size = item.title.length + item.narrative.length
      + item.facts.reduce((sum, fact) => sum + fact.length, 0)
      + item.files.reduce((sum, file) => sum + file.length, 0);
    if (used + size > SUMMARIZER_TEXT_BUDGET) break;
    used += size;
    kept.push(item);
  }
  return kept.reverse();
}

/**
 * The semantic-retrieval state a caller can see (AMK-010). `status` describes the newest attempt with the configured model:
 * `untested` means none is recorded yet, `degraded` means it failed, and `ok` means it stored a vector. `process` counts
 * query-time failures for this process only, because no row holds them.
 */
export interface SemanticHealth {
  readonly configured: boolean;
  readonly model: string | null;
  readonly status: 'disabled' | 'untested' | 'ok' | 'degraded';
  readonly observations: number;
  readonly stored: number;
  readonly failed: number;
  readonly vectors: Array<{ model: string | null; dimension: number | null; count: number }>;
  readonly failures: Array<{ model: string | null; count: number }>;
  readonly lastFailure: { observationId: number; model: string | null; message: string; at: string } | null;
  /** Conditions that leave stored vectors unused or ambiguous. Empty when there are none. */
  readonly warnings: string[];
  readonly process: { queryFailures: number; lastQueryError: string | null };
}

/** A live check of the configured provider. It sends one fixed string and writes no row. */
export interface EmbeddingProbe {
  readonly ok: boolean;
  readonly model: string;
  readonly dimension: number | null;
  readonly latencyMs: number;
  readonly error: string | null;
}

const PROBE_TEXT = 'agent-memory health check';

/**
 * Redacts, then bounds, an error. Redaction runs first, so a cut cannot leave a credential prefix behind.
 * fetch reports only "fetch failed" and keeps the reason (for example ECONNREFUSED) in `cause`, so the cause is kept too.
 */
function boundedMessage(error: unknown): string {
  let text = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && error.cause instanceof Error && !text.includes(error.cause.message)) {
    text = `${text}: ${error.cause.message}`;
  }
  return redactSensitiveText(text).slice(0, EMBEDDING_ERROR_MAX);
}

/**
 * True when no list in the summary holds any text. The request is not counted: it repeats the prompt, so it says nothing
 * about what the session produced.
 */
function keepsNoEvidence(summary: SessionSummary): boolean {
  return [summary.investigated, summary.learned, summary.completed, summary.nextSteps]
    .every((list) => list.every((item) => item.trim() === ''));
}

export interface MemoryIndex {
  projectId: string;
  summary: SessionSummary | null;
  observations: Array<{ id: number; type: string; title: string; createdAt: string; tokens: number }>;
  estimatedTokens: number;
}

export class MemoryService {
  private readonly fallback = new RuleBasedCompressor();
  private queryFailures = 0;
  private lastQueryError: string | null = null;

  constructor(
    readonly store: MemoryRepository,
    private readonly compressor: ObservationCompressor = new RuleBasedCompressor(),
    private readonly embeddings?: EmbeddingProvider,
  ) {}

  startSession(input: SessionInput): void {
    // The prompt is user-entered text and may contain credentials. Redact first, then cap: truncating first can split a credential.
    this.store.startSession({ ...input, prompt: redactSensitiveText(input.prompt).slice(0, SESSION_PROMPT_MAX) });
  }

  /**
   * Summaries come from the compressor (an external boundary when it is a provider), so they are sanitized like observations.
   * Redaction runs before each string is capped at 2,000 characters, and each list keeps at most 50 items.
   * A non-array list throws, which sends the caller to the deterministic fallback.
   */
  private sanitizeSummary(summary: SessionSummary): SessionSummary {
    const clean = (text: string): string => redactSensitiveText(text).slice(0, SUMMARY_TEXT_MAX);
    const list = (items: string[]): string[] => items.slice(0, SUMMARY_LIST_MAX).map(clean);
    return {
      request: clean(summary.request),
      investigated: list(summary.investigated),
      learned: list(summary.learned),
      completed: list(summary.completed),
      nextSteps: list(summary.nextSteps),
    };
  }

  /** Deletes one session and its observations within a project. Returns false when no such session exists there. */
  deleteSession(sessionId: string, projectId: string): boolean {
    return this.store.deleteSession(sessionId, projectId);
  }

  async recordToolEvent(event: ToolEventInput): Promise<Observation | null> {
    if (MEMORY_TOOLS.test(event.toolName.trim())) return null;
    const session = this.store.getSession(event.sessionId);
    if (!session) throw new Error(`Unknown session: ${event.sessionId}. Start the session before recording tool events.`);
    if (session.projectId !== event.projectId) throw new Error('Tool event projectId does not match its session');
    const occurredAt = event.occurredAt ?? new Date().toISOString();
    const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
    if (!isoPattern.test(occurredAt) || Number.isNaN(Date.parse(occurredAt))) {
      throw new Error('occurredAt must be an ISO-8601 timestamp');
    }

    // Redact before truncating: slicing first can cut a credential so its prefix no longer matches any pattern.
    const sanitized: ToolEventInput = {
      ...event,
      toolName: redactSensitiveText(event.toolName).slice(0, MAX_TOOL_NAME_LENGTH),
      input: redactSensitiveText(event.input).slice(0, 8_000),
      output: redactSensitiveText(event.output).slice(0, 8_000),
      filesRead: (event.filesRead ?? []).map(redactSensitiveText),
      filesChanged: (event.filesChanged ?? []).map(redactSensitiveText),
    };
    const rawText = [sanitized.toolName, sanitized.input, sanitized.output, ...(sanitized.filesRead ?? []), ...(sanitized.filesChanged ?? [])].join('\n');
    let draft: ObservationDraft;
    try {
      draft = await this.compressor.compress(sanitized);
      if (!draft.title.trim() || !draft.narrative.trim()) throw new Error('Compressor returned an empty observation');
    } catch {
      draft = this.fallback.compress(sanitized);
    }

    // Re-sanitize compressor output as well; provider output is an external boundary.
    draft = {
      type: draft.type,
      title: redactSensitiveText(draft.title).trim().slice(0, 110),
      narrative: redactSensitiveText(draft.narrative).trim().slice(0, 700),
      facts: draft.facts.slice(0, 8).map((fact) => redactSensitiveText(fact).slice(0, 500)),
      files: draft.files.slice(0, 30).map((file) => redactSensitiveText(file).slice(0, 500)),
    };
    const sizes = compressionSavings(rawText, draft);
    // The keyword observation is always stored. A failed or unusable vector is recorded on it, so the failure is visible later.
    let embedding: number[] | undefined;
    let embeddingFailure: EmbeddingFailureRecord | undefined;
    if (this.embeddings) {
      try {
        const vector = await this.embeddings.embed([draft.title, draft.narrative, ...draft.facts].join('\n'));
        // A non-finite component would be stored as null, and the store cannot read that back. An empty vector is no vector.
        if (vector.length === 0 || !vector.every(Number.isFinite)) throw new Error('the embedding provider returned no finite vector');
        embedding = vector;
      } catch (error) {
        embeddingFailure = { model: this.embeddings.model, message: boundedMessage(error), at: occurredAt };
      }
    }
    return this.store.addObservation({
      sessionId: event.sessionId,
      projectId: event.projectId,
      toolName: sanitized.toolName,
      draft,
      rawTokens: sizes.rawTokens,
      tokens: sizes.tokens,
      createdAt: occurredAt,
      ...(embedding && this.embeddings ? { embedding, embeddingModel: this.embeddings.model } : {}),
      ...(embeddingFailure ? { embeddingFailure } : {}),
    });
  }

  /** The project that owns a session, or null when it does not exist. Trust boundaries use this before they reveal or change anything. */
  projectOfSession(sessionId: string): string | null {
    return this.store.getSession(sessionId)?.projectId ?? null;
  }

  /**
   * Summarises a session. When `projectId` is given, the session must belong to that project. A session
   * from another project, and a missing one, get the same error in that case, so probing cannot tell them apart.
   * Without a project the call is unscoped, which is how the local operator CLI runs it.
   */
  async completeSession(sessionId: string, projectId?: string): Promise<SessionSummary> {
    const session = this.store.getSession(sessionId);
    const scoped = projectId !== undefined;
    if (!session || (scoped && session.projectId !== projectId)) {
      throw new Error(scoped ? 'Unknown session' : `Unknown session: ${sessionId}`);
    }
    // Scoped to the session itself. A project-wide window would drop this session's rows once newer sessions fill it.
    // Provider payloads are bounded: at most 200 observations, newest 64,000 characters of their text, and an 8,000-character prompt.
    const observations = withinSummarizerBudget(this.store.sessionObservations(session.projectId, sessionId, SUMMARIZER_OBSERVATION_LIMIT));
    const prompt = session.prompt.slice(0, SESSION_PROMPT_MAX);
    // Sanitization sits inside the try so malformed provider output falls back to the deterministic summary.
    // A summary that keeps none of a session's evidence is a failed summary too (AMK-011): it parses, but it says nothing.
    let summary: SessionSummary;
    try {
      const modelSummary = await this.compressor.summarize({ prompt, observations });
      if (observations.length > 0 && keepsNoEvidence(modelSummary)) throw new Error('summary kept none of the session evidence');
      summary = this.sanitizeSummary(modelSummary);
    } catch { summary = this.sanitizeSummary(this.fallback.summarize({ prompt, observations })); }
    this.store.saveSummary(sessionId, summary);
    return summary;
  }

  getIndex(projectId: string, limit = 50): MemoryIndex {
    const safeLimit = Math.min(Math.max(Number.isFinite(limit) ? Math.floor(limit) : 50, 1), 100);
    const observations = this.store.recentObservations(projectId, safeLimit).reverse();
    const session = this.store.lastSummary(projectId);
    const index = observations.map((item) => ({
      id: item.id, type: item.type, title: item.title, createdAt: item.createdAt, tokens: item.tokens,
    }));
    const summaryTokens = estimateTokens(JSON.stringify(session?.summary ?? {}));
    const observationTokens = index.reduce((sum, item) => sum + estimateTokens(`#${item.id} ${item.type} ${item.title}`), 0);
    return { projectId, summary: session?.summary ?? null, observations: index, estimatedTokens: summaryTokens + observationTokens };
  }

  async search(input: SearchInput): Promise<SearchHit[]> {
    if (!input.query.trim()) throw new Error('Search query must not be empty');
    if (input.query.length > 1_000) throw new Error('Search query exceeds 1,000 characters');
    const requestedLimit = input.limit === undefined || !Number.isFinite(input.limit) ? 5 : Math.floor(input.limit);
    const limit = Math.min(Math.max(requestedLimit, 1), 50);
    const k = Math.max(1, input.rrfK ?? 60);
    const query = toFtsQuery(input.query);
    const keyword = this.store.keywordSearch(input.projectId, query, limit * 4);
    const vector: Array<{ id: number; distance: number }> = [];

    if (this.embeddings) {
      try {
        const queryVector = await this.embeddings.embed(input.query);
        for (const row of this.store.vectorRows(input.projectId, this.embeddings.model, queryVector.length)) {
          const distance = cosineDistance(queryVector, row.embedding);
          if (distance <= (input.maxDistance ?? 0.85)) vector.push({ id: row.id, distance });
        }
        vector.sort((a, b) => a.distance - b.distance);
        vector.splice(limit * 4);
      } catch (error) {
        // Keyword search still answers. No row holds a query-time failure, so this process counts it.
        this.queryFailures += 1;
        this.lastQueryError = boundedMessage(error);
      }
    }

    const candidates = new Map<number, { score: number; sources: Set<'keyword' | 'vector'> }>();
    keyword.forEach((item, index) => {
      const entry = candidates.get(item.id) ?? { score: 0, sources: new Set<'keyword' | 'vector'>() };
      entry.score += rrf(index + 1, k);
      entry.sources.add('keyword');
      candidates.set(item.id, entry);
    });
    vector.forEach((item, index) => {
      const entry = candidates.get(item.id) ?? { score: 0, sources: new Set<'keyword' | 'vector'>() };
      entry.score += rrf(index + 1, k);
      entry.sources.add('vector');
      candidates.set(item.id, entry);
    });

    const sorted = [...candidates.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, limit);
    const observations = this.store.getObservations(sorted.map(([id]) => id), input.projectId);
    const byId = new Map(observations.map((item) => [item.id, item]));
    return sorted.flatMap(([id, item]) => {
      const observation = byId.get(id);
      if (!observation) return [];
      return [{
        id, title: observation.title, type: observation.type, createdAt: observation.createdAt,
        score: item.score, sources: [...item.sources],
      }];
    });
  }

  getObservations(ids: number[], projectId: string): Observation[] {
    return this.store.getObservations(ids.slice(0, 50), projectId);
  }

  /**
   * Semantic retrieval status for one project (AMK-010). The counts come from the rows, so a hook, the CLI and the MCP server
   * report the same answer. Warnings name vectors that search cannot use, so stored data is never silently ignored.
   */
  semanticHealth(projectId: string): SemanticHealth {
    const model = this.embeddings?.model;
    const records = this.store.embeddingRecords(projectId, model);
    const warnings: string[] = [];

    const dimensionsByModel = new Map<string, number[]>();
    for (const vector of records.vectors) {
      if (vector.model === null || vector.dimension === null) continue;
      dimensionsByModel.set(vector.model, [...(dimensionsByModel.get(vector.model) ?? []), vector.dimension]);
    }
    for (const [name, dimensions] of dimensionsByModel) {
      if (dimensions.length > 1) {
        warnings.push(`model ${name} has vectors of dimensions ${dimensions.join(', ')}; a query is compared only with vectors of its own dimension.`);
      }
    }
    if (model !== undefined) {
      const otherModels = records.vectors.filter((vector) => vector.model !== null && vector.model !== model)
        .reduce((sum, vector) => sum + vector.count, 0);
      if (otherModels > 0) {
        warnings.push(otherModels === 1
          ? `1 vector from other models is not compared with ${model}.`
          : `${otherModels} vectors from other models are not compared with ${model}.`);
      }
    }
    const untagged = records.vectors.filter((vector) => vector.model === null).reduce((sum, vector) => sum + vector.count, 0);
    if (untagged > 0) {
      warnings.push(untagged === 1
        ? '1 vector has no model tag and is never searched.'
        : `${untagged} vectors have no model tag and are never searched.`);
    }

    let status: SemanticHealth['status'];
    if (model === undefined) status = 'disabled';
    else if (records.latestAttempt === null) status = 'untested';
    else status = records.latestAttempt.stored ? 'ok' : 'degraded';

    return {
      configured: model !== undefined,
      model: model ?? null,
      status,
      observations: records.observations,
      stored: records.stored,
      failed: records.failed,
      vectors: records.vectors,
      failures: records.failures,
      lastFailure: records.lastFailure,
      warnings,
      process: { queryFailures: this.queryFailures, lastQueryError: this.lastQueryError },
    };
  }

  /** Embeds one fixed string with the configured provider. Returns null when no provider is configured. Writes no row. */
  async probeEmbeddings(): Promise<EmbeddingProbe | null> {
    const provider = this.embeddings;
    if (!provider) return null;
    const started = performance.now();
    try {
      const vector = await provider.embed(PROBE_TEXT);
      if (vector.length === 0 || !vector.every(Number.isFinite)) throw new Error('the embedding provider returned no finite vector');
      return { ok: true, model: provider.model, dimension: vector.length, latencyMs: Math.round(performance.now() - started), error: null };
    } catch (error) {
      return { ok: false, model: provider.model, dimension: null, latencyMs: Math.round(performance.now() - started), error: boundedMessage(error) };
    }
  }

  /** Records moved to quarantine by the schema migration, by table and reason. Database-wide, because migrations are. */
  quarantineSummary(): Array<{ sourceTable: string; reason: string; count: number }> {
    return this.store.quarantineSummary();
  }

  tokenTotals(projectId: string): { rawTokens: number; compressedTokens: number; savedTokens: number; savingsPercent: number } {
    const totals = this.store.tokenTotals(projectId);
    const savedTokens = Math.max(0, totals.rawTokens - totals.compressedTokens);
    return {
      ...totals,
      savedTokens,
      savingsPercent: totals.rawTokens === 0 ? 0 : Math.round((savedTokens / totals.rawTokens) * 100),
    };
  }
}
