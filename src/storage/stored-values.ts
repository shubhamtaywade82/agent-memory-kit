import type { ObservationType, SessionSummary } from '../core/types.js';

/** Each observation type the store accepts. The record type makes a missing or extra member a compile error. */
const OBSERVATION_TYPE_FLAGS: Record<ObservationType, true> = {
  decision: true, bugfix: true, feature: true, refactor: true, discovery: true,
  change: true, security_alert: true, test: true, other: true,
};

export function isObservationType(value: unknown): value is ObservationType {
  return typeof value === 'string' && Object.keys(OBSERVATION_TYPE_FLAGS).includes(value);
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/** Embeddings must be finite. JSON.stringify turns NaN and Infinity into null, which this guard rejects. */
export function isNumberArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'number' && Number.isFinite(item));
}

export function isSessionSummary(value: unknown): value is SessionSummary {
  if (!value || typeof value !== 'object') return false;
  const summary = value as Record<string, unknown>;
  return typeof summary.request === 'string'
    && isStringArray(summary.investigated) && isStringArray(summary.learned)
    && isStringArray(summary.completed) && isStringArray(summary.nextSteps);
}

/** Raised when a stored value is present but does not have the expected shape. It is never replaced with a default. */
export class StoredRecordError extends Error {
  constructor(readonly table: string, readonly id: string | number, readonly column: string) {
    super(`Stored ${table}.${column} for id ${id} is malformed. It was written after the last migration check, so it was not quarantined. Inspect the row before reading this project.`);
    this.name = 'StoredRecordError';
  }
}

/** Parses a stored JSON column and checks its shape. Malformed content throws, so the caller never sees a silent default. */
export function parseStored<T>(
  raw: string,
  guard: (value: unknown) => value is T,
  table: string,
  id: string | number,
  column: string,
): T {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new StoredRecordError(table, id, column); }
  if (!guard(value)) throw new StoredRecordError(table, id, column);
  return value;
}

/** True when the text is JSON that passes the guard. Used by migrations, which quarantine instead of throwing. */
export function isValidStoredJson(raw: string, guard: (value: unknown) => boolean): boolean {
  try { return guard(JSON.parse(raw)); } catch { return false; }
}
