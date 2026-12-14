// The identity migration ledger: `identity-migrations.json` in the user's data root.
//
// It records each move of legacy rows into a project's store, so a second run is a no-op, a run interrupted after its
// store was linked can be finished, the same legacy rows are never moved into two projects, and a rollback knows which
// store the migration made. It lives in user scope, owner-only, next to bindings.json, and is written atomically.
// A ledger that cannot be read or has an unexpected shape is refused, never treated as empty.

import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryError } from '../core/errors.js';
import { checkOwnerOnly, ensureDataRoot } from './bindings.js';
import { isProjectId } from './marker.js';

export const LEDGER_FILE = 'identity-migrations.json';
const MODE_BITS_ENFORCED = process.platform !== 'win32' && typeof process.getuid === 'function';

export type LedgerStatus = 'pending' | 'complete' | 'rolled-back';

export interface LedgerEntry {
  readonly id: string;
  readonly status: LedgerStatus;
  readonly projectId: string;
  /** Real path of the legacy database the rows were read from. */
  readonly legacyDatabase: string;
  readonly legacySha256: string;
  readonly legacyProjectIds: readonly string[];
  readonly backup: string;
  readonly destination: string;
  /** sha256 of the store as the migration linked it. A rollback is refused once it differs. */
  readonly destinationSha256: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export interface Ledger {
  readonly version: 1;
  readonly entries: readonly LedgerEntry[];
}

const STATUSES: readonly string[] = ['pending', 'complete', 'rolled-back'];

function invalid(path: string, problem: string): MemoryError {
  return new MemoryError('MIGRATION_CONFLICT', `${path} ${problem}. Nothing was migrated; inspect the file before running the migration again.`);
}

function isEntry(value: unknown): value is LedgerEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  const text = (key: string) => typeof r[key] === 'string' && (r[key] as string).length > 0;
  return text('id') && typeof r.status === 'string' && STATUSES.includes(r.status) && isProjectId(r.projectId)
    && text('legacyDatabase') && typeof r.legacySha256 === 'string' && /^[0-9a-f]{64}$/.test(r.legacySha256)
    && Array.isArray(r.legacyProjectIds) && r.legacyProjectIds.length > 0 && r.legacyProjectIds.every((id) => typeof id === 'string')
    && text('backup') && text('destination')
    && typeof r.destinationSha256 === 'string' && /^[0-9a-f]{64}$/.test(r.destinationSha256)
    && text('startedAt') && (r.finishedAt === null || typeof r.finishedAt === 'string')
    && Object.keys(r).length === 11;
}

export function ledgerPath(dataRoot: string): string {
  return join(dataRoot, LEDGER_FILE);
}

/** Reads the ledger. A missing file is an empty ledger; anything unreadable or unsafe throws. */
export function readLedger(dataRoot: string): Ledger {
  const path = ledgerPath(dataRoot);
  if (!existsSync(path)) return { version: 1, entries: [] };
  checkOwnerOnly(dataRoot, 'directory');
  checkOwnerOnly(path, 'file');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw invalid(path, 'is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw invalid(path, 'must be a JSON object');
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.entries) || Object.keys(record).length !== 2) {
    throw invalid(path, 'has an unexpected shape');
  }
  if (!record.entries.every(isEntry)) throw invalid(path, 'has an invalid entry');
  return { version: 1, entries: record.entries };
}

/** Writes the ledger atomically and owner-only. */
export function writeLedger(dataRoot: string, ledger: Ledger): void {
  ensureDataRoot(dataRoot);
  const path = ledgerPath(dataRoot);
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  if (MODE_BITS_ENFORCED) chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

/** Adds an entry, or replaces the entry with the same id. */
export function putEntry(dataRoot: string, entry: LedgerEntry): void {
  const ledger = readLedger(dataRoot);
  const entries = ledger.entries.filter((item) => item.id !== entry.id);
  writeLedger(dataRoot, { version: 1, entries: [...entries, entry] });
}
