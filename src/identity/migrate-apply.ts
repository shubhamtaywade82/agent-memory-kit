// Moves a project's legacy rows into its R6 store (`migrate-identity --apply`), and undoes that move (`--rollback`).
//
// Invariants:
// - The legacy database is only ever read. It is copied, never opened for writing, and its sha256 is checked at the
//   start and the end of the run.
// - A verified backup (same sha256, integrity_check ok) is made in the user data root before anything else.
// - The new store is built in a private staging file next to the destination: the backup is copied there, upgraded to
//   the current schema, cut down to the chosen legacy ids, re-keyed to the project id, vacuumed (so another project's
//   deleted rows do not survive in free pages) and verified. Only then is it linked into place. Linking fails if any
//   file appeared at the destination, so an existing store is never overwritten.
// - A run records itself in the ledger as pending before the link and complete after it. An interrupted run is
//   finished or cleaned up by the next one; a run that already completed is a no-op.
// - A rollback moves the store the migration made into the data root's discarded folder, and only while that store is
//   byte-identical to what the migration linked, so memory recorded after the migration is never discarded.

import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, constants, copyFileSync, existsSync, linkSync, readFileSync, readdirSync,
  realpathSync, rmSync, unlinkSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryError } from '../core/errors.js';
import { MemoryStore } from '../storage/sqlite-store.js';
import { ensureDataRoot, readRegistry } from './bindings.js';
import { putEntry, readLedger, type LedgerEntry } from './migration-ledger.js';
import {
  countRecords, destinationProblems, legacyIdConflict, openImmutable, planIdentityMigration, storeInUse, type LegacyProjectCount,
} from './migrate.js';
import { acquireProjectLock } from './project-lock.js';
import { copyToPrivateFile, defaultPrivacyPlatform, ensurePrivateDirectory, type PrivacyPlatform } from './private-file.js';
import { resolveIdentity } from './resolve.js';

const MODE_BITS_ENFORCED = process.platform !== 'win32';

/** Points at which a test can interrupt a run. Never reachable from the CLI. */
export type MigrationStage = 'locked' | 'backed-up' | 'upgraded' | 'filtered' | 'verified' | 'pending-recorded' | 'set-aside' | 'linked' | 'completed';

export interface ApplyOptions {
  readonly cwd: string;
  readonly legacyDatabase?: string;
  readonly dataRoot?: string;
  readonly map?: readonly string[];
  /** Set aside an existing destination that holds no records (the empty store `init` creates). */
  readonly replaceEmptyDestination?: boolean;
  /** Test seam: called at each stage, with the staging file once it exists. */
  readonly fault?: (stage: MigrationStage, context: { readonly stagingPath: string | null }) => void;
  /** Test seam: the operating-system calls behind the backup's privacy, to simulate a filesystem that ignores modes. */
  readonly privacy?: PrivacyPlatform;
  /** Test seam: the time-and-random part of backup and discarded file names, to provoke a name collision. */
  readonly stamp?: () => string;
}

export interface MovedCounts {
  readonly sessions: number;
  readonly observations: number;
  readonly quarantine: number;
  readonly summaryHistory: number;
}

export interface MigrationResult {
  readonly applied: true;
  readonly status: 'migrated' | 'already-migrated' | 'completed-after-interruption';
  readonly projectId: string;
  readonly legacyDatabase: string;
  readonly legacySha256: string;
  /** The legacy file has the same sha256 at the end of the run as at the start. */
  readonly sourcePreserved: boolean;
  readonly legacyProjectIds: readonly string[];
  readonly backup: { readonly path: string; readonly sha256: string };
  readonly destination: { readonly path: string; readonly sha256: string; readonly setAside: string | null };
  /** Rows moved, after the schema upgrade (which may move malformed rows to quarantine). Null for a no-op run. */
  readonly moved: MovedCounts | null;
  readonly leftInSource: readonly LegacyProjectCount[];
  readonly checks: { readonly integrity: 'ok'; readonly foreignKeys: 'unchanged'; readonly fullText: 'ok'; readonly content: 'match' } | null;
}

export interface RollbackResult {
  readonly rollback: true;
  readonly dryRun: boolean;
  readonly projectId: string;
  readonly destination: string;
  /** Where the store was moved (or would be). It is kept, not deleted. */
  readonly discardedTo: string;
  readonly legacyDatabase: string;
  readonly sourceIntact: boolean;
  readonly backup: string;
  readonly backupIntact: boolean;
}

export function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function defaultStamp(): string {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}`;
}

function copyOwnerOnly(from: string, to: string): void {
  copyFileSync(from, to, constants.COPYFILE_EXCL);
  if (MODE_BITS_ENFORCED) chmodSync(to, 0o600);
}

function removeStore(path: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(`${path}${suffix}`, { force: true });
}

/** Staging files a run left next to `destination` (only ours: `<id>.db.migrating-*`). */
function staleStagingFiles(destination: string): string[] {
  const prefix = `${basename(destination)}.migrating-`;
  return readdirSync(dirname(destination)).filter((name) => name.startsWith(prefix)).map((name) => join(dirname(destination), name));
}

/**
 * Moves `from` to `to` without ever replacing a file at `to`: a hard link (which fails if `to` exists), then removal of
 * the old name. Interrupted between the two, both names point at the same bytes, so nothing is lost.
 */
function moveWithoutOverwrite(from: string, to: string, what: string): void {
  try {
    linkSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new MemoryError('MIGRATION_CONFLICT', `${to} already exists, and ${what} is never moved over an existing file. Nothing was changed.`, { cause: error });
    }
    throw error;
  }
  unlinkSync(from);
}

function integrityOk(db: DatabaseSync): boolean {
  const rows = db.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>;
  return rows.length === 1 && Object.values(rows[0] ?? {})[0] === 'ok';
}

interface TableSnapshot { readonly count: number; readonly sha256: string }
type Snapshot = Readonly<Record<(typeof TABLES)[number], TableSnapshot>> & { readonly orphans: number };

const TABLES = ['sessions', 'observations', 'quarantine', 'session_summary_history', 'review_decisions'] as const;

function columnsWithoutProject(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name).filter((name) => name !== 'project_id');
}

/**
 * Counts and a content hash (every column but project_id, in primary-key order) of the rows of `projectIds`, plus the
 * observations whose session is missing. Compared before and after the re-key, so a dropped, duplicated or altered
 * row, or a broken session link, fails the run.
 */
function snapshot(db: DatabaseSync, projectIds: readonly string[]): Snapshot {
  const placeholders = projectIds.map(() => '?').join(', ');
  const result: Record<string, TableSnapshot> = {};
  for (const table of TABLES) {
    const columns = columnsWithoutProject(db, table);
    const rows = db.prepare(`SELECT ${columns.join(', ')} FROM ${table} WHERE project_id IN (${placeholders}) ORDER BY id`)
      .all(...projectIds) as Array<Record<string, unknown>>;
    const hash = createHash('sha256');
    for (const row of rows) hash.update(`${JSON.stringify(columns.map((column) => row[column] ?? null))}\n`);
    result[table] = { count: rows.length, sha256: hash.digest('hex') };
  }
  const orphans = Number((db.prepare(`SELECT COUNT(*) AS n FROM observations o
    LEFT JOIN sessions s ON s.id = o.session_id AND s.project_id = o.project_id
    WHERE o.project_id IN (${placeholders}) AND s.id IS NULL`).get(...projectIds) as { n: unknown }).n);
  return { ...(result as Record<(typeof TABLES)[number], TableSnapshot>), orphans };
}

function sameSnapshot(a: Snapshot, b: Snapshot): boolean {
  return a.orphans === b.orphans && TABLES.every((table) => a[table].count === b[table].count && a[table].sha256 === b[table].sha256);
}

function failed(message: string, cause?: unknown): MemoryError {
  return new MemoryError('MIGRATION_FAILED', `${message} The legacy database was not changed and no store was linked.`, cause === undefined ? undefined : { cause });
}

/**
 * Builds the new store in `staging` from a copy of the backup: upgrade, keep only `selected`, re-key to `projectId`,
 * vacuum, verify. Throws MIGRATION_FAILED on any mismatch. Returns what was moved.
 */
function buildStaging(staging: string, selected: readonly string[], projectId: string, fault: NonNullable<ApplyOptions['fault']>): MovedCounts {
  try {
    new MemoryStore(staging, { projectId }).close();
  } catch (error) {
    throw failed(`upgrading a copy of the legacy database to the current schema failed (${error instanceof Error ? error.message : String(error)}).`, error);
  }
  fault('upgraded', { stagingPath: staging });
  let expected: Snapshot;
  const db = new DatabaseSync(staging);
  try {
    db.exec('PRAGMA foreign_keys = OFF');
    expected = snapshot(db, selected);
    const placeholders = selected.map(() => '?').join(', ');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const table of TABLES) {
        const stmt = table === 'quarantine'
          ? `DELETE FROM quarantine WHERE project_id IS NULL OR project_id NOT IN (${placeholders})`
          : `DELETE FROM ${table} WHERE project_id NOT IN (${placeholders})`;
        db.prepare(stmt).run(...selected);
        db.prepare(`UPDATE ${table} SET project_id = ? WHERE project_id IN (${placeholders})`).run(projectId, ...selected);
      }
      db.exec("INSERT INTO observations_fts(observations_fts) VALUES ('rebuild')");
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw failed(`re-keying the copied rows failed (${error instanceof Error ? error.message : String(error)}).`, error);
    }
    // Deleted rows of other projects stay in free pages until a vacuum; the new store must not carry them.
    db.exec('VACUUM');
    db.exec('PRAGMA journal_mode = DELETE');
  } finally {
    db.close();
  }
  fault('filtered', { stagingPath: staging });
  // Verified through a new connection, so what is checked is the file as it will be linked.
  const check = new DatabaseSync(staging);
  try {
    const actual = snapshot(check, [projectId]);
    const strays = Number((check.prepare(`SELECT
      (SELECT COUNT(*) FROM sessions WHERE project_id <> ?) + (SELECT COUNT(*) FROM observations WHERE project_id <> ?)
      + (SELECT COUNT(*) FROM quarantine WHERE project_id IS NULL OR project_id <> ?)
      + (SELECT COUNT(*) FROM session_summary_history WHERE project_id <> ?)
      + (SELECT COUNT(*) FROM review_decisions WHERE project_id <> ?) AS n`).get(projectId, projectId, projectId, projectId, projectId) as { n: unknown }).n);
    if (strays !== 0) throw failed(`the new store still holds ${strays} row(s) of other projects.`);
    if (!sameSnapshot(expected, actual)) {
      const detail = TABLES.map((table) => `${table} ${expected[table].count}->${actual[table].count}`).join(', ');
      throw failed(`verification failed: the new store does not match the legacy rows it was built from (${detail}; unlinked observations ${expected.orphans}->${actual.orphans}).`);
    }
    if (!integrityOk(check)) throw failed('integrity_check failed on the new store.');
    try {
      check.exec("INSERT INTO observations_fts(observations_fts) VALUES ('integrity-check')");
    } catch (error) {
      throw failed('the full-text index of the new store is inconsistent.', error);
    }
    return {
      sessions: actual.sessions.count,
      observations: actual.observations.count,
      quarantine: actual.quarantine.count,
      summaryHistory: actual.session_summary_history.count,
    };
  } finally {
    check.close();
  }
}

/** `migrate-identity --apply`. See the invariants at the top of this file. */
export function applyIdentityMigration(options: ApplyOptions): MigrationResult {
  const fault = options.fault ?? (() => {});
  const privacy = options.privacy ?? defaultPrivacyPlatform;
  const stamp = options.stamp ?? defaultStamp;
  const dataRootOption = options.dataRoot ? { dataRoot: options.dataRoot } : {};
  // Where this project's store lives (refuses a mismatched or forked checkout), without binding anything yet.
  const located = resolveIdentity({ cwd: options.cwd, recordFirstUse: false, ...dataRootOption });
  ensureDataRoot(located.dataRoot);
  // The exclusive project lock comes before the destination is looked at, and is held until the run ends. It fails at
  // once if another run, or any agent with this project's memory open, holds the lock (PROJECT_LOCKED).
  const lock = acquireProjectLock(located.databasePath, 'exclusive');
  let staging: string | null = null;
  try {
    fault('locked', { stagingPath: null });
    // Under the lock no other run is active, so staging files next to the destination are left over from a run that
    // was interrupted. They are ours (never the destination's only name) and are removed.
    for (const file of staleStagingFiles(located.databasePath)) removeStore(file);
    // A dry run first: same checks, same selection. It refuses a missing, empty, damaged or foreign legacy file, and a
    // legacy file with unwritten WAL content.
    const plan = planIdentityMigration({
      cwd: options.cwd,
      ...(options.legacyDatabase ? { legacyDatabase: options.legacyDatabase } : {}),
      ...dataRootOption,
      ...(options.map ? { map: options.map } : {}),
      replaceEmptyDestination: options.replaceEmptyDestination === true,
    });
    // Bind on first use, as any open of the project would; refuses the same states the dry run did.
    const identity = resolveIdentity({ cwd: options.cwd, ...dataRootOption });
    if (identity.databasePath !== located.databasePath) {
      throw new MemoryError('MIGRATION_CONFLICT', `the project identity changed during the run (${located.databasePath} became ${identity.databasePath}). Nothing was changed.`);
    }
    const dataRoot = identity.dataRoot;
    const projectId = identity.projectId;
    const destination = identity.databasePath;
    const legacyDatabase = realpathSync(plan.legacyDatabase);
    const legacySha256 = sha256File(legacyDatabase);
    const ledger = readLedger(dataRoot);
    const selected = [...plan.apply.legacyProjectIds].sort();
    const sameIds = (entry: LedgerEntry) => [...entry.legacyProjectIds].sort().join('\0') === selected.join('\0');

    // 1. A run that was interrupted after recording itself: finish it, or forget it if it never linked.
    const pending = ledger.entries.find((entry) => entry.status === 'pending' && entry.projectId === projectId);
    if (pending) {
      if (existsSync(pending.destination) && sha256File(pending.destination) === pending.destinationSha256) {
        const finished: LedgerEntry = { ...pending, status: 'complete', finishedAt: new Date().toISOString() };
        putEntry(dataRoot, finished);
        return resultFromEntry(finished, 'completed-after-interruption', plan.projects);
      }
      // A store other than the one recorded: either the empty store the run had not set aside yet (it never linked,
      // so forget it), or a store that changed after linking (refuse: it may hold new memory).
      if (existsSync(pending.destination) && (storeInUse(pending.destination) || countRecords(pending.destination) > 0)) {
        throw new MemoryError('MIGRATION_CONFLICT', `an interrupted migration into ${pending.destination} was found, but that store has changed since. Nothing was changed; inspect it before running the migration again.`);
      }
      putEntry(dataRoot, { ...pending, status: 'rolled-back', finishedAt: new Date().toISOString() });
    }

    // 2. The same rows from the same database already moved here: nothing to do.
    const done = ledger.entries.find((entry) => entry.status === 'complete' && entry.projectId === projectId
      && entry.legacyDatabase === legacyDatabase && entry.legacySha256 === legacySha256 && sameIds(entry));
    if (done && existsSync(done.destination)) return resultFromEntry(done, 'already-migrated', plan.projects);

    // 3. Everything the dry run would refuse, re-checked under the lock.
    if (!plan.apply.ready) {
      throw new MemoryError('MIGRATION_CONFLICT', `the migration cannot run: ${plan.apply.problems.join('; ')}. Nothing was changed.`);
    }
    const registry = readRegistry(dataRoot);
    for (const id of selected) {
      const reason = legacyIdConflict(id, { projectId, legacyDatabase, registry, ledger: readLedger(dataRoot) });
      if (reason) throw new MemoryError('MIGRATION_CONFLICT', `${id}: ${reason}. Nothing was changed.`);
    }
    const target = destinationProblems(destination, options.replaceEmptyDestination === true);
    const destinationExisted = existsSync(destination);
    if (target.problems.length > 0) throw new MemoryError('MIGRATION_CONFLICT', `${target.problems.join('; ')}. Nothing was changed.`);

    // 4. A verified backup of the legacy database.
    // The backup holds the legacy text as it was (unredacted where the old database was), so it is made private
    // before a byte is written, checked on disk, and never written over an existing file (BACKUP_NOT_PRIVATE).
    const backupDirectory = join(dataRoot, 'backups', projectId);
    ensurePrivateDirectory(join(dataRoot, 'backups'), privacy);
    ensurePrivateDirectory(backupDirectory, privacy);
    const backup = join(backupDirectory, `legacy-${stamp()}.db`);
    copyToPrivateFile(legacyDatabase, backup, privacy);
    if (sha256File(backup) !== legacySha256) {
      rmSync(backup, { force: true });
      throw failed(`${legacyDatabase} changed while it was being backed up; close every agent that still uses it.`);
    }
    const check = openImmutable(backup);
    try {
      if (!integrityOk(check)) throw failed(`integrity_check failed on the backup of ${legacyDatabase}; the legacy database may be damaged.`);
    } finally {
      check.close();
    }
    fault('backed-up', { stagingPath: null });

    // 5. The new store, built and verified in a staging file.
    staging = `${destination}.migrating-${process.pid}-${randomBytes(6).toString('hex')}`;
    copyOwnerOnly(backup, staging);
    const moved = buildStaging(staging, selected, projectId, fault);
    if (storeInUse(staging)) throw failed('the new store was not closed cleanly.');
    fault('verified', { stagingPath: staging });
    const destinationSha256 = sha256File(staging);

    // 6. Record, then link. Linking never replaces a file at the destination.
    const entry: LedgerEntry = {
      id: `${projectId}-${stamp()}`,
      status: 'pending',
      projectId,
      legacyDatabase,
      legacySha256,
      legacyProjectIds: selected,
      backup,
      destination,
      destinationSha256,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    putEntry(dataRoot, entry);
    fault('pending-recorded', { stagingPath: staging });
    let setAside: string | null = null;
    try {
      if (existsSync(destination)) {
        if (!destinationExisted) {
          throw new MemoryError('MIGRATION_CONFLICT', `a store appeared at ${destination} during the migration (an agent opened the project). It was not overwritten; close every agent and run the migration again.`);
        }
        // Only an empty store reaches here (destinationProblems refused the rest). It is moved, never deleted.
        const recheck = destinationProblems(destination, true);
        if (recheck.problems.length > 0) throw new MemoryError('MIGRATION_CONFLICT', `${recheck.problems.join('; ')}. Nothing was changed.`);
        ensurePrivateDirectory(join(dataRoot, 'discarded'), privacy);
        setAside = join(dataRoot, 'discarded', `${projectId}-empty-${stamp()}.db`);
        moveWithoutOverwrite(destination, setAside, 'the empty store');
      }
      fault('set-aside', { stagingPath: staging });
      try {
        linkSync(staging, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new MemoryError('MIGRATION_CONFLICT', `a store appeared at ${destination} during the migration (an agent opened the project). It was not overwritten; close every agent and run the migration again.${setAside ? ` The empty store that was there is in ${setAside}.` : ''}`);
        }
        throw error;
      }
    } catch (error) {
      putEntry(dataRoot, { ...entry, status: 'rolled-back', finishedAt: new Date().toISOString() });
      throw error;
    }
    fault('linked', { stagingPath: staging });
    rmSync(staging, { force: true });
    staging = null;
    const linkedSha256 = sha256File(destination);
    if (linkedSha256 !== destinationSha256) {
      // The store is linked, so it is not undone here: it may already hold memory written after the link. The ledger
      // entry stays pending, so the next run sees a store that differs from the recorded one and refuses to continue.
      throw new MemoryError('MIGRATION_CONFLICT', `${destination} was linked, but it no longer matches the store that was verified (it was written to after the link). The legacy database was not changed and nothing was deleted: the store was left in place, the backup is ${backup}, and the run stays recorded as unfinished, so the next run refuses to continue until the store has been inspected.`);
    }
    putEntry(dataRoot, { ...entry, status: 'complete', finishedAt: new Date().toISOString() });
    fault('completed', { stagingPath: null });
    return {
      applied: true,
      status: 'migrated',
      projectId,
      legacyDatabase,
      legacySha256,
      sourcePreserved: sha256File(legacyDatabase) === legacySha256,
      legacyProjectIds: selected,
      backup: { path: backup, sha256: legacySha256 },
      destination: { path: destination, sha256: destinationSha256, setAside },
      moved,
      leftInSource: plan.projects.filter((item) => !selected.includes(item.legacyProjectId)),
      checks: { integrity: 'ok', foreignKeys: 'unchanged', fullText: 'ok', content: 'match' },
    };
  } finally {
    if (staging) removeStore(staging);
    lock.release();
  }
}

function resultFromEntry(entry: LedgerEntry, status: MigrationResult['status'], projects: readonly LegacyProjectCount[]): MigrationResult {
  return {
    applied: true,
    status,
    projectId: entry.projectId,
    legacyDatabase: entry.legacyDatabase,
    legacySha256: entry.legacySha256,
    sourcePreserved: existsSync(entry.legacyDatabase) && sha256File(entry.legacyDatabase) === entry.legacySha256,
    legacyProjectIds: entry.legacyProjectIds,
    backup: { path: entry.backup, sha256: entry.legacySha256 },
    destination: { path: entry.destination, sha256: entry.destinationSha256, setAside: null },
    moved: null,
    leftInSource: projects.filter((item) => !entry.legacyProjectIds.includes(item.legacyProjectId)),
    checks: null,
  };
}

/**
 * `migrate-identity --rollback [--apply]`: moves the store the last completed migration made into the data root's
 * discarded folder. Refused when that store changed after the migration (memory was recorded into it), when it is in
 * use, or when neither the legacy database nor its backup still matches, so no memory is lost by a rollback.
 */
export function rollbackIdentityMigration(options: {
  cwd: string; dataRoot?: string; apply: boolean; privacy?: PrivacyPlatform; stamp?: () => string;
}): RollbackResult {
  const identity = resolveIdentity({ cwd: options.cwd, recordFirstUse: false, ...(options.dataRoot ? { dataRoot: options.dataRoot } : {}) });
  const stamp = options.stamp ?? defaultStamp;
  // A real rollback takes the exclusive project lock before it looks at the store, and holds it to the end. A dry run
  // only reads, and takes no lock.
  const lock = options.apply ? acquireProjectLock(identity.databasePath, 'exclusive') : null;
  try {
    const ledger = readLedger(identity.dataRoot);
    const entry = [...ledger.entries].reverse().find((item) => item.status === 'complete' && item.projectId === identity.projectId);
    if (!entry) throw new MemoryError('MIGRATION_CONFLICT', `project ${identity.projectId} has no completed identity migration to roll back. Nothing was changed.`);
    if (!existsSync(entry.destination)) throw new MemoryError('MIGRATION_CONFLICT', `${entry.destination} no longer exists. Nothing was changed.`);
    if (storeInUse(entry.destination)) throw new MemoryError('MIGRATION_CONFLICT', `${entry.destination} is in use; close every agent using this project first. Nothing was changed.`);
    if (sha256File(entry.destination) !== entry.destinationSha256) {
      throw new MemoryError('MIGRATION_CONFLICT', `${entry.destination} has changed since the migration (memory was recorded into it), so rolling back would discard that memory. Nothing was changed.`);
    }
    const sourceIntact = existsSync(entry.legacyDatabase) && sha256File(entry.legacyDatabase) === entry.legacySha256;
    const backupIntact = existsSync(entry.backup) && sha256File(entry.backup) === entry.legacySha256;
    if (!sourceIntact && !backupIntact) {
      throw new MemoryError('MIGRATION_CONFLICT', `neither ${entry.legacyDatabase} nor its backup ${entry.backup} matches the migrated data any more, so the store is the only copy. Nothing was changed.`);
    }
    const discardedTo = join(identity.dataRoot, 'discarded', `${identity.projectId}-migrated-${stamp()}.db`);
    if (options.apply) {
      // The discarded store holds the migrated memory, so its folder is private like the backups.
      ensurePrivateDirectory(join(identity.dataRoot, 'discarded'), options.privacy ?? defaultPrivacyPlatform);
      moveWithoutOverwrite(entry.destination, discardedTo, 'the migrated store');
      putEntry(identity.dataRoot, { ...entry, status: 'rolled-back', finishedAt: new Date().toISOString() });
    }
    return {
      rollback: true,
      dryRun: !options.apply,
      projectId: identity.projectId,
      destination: entry.destination,
      discardedTo,
      legacyDatabase: entry.legacyDatabase,
      sourceIntact,
      backup: entry.backup,
      backupIntact,
    };
  } finally {
    lock?.release();
  }
}
