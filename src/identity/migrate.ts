// Plans the move from path-based project ids to the R6 identity (ownership doc §8g, step M3; T-28).
//
// Before R6 a project's memory lived in <checkout>/.agent-memory/memory.db, and its rows carried the checkout path
// (or whatever AGENT_MEMORY_PROJECT_ID said) as their project id. The dry run reads that database read-only, counts
// sessions and observations per legacy id, and says which ids would move to this checkout's UUID. It writes nothing:
// no marker, no binding, no database, and the legacy file stays byte-identical. It also says whether `--apply` would
// run and, if not, why (an ambiguous mapping, an id that belongs to another project, a destination that already holds
// memory). The move itself is in migrate-apply.ts.

import { existsSync, lstatSync, realpathSync, statSync, type Stats } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { MemoryError } from '../core/errors.js';
import { inspectDatabaseFile } from '../storage/sqlite-store.js';
import { readRegistry, type Registry } from './bindings.js';
import { isProjectId, readMarker } from './marker.js';
import { readLedger, type Ledger } from './migration-ledger.js';
import { resolveIdentity } from './resolve.js';

export interface LegacyProjectCount {
  readonly legacyProjectId: string;
  readonly sessions: number;
  readonly observations: number;
  /** The UUID these rows would move to, or null when the id does not name this checkout. */
  readonly mapsTo: string | null;
}

/** What `--apply` would do with this plan: the legacy ids it would move, or why it would refuse. */
export interface ApplyReadiness {
  readonly ready: boolean;
  readonly legacyProjectIds: readonly string[];
  readonly problems: readonly string[];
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
  /** Rows in the destination store, or null when it does not exist or is in use. */
  readonly targetRecords: number | null;
  readonly projects: readonly LegacyProjectCount[];
  readonly totals: { readonly sessions: number; readonly mapped: number; readonly unmapped: number };
  readonly apply: ApplyReadiness;
}

export interface PlanOptions {
  readonly cwd: string;
  readonly legacyDatabase?: string;
  readonly dataRoot?: string;
  /** Legacy project ids to move, when the automatic choice is ambiguous or names another id. */
  readonly map?: readonly string[];
  readonly replaceEmptyDestination?: boolean;
}

export function sameDirectory(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return existsSync(a) && existsSync(b) && realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** Opens a database for reading without creating -wal or -shm files or taking locks. */
export function openImmutable(path: string): DatabaseSync {
  const url = pathToFileURL(path);
  url.searchParams.set('immutable', '1');
  return new DatabaseSync(url, { readOnly: true });
}

/** Whether a store has side files, which means a connection is open or was not closed cleanly. */
export function storeInUse(path: string): boolean {
  return existsSync(`${path}-wal`) || existsSync(`${path}-shm`) || existsSync(`${path}-journal`);
}

const RECORD_TABLES = ['sessions', 'observations', 'quarantine', 'session_summary_history', 'review_decisions'] as const;

/** Total rows in a store's record tables. Reads without writing. */
export function countRecords(path: string): number {
  inspectDatabaseFile(path);
  const db = openImmutable(path);
  try {
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name));
    let total = 0;
    for (const table of RECORD_TABLES) {
      if (tables.has(table)) total += Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: unknown }).n);
    }
    return total;
  } finally {
    db.close();
  }
}

/**
 * Why a legacy id must not move into `projectId`, or null. An id that is another project's UUID, a checkout whose
 * marker names another project, a path another binding has been opened from, or rows already moved into another
 * project are refused even when named with --map: a fork or a second checkout must never take its parent's memory.
 */
export function legacyIdConflict(legacyId: string, context: {
  projectId: string; legacyDatabase: string; registry: Registry; ledger: Ledger;
}): string | null {
  if (isProjectId(legacyId) && legacyId !== context.projectId) {
    return `${legacyId} is the id of another project`;
  }
  if (isAbsolute(legacyId)) {
    try {
      const marker = existsSync(legacyId) ? readMarker(legacyId) : null;
      if (marker && marker.projectId !== context.projectId) return `${legacyId} is a checkout of project ${marker.projectId}`;
    } catch {
      return `${legacyId} has a marker that cannot be read`;
    }
    for (const [id, binding] of Object.entries(context.registry.bindings)) {
      if (id !== context.projectId && binding.pathsSeen.some((seen) => sameDirectory(seen, legacyId))) {
        return `${legacyId} has been opened as project ${id}`;
      }
    }
  }
  const moved = context.ledger.entries.find((entry) => entry.status === 'complete' && entry.projectId !== context.projectId
    && entry.legacyDatabase === context.legacyDatabase && entry.legacyProjectIds.includes(legacyId));
  if (moved) return `${legacyId} was already moved from this database into project ${moved.projectId}`;
  return null;
}

/**
 * The legacy ids a migration would move. Without --map, exactly one legacy id may name this checkout; two or more
 * (for example rows under the checkout path and under an older path of the same project) are ambiguous and need
 * --map for each id, so several projects are never merged into one identity silently.
 */
export function selectLegacyIds(projects: readonly LegacyProjectCount[], map: readonly string[] | undefined, conflict: (id: string) => string | null): ApplyReadiness {
  const problems: string[] = [];
  let selected: string[];
  if (map && map.length > 0) {
    selected = [...new Set(map)];
    for (const id of selected) {
      if (!projects.some((item) => item.legacyProjectId === id)) problems.push(`--map ${id}: the legacy database has no rows for this id`);
    }
  } else {
    selected = projects.filter((item) => item.mapsTo !== null).map((item) => item.legacyProjectId);
    if (selected.length === 0) {
      problems.push('no legacy rows name this checkout; pass --map ID for the legacy project id to move');
    } else if (selected.length > 1) {
      problems.push(`ambiguous: ${selected.length} legacy ids name this checkout (${selected.join(', ')}); pass --map ID for each one to move into this project`);
    }
  }
  for (const id of selected) {
    const reason = conflict(id);
    if (reason) problems.push(`${id}: ${reason}`);
  }
  return { ready: problems.length === 0, legacyProjectIds: selected, problems };
}

/** Problems with the destination store, which a migration never overwrites. */
export function destinationProblems(path: string, replaceEmptyDestination: boolean): { records: number | null; problems: string[] } {
  let info: Stats;
  try {
    info = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { records: null, problems: [] };
    throw error;
  }
  // Anything but our own plain file is ambiguous: a link could point at another store, a second name would keep the
  // "set aside" store in place. It is reported, never moved.
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
    return { records: null, problems: [`${path} is not a plain file with a single name (a link, a directory or a hard-linked file); inspect it, a migration never moves it`] };
  }
  if (storeInUse(path)) {
    return { records: null, problems: [`${path} is in use (it has -wal, -shm or -journal files); close every agent using this project first`] };
  }
  let records: number;
  try {
    records = countRecords(path);
    if (records === 0 && !integrityOkAt(path)) throw new Error('integrity_check failed');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { records: null, problems: [`${path} is damaged or not a memory store (${reason}); inspect it, a migration never moves it`] };
  }
  if (records > 0) return { records, problems: [`${path} already holds ${records} record(s); a migration never overwrites or merges into an existing store`] };
  if (!replaceEmptyDestination) {
    return { records, problems: [`${path} exists and is empty (init created it); pass --replace-empty-destination to set it aside in the data root's discarded folder`] };
  }
  return { records, problems: [] };
}

/** PRAGMA integrity_check on a store opened read-only and immutable. */
function integrityOkAt(path: string): boolean {
  const db = openImmutable(path);
  try {
    const rows = db.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>;
    return rows.length === 1 && Object.values(rows[0] ?? {})[0] === 'ok';
  } finally {
    db.close();
  }
}

function countByProject(db: DatabaseSync, table: 'sessions' | 'observations'): Map<string, number> {
  const rows = db.prepare(`SELECT project_id AS id, COUNT(*) AS n FROM ${table} GROUP BY project_id`).all() as Array<{ id: unknown; n: unknown }>;
  return new Map(rows.map((row) => [String(row.id), Number(row.n)]));
}

/** Reads the legacy database and reports what a migration would do. Never writes. */
export function planIdentityMigration(options: PlanOptions): MigrationPlan {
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
  const registry = readRegistry(identity.dataRoot);
  const ledger = readLedger(identity.dataRoot);
  const pathsSeen = registry.bindings[identity.projectId]?.pathsSeen ?? [];
  const legacyReal = realpathSync(legacyDatabase);
  // immutable=1: SQLite opens the file without creating -wal or -shm files or taking locks, so the dry run leaves the
  // directory exactly as it found it (a plain read-only open of a WAL database creates both).
  const db = openImmutable(legacyDatabase);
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
    const selection = selectLegacyIds(projects, options.map, (id) => legacyIdConflict(id, {
      projectId: identity.projectId, legacyDatabase: legacyReal, registry, ledger,
    }));
    const target = destinationProblems(identity.databasePath, options.replaceEmptyDestination === true);
    const problems = [...selection.problems, ...target.problems];
    return {
      dryRun: true,
      projectId: identity.projectId,
      root: identity.root,
      bound: identity.state === 'bound',
      legacyDatabase,
      legacySchemaVersion: version,
      targetDatabase: identity.databasePath,
      targetExists: existsSync(identity.databasePath),
      targetRecords: target.records,
      projects,
      totals: {
        sessions: projects.reduce((sum, item) => sum + item.sessions, 0),
        mapped: total((item) => item.mapsTo !== null),
        unmapped: total((item) => item.mapsTo === null),
      },
      apply: { ready: problems.length === 0, legacyProjectIds: selection.legacyProjectIds, problems },
    };
  } catch (error) {
    if (error instanceof MemoryError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new MemoryError('STORE_CORRUPT', `${legacyDatabase} could not be read (${message}). It was left unchanged.`, { cause: error });
  } finally {
    db.close();
  }
}
