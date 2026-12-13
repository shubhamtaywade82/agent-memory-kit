import type { ObservationType, SessionSummary } from '../core/types.js';
import { isNumberArray, isObservationType, isSessionSummary, isStringArray } from './stored-values.js';

/**
 * The export document, format version 1 (AMK-009). It is plain JSON. Every field is named and typed here, and
 * `parseExportDocument` refuses anything that does not match, naming the first field that does not. The document does
 * not include the quarantine table: quarantined rows are an audit record of refused input, not live memory.
 */
export const EXPORT_FORMAT = 'agent-memory-export';
export const EXPORT_FORMAT_VERSION = 1;

export interface ExportSession {
  readonly id: string;
  readonly cwd: string | null;
  readonly agent: string | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly prompt: string;
  readonly summary: SessionSummary | null;
}

/** A completed run that a reopen replaced. Restored with the same ids as its session. */
export interface ExportSummaryHistory {
  readonly sessionId: string;
  readonly prompt: string | null;
  readonly summary: SessionSummary;
  readonly endedAt: string | null;
  readonly archivedAt: string;
}

export interface ExportObservation {
  readonly id: number;
  readonly sessionId: string;
  readonly createdAt: string;
  readonly toolName: string;
  readonly type: ObservationType;
  readonly title: string;
  readonly narrative: string;
  readonly facts: string[];
  readonly files: string[];
  readonly rawTokens: number;
  readonly tokens: number;
  /** Present only when the observation has a vector. A vector written before migration 3 has no model or dimension. */
  readonly embedding?: number[];
  readonly embeddingModel?: string | null;
  readonly embeddingDimension?: number | null;
}

export interface ExportDocument {
  readonly format: typeof EXPORT_FORMAT;
  readonly formatVersion: typeof EXPORT_FORMAT_VERSION;
  /** The schema the rows were read from. An import refuses a document from a newer schema. */
  readonly schemaVersion: number;
  readonly exportedAt: string;
  readonly projectId: string;
  readonly sessions: ExportSession[];
  readonly summaryHistory: ExportSummaryHistory[];
  readonly observations: ExportObservation[];
}

export class ExportFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExportFormatError';
  }
}

function fail(path: string, reason: string): never {
  throw new ExportFormatError(path ? `Export document is malformed at ${path}: ${reason}` : `Export document is malformed: ${reason}`);
}

function asObject(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(path, 'expected an object');
  return value as Record<string, unknown>;
}

function asArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) return fail(path, 'expected an array');
  return value;
}

function asString(value: unknown, path: string): string {
  if (typeof value !== 'string') return fail(path, 'expected a string');
  return value;
}

function asNonEmptyString(value: unknown, path: string): string {
  const text = asString(value, path);
  if (text === '') return fail(path, 'expected a non-empty string');
  return text;
}

/** The only timestamp form the store writes: Date.toISOString(). Retention compares these as text, so anything else is refused. */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function asTimestamp(value: unknown, path: string): string {
  const text = asString(value, path);
  if (!ISO_UTC.test(text)) return fail(path, 'expected an ISO 8601 UTC timestamp such as 2026-01-01T09:00:00.000Z');
  return text;
}

function asNullableTimestamp(value: unknown, path: string): string | null {
  if (value === null) return null;
  return asTimestamp(value, path);
}

function asNullableString(value: unknown, path: string): string | null {
  if (value === null) return null;
  return asString(value, path);
}

function asInteger(value: unknown, path: string, minimum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) return fail(path, `expected an integer of at least ${minimum}`);
  return value;
}

function asStringList(value: unknown, path: string): string[] {
  if (!isStringArray(value)) return fail(path, 'expected an array of strings');
  return value;
}

function asObservationType(value: unknown, path: string): ObservationType {
  if (!isObservationType(value)) return fail(path, 'not an observation type');
  return value;
}

function asSummary(value: unknown, path: string): SessionSummary {
  if (!isSessionSummary(value)) return fail(path, 'not a session summary');
  return value;
}

function parseSession(item: unknown, path: string): ExportSession {
  const session = asObject(item, path);
  return {
    id: asNonEmptyString(session.id, `${path}.id`),
    cwd: asNullableString(session.cwd, `${path}.cwd`),
    agent: asNullableString(session.agent, `${path}.agent`),
    startedAt: asTimestamp(session.startedAt, `${path}.startedAt`),
    endedAt: asNullableTimestamp(session.endedAt, `${path}.endedAt`),
    prompt: asString(session.prompt, `${path}.prompt`),
    summary: session.summary === null ? null : asSummary(session.summary, `${path}.summary`),
  };
}

function parseHistory(item: unknown, path: string): ExportSummaryHistory {
  const entry = asObject(item, path);
  return {
    sessionId: asNonEmptyString(entry.sessionId, `${path}.sessionId`),
    prompt: asNullableString(entry.prompt, `${path}.prompt`),
    summary: asSummary(entry.summary, `${path}.summary`),
    endedAt: asNullableTimestamp(entry.endedAt, `${path}.endedAt`),
    archivedAt: asTimestamp(entry.archivedAt, `${path}.archivedAt`),
  };
}

function parseObservation(item: unknown, path: string): ExportObservation {
  const observation = asObject(item, path);
  const base = {
    id: asInteger(observation.id, `${path}.id`, 1),
    sessionId: asNonEmptyString(observation.sessionId, `${path}.sessionId`),
    createdAt: asTimestamp(observation.createdAt, `${path}.createdAt`),
    toolName: asString(observation.toolName, `${path}.toolName`),
    type: asObservationType(observation.type, `${path}.type`),
    title: asString(observation.title, `${path}.title`),
    narrative: asString(observation.narrative, `${path}.narrative`),
    facts: asStringList(observation.facts, `${path}.facts`),
    files: asStringList(observation.files, `${path}.files`),
    rawTokens: asInteger(observation.rawTokens, `${path}.rawTokens`, 0),
    tokens: asInteger(observation.tokens, `${path}.tokens`, 0),
  };
  if (observation.embedding === undefined) {
    if (observation.embeddingModel !== undefined || observation.embeddingDimension !== undefined) {
      return fail(`${path}.embedding`, 'embeddingModel and embeddingDimension are present without an embedding');
    }
    return base;
  }
  if (!isNumberArray(observation.embedding)) return fail(`${path}.embedding`, 'expected finite numbers');
  if (observation.embeddingModel === undefined) return fail(`${path}.embeddingModel`, 'required when an embedding is present (null when untagged)');
  if (observation.embeddingDimension === undefined) return fail(`${path}.embeddingDimension`, 'required when an embedding is present (null when untagged)');
  const embeddingModel = asNullableString(observation.embeddingModel, `${path}.embeddingModel`);
  const embeddingDimension = observation.embeddingDimension === null
    ? null
    : asInteger(observation.embeddingDimension, `${path}.embeddingDimension`, 1);
  if (embeddingDimension !== null && embeddingDimension !== observation.embedding.length) {
    return fail(`${path}.embeddingDimension`, `is ${embeddingDimension} but the embedding has ${observation.embedding.length} values`);
  }
  return { ...base, embedding: observation.embedding, embeddingModel, embeddingDimension };
}

/**
 * Checks a parsed JSON value against format version 1 and returns it typed. Every session, summary and observation is
 * checked. An observation must name a session in the same document, and IDs must be unique within it. The first problem
 * throws, with the path of the field, so a malformed file is never partly read.
 */
export function parseExportDocument(value: unknown): ExportDocument {
  const document = asObject(value, '');
  if (document.format !== EXPORT_FORMAT) fail('format', `expected "${EXPORT_FORMAT}"`);
  if (document.formatVersion !== EXPORT_FORMAT_VERSION) {
    throw new ExportFormatError(`Export document is malformed: formatVersion ${String(document.formatVersion)} is not supported; this build reads formatVersion ${EXPORT_FORMAT_VERSION}.`);
  }
  const schemaVersion = asInteger(document.schemaVersion, 'schemaVersion', 1);
  const exportedAt = asTimestamp(document.exportedAt, 'exportedAt');
  const projectId = asNonEmptyString(document.projectId, 'projectId');

  const sessions = asArray(document.sessions, 'sessions').map((item, index) => parseSession(item, `sessions[${index}]`));
  const sessionIds = new Set<string>();
  sessions.forEach((session, index) => {
    if (sessionIds.has(session.id)) fail(`sessions[${index}].id`, `duplicate session ${session.id}`);
    sessionIds.add(session.id);
  });

  const summaryHistory = asArray(document.summaryHistory, 'summaryHistory')
    .map((item, index) => parseHistory(item, `summaryHistory[${index}]`));

  const observationIds = new Set<number>();
  const observations = asArray(document.observations, 'observations').map((item, index) => {
    const observation = parseObservation(item, `observations[${index}]`);
    if (!sessionIds.has(observation.sessionId)) fail(`observations[${index}].sessionId`, `no session ${observation.sessionId} in this document`);
    if (observationIds.has(observation.id)) fail(`observations[${index}].id`, `duplicate observation ${observation.id}`);
    observationIds.add(observation.id);
    return observation;
  });

  return { format: EXPORT_FORMAT, formatVersion: EXPORT_FORMAT_VERSION, schemaVersion, exportedAt, projectId, sessions, summaryHistory, observations };
}
