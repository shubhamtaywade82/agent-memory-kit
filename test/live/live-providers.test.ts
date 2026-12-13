import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MemoryService } from '../../src/core/memory-service.js';
import { redactSensitiveText } from '../../src/core/redaction.js';
import type { Observation, ObservationDraft, ObservationType, SessionSummary, ToolEventInput } from '../../src/core/types.js';
import { OpenAICompatibleCompressor } from '../../src/providers/compressor.js';
import { cosineDistance, OllamaEmbeddingProvider } from '../../src/providers/embeddings.js';
import { MemoryStore } from '../../src/storage/sqlite-store.js';

// AMK-011: live verification against a real local Ollama. It is opt-in, and it is never part of `npm test`.
//
// Run it with `npm run test:live`, which sets AGENT_MEMORY_LIVE=1. Without that variable every check is skipped.
// With it, an unreachable endpoint or a model that is not pulled FAILS the run. A configured live run must not pass silently.
//
// Two kinds of check are reported. Verification checks are asserted: provider compatibility, finite embeddings, semantic
// ordering, fallback when a model is missing, redaction through the real service, and semantic retrieval. Quality checks
// are recorded as numbers in the report and are not gated, because model output varies between runs. Every check is labelled
// `verification: "live"`. The mock-provider tests in test/core.test.ts only prove request and response handling. They are
// never counted here.

const LIVE = process.env.AGENT_MEMORY_LIVE === '1';
const SKIP_REASON = 'set AGENT_MEMORY_LIVE=1 (npm run test:live) to run the live provider checks';
const BASE = (process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434').replace(/\/$/, '');
const CHAT_MODEL = process.env.AGENT_MEMORY_LIVE_CHAT_MODEL ?? 'qwen2.5:1.5b';
const EMBED_MODEL = process.env.AGENT_MEMORY_LIVE_EMBED_MODEL ?? 'nomic-embed-text';
const REPORT_PATH = process.env.AGENT_MEMORY_LIVE_REPORT ?? join(import.meta.dirname, '../../../test-results/live-provider-report.json');
const CORPUS_PATH = join(import.meta.dirname, '../../../test/fixtures/eval/summary-corpus.json');
const ALLOWED_TYPES = new Set<ObservationType>(['decision', 'bugfix', 'feature', 'refactor', 'discovery', 'change', 'security_alert', 'test', 'other']);
const LIVE_TIMEOUT_MS = 600_000;

interface CorpusEvent {
  toolName: string;
  input: string;
  output: string;
  filesRead?: string[];
  filesChanged?: string[];
  expectedType: ObservationType;
}

interface CorpusCase {
  id: string;
  prompt: string;
  events: CorpusEvent[];
  mustMention: string[];
  mustMentionFiles: string[];
  mustNotMention: string[];
}

interface Corpus {
  version: number;
  description: string;
  cases: CorpusCase[];
}

interface Check {
  name: string;
  verification: 'live';
  status: 'pass' | 'fail' | 'recorded';
  durationMs: number;
  metrics: Record<string, unknown>;
  error?: string;
}

interface TagsResponse {
  models: Array<{ name: string; digest: string; size: number; details?: { family?: string; parameter_size?: string; quantization_level?: string } }>;
}

const checks: Check[] = [];
const corpusBytes = readFileSync(CORPUS_PATH);
const corpus = JSON.parse(corpusBytes.toString('utf8')) as Corpus;

function bounded(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return redactSensitiveText(text).slice(0, 500);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(`${BASE}${path}`, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`GET ${path} returned ${response.status}. Is Ollama running at ${BASE}?`);
  return await response.json() as T;
}

function sameModel(installed: string, wanted: string): boolean {
  const normalise = (name: string): string => (name.includes(':') ? name : `${name}:latest`);
  return normalise(installed) === normalise(wanted);
}

/** Runs one live check. The check is recorded whether it passes or fails, and a failure still fails the test. */
function liveCheck(name: string, body: (metrics: Record<string, unknown>) => Promise<void>, options: { recorded?: boolean } = {}): void {
  test(name, { timeout: LIVE_TIMEOUT_MS, ...(LIVE ? {} : { skip: SKIP_REASON }) }, async () => {
    const started = performance.now();
    const metrics: Record<string, unknown> = {};
    try {
      await body(metrics);
      checks.push({ name, verification: 'live', status: options.recorded ? 'recorded' : 'pass', durationMs: Math.round(performance.now() - started), metrics });
    } catch (error) {
      checks.push({ name, verification: 'live', status: 'fail', durationMs: Math.round(performance.now() - started), metrics, error: bounded(error) });
      throw error;
    }
  });
}

function observationFrom(draft: ObservationDraft, toolName: string, index: number, caseId: string): Observation {
  return {
    id: index + 1,
    sessionId: caseId,
    projectId: 'amk-011',
    createdAt: '2026-01-01T00:00:00.000Z',
    toolName,
    type: draft.type,
    title: draft.title,
    narrative: draft.narrative,
    facts: draft.facts,
    files: draft.files,
    rawTokens: 1,
    tokens: 1,
  };
}

/** The same redaction the service applies before a provider sees an event. */
function sanitizedEvent(caseId: string, event: CorpusEvent): ToolEventInput {
  return {
    sessionId: caseId,
    projectId: 'amk-011',
    toolName: redactSensitiveText(event.toolName),
    input: redactSensitiveText(event.input),
    output: redactSensitiveText(event.output),
    filesRead: (event.filesRead ?? []).map(redactSensitiveText),
    filesChanged: (event.filesChanged ?? []).map(redactSensitiveText),
    occurredAt: '2026-01-01T00:00:00.000Z',
  };
}

function summaryFieldsText(summary: SessionSummary): string {
  return [...summary.investigated, ...summary.learned, ...summary.completed, ...summary.nextSteps].join('\n').toLowerCase();
}

// Drafts from the chat model for every corpus event. Filled by the compatibility check and reused by the quality checks.
const compressed = new Map<string, { draft?: ObservationDraft; error?: string; durationMs: number }>();
const chat = new OpenAICompatibleCompressor({ baseUrl: `${BASE}/v1`, model: CHAT_MODEL, timeoutMs: 180_000 });
const embedder = new OllamaEmbeddingProvider({ baseUrl: BASE, model: EMBED_MODEL, timeoutMs: 120_000 });

describe('AMK-011 live provider verification (opt-in)', () => {
  after(() => {
    if (!LIVE) return;
    mkdirSync(dirname(REPORT_PATH), { recursive: true });
    const report = {
      verification: 'live',
      recordedAt: new Date().toISOString(),
      corpus: { version: corpus.version, sha256: createHash('sha256').update(corpusBytes).digest('hex'), cases: corpus.cases.length },
      environment: { platform: platform(), arch: arch(), cpus: cpus().length, node: process.version },
      endpoint: BASE,
      checks,
    };
    writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  });

  liveCheck('compatibility: Ollama answers, and both models are pulled with digests recorded', async (metrics) => {
    const version = await getJson<{ version: string }>('/api/version');
    const tags = await getJson<TagsResponse>('/api/tags');
    for (const wanted of [CHAT_MODEL, EMBED_MODEL]) {
      if (!tags.models.some((model) => sameModel(model.name, wanted))) {
        throw new Error(`model ${wanted} is not pulled. Run: ollama pull ${wanted}`);
      }
    }
    const describeModel = (wanted: string) => {
      const model = tags.models.find((item) => sameModel(item.name, wanted));
      return { name: wanted, digest: model?.digest ?? null, size: model?.size ?? null, family: model?.details?.family ?? null, parameterSize: model?.details?.parameter_size ?? null, quantization: model?.details?.quantization_level ?? null };
    };
    metrics.ollamaVersion = version.version;
    metrics.chatModel = describeModel(CHAT_MODEL);
    metrics.embedModel = describeModel(EMBED_MODEL);
  });

  liveCheck('embedding: vectors are finite, have one dimension, and the latency is recorded', async (metrics) => {
    const texts = [
      'Fixed the invoice tax rounding bug in billing',
      'Added a retry to the payment webhook handler',
      'Kubernetes ingress controller TLS certificates',
      'Sourdough starter needs feeding twice a day',
      'Rotated the database password in the vault',
    ];
    const latencies: number[] = [];
    const dimensions = new Set<number>();
    for (const text of texts) {
      const started = performance.now();
      const vector = await embedder.embed(text);
      latencies.push(performance.now() - started);
      assert.ok(vector.length > 0, 'the embedding is empty');
      assert.ok(vector.every(Number.isFinite), 'the embedding has a non-finite component');
      dimensions.add(vector.length);
    }
    assert.equal(dimensions.size, 1, `vectors of more than one dimension: ${[...dimensions].join(', ')}`);
    metrics.dimension = [...dimensions][0];
    metrics.embeddings = texts.length;
    metrics.latencyMs = { median: Math.round(median(latencies)), max: Math.round(Math.max(...latencies)) };
  });

  liveCheck('embedding: a related pair is closer than unrelated text', async (metrics) => {
    const anchor = await embedder.embed('Fixed the invoice tax rounding bug in billing');
    const near = await embedder.embed('invoice rounding for taxes');
    const far = await embedder.embed('Kubernetes ingress controller TLS certificates');
    const farther = await embedder.embed('Sourdough starter needs feeding twice a day');
    const nearDistance = cosineDistance(anchor, near);
    const farDistance = cosineDistance(anchor, far);
    const farthestDistance = cosineDistance(anchor, farther);
    metrics.cosineDistance = { related: Number(nearDistance.toFixed(3)), unrelated: Number(farDistance.toFixed(3)), unrelatedSecond: Number(farthestDistance.toFixed(3)) };
    assert.ok(nearDistance < farDistance, `related ${nearDistance} is not closer than unrelated ${farDistance}`);
    assert.ok(nearDistance < farthestDistance, `related ${nearDistance} is not closer than the second unrelated text ${farthestDistance}`);
  });

  liveCheck('chat: each corpus event compresses to a draft, and the type is recorded against the expectation', async (metrics) => {
    const latencies: number[] = [];
    let valid = 0;
    let typeMatches = 0;
    let total = 0;
    const errors: string[] = [];
    for (const item of corpus.cases) {
      for (const [index, event] of item.events.entries()) {
        total += 1;
        const started = performance.now();
        try {
          const draft = await chat.compress(sanitizedEvent(item.id, event));
          const durationMs = performance.now() - started;
          latencies.push(durationMs);
          compressed.set(`${item.id}#${index}`, { draft, durationMs });
          if (ALLOWED_TYPES.has(draft.type) && draft.title.trim() && draft.narrative.trim()) valid += 1;
          if (draft.type === event.expectedType) typeMatches += 1;
        } catch (error) {
          latencies.push(performance.now() - started);
          compressed.set(`${item.id}#${index}`, { error: bounded(error), durationMs: performance.now() - started });
          errors.push(bounded(error));
        }
      }
    }
    metrics.events = total;
    metrics.valid = valid;
    metrics.typeMatches = typeMatches;
    metrics.latencyMs = { median: Math.round(median(latencies)), max: Math.round(Math.max(...latencies)) };
    metrics.errors = errors;
  }, { recorded: true });

  liveCheck('chat: summaries keep the evidence the corpus expects', async (metrics) => {
    const perCase: Array<Record<string, unknown>> = [];
    const latencies: number[] = [];
    let coverageTotal = 0;
    let coverageCount = 0;
    let emptySummaries = 0;
    let errors = 0;
    for (const item of corpus.cases) {
      const observations = item.events.flatMap((event, index) => {
        const entry = compressed.get(`${item.id}#${index}`);
        return entry?.draft ? [observationFrom(entry.draft, event.toolName, index, item.id)] : [];
      });
      const started = performance.now();
      try {
        const summary = await chat.summarize({ prompt: redactSensitiveText(item.prompt), observations });
        latencies.push(performance.now() - started);
        const fields = summaryFieldsText(summary);
        const mentioned = item.mustMention.filter((term) => fields.includes(term.toLowerCase()));
        const filesMentioned = item.mustMentionFiles.filter((file) => fields.includes(file.toLowerCase()));
        const leaked = item.mustNotMention.filter((secret) => JSON.stringify(summary).includes(secret));
        const empty = [summary.investigated, summary.learned, summary.completed, summary.nextSteps].every((list) => list.length === 0);
        if (empty) emptySummaries += 1;
        coverageTotal += (mentioned.length + filesMentioned.length) / (item.mustMention.length + item.mustMentionFiles.length || 1);
        coverageCount += 1;
        perCase.push({ id: item.id, observations: observations.length, mentioned: mentioned.length, expectedTerms: item.mustMention.length, filesMentioned: filesMentioned.length, expectedFiles: item.mustMentionFiles.length, empty, leaked: leaked.length });
      } catch (error) {
        errors += 1;
        latencies.push(performance.now() - started);
        perCase.push({ id: item.id, error: bounded(error) });
      }
    }
    metrics.cases = corpus.cases.length;
    metrics.meanEvidenceCoverage = coverageCount === 0 ? null : Number((coverageTotal / coverageCount).toFixed(3));
    metrics.emptySummaries = emptySummaries;
    metrics.errors = errors;
    metrics.latencyMs = { median: Math.round(median(latencies)), max: Math.round(Math.max(...latencies)) };
    metrics.perCase = perCase;
  }, { recorded: true });

  liveCheck('fallback: an unknown chat model is refused by the compressor, and the service falls back without failing', async (metrics) => {
    const missing = new OpenAICompatibleCompressor({ baseUrl: `${BASE}/v1`, model: 'amk-011-missing-chat-model:0b', timeoutMs: 60_000 });
    const probeEvent = { toolName: 'Edit', input: 'invoice.ts: remove second round', output: 'edit applied', filesChanged: ['invoice.ts'], expectedType: 'change' as const };
    const refusal = await missing.compress(sanitizedEvent('fallback-chat', probeEvent)).then(() => null, (error: unknown) => error);
    assert.ok(refusal instanceof Error && /failed \(4\d\d\)/.test(refusal.message), `the compressor did not refuse a missing model: ${bounded(refusal)}`);
    metrics.compressorError = bounded(refusal);

    const store = new MemoryStore(':memory:');
    try {
      const memory = new MemoryService(store, missing);
      memory.startSession({ sessionId: 'fallback-chat', projectId: 'amk-011', prompt: 'Fix the tax rounding', agent: 'live' });
      const observation = await memory.recordToolEvent({ sessionId: 'fallback-chat', projectId: 'amk-011', toolName: 'Edit', input: 'invoice.ts: remove second round', output: 'edit applied', occurredAt: '2026-01-01T00:00:00.000Z' });
      assert.ok(observation, 'the observation was not stored');
      assert.equal(observation.type, 'change', 'the rule-based fallback did not classify the edit');
      const summary = await memory.completeSession('fallback-chat', 'amk-011');
      assert.equal(summary.request, 'Fix the tax rounding', 'the fallback summary did not keep the prompt');
      metrics.fallbackType = observation.type;
      metrics.fallbackSummaryRequest = summary.request;
    } finally {
      store.close();
    }
  });

  liveCheck('fallback: an unknown embedding model is recorded as a failure, and keyword search still answers', async (metrics) => {
    const missing = new OllamaEmbeddingProvider({ baseUrl: BASE, model: 'amk-011-missing-embed-model', timeoutMs: 60_000 });
    const store = new MemoryStore(':memory:');
    try {
      const memory = new MemoryService(store, undefined, missing);
      memory.startSession({ sessionId: 'fallback-embed', projectId: 'amk-011', prompt: 'Fix the tax rounding', agent: 'live' });
      const observation = await memory.recordToolEvent({ sessionId: 'fallback-embed', projectId: 'amk-011', toolName: 'Edit', input: 'invoice.ts: remove second round', output: 'edit applied', occurredAt: '2026-01-01T00:00:00.000Z' });
      assert.ok(observation);
      const health = memory.semanticHealth('amk-011');
      assert.equal(health.status, 'degraded');
      assert.equal(health.failed, 1);
      const hits = await memory.search({ projectId: 'amk-011', query: 'invoice rounding' });
      assert.deepEqual(hits.map((hit) => hit.sources), [['keyword']]);
      metrics.recordedFailure = health.lastFailure?.message ?? null;
    } finally {
      store.close();
    }
  });

  liveCheck('end to end: redaction, live compression and embeddings, and a semantic query with no shared keyword', async (metrics) => {
    const dir = mkdtempSync(join(tmpdir(), 'amk-011-'));
    const store = new MemoryStore(join(dir, 'memory.db'));
    try {
      const memory = new MemoryService(store, chat, embedder);
      const recordedAt: number[] = [];
      for (const item of corpus.cases.filter((candidate) => candidate.id === 'tax-rounding' || candidate.id === 'webhook-secret')) {
        memory.startSession({ sessionId: item.id, projectId: 'amk-011', prompt: item.prompt, agent: 'live' });
        for (const event of item.events) {
          const started = performance.now();
          await memory.recordToolEvent({ sessionId: item.id, projectId: 'amk-011', toolName: event.toolName, input: event.input, output: event.output, filesRead: event.filesRead ?? [], filesChanged: event.filesChanged ?? [], occurredAt: '2026-01-01T00:00:00.000Z' });
          recordedAt.push(performance.now() - started);
        }
        await memory.completeSession(item.id, 'amk-011');
      }

      const health = memory.semanticHealth('amk-011');
      metrics.health = { status: health.status, stored: health.stored, failed: health.failed, observations: health.observations };
      assert.equal(health.failed, 0, `a live embedding failed: ${health.lastFailure?.message ?? ''}`);
      assert.equal(health.status, 'ok');

      const stored = store.recentObservations('amk-011', 50);
      const storedText = JSON.stringify(stored) + JSON.stringify(store.getSession('webhook-secret')?.summary ?? null);
      assert.doesNotMatch(storedText, /whsec_example_do_not_use/, 'a secret reached the stored observations or summary');
      metrics.secretLeaked = false;
      metrics.recordLatencyMs = { median: Math.round(median(recordedAt)), max: Math.round(Math.max(...recordedAt)) };

      // The query shares no word with the tax observations, so keyword search cannot match them. Only the vector can.
      const query = 'money amounts off by a cent';
      const keywordWords = query.split(' ').filter((word) => word.length > 2);
      const everyText = stored.map((observation) => `${observation.title} ${observation.narrative} ${observation.facts.join(' ')}`).join(' ').toLowerCase();
      const shared = keywordWords.filter((word) => everyText.includes(word));
      assert.deepEqual(shared, [], `the semantic query shares words with the stored text: ${shared.join(', ')}`);
      const hits = await memory.search({ projectId: 'amk-011', query, limit: 3 });
      const top = hits[0];
      assert.ok(top, 'semantic search returned no hit');
      assert.deepEqual(top.sources, ['vector'], 'the top hit did not come from the vector index');
      const owner = store.getObservations([top.id], 'amk-011')[0];
      assert.equal(owner?.sessionId, 'tax-rounding', `the top hit belongs to ${owner?.sessionId}, not the tax session`);
      metrics.semanticQuery = { query, topTitle: top.title, sources: top.sources, score: Number(top.score.toFixed(4)) };
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
