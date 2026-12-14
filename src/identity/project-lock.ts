// A cross-process lock on one project's memory, held by the operating system rather than by a file's presence.
//
// The lock is a SQLite database file, `<data root>/locks/<project id>.lock`, that never holds any data. SQLite's own
// file locking does the work (POSIX advisory locks on Linux and macOS, LockFileEx on Windows):
// - every process that opens the project's memory (hooks, the MCP server, the CLI) holds a shared lock for as long as
//   its store is open;
// - `migrate-identity --apply` and `--rollback --apply` hold an exclusive lock for the whole run, so they never start
//   while the memory is open, and nothing can open it until they finish.
// Taking either lock never waits: a conflict fails at once with PROJECT_LOCKED and nothing is changed.
//
// The operating system drops a lock when its process exits, however it exits, so an interrupted run leaves no stale
// lock to clean up. The lock file itself is never deleted: deleting it while another process has it open would let two
// processes "hold" locks on two different files. A leftover file is therefore harmless and expected.
//
// Limits: advisory locks are only as good as the filesystem. On network filesystems (NFS, SMB/CIFS, some FUSE mounts)
// they may be ignored or not shared between machines; keep the data root on a local disk.

import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryError } from '../core/errors.js';

const POSIX = process.platform !== 'win32';

export type LockMode = 'shared' | 'exclusive';

export interface ProjectLock {
  readonly path: string;
  readonly mode: LockMode;
  /** Releases the lock. Safe to call more than once. The lock file is kept. */
  release(): void;
}

/** `<data root>/projects/<id>.db` → `<data root>/locks/<id>.lock`. */
export function projectLockPath(databasePath: string): string {
  const dataRoot = dirname(dirname(databasePath));
  const name = databasePath.slice(dirname(databasePath).length + 1).replace(/\.db$/, '');
  return join(dataRoot, 'locks', `${name}.lock`);
}

function lockDirectory(path: string): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new MemoryError('PROJECT_LOCKED', `${directory} is not a plain directory, so the project lock cannot be trusted. Nothing was changed.`);
  }
  if (POSIX && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)) {
    throw new MemoryError('PROJECT_LOCKED', `${directory} must be owned by you and not accessible to others, so the project lock cannot be trusted. Nothing was changed.`);
  }
}

/** Creates the lock file owner-only if it is missing, and refuses anything but our own plain file. */
function prepareLockFile(path: string): void {
  lockDirectory(path);
  const flags = constants.O_RDWR | constants.O_CREAT | (POSIX ? constants.O_NOFOLLOW : 0);
  let fd: number;
  try {
    fd = openSync(path, flags, 0o600);
  } catch (error) {
    throw new MemoryError('PROJECT_LOCKED', `${path} could not be opened as a lock file (${(error as NodeJS.ErrnoException).code ?? 'error'}). Nothing was changed.`, { cause: error });
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) {
      throw new MemoryError('PROJECT_LOCKED', `${path} is not a plain file with a single name, so the project lock cannot be trusted. Nothing was changed.`);
    }
    if (POSIX && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)) {
      throw new MemoryError('PROJECT_LOCKED', `${path} must be owned by you and not accessible to others. Nothing was changed.`);
    }
    if (info.size !== 0) {
      throw new MemoryError('PROJECT_LOCKED', `${path} is not empty, so it is not a lock file this kit made. Inspect it; nothing was changed.`);
    }
  } finally {
    closeSync(fd);
  }
}

function isBusy(error: unknown): boolean {
  const code = (error as { errcode?: unknown }).errcode;
  return code === 5 || code === 6 || (error instanceof Error && /database (table )?is locked/i.test(error.message));
}

function busyMessage(mode: LockMode, path: string): string {
  return mode === 'exclusive'
    ? `another process holds the lock on this project's memory (${path}): a migration or rollback, or an agent (a hook or the MCP server) that has it open. Close it and run again. Nothing was changed.`
    : `this project's memory is locked by a migration or rollback (${path}). Try again when it has finished. Nothing was opened.`;
}

/**
 * Takes the project lock without waiting. Throws PROJECT_LOCKED if another process holds a conflicting lock, or if the
 * lock file is not our own plain, empty, owner-only file.
 */
export function acquireProjectLock(databasePath: string, mode: LockMode): ProjectLock {
  const path = projectLockPath(databasePath);
  prepareLockFile(path);
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 0');
    // No journal file: this database is never written, and a journal would be one more file to protect.
    db.exec('PRAGMA journal_mode = MEMORY');
    if (mode === 'exclusive') {
      db.exec('BEGIN EXCLUSIVE');
    } else {
      db.exec('BEGIN');
      db.prepare('SELECT COUNT(*) FROM sqlite_master').get();
    }
  } catch (error) {
    try { db.close(); } catch { /* already closed */ }
    if (isBusy(error)) throw new MemoryError('PROJECT_LOCKED', busyMessage(mode, path), { cause: error });
    throw new MemoryError('PROJECT_LOCKED', `${path} could not be locked (${error instanceof Error ? error.message : String(error)}). Nothing was changed.`, { cause: error });
  }
  let held = true;
  return {
    path,
    mode,
    release(): void {
      if (!held) return;
      held = false;
      try { db.exec('ROLLBACK'); } catch { /* the transaction may already be gone */ }
      db.close();
    },
  };
}

/** Runs `work` under the exclusive project lock and releases it however `work` ends. */
export function withExclusiveProjectLock<T>(databasePath: string, work: (lock: ProjectLock) => T): T {
  const lock = acquireProjectLock(databasePath, 'exclusive');
  try {
    return work(lock);
  } finally {
    lock.release();
  }
}
