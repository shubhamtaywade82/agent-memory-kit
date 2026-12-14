// Plans the move from path-based project ids to the R6 identity (ownership doc §8g, step M3; T-28).
//
// Before R6 a project's memory lived in <checkout>/.agent-memory/memory.db, and its rows carried the checkout path
// (or whatever AGENT_MEMORY_PROJECT_ID said) as their project id. The dry run reads that database read-only, counts
// sessions and observations per legacy id, and says which ids would move to this checkout's UUID. It writes nothing:
// no marker, no binding, no database, and the legacy file stays byte-identical. The real move is a separate,
// approval-gated step and is not in this build.

import { existsSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { MemoryError } from '../core/errors.js';
import { inspectDatabaseFile } from '../storage/sqlite-store.js';
import { readRegistry } from './bindings.js';
import { resolveIdentity } from './resolve.js';

export interface LegacyProjectCount {
  readonly legacyProjectId: string;
  readonly sessions: number;
  readonly observations: number;
  /** The UUID these rows would move to, or null when the id does not name this checkout. */
  readonly mapsTo: string | null;
}

export interface MigrationPlan {
  readonly dryRun: true;
  readonly projectId: string;
  readonly root: string;
  readonly bound: boolean;
  readonly legacyDatabase: string;
  readonly legacySchemaVersion: number;
  readonly targetDatabase: string;
  readonly targetExists: boolean;
  readonly projects: readonly LegacyProjectCount[];
  readonly totals: { readonly sessions: number; readonly mapped: number; readonly unmapped: number };
}

function countByProject(db: DatabaseSync, table: 'sessions' | 'observations'): Map<string, number> {
  const rows = db.prepare(`SELECT project_id AS id, COUNT(*) AS n FROM ${table} GROUP BY project_id`).all() as Array<{ id: unknown; n: unknown }>;
  return new Map(rows.map((row) => [String(row.id), Number(row.n)]));
}

function sameDirectory(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return existsSync(a) && realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** Reads the legacy database and reports what a migration would do. Never writes. */
export function planIdentityMigration(options: { cwd: string; legacyDatabase?: string; dataRoot?: string }): MigrationPlan {
  // recordFirstUse false: a dry run must not create a binding for a marker it finds unbound.
  const identity = resolveIdentity({ cwd: options.cwd, recordFirstUse: false, ...(options.dataRoot ? { dataRoot: options.dataRoot } : {}) });
  const legacyDatabase = options.legacyDatabase ?? join(identity.root, '.agent-memory', 'memory.db');
  if (!existsSync(legacyDatabase)) {
    throw new MemoryError('STORE_NOT_FOUND', `${legacyDatabase} does not exist. There is no legacy memory to migrate.`);
  }
  inspectDatabaseFile(legacyDatabase);
  // A WAL file with content holds changes the main file does not have yet; reading around it would undercount.
  const wal = `${legacyDatabase}-wal`;
  if (existsSync(wal) && statSync(wal).size > 0) {
    throw new MemoryError('MIGRATION_REQUIRED', `${legacyDatabase} has changes not yet written to the main file (${wal}). Close every agent using it, open it once with the previous version, then run the dry run again. Nothing was changed.`);
  }
  const pathsSeen = readRegistry(identity.dataRoot).bindings[identity.projectId]?.pathsSeen ?? [];
  // immutable=1: SQLite opens the file without creating -wal or -shm files or taking locks, so the dry run leaves the
  // directory exactly as it found it (a plain read-only open of a WAL database creates both).
  const url = pathToFileURL(legacyDatabase);
  url.searchParams.set('immutable', '1');
  const db = new DatabaseSync(url, { readOnly: true });
  try {
    const version = Number((db.prepare('PRAGMA user_version').get() as { user_version: unknown }).user_version);
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name));
    if (!tables.has('sessions') || !tables.has('observations')) {
      throw new MemoryError('STORE_CORRUPT', `${legacyDatabase} is not an agent-memory-kit database. It was left unchanged.`);
    }
    const sessions = countByProject(db, 'sessions');
    const observations = countByProject(db, 'observations');
    const ids = [...new Set([...sessions.keys(), ...observations.keys()])].sort();
    const projects = ids.map((legacyProjectId) => {
      const mine = legacyProjectId === identity.projectId
        || sameDirectory(legacyProjectId, identity.root)
        || pathsSeen.some((seen) => sameDirectory(legacyProjectId, seen));
      return {
        legacyProjectId,
        sessions: sessions.get(legacyProjectId) ?? 0,
        observations: observations.get(legacyProjectId) ?? 0,
        mapsTo: mine ? identity.projectId : null,
      };
    });
    const total = (filter: (item: LegacyProjectCount) => boolean) => projects.filter(filter).reduce((sum, item) => sum + item.observations, 0);
    return {
      dryRun: true,
      projectId: identity.projectId,
      root: identity.root,
      bound: identity.state === 'bound',
      legacyDatabase,
      legacySchemaVersion: version,
      targetDatabase: identity.databasePath,
      targetExists: existsSync(identity.databasePath),
      projects,
      totals: {
        sessions: projects.reduce((sum, item) => sum + item.sessions, 0),
        mapped: total((item) => item.mapsTo !== null),
        unmapped: total((item) => item.mapsTo === null),
      },
    };
  } catch (error) {
    if (error instanceof MemoryError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new MemoryError('STORE_CORRUPT', `${legacyDatabase} could not be read (${message}). It was left unchanged.`, { cause: error });
  } finally {
    db.close();
  }
}
