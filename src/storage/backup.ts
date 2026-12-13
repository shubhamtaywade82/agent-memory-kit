import { copyFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureOwnerOnlyDirectory, ensureOwnerOnlyFile } from './file-modes.js';
import { SCHEMA_VERSION } from './sqlite-store.js';

export interface DatabaseFileSummary {
  readonly integrity: string;
  readonly schemaVersion: number;
  readonly sessions: number;
  readonly observations: number;
}

/**
 * Opens a database file read-only and checks that this build can read it: SQLite integrity, a schema no newer than this
 * build, and the memory tables. It throws before anything is written, so a restore can refuse a bad backup.
 */
export function verifyDatabaseFile(path: string): DatabaseFileSummary {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch (error) {
    throw new Error(`${path} cannot be opened as a database: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    let integrity: string;
    let schemaVersion: number;
    let sessions: number;
    let observations: number;
    try {
      integrity = (db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
      schemaVersion = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      sessions = (db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n;
      observations = (db.prepare('SELECT COUNT(*) AS n FROM observations').get() as { n: number }).n;
    } catch (error) {
      throw new Error(`${path} is not an agent-memory database: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (schemaVersion > SCHEMA_VERSION) {
      throw new Error(`Backup schema version ${schemaVersion} is newer than this build (${SCHEMA_VERSION}). Upgrade agent-memory-kit before restoring it.`);
    }
    if (integrity !== 'ok') throw new Error(`${path} failed SQLite integrity_check: ${integrity}`);
    return { integrity, schemaVersion, sessions, observations };
  } finally {
    db.close();
  }
}

/**
 * Restores a verified backup to `databasePath`. An existing database is refused unless `replace` is set. With `replace`,
 * the old file and its -wal and -shm sidecars are renamed beside it first, so nothing is deleted and a sidecar cannot be
 * applied to the restored file. The copy is staged next to the target and renamed into place, then verified again.
 */
export function restoreDatabaseFile(backupPath: string, databasePath: string, options: { replace: boolean }): { movedAside: string[] } {
  verifyDatabaseFile(backupPath);
  const movedAside: string[] = [];
  if (existsSync(databasePath)) {
    if (!options.replace) throw new Error(`Database ${databasePath} already exists. Pass --replace to move it aside first.`);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (const suffix of ['', '-wal', '-shm']) {
      const from = `${databasePath}${suffix}`;
      if (!existsSync(from)) continue;
      const to = `${databasePath}.before-restore-${stamp}${suffix}`;
      renameSync(from, to);
      if (suffix === '') movedAside.push(to);
    }
  } else if (basename(dirname(databasePath)) === '.agent-memory') {
    ensureOwnerOnlyDirectory(dirname(databasePath));
  } else {
    mkdirSync(dirname(databasePath), { recursive: true });
  }
  const staging = `${databasePath}.restoring`;
  ensureOwnerOnlyFile(staging);
  copyFileSync(backupPath, staging);
  renameSync(staging, databasePath);
  verifyDatabaseFile(databasePath);
  return { movedAside };
}
