import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';

export const OWNER_ONLY_DIRECTORY = 0o700;
export const OWNER_ONLY_FILE = 0o600;

/** Mode bits are not enforced on Windows. Access control there relies on the user profile ACL (see SECURITY.md). */
export const MODE_BITS_ENFORCED = process.platform !== 'win32';

/**
 * Creates a directory the kit owns, owner-only, and tightens it when it already exists.
 * Only call this for directories the kit owns (the .agent-memory state directory). Parents are created with default modes.
 */
export function ensureOwnerOnlyDirectory(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(path, { recursive: true, mode: OWNER_ONLY_DIRECTORY });
  if (MODE_BITS_ENFORCED) chmodSync(path, OWNER_ONLY_DIRECTORY);
}

/**
 * Creates a file owner-only before SQLite opens it, so no window exists where it is world-readable.
 * An existing file created with wider permissions is tightened.
 */
export function ensureOwnerOnlyFile(path: string): void {
  if (!MODE_BITS_ENFORCED) return;
  if (!existsSync(path)) closeSync(openSync(path, 'a', OWNER_ONLY_FILE));
  chmodSync(path, OWNER_ONLY_FILE);
}
