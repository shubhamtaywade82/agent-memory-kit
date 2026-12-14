// The binding registry (DM-2, DM-5): `bindings.json` in the user's data root.
//
// It records, per project id, the fingerprint the id is bound to on this machine, the database file and the paths the
// project has been opened from. It lives in user scope, owner-only, so a repository cannot write it. A registry that
// cannot be read, has an unexpected shape, or is writable by other users is refused (IDENTITY_BINDING_CORRUPT); it is
// never treated as empty, because an empty registry would let any marker bind again.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryError } from '../core/errors.js';
import { isProjectId } from './marker.js';
import type { Fingerprint } from './fingerprint.js';

export const REGISTRY_FILE = 'bindings.json';
const MODE_BITS_ENFORCED = process.platform !== 'win32' && typeof process.getuid === 'function';

export interface Binding {
  readonly fingerprint: Fingerprint;
  /** File name under `<data root>/projects/`. */
  readonly database: string;
  readonly boundAt: string;
  readonly pathsSeen: readonly string[];
}

export interface Registry {
  readonly version: 1;
  readonly bindings: Readonly<Record<string, Binding>>;
}

function corrupt(path: string, problem: string): MemoryError {
  return new MemoryError('IDENTITY_BINDING_CORRUPT', `${path} ${problem}. Nothing was opened.`);
}

/** Refuses a user-scope file or directory that another user owns or can write. Also used by the migration ledger. */
export function checkOwnerOnly(path: string, kind: 'file' | 'directory'): void {
  if (!MODE_BITS_ENFORCED) return;
  const stats = statSync(path);
  if (kind === 'file' && !stats.isFile()) throw corrupt(path, 'is not a regular file');
  if (kind === 'directory' && !stats.isDirectory()) throw corrupt(path, 'is not a directory');
  if (stats.uid !== process.getuid?.()) throw corrupt(path, `${kind === 'file' ? 'is' : 'directory is'} not owned by the current user`);
  if ((stats.mode & 0o022) !== 0) throw corrupt(path, `is writable by other users; run chmod go-w on it`);
}

function isFingerprint(value: unknown): value is Fingerprint {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.kind === 'path') return typeof record.path === 'string' && Object.keys(record).length === 2;
  return record.kind === 'git' && typeof record.rootCommit === 'string' && /^[0-9a-f]{40,64}$/.test(record.rootCommit)
    && (record.remote === null || typeof record.remote === 'string') && Object.keys(record).length === 3;
}

function isBinding(id: string, value: unknown): value is Binding {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return isFingerprint(record.fingerprint)
    && record.database === `${id}.db`
    && typeof record.boundAt === 'string'
    && Array.isArray(record.pathsSeen) && record.pathsSeen.every((item) => typeof item === 'string')
    && Object.keys(record).length === 4;
}

export function registryPath(dataRoot: string): string {
  return join(dataRoot, REGISTRY_FILE);
}

/** Reads the registry. A missing file is an empty registry; anything unreadable or unsafe throws. */
export function readRegistry(dataRoot: string): Registry {
  const path = registryPath(dataRoot);
  if (!existsSync(path)) return { version: 1, bindings: {} };
  checkOwnerOnly(dataRoot, 'directory');
  checkOwnerOnly(path, 'file');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw corrupt(path, 'is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw corrupt(path, 'must be a JSON object');
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 || typeof record.bindings !== 'object' || record.bindings === null || Array.isArray(record.bindings)
    || Object.keys(record).length !== 2) {
    throw corrupt(path, 'has an unexpected shape');
  }
  const bindings = record.bindings as Record<string, unknown>;
  for (const [id, binding] of Object.entries(bindings)) {
    if (!isProjectId(id) || !isBinding(id, binding)) throw corrupt(path, `has an invalid entry for ${isProjectId(id) ? id : 'an unknown id'}`);
  }
  return { version: 1, bindings: bindings as Record<string, Binding> };
}

/** Creates the data root owner-only, and its projects directory. */
export function ensureDataRoot(dataRoot: string): void {
  mkdirSync(join(dataRoot, 'projects'), { recursive: true, mode: 0o700 });
  if (MODE_BITS_ENFORCED) {
    chmodSync(dataRoot, 0o700);
    chmodSync(join(dataRoot, 'projects'), 0o700);
  }
}

/** Writes the registry atomically and owner-only. */
export function writeRegistry(dataRoot: string, registry: Registry): void {
  ensureDataRoot(dataRoot);
  const path = registryPath(dataRoot);
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  if (MODE_BITS_ENFORCED) chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

export function withBinding(registry: Registry, projectId: string, binding: Binding): Registry {
  return { version: 1, bindings: { ...registry.bindings, [projectId]: binding } };
}
