// The project marker (DM-2): `.amk-project.json` at the repository root, committed with the code.
//
// It holds only a random project id. It is not a credential: anyone can copy it, so the kit never trusts it alone.
// A marker is bound on each machine to the repository's fingerprint (see bindings.ts), and only the user's own
// terminal commands (`amk init`, `amk reinit`) write it. The MCP server, hooks and MemoryPort only read it.

import { closeSync, existsSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { MemoryError } from '../core/errors.js';

export const MARKER_FILE = '.amk-project.json';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MARKER_KEYS = new Set(['schemaVersion', 'projectId', 'createdAt']);

export interface ProjectMarker {
  readonly schemaVersion: 1;
  readonly projectId: string;
  readonly createdAt: string;
}

export function isProjectId(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4.test(value);
}

/** Reads the marker at `root`. Returns null when there is none; throws IDENTITY_BINDING_CORRUPT when it is invalid. */
export function readMarker(root: string): ProjectMarker | null {
  const path = join(root, MARKER_FILE);
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new MemoryError('IDENTITY_BINDING_CORRUPT', `${path} is not valid JSON.`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new MemoryError('IDENTITY_BINDING_CORRUPT', `${path} must be a JSON object.`);
  }
  const record = parsed as Record<string, unknown>;
  const unknown = Object.keys(record).filter((key) => !MARKER_KEYS.has(key));
  if (unknown.length > 0) throw new MemoryError('IDENTITY_BINDING_CORRUPT', `${path} has unknown field(s): ${unknown.join(', ')}.`);
  if (record.schemaVersion !== 1) throw new MemoryError('IDENTITY_BINDING_CORRUPT', `${path} has an unsupported schemaVersion.`);
  if (!isProjectId(record.projectId)) throw new MemoryError('IDENTITY_BINDING_CORRUPT', `${path} does not hold a UUID v4 projectId.`);
  if (typeof record.createdAt !== 'string') throw new MemoryError('IDENTITY_BINDING_CORRUPT', `${path} has no createdAt.`);
  return { schemaVersion: 1, projectId: record.projectId, createdAt: record.createdAt };
}

function serialize(marker: ProjectMarker): string {
  return `${JSON.stringify(marker, null, 2)}\n`;
}

/** Writes a new marker. Refuses when one exists, so `init` never replaces a project's id. */
export function createMarker(root: string, now = new Date()): ProjectMarker {
  const marker: ProjectMarker = { schemaVersion: 1, projectId: randomUUID(), createdAt: now.toISOString() };
  const fd = openSync(join(root, MARKER_FILE), 'wx', 0o644);
  try {
    writeFileSync(fd, serialize(marker));
  } finally {
    closeSync(fd);
  }
  return marker;
}

/** Replaces the marker with a new id (`reinit`). The write is atomic, so a reader sees the old or the new marker. */
export function replaceMarker(root: string, now = new Date()): ProjectMarker {
  const marker: ProjectMarker = { schemaVersion: 1, projectId: randomUUID(), createdAt: now.toISOString() };
  const target = join(root, MARKER_FILE);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, serialize(marker), { mode: 0o644, flag: 'wx' });
  renameSync(temporary, target);
  return marker;
}
