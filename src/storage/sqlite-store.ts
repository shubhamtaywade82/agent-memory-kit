import { DatabaseSync } from 'node:sqlite';
import type { KeywordCandidate, Observation, ReviewDecision, ReviewDecisionStatus, Session, SessionInput, SessionSummary } from '../core/types.js';
import { redactSensitiveText } from '../core/redaction.js';
import type { MemoryRepository, NewObservation } from './memory-repository.js';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ensureOwnerOnlyDirectory, ensureOwnerOnlyFile, OWNER_ONLY_FILE } from './file-modes.js';
import { MemoryError } from '../core/errors.js';
import {
  isNumberArray, isObservationType, isSessionSummary, isStringArray, isValidStoredJson, parseStored, StoredRecordError,
} from './stored-values.js';

interface SessionRow {
  id: string; project_id: string; cwd: string | null; agent: string | null;
  started_at: string; ended_at: string | null; prompt: string; summary_json: string | null;
}
interface ObservationRow {
  id: number; session_id: string; project_id: string; created_at: string; tool_name: string;
  type: string; title: string; narrative: string; facts: string; files: string;
  raw_tokens: number; tokens: number; embedding_json: string | null;
}

/** The schema version this build reads and writes. It is stored in PRAGMA user_version. */
export const SCHEMA_VERSION = 7;

const SCHEMA_V1 = `
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    cwd TEXT,
    agent TEXT,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    prompt TEXT NOT NULL,
    summary_json TEXT,
    UNIQUE(id, project_id)
  );
  CREATE INDEX IF NOT EXISTS sessions_project_started_idx ON sessions(project_id, started_at DESC);

  CREATE TABLE IF NOT EXISTS observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    narrative TEXT NOT NULL,
    facts TEXT NOT NULL,
    files TEXT NOT NULL,
    raw_tokens INTEGER NOT NULL,
    tokens INTEGER NOT NULL,
    embedding_json TEXT,
    FOREIGN KEY(session_id, project_id) REFERENCES sessions(id, project_id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS observations_project_created_idx ON observations(project_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS observations_session_idx ON observations(session_id, id);

  CREATE VIRTUAL TABLE IF NOT EXISTS observations_fts USING fts5(
    title, narrative, facts, files,
    content='observations', content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER IF NOT EXISTS observations_ai AFTER INSERT ON observations BEGIN
    INSERT INTO observations_fts(rowid, title, narrative, facts, files)
    VALUES (new.id, new.title, new.narrative, new.facts, new.files);
  END;
  CREATE TRIGGER IF NOT EXISTS observations_ad AFTER DELETE ON observations BEGIN
    INSERT INTO observations_fts(observations_fts, rowid, title, narrative, facts, files)
    VALUES ('delete', old.id, old.title, old.narrative, old.facts, old.files);
  END;
  CREATE TRIGGER IF NOT EXISTS observations_au AFTER UPDATE ON observations BEGIN
    INSERT INTO observations_fts(observations_fts, rowid, title, narrative, facts, files)
    VALUES ('delete', old.id, old.title, old.narrative, old.facts, old.files);
    INSERT INTO observations_fts(rowid, title, narrative, facts, files)
    VALUES (new.id, new.title, new.narrative, new.facts, new.files);
  END;
`;

/** Redacts every string in a parsed JSON value, keeping its structure. */
function redactDeep(value: unknown): unknown {
  if (typeof value === 'string') return redactSensitiveText(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep(item)]));
  }
  return value;
}

/**
 * Redacts JSON text structurally. A regex over the raw text could consume quotes or braces and corrupt the JSON.
 * Returns null when the text is not valid JSON, so the caller can drop it rather than keep unredacted content.
 */
function redactJsonText(raw: string): string | null {
  try {
    return JSON.stringify(redactDeep(JSON.parse(raw)));
  } catch {
    return null;
  }
}

/**
 * Migration 2 has two parts. The index matches the query that reads recent observations by project and id.
 * The redaction brings rows written before the F1 and F2 fixes up to the current redaction rules. Rows are
 * updated in place and kept. The update triggers rewrite the FTS index.
 */
function migrateToV2(db: DatabaseSync): void {
  db.exec('CREATE INDEX IF NOT EXISTS observations_project_id_idx ON observations(project_id, id)');

  // Text that is not valid JSON is left as it is. Migration 4 moves it to quarantine, redacted, rather than discarding it here.
  const sessions = db.prepare('SELECT id, prompt, summary_json FROM sessions').all() as Array<
    { id: string; prompt: string; summary_json: string | null }
  >;
  const updateSession = db.prepare('UPDATE sessions SET prompt = ?, summary_json = ? WHERE id = ?');
  for (const row of sessions) {
    const prompt = redactSensitiveText(row.prompt);
    const summaryJson = row.summary_json === null ? null : (redactJsonText(row.summary_json) ?? row.summary_json);
    if (prompt !== row.prompt || summaryJson !== row.summary_json) updateSession.run(prompt, summaryJson, row.id);
  }

  const observations = db.prepare('SELECT id, tool_name, title, narrative, facts, files FROM observations').all() as Array<{
    id: number; tool_name: string; title: string; narrative: string; facts: string; files: string;
  }>;
  const updateObservation = db.prepare(
    'UPDATE observations SET tool_name = ?, title = ?, narrative = ?, facts = ?, files = ? WHERE id = ?',
  );
  for (const row of observations) {
    const toolName = redactSensitiveText(row.tool_name);
    const title = redactSensitiveText(row.title);
    const narrative = redactSensitiveText(row.narrative);
    const facts = redactJsonText(row.facts) ?? row.facts;
    const files = redactJsonText(row.files) ?? row.files;
    if (toolName !== row.tool_name || title !== row.title || narrative !== row.narrative
      || facts !== row.facts || files !== row.files) {
      updateObservation.run(toolName, title, narrative, facts, files, row.id);
    }
  }
}

/**
 * Migration 3 records the model and dimension of each stored vector. Vectors written before this migration have no
 * model tag, so they are never compared with a query. They take part in semantic search only after re-embedding.
 */
function migrateToV3(db: DatabaseSync): void {
  db.exec('ALTER TABLE observations ADD COLUMN embedding_model TEXT');
  db.exec('ALTER TABLE observations ADD COLUMN embedding_dim INTEGER');
}

/**
 * Migration 4 quarantines rows the read path cannot trust. Nothing is discarded: each quarantined value is copied,
 * redacted, into the quarantine table with its reason, then removed from the active table.
 * - A session whose summary is not a valid summary keeps its prompt and observations. Only the summary is cleared.
 * - An observation with an unknown type, or with facts or files that are not string arrays, is quarantined whole.
 * - An observation whose embedding is not a finite number array keeps its text. Only the embedding is cleared.
 */
function migrateToV4(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS quarantine (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_table TEXT NOT NULL,
    source_id TEXT NOT NULL,
    project_id TEXT,
    reason TEXT NOT NULL,
    payload TEXT NOT NULL,
    quarantined_at TEXT NOT NULL
  )`);
  const quarantine = db.prepare(`INSERT INTO quarantine(source_table, source_id, project_id, reason, payload, quarantined_at)
    VALUES (?, ?, ?, ?, ?, ?)`);
  const now = new Date().toISOString();
  let moved = 0;

  const sessions = db.prepare('SELECT id, project_id, summary_json FROM sessions WHERE summary_json IS NOT NULL')
    .all() as Array<{ id: string; project_id: string; summary_json: string }>;
  const clearSummary = db.prepare('UPDATE sessions SET summary_json = NULL WHERE id = ? AND project_id = ?');
  for (const row of sessions) {
    if (isValidStoredJson(row.summary_json, isSessionSummary)) continue;
    quarantine.run('sessions', row.id, row.project_id, 'summary_json invalid', redactSensitiveText(row.summary_json), now);
    clearSummary.run(row.id, row.project_id);
    moved += 1;
  }

  const observations = db.prepare('SELECT * FROM observations').all() as unknown as ObservationRow[];
  const deleteObservation = db.prepare('DELETE FROM observations WHERE id = ?');
  const clearEmbedding = db.prepare('UPDATE observations SET embedding_json = NULL, embedding_model = NULL, embedding_dim = NULL WHERE id = ?');
  for (const row of observations) {
    const reason = observationProblem(row);
    if (reason) {
      quarantine.run('observations', String(row.id), row.project_id, reason, JSON.stringify(redactDeep(row)), now);
      deleteObservation.run(row.id);
      moved += 1;
    } else if (row.embedding_json !== null && !isValidStoredJson(row.embedding_json, isNumberArray)) {
      quarantine.run('observations', String(row.id), row.project_id, 'embedding_json invalid', redactSensitiveText(row.embedding_json), now);
      clearEmbedding.run(row.id);
      moved += 1;
    }
  }
  if (moved > 0) {
    process.stderr.write(`agent-memory: moved ${moved} malformed record(s) to the quarantine table while migrating to schema ${SCHEMA_VERSION}.\n`);
  }
}

/** Why an observation row cannot be read safely, or null when it can. */
function observationProblem(row: ObservationRow): string | null {
  if (!isObservationType(row.type)) return 'type invalid';
  if (!isValidStoredJson(row.facts, isStringArray) || !isValidStoredJson(row.files, isStringArray)) return 'facts or files invalid';
  return null;
}

/** A completed run that a reopen replaced. It is kept, so a reopen never discards a summary. */
export interface SummaryHistoryEntry {
  readonly prompt: string;
  readonly summary: SessionSummary;
  readonly endedAt: string | null;
  readonly archivedAt: string;
}

// AMK-008: a reopened session's completed summary is archived here before the reopen clears the active one.
function migrateToV5(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS session_summary_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    prompt TEXT,
    summary_json TEXT NOT NULL,
    ended_at TEXT,
    archived_at TEXT NOT NULL
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS session_summary_history_by_session ON session_summary_history(project_id, session_id, id)');
}

// R4 (DM-9): durable review decisions for observations (pending | accepted | rejected).
function migrateToV6(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS review_decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    observation_id INTEGER NOT NULL,
    project_id TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('accepted', 'rejected', 'pending')),
    reviewer TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(observation_id, project_id)
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS review_decisions_by_project ON review_decisions(project_id, observation_id)');
}

// MEM-019: persist the project id a store belongs to, so a database cannot be read or written under another project's id.
function migrateToV7(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS store_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`);
}

const MIGRATIONS: Array<{ version: number; up: (db: DatabaseSync) => void }> = [
  { version: 1, up: (db) => db.exec(SCHEMA_V1) },
  { version: 2, up: migrateToV2 },
  { version: 3, up: migrateToV3 },
  { version: 4, up: migrateToV4 },
  { version: 5, up: migrateToV5 },
  { version: 6, up: migrateToV6 },
  { version: 7, up: migrateToV7 },
];

function mapSession(row: SessionRow): Session {
  return {
    id: row.id,
    projectId: row.project_id,
    cwd: row.cwd,
    agent: row.agent,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    prompt: row.prompt,
    summary: row.summary_json === null ? null : parseStored(row.summary_json, isSessionSummary, 'sessions', row.id, 'summary_json'),
  };
}

function mapObservation(row: ObservationRow): Observation {
  if (!isObservationType(row.type)) throw new StoredRecordError('observations', row.id, 'type');
  const embedding = row.embedding_json === null
    ? null
    : parseStored(row.embedding_json, isNumberArray, 'observations', row.id, 'embedding_json');
  return {
    id: row.id,
    sessionId: row.session_id,
    projectId: row.project_id,
    createdAt: row.created_at,
    toolName: row.tool_name,
    type: row.type,
    title: row.title,
    narrative: row.narrative,
    facts: parseStored(row.facts, isStringArray, 'observations', row.id, 'facts'),
    files: parseStored(row.files, isStringArray, 'observations', row.id, 'files'),
    rawTokens: row.raw_tokens,
    tokens: row.tokens,
    ...(embedding ? { embedding } : {}),
  };
}

/** Creates the database's directory. Only a directory named .agent-memory is owned by the kit and made owner-only. */
function prepareDirectory(directory: string): void {
  const ownedDirectory = basename(directory) === '.agent-memory';
  if (ownedDirectory) ensureOwnerOnlyDirectory(directory);
  else mkdirSync(directory, { recursive: true });
  if (ownedDirectory) {
    const ignoreFile = join(directory, '.gitignore');
    if (!existsSync(ignoreFile)) writeFileSync(ignoreFile, '*\n!.gitignore\n', 'utf8');
  }
}

/**
 * Creates a new database without a window in which a half-built file sits at the final path. The schema is written
 * to a private temporary file, which is then linked into place. Linking fails if a file appeared at the path in the
 * meantime, so an existing database is never replaced; that file is then opened and checked like any other.
 */
function createDatabaseFile(path: string): void {
  const temporary = `${path}.creating-${process.pid}-${randomBytes(6).toString('hex')}`;
  closeSync(openSync(temporary, 'wx', OWNER_ONLY_FILE));
  try {
    const db = new DatabaseSync(temporary);
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const migration of MIGRATIONS) {
        migration.up(db);
        db.exec(`PRAGMA user_version = ${migration.version}`);
      }
      db.exec('COMMIT');
    } finally {
      db.close();
    }
    try {
      linkSync(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

export interface MemoryStoreOptions {
  /** Open without writing: no file is created, no schema migration runs and every write is refused (READ_ONLY). */
  readonly readOnly?: boolean;
  /** The project this store is expected to belong to. When the store already records one, a mismatch fails closed. */
  readonly projectId?: string;
  /**
   * A lock the caller already holds on this store's project (see identity/project-lock.ts). The store releases it when
   * it is closed, or when opening fails, so the lock lives exactly as long as the open store.
   */
  readonly heldLock?: { release(): void };
}

const SQLITE_HEADER = 'SQLite format 3\0';

/** Tables each schema version must have. A store that claims a version without its tables is incomplete. */
function requiredTables(version: number): string[] {
  const tables = ['sessions', 'observations', 'observations_fts'];
  if (version >= 4) tables.push('quarantine');
  if (version >= 5) tables.push('session_summary_history');
  if (version >= 6) tables.push('review_decisions');
  if (version >= 7) tables.push('store_meta');
  return tables;
}

/**
 * Checks a database file before SQLite opens it (R5, TH-5). SQLite treats an empty file as a new database and only
 * notices truncation on the first read of a missing page, so both would otherwise be opened, and an empty file would
 * be initialised over. Throws STORE_CORRUPT and never writes.
 */
export function inspectDatabaseFile(path: string): void {
  const size = statSync(path).size;
  if (size === 0) {
    throw new MemoryError('STORE_CORRUPT', `${path} is an empty file, not an initialised memory database. It was left unchanged; inspect it and remove it to start a new store.`);
  }
  const header = Buffer.alloc(100);
  const fd = openSync(path, 'r');
  let read: number;
  try {
    read = readSync(fd, header, 0, 100, 0);
  } finally {
    closeSync(fd);
  }
  if (read < 100 || header.toString('latin1', 0, 16) !== SQLITE_HEADER) {
    throw new MemoryError('STORE_CORRUPT', `${path} is not a SQLite database. It was left unchanged.`);
  }
  const rawPageSize = header.readUInt16BE(16);
  const pageSize = rawPageSize === 1 ? 65_536 : rawPageSize;
  const pageCount = header.readUInt32BE(28);
  const countIsValid = header.readUInt32BE(24) === header.readUInt32BE(92);
  if (pageSize < 512 || size % pageSize !== 0 || (countIsValid && pageCount * pageSize > size)) {
    throw new MemoryError('STORE_CORRUPT', `${path} is truncated: it is shorter than its own header records. It was left unchanged; restore it from a backup.`);
  }
}

/** Maps SQLite's own damage reports to STORE_CORRUPT, so a damaged file is never mistaken for an empty store. */
function asStoreError(path: string, error: unknown): unknown {
  if (error instanceof MemoryError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/malformed|not a database|corrupt/i.test(message)) {
    return new MemoryError('STORE_CORRUPT', `${path} is damaged (${message}). It was left unchanged.`, { cause: error });
  }
  return error;
}

export class MemoryStore implements MemoryRepository {
  private readonly db: DatabaseSync;
  private readonly heldLock: { release(): void } | undefined;
  readonly readOnly: boolean;
  /** The project id persisted in this store, or null when it is a legacy multi-project store. */
  private boundProjectId: string | null = null;

  constructor(databasePath = '.agent-memory/memory.db', options: MemoryStoreOptions = {}) {
    this.heldLock = options.heldLock;
    try {
      this.readOnly = options.readOnly === true;
      const inMemory = databasePath === ':memory:';
      if (!inMemory && this.readOnly) {
        if (!existsSync(databasePath)) throw new MemoryError('STORE_NOT_FOUND', `${databasePath} does not exist. A read-only open never creates a database.`);
        inspectDatabaseFile(databasePath);
      } else if (!inMemory) {
        prepareDirectory(dirname(databasePath));
        if (existsSync(databasePath)) {
          inspectDatabaseFile(databasePath);
          // Tighten an existing file created with wider permissions. Mode only; the bytes are untouched.
          ensureOwnerOnlyFile(databasePath);
        } else {
          createDatabaseFile(databasePath);
        }
      }
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(databasePath, this.readOnly ? { readOnly: true } : {});
        this.db = db;
        this.db.exec('PRAGMA busy_timeout = 5000;');
        const version = this.checkSchema(databasePath);
        if (this.readOnly) {
          this.bindProjectId(databasePath, options.projectId);
          return;
        }
        this.db.exec('PRAGMA foreign_keys = ON;');
        if (version < SCHEMA_VERSION) this.migrate(databasePath);
        this.bindProjectId(databasePath, options.projectId);
        if (!inMemory) this.db.exec('PRAGMA journal_mode = WAL;');
      } catch (error) {
        try { db?.close(); } catch { /* already closed */ }
        throw asStoreError(databasePath, error);
      }
    } catch (error) {
      this.heldLock?.release();
      throw error;
    }
  }

  private userVersion(): number {
    return (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  }

  /**
   * Classifies the opened file without writing to it. Returns the schema version to migrate from.
   * Refuses: a newer schema, a SQLite file of another application, an uninitialised file, and a store missing a
   * table its version requires. A read-only open of an older schema is refused with MIGRATION_REQUIRED (R5, TH-6).
   */
  private checkSchema(path: string): number {
    const version = this.userVersion();
    if (version > SCHEMA_VERSION) {
      throw new Error(`Database schema version ${version} is newer than this build supports (${SCHEMA_VERSION}). Upgrade agent-memory-kit before opening it.`);
    }
    const tables = new Set((this.db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all() as Array<{ name: string }>)
      .map((row) => row.name));
    if (path === ':memory:' && tables.size === 0) return 0;
    if (version === 0) {
      // A build before schema versioning left the v1 tables with user_version 0; anything else is not ours.
      if (tables.size === 0) {
        throw new MemoryError('STORE_CORRUPT', `${path} is a SQLite file with no memory schema. It was left unchanged; inspect it and remove it to start a new store.`);
      }
      if (!tables.has('sessions') || !tables.has('observations')) {
        throw new MemoryError('STORE_CORRUPT', `${path} is not an agent-memory-kit database. It was left unchanged.`);
      }
    } else {
      const missing = requiredTables(version).filter((name) => !tables.has(name));
      if (missing.length > 0) {
        throw new MemoryError('STORE_CORRUPT', `${path} is incomplete: schema version ${version} requires ${missing.join(', ')}. It was left unchanged.`);
      }
    }
    if (this.readOnly && version < SCHEMA_VERSION) {
      throw new MemoryError('MIGRATION_REQUIRED', `${path} has schema version ${version}; this build reads ${SCHEMA_VERSION}. A read-only open never migrates. Open it once without read-only mode to upgrade it.`);
    }
    return version;
  }

  /**
   * Applies every pending migration in one transaction and records the version in PRAGMA user_version. Either the
   * whole upgrade commits, or the previous schema and rows stay exactly as they were. The version is read again
   * inside the lock, so two processes opening an old database cannot run a step twice.
   */
  private migrate(path: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    const from = this.userVersion();
    try {
      for (const migration of MIGRATIONS) {
        if (migration.version <= from) continue;
        migration.up(this.db);
        this.db.exec(`PRAGMA user_version = ${migration.version}`);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      const reason = error instanceof Error ? error.message : String(error);
      throw new MemoryError('MIGRATION_FAILED', `upgrading ${path} from schema ${from} to ${SCHEMA_VERSION} failed (${reason}). Nothing was changed; the database is still at schema ${from}.`, { cause: error });
    }
  }

  /** Every write goes through this check, so a read-only store refuses with a named error before SQLite is asked. */
  private assertWritable(operation: string): void {
    if (this.readOnly) throw new MemoryError('READ_ONLY', `${operation} refused: this store was opened read-only.`);
  }


  /** The project id persisted in this store, if any. */
  get persistedProjectId(): string | null {
    return this.boundProjectId;
  }

  private bindProjectId(path: string, requested: string | undefined): void {
    let persisted: string | null = null;
    try {
      const row = this.db.prepare("SELECT value FROM store_meta WHERE key = 'project_id'").get() as { value: string } | undefined;
      persisted = row?.value ?? null;
    } catch {
      persisted = null;
    }
    if (persisted !== null) {
      if (requested !== undefined && requested !== persisted) {
        throw new MemoryError('PROJECT_ID_MISMATCH', `${path} is bound to project ${persisted}, not ${requested}. Nothing was read.`);
      }
      this.boundProjectId = persisted;
      return;
    }
    const toPersist: string | null = requested ?? null;
    if (toPersist === null) {
      this.boundProjectId = null;
      return;
    }
    if (requested !== undefined && requested !== toPersist) {
      throw new MemoryError('PROJECT_ID_MISMATCH', `${path} is bound to project ${toPersist}, not ${requested}. Nothing was read.`);
    }
    if (!this.readOnly) {
      this.db.prepare("INSERT INTO store_meta (key, value) VALUES ('project_id', ?) ON CONFLICT(key) DO NOTHING").run(toPersist);
    }
    this.boundProjectId = toPersist;
  }

  /** Refuses a caller that names a project other than the one this store is bound to. */
  private assertProjectScope(projectId: string): void {
    if (this.boundProjectId !== null && projectId !== this.boundProjectId) {
      throw new MemoryError('PROJECT_ID_MISMATCH', `Project ${projectId} does not match this store's persisted project ${this.boundProjectId}.`);
    }
  }

  close(): void {
    try {
      this.db.close();
    } finally {
      this.heldLock?.release();
    }
  }

  startSession(input: SessionInput, now = new Date().toISOString()): Session {
    this.assertWritable('startSession');
    this.assertProjectScope(input.projectId);
    // Archive and upsert in one transaction: a reopen either keeps the previous summary in history or changes nothing.
    // The archive is scoped to the owning project, so a refused reopen from another project archives nothing.
    this.db.exec('BEGIN');
    try {
      this.db.prepare(`INSERT INTO session_summary_history(session_id, project_id, prompt, summary_json, ended_at, archived_at)
        SELECT id, project_id, prompt, summary_json, ended_at, ? FROM sessions
        WHERE id = ? AND project_id = ? AND summary_json IS NOT NULL`)
        .run(now, input.sessionId, input.projectId);
      this.db.prepare(`INSERT INTO sessions(id, project_id, cwd, agent, started_at, prompt)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET ended_at = NULL, summary_json = NULL, prompt = excluded.prompt
        WHERE sessions.project_id = excluded.project_id`)
        .run(input.sessionId, input.projectId, input.cwd ?? null, input.agent ?? null, now, input.prompt);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(input.sessionId) as unknown as SessionRow;
    if (row.project_id !== input.projectId) throw new Error('Session ID is already owned by another project');
    return mapSession(row);
  }

  /** Completed runs that reopens replaced, oldest first. A malformed row throws; it is never read as a default. */
  getSummaryHistory(sessionId: string, projectId: string): SummaryHistoryEntry[] {
    this.assertProjectScope(projectId);
    const rows = this.db.prepare(`SELECT id, prompt, summary_json, ended_at, archived_at FROM session_summary_history
      WHERE session_id = ? AND project_id = ? ORDER BY id`)
      .all(sessionId, projectId) as unknown as Array<{
        id: number; prompt: string | null; summary_json: string; ended_at: string | null; archived_at: string;
      }>;
    return rows.map((row) => {
      if (!isValidStoredJson(row.summary_json, isSessionSummary)) {
        throw new Error(`session_summary_history row ${row.id} is malformed`);
      }
      return {
        prompt: row.prompt ?? '',
        summary: JSON.parse(row.summary_json) as SessionSummary,
        endedAt: row.ended_at,
        archivedAt: row.archived_at,
      };
    });
  }

  getSession(sessionId: string): Session | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as SessionRow | undefined;
    return row ? mapSession(row) : null;
  }

  saveSummary(sessionId: string, summary: SessionSummary, endedAt = new Date().toISOString()): void {
    this.assertWritable('saveSummary');
    const result = this.db.prepare('UPDATE sessions SET summary_json = ?, ended_at = ? WHERE id = ?')
      .run(JSON.stringify(summary), endedAt, sessionId);
    if (Number(result.changes) === 0) throw new Error(`Session not found: ${sessionId}`);
  }

  addObservation(input: NewObservation): Observation {
    this.assertWritable('addObservation');
    this.assertProjectScope(input.projectId);
    // Persistence boundary (TH-3): an observation is filed only under the project that owns its session.
    const owner = this.db.prepare('SELECT project_id FROM sessions WHERE id = ?').get(input.sessionId) as { project_id: string } | undefined;
    if (!owner) throw new Error('Observation refused: its session does not exist');
    if (owner.project_id !== input.projectId) throw new Error('Observation refused: its session belongs to another project');
    const result = this.db.prepare(`INSERT INTO observations(
      session_id, project_id, created_at, tool_name, type, title, narrative,
      facts, files, raw_tokens, tokens, embedding_json, embedding_model, embedding_dim
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        input.sessionId, input.projectId, input.createdAt, input.toolName, input.draft.type,
        input.draft.title, input.draft.narrative, JSON.stringify(input.draft.facts),
        JSON.stringify(input.draft.files), input.rawTokens, input.tokens,
        input.embedding ? JSON.stringify(input.embedding) : null,
        // A vector without a model tag is stored but never matched, so it cannot be compared by mistake.
        input.embedding && input.embeddingModel ? input.embeddingModel : null,
        input.embedding ? input.embedding.length : null,
      );
    const row = this.db.prepare('SELECT * FROM observations WHERE id = ?').get(Number(result.lastInsertRowid)) as unknown as ObservationRow;
    return mapObservation(row);
  }

  /** Counts of records moved to the quarantine table, by source table and reason. Empty when nothing was quarantined. */
  quarantineSummary(): Array<{ sourceTable: string; reason: string; count: number }> {
    const rows = this.db.prepare(`SELECT source_table, reason, COUNT(*) AS count FROM quarantine
      GROUP BY source_table, reason ORDER BY source_table, reason`).all() as Array<{ source_table: string; reason: string; count: number }>;
    return rows.map((row) => ({ sourceTable: row.source_table, reason: row.reason, count: Number(row.count) }));
  }

  recordReviewDecision(
    observationId: number,
    projectId: string,
    decision: ReviewDecisionStatus,
    reviewer: string,
    now?: string,
  ): void {
    this.assertWritable('recordReviewDecision');
    this.assertProjectScope(projectId);
    const createdAt = now ?? new Date().toISOString();
    this.db.prepare(`INSERT INTO review_decisions (observation_id, project_id, decision, reviewer, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(observation_id, project_id) DO UPDATE SET decision = excluded.decision, reviewer = excluded.reviewer, created_at = excluded.created_at`)
      .run(observationId, projectId, decision, reviewer, createdAt);
  }

  getReviewDecision(observationId: number, projectId: string): ReviewDecision | null {
    this.assertProjectScope(projectId);
    const row = this.db.prepare('SELECT decision, reviewer, created_at FROM review_decisions WHERE observation_id = ? AND project_id = ?')
      .get(observationId, projectId) as { decision: string; reviewer: string; created_at: string } | undefined;
    if (!row) return null;
    return { decision: row.decision as ReviewDecisionStatus, reviewer: row.reviewer, createdAt: row.created_at };
  }

  keywordSearch(projectId: string, matchQuery: string, limit: number): KeywordCandidate[] {
    this.assertProjectScope(projectId);
    if (!matchQuery.trim()) return [];
    const rows = this.db.prepare(`SELECT o.id, o.title, o.type, o.created_at,
        bm25(observations_fts, 8.0, 3.0, 1.5, 1.0) AS rank
      FROM observations_fts
      JOIN observations o ON o.id = observations_fts.rowid
      WHERE observations_fts MATCH ? AND o.project_id = ?
      ORDER BY rank ASC LIMIT ?`).all(matchQuery, projectId, limit) as Array<{
        id: number; title: string; type: string; created_at: string; rank: number;
      }>;
    return rows.map((row) => ({
      id: row.id, title: row.title, type: row.type as Observation['type'], createdAt: row.created_at,
      score: 1 / (1 + Math.abs(row.rank)),
    }));
  }

  vectorRows(projectId: string, embeddingModel: string, dimension: number): Array<{ id: number; embedding: number[] }> {
    this.assertProjectScope(projectId);
    const rows = this.db.prepare(`SELECT id, embedding_json FROM observations
      WHERE project_id = ? AND embedding_json IS NOT NULL AND embedding_model = ? AND embedding_dim = ?`)
      .all(projectId, embeddingModel, dimension) as Array<{ id: number; embedding_json: string }>;
    return rows.map((row) => ({
      id: row.id,
      embedding: parseStored(row.embedding_json, isNumberArray, 'observations', row.id, 'embedding_json'),
    }));
  }

  getObservations(ids: number[], projectId: string): Observation[] {
    this.assertProjectScope(projectId);
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT * FROM observations WHERE project_id = ? AND id IN (${placeholders})`).all(projectId, ...ids) as unknown as ObservationRow[];
    const byId = new Map(rows.map((row) => [row.id, mapObservation(row)]));
    return ids.flatMap((id) => {
      const observation = byId.get(id);
      return observation ? [observation] : [];
    });
  }

  recentObservations(projectId: string, limit = 50): Observation[] {
    this.assertProjectScope(projectId);
    const rows = this.db.prepare('SELECT * FROM observations WHERE project_id = ? ORDER BY id DESC LIMIT ?')
      .all(projectId, Math.max(1, Math.floor(limit))) as unknown as ObservationRow[];
    return rows.map(mapObservation);
  }

  sessionObservations(projectId: string, sessionId: string, limit = 200): Observation[] {
    this.assertProjectScope(projectId);
    // Uses observations_session_idx (session_id, id). The inner query keeps the newest rows; the outer query returns them oldest first.
    const rows = this.db.prepare(`SELECT * FROM (
        SELECT * FROM observations WHERE project_id = ? AND session_id = ? ORDER BY id DESC LIMIT ?
      ) ORDER BY id ASC`)
      .all(projectId, sessionId, Math.max(1, Math.floor(limit))) as unknown as ObservationRow[];
    return rows.map(mapObservation);
  }

  deleteSession(sessionId: string, projectId: string): boolean {
    this.assertWritable('deleteSession');
    this.assertProjectScope(projectId);
    // Observations go with the session through the foreign-key cascade. The delete trigger removes their FTS rows.
    // The project_id predicate stops a caller from deleting another project's session by its ID.
    const result = this.db.prepare('DELETE FROM sessions WHERE id = ? AND project_id = ?').run(sessionId, projectId);
    return Number(result.changes) > 0;
  }

  lastSummary(projectId: string): Session | null {
    this.assertProjectScope(projectId);
    const row = this.db.prepare(`SELECT * FROM sessions
      WHERE project_id = ? AND summary_json IS NOT NULL
      ORDER BY ended_at DESC LIMIT 1`).get(projectId) as SessionRow | undefined;
    return row ? mapSession(row) : null;
  }

  tokenTotals(projectId: string): { rawTokens: number; compressedTokens: number } {
    this.assertProjectScope(projectId);
    const row = this.db.prepare(`SELECT COALESCE(SUM(raw_tokens), 0) AS raw, COALESCE(SUM(tokens), 0) AS compressed
      FROM observations WHERE project_id = ?`).get(projectId) as { raw: number; compressed: number };
    return { rawTokens: row.raw, compressedTokens: row.compressed };
  }
}
