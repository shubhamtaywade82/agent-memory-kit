import { DatabaseSync } from 'node:sqlite';
import type { KeywordCandidate, Observation, Session, SessionInput, SessionSummary } from '../core/types.js';
import { redactSensitiveText } from '../core/redaction.js';
import {
  EMBEDDING_ERROR_MAX, type EmbeddingRecords, type MemoryRepository, type NewObservation,
} from './memory-repository.js';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ensureOwnerOnlyDirectory, ensureOwnerOnlyFile } from './file-modes.js';
import {
  isNumberArray, isObservationType, isSessionSummary, isStringArray, isValidStoredJson, parseStored, StoredRecordError,
} from './stored-values.js';
import {
  EXPORT_FORMAT, EXPORT_FORMAT_VERSION, type ExportDocument, type ExportObservation, parseExportDocument,
} from './export-format.js';

interface SessionRow {
  id: string; project_id: string; cwd: string | null; agent: string | null;
  started_at: string; ended_at: string | null; prompt: string; summary_json: string | null;
}
interface ObservationRow {
  id: number; session_id: string; project_id: string; created_at: string; tool_name: string;
  type: string; title: string; narrative: string; facts: string; files: string;
  raw_tokens: number; tokens: number; embedding_json: string | null;
  embedding_model: string | null; embedding_dim: number | null;
  embedding_error: string | null; embedding_error_model: string | null; embedding_error_at: string | null;
}

/** The schema version this build reads and writes. It is stored in PRAGMA user_version. */
export const SCHEMA_VERSION = 6;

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

/**
 * AMK-010: a failed embedding attempt is kept on the observation it belonged to. Before this, the failure was swallowed,
 * so semantic retrieval could be silently absent. The columns are empty for every row written before this migration,
 * which is correct: those rows were never attempted with a provider that reported back.
 */
function migrateToV6(db: DatabaseSync): void {
  db.exec('ALTER TABLE observations ADD COLUMN embedding_error TEXT');
  db.exec('ALTER TABLE observations ADD COLUMN embedding_error_model TEXT');
  db.exec('ALTER TABLE observations ADD COLUMN embedding_error_at TEXT');
}

const MIGRATIONS: Array<{ version: number; up: (db: DatabaseSync) => void }> = [
  { version: 1, up: (db) => db.exec(SCHEMA_V1) },
  { version: 2, up: migrateToV2 },
  { version: 3, up: migrateToV3 },
  { version: 4, up: migrateToV4 },
  { version: 5, up: migrateToV5 },
  { version: 6, up: migrateToV6 },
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

/** The rows one project owns across the tables a project move rewrites. */
export interface ProjectRowCount {
  readonly projectId: string;
  readonly sessions: number;
  readonly observations: number;
}

/** One project moved to another. Every row of `from` is rewritten to `to`. */
export interface ProjectMoveSpec {
  readonly from: string;
  readonly to: string;
}

/** Rows rewritten by `rekeyProjects`. */
export interface RekeyTotals {
  readonly sessions: number;
  readonly observations: number;
  readonly summaryHistory: number;
}

/** A session that retention would delete, with the number of observations deleting it would remove. */
export interface RetentionCandidate {
  readonly id: string;
  readonly endedAt: string;
  readonly observations: number;
}

/** Rows written by `importProject`. */
export interface ImportTotals {
  readonly sessions: number;
  readonly observations: number;
  readonly summaryHistory: number;
}

export class MemoryStore implements MemoryRepository {
  private readonly db: DatabaseSync;

  constructor(databasePath = '.agent-memory/memory.db') {
    if (databasePath !== ':memory:') {
      const directory = dirname(databasePath);
      // Only a directory named .agent-memory is owned by the kit. Its mode is set here; any other directory keeps its mode.
      const ownedDirectory = basename(directory) === '.agent-memory';
      if (ownedDirectory) ensureOwnerOnlyDirectory(directory);
      else mkdirSync(directory, { recursive: true });
      if (ownedDirectory) {
        const ignoreFile = join(directory, '.gitignore');
        if (!existsSync(ignoreFile)) writeFileSync(ignoreFile, '*\n!.gitignore\n', 'utf8');
      }
      // Create the file with owner-only mode before SQLite opens it, so there is no window where it is world-readable.
      ensureOwnerOnlyFile(databasePath);
    }
    this.db = new DatabaseSync(databasePath);
    try {
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
      if (databasePath !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL;');
      this.migrate();
    } catch (error) {
      // A refused or unreadable database must not keep its handle open. Windows will not delete a file that is still open.
      this.db.close();
      throw error;
    }
  }

  /**
   * Applies each pending migration in its own transaction and records the version in PRAGMA user_version.
   * The version is read again inside the lock, so two processes opening an old database cannot run a step twice.
   */
  private migrate(): void {
    const readVersion = (): number => (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    const initial = readVersion();
    if (initial > SCHEMA_VERSION) {
      throw new Error(`Database schema version ${initial} is newer than this build supports (${SCHEMA_VERSION}). Upgrade agent-memory-kit before opening it.`);
    }
    for (const migration of MIGRATIONS) {
      if (migration.version <= initial) continue;
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (readVersion() < migration.version) {
          migration.up(this.db);
          this.db.exec(`PRAGMA user_version = ${migration.version}`);
        }
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
  }

  close(): void { this.db.close(); }

  /** Every project that owns a session, an observation or an archived summary, with its session and observation counts. */
  projectRowCounts(): ProjectRowCount[] {
    const rows = this.db.prepare(`SELECT p.project_id AS projectId,
        (SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.project_id) AS sessions,
        (SELECT COUNT(*) FROM observations o WHERE o.project_id = p.project_id) AS observations
      FROM (SELECT project_id FROM sessions UNION SELECT project_id FROM observations
            UNION SELECT project_id FROM session_summary_history) AS p
      ORDER BY p.project_id`).all() as unknown as Array<{ projectId: string; sessions: number | bigint; observations: number | bigint }>;
    // Plain objects: node:sqlite rows have no prototype, which callers comparing or serialising them do not expect.
    return rows.map((row) => ({ projectId: row.projectId, sessions: Number(row.sessions), observations: Number(row.observations) }));
  }

  /** Writes a consistent copy of the database to `path`. `VACUUM INTO` accepts an existing file only when it is empty. */
  backupTo(path: string): void {
    this.db.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
  }

  /**
   * Rewrites every session, observation and archived summary of each `from` project to its `to` project, in one
   * transaction. A session ID is the primary key, so a session belongs to one project and cannot collide when it moves.
   * Foreign keys are off for the rewrite, because observations reference sessions by (id, project_id). A foreign-key
   * check runs before commit, so a rewrite that would leave an orphan is rolled back and nothing changes.
   * The quarantine table keeps its project IDs: it is the record of what was refused, and where from.
   */
  rekeyProjects(moves: readonly ProjectMoveSpec[]): RekeyTotals {
    const totals = { sessions: 0, observations: 0, summaryHistory: 0 };
    if (moves.length === 0) return totals;
    // PRAGMA foreign_keys does nothing inside a transaction, so it is switched off before BEGIN and restored after.
    this.db.exec('PRAGMA foreign_keys = OFF');
    try {
      const moveSessions = this.db.prepare('UPDATE sessions SET project_id = ? WHERE project_id = ?');
      const moveObservations = this.db.prepare('UPDATE observations SET project_id = ? WHERE project_id = ?');
      const moveHistory = this.db.prepare('UPDATE session_summary_history SET project_id = ? WHERE project_id = ?');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for (const move of moves) {
          totals.sessions += Number(moveSessions.run(move.to, move.from).changes);
          totals.observations += Number(moveObservations.run(move.to, move.from).changes);
          totals.summaryHistory += Number(moveHistory.run(move.to, move.from).changes);
        }
        const violations = this.db.prepare('PRAGMA foreign_key_check').all();
        if (violations.length > 0) {
          throw new Error(`Foreign-key check reports ${violations.length} violation(s) after the rewrite. Nothing was changed.`);
        }
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON');
    }
    return totals;
  }

  startSession(input: SessionInput, now = new Date().toISOString()): Session {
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
    const result = this.db.prepare('UPDATE sessions SET summary_json = ?, ended_at = ? WHERE id = ?')
      .run(JSON.stringify(summary), endedAt, sessionId);
    if (Number(result.changes) === 0) throw new Error(`Session not found: ${sessionId}`);
  }

  addObservation(input: NewObservation): Observation {
    const failure = input.embeddingFailure;
    if (input.embedding && failure) throw new Error('An observation holds a vector or a failed embedding attempt, not both');
    const result = this.db.prepare(`INSERT INTO observations(
      session_id, project_id, created_at, tool_name, type, title, narrative,
      facts, files, raw_tokens, tokens, embedding_json, embedding_model, embedding_dim,
      embedding_error, embedding_error_model, embedding_error_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        input.sessionId, input.projectId, input.createdAt, input.toolName, input.draft.type,
        input.draft.title, input.draft.narrative, JSON.stringify(input.draft.facts),
        JSON.stringify(input.draft.files), input.rawTokens, input.tokens,
        input.embedding ? JSON.stringify(input.embedding) : null,
        // A vector without a model tag is stored but never matched, so it cannot be compared by mistake.
        input.embedding && input.embeddingModel ? input.embeddingModel : null,
        input.embedding ? input.embedding.length : null,
        // Redacted and bounded here as well as in the service: the store is the boundary every write passes through.
        failure ? redactSensitiveText(failure.message).slice(0, EMBEDDING_ERROR_MAX) : null,
        failure ? failure.model : null,
        failure ? failure.at : null,
      );
    const row = this.db.prepare('SELECT * FROM observations WHERE id = ?').get(Number(result.lastInsertRowid)) as unknown as ObservationRow;
    return mapObservation(row);
  }

  embeddingRecords(projectId: string, model?: string): EmbeddingRecords {
    const totals = this.db.prepare(`SELECT COUNT(*) AS observations,
        COALESCE(SUM(CASE WHEN embedding_json IS NOT NULL THEN 1 ELSE 0 END), 0) AS stored,
        COALESCE(SUM(CASE WHEN embedding_error IS NOT NULL THEN 1 ELSE 0 END), 0) AS failed
      FROM observations WHERE project_id = ?`).get(projectId) as { observations: number | bigint; stored: number | bigint; failed: number | bigint };
    const vectors = this.db.prepare(`SELECT embedding_model AS model, embedding_dim AS dimension, COUNT(*) AS count
      FROM observations WHERE project_id = ? AND embedding_json IS NOT NULL
      GROUP BY embedding_model, embedding_dim ORDER BY embedding_model, embedding_dim`)
      .all(projectId) as Array<{ model: string | null; dimension: number | null; count: number | bigint }>;
    const failures = this.db.prepare(`SELECT embedding_error_model AS model, COUNT(*) AS count
      FROM observations WHERE project_id = ? AND embedding_error IS NOT NULL
      GROUP BY embedding_error_model ORDER BY embedding_error_model`)
      .all(projectId) as Array<{ model: string | null; count: number | bigint }>;
    const last = this.db.prepare(`SELECT id, embedding_error_model AS model, embedding_error AS message, embedding_error_at AS at
      FROM observations WHERE project_id = ? AND embedding_error IS NOT NULL ORDER BY id DESC LIMIT 1`)
      .get(projectId) as { id: number; model: string | null; message: string; at: string } | undefined;
    let latestAttempt: EmbeddingRecords['latestAttempt'] = null;
    if (model !== undefined) {
      const attempt = this.db.prepare(`SELECT id, embedding_json IS NOT NULL AS stored FROM observations
        WHERE project_id = ? AND ((embedding_json IS NOT NULL AND embedding_model = ?) OR (embedding_error IS NOT NULL AND embedding_error_model = ?))
        ORDER BY id DESC LIMIT 1`).get(projectId, model, model) as { id: number; stored: number } | undefined;
      latestAttempt = attempt ? { observationId: Number(attempt.id), stored: Number(attempt.stored) === 1 } : null;
    }
    return {
      observations: Number(totals.observations),
      stored: Number(totals.stored),
      failed: Number(totals.failed),
      vectors: vectors.map((row) => ({ model: row.model, dimension: row.dimension === null ? null : Number(row.dimension), count: Number(row.count) })),
      failures: failures.map((row) => ({ model: row.model, count: Number(row.count) })),
      lastFailure: last ? { observationId: Number(last.id), model: last.model, message: last.message, at: last.at } : null,
      latestAttempt,
    };
  }

  /** Counts of records moved to the quarantine table, by source table and reason. Empty when nothing was quarantined. */
  quarantineSummary(): Array<{ sourceTable: string; reason: string; count: number }> {
    const rows = this.db.prepare(`SELECT source_table, reason, COUNT(*) AS count FROM quarantine
      GROUP BY source_table, reason ORDER BY source_table, reason`).all() as Array<{ source_table: string; reason: string; count: number }>;
    return rows.map((row) => ({ sourceTable: row.source_table, reason: row.reason, count: Number(row.count) }));
  }

  keywordSearch(projectId: string, matchQuery: string, limit: number): KeywordCandidate[] {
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
    const rows = this.db.prepare(`SELECT id, embedding_json FROM observations
      WHERE project_id = ? AND embedding_json IS NOT NULL AND embedding_model = ? AND embedding_dim = ?`)
      .all(projectId, embeddingModel, dimension) as Array<{ id: number; embedding_json: string }>;
    return rows.map((row) => ({
      id: row.id,
      embedding: parseStored(row.embedding_json, isNumberArray, 'observations', row.id, 'embedding_json'),
    }));
  }

  getObservations(ids: number[], projectId: string): Observation[] {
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
    const rows = this.db.prepare('SELECT * FROM observations WHERE project_id = ? ORDER BY id DESC LIMIT ?')
      .all(projectId, Math.max(1, Math.floor(limit))) as unknown as ObservationRow[];
    return rows.map(mapObservation);
  }

  sessionObservations(projectId: string, sessionId: string, limit = 200): Observation[] {
    // Uses observations_session_idx (session_id, id). The inner query keeps the newest rows; the outer query returns them oldest first.
    const rows = this.db.prepare(`SELECT * FROM (
        SELECT * FROM observations WHERE project_id = ? AND session_id = ? ORDER BY id DESC LIMIT ?
      ) ORDER BY id ASC`)
      .all(projectId, sessionId, Math.max(1, Math.floor(limit))) as unknown as ObservationRow[];
    return rows.map(mapObservation);
  }

  /**
   * Deletes a session and everything derived from it in this project, in one transaction: its observations (the cascade
   * removes their search rows), its archived summaries, and quarantined copies of the session or of its observations.
   * Returns false, and changes nothing, when the session does not exist in that project.
   */
  deleteSession(sessionId: string, projectId: string): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const removed = this.removeSession(sessionId, projectId);
      this.db.exec('COMMIT');
      return removed;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private removeSession(sessionId: string, projectId: string): boolean {
    // The project_id predicates stop a caller from deleting another project's rows by an ID.
    if (!this.db.prepare('SELECT 1 AS found FROM sessions WHERE id = ? AND project_id = ?').get(sessionId, projectId)) return false;
    this.db.prepare('DELETE FROM session_summary_history WHERE session_id = ? AND project_id = ?').run(sessionId, projectId);
    // A quarantined observation has no row left, so it is matched by the session_id inside its JSON payload. The CASE keeps
    // a payload that is not JSON from raising an error inside json_extract.
    this.db.prepare(`DELETE FROM quarantine WHERE project_id = ? AND (
        (source_table = 'sessions' AND source_id = ?)
        OR (source_table = 'observations' AND source_id IN (SELECT CAST(id AS TEXT) FROM observations WHERE session_id = ? AND project_id = ?))
        OR (source_table = 'observations' AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.session_id') END = ?)
      )`).run(projectId, sessionId, sessionId, projectId, sessionId);
    // The cascade deletes the observations, and the delete trigger removes their search rows.
    this.db.prepare('DELETE FROM sessions WHERE id = ? AND project_id = ?').run(sessionId, projectId);
    return true;
  }

  /** Deletes one observation and its quarantined copy. Its session and that session's summary are kept. */
  deleteObservation(id: number, projectId: string): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const found = this.db.prepare('SELECT 1 AS found FROM observations WHERE id = ? AND project_id = ?').get(id, projectId) !== undefined;
      if (found) {
        this.db.prepare(`DELETE FROM quarantine WHERE project_id = ? AND source_table = 'observations' AND source_id = ?`)
          .run(projectId, String(id));
        // The delete trigger removes the observation's search rows.
        this.db.prepare('DELETE FROM observations WHERE id = ? AND project_id = ?').run(id, projectId);
      }
      this.db.exec('COMMIT');
      return found;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Sessions in one project that ended before `endedBefore`, compared as ISO 8601 text and exclusive of the cutoff. An
   * active session has no end time and is never a candidate. Oldest first, so the same database and cutoff always give
   * the same list.
   */
  retentionCandidates(projectId: string, endedBefore: string): RetentionCandidate[] {
    const rows = this.db.prepare(`SELECT s.id AS id, s.ended_at AS endedAt,
        (SELECT COUNT(*) FROM observations o WHERE o.session_id = s.id AND o.project_id = s.project_id) AS observations
      FROM sessions s
      WHERE s.project_id = ? AND s.ended_at IS NOT NULL AND s.ended_at < ?
      ORDER BY s.ended_at, s.id`).all(projectId, endedBefore) as unknown as Array<{ id: string; endedAt: string; observations: number | bigint }>;
    return rows.map((row) => ({ id: row.id, endedAt: row.endedAt, observations: Number(row.observations) }));
  }

  /** Deletes every retention candidate, with everything derived from it, in one transaction. Returns what it deleted. */
  applyRetention(projectId: string, endedBefore: string): RetentionCandidate[] {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const candidates = this.retentionCandidates(projectId, endedBefore);
      for (const candidate of candidates) this.removeSession(candidate.id, projectId);
      this.db.exec('COMMIT');
      return candidates;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** The live rows of one project as an export document (AMK-009). Quarantined rows are not included. */
  exportProject(projectId: string, exportedAt = new Date().toISOString()): ExportDocument {
    const sessions = (this.db.prepare('SELECT * FROM sessions WHERE project_id = ? ORDER BY started_at, id').all(projectId) as unknown as SessionRow[])
      .map((row) => ({
        id: row.id,
        cwd: row.cwd,
        agent: row.agent,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        prompt: row.prompt,
        summary: row.summary_json === null ? null : parseStored(row.summary_json, isSessionSummary, 'sessions', row.id, 'summary_json'),
      }));
    const summaryHistory = (this.db.prepare('SELECT * FROM session_summary_history WHERE project_id = ? ORDER BY id').all(projectId) as unknown as Array<{
      id: number; session_id: string; prompt: string | null; summary_json: string; ended_at: string | null; archived_at: string;
    }>).map((row) => ({
      sessionId: row.session_id,
      prompt: row.prompt,
      summary: parseStored(row.summary_json, isSessionSummary, 'session_summary_history', row.id, 'summary_json'),
      endedAt: row.ended_at,
      archivedAt: row.archived_at,
    }));
    const observations = (this.db.prepare('SELECT * FROM observations WHERE project_id = ? ORDER BY id').all(projectId) as unknown as ObservationRow[])
      .map((row): ExportObservation => {
        const observation = mapObservation(row);
        const base = {
          id: observation.id,
          sessionId: observation.sessionId,
          createdAt: observation.createdAt,
          toolName: observation.toolName,
          type: observation.type,
          title: observation.title,
          narrative: observation.narrative,
          facts: observation.facts,
          files: observation.files,
          rawTokens: observation.rawTokens,
          tokens: observation.tokens,
        };
        if (!observation.embedding) return base;
        return { ...base, embedding: observation.embedding, embeddingModel: row.embedding_model, embeddingDimension: row.embedding_dim };
      });
    return {
      format: EXPORT_FORMAT,
      formatVersion: EXPORT_FORMAT_VERSION,
      schemaVersion: SCHEMA_VERSION,
      exportedAt,
      projectId,
      sessions,
      summaryHistory,
      observations,
    };
  }

  /**
   * Restores an export document in one transaction (AMK-009). Every row keeps its ID, so references made from outside still
   * resolve. `targetProjectId` moves the rows to another project. Text is redacted as it is written, as on every other
   * write path. The import is refused, and writes nothing, when a session or an observation ID already exists here.
   */
  importProject(value: unknown, targetProjectId?: string): ImportTotals {
    const document = parseExportDocument(value);
    if (document.schemaVersion > SCHEMA_VERSION) {
      throw new Error(`Export schema version ${document.schemaVersion} is newer than this build (${SCHEMA_VERSION}). Upgrade agent-memory-kit before importing it.`);
    }
    const projectId = targetProjectId ?? document.projectId;
    const redact = (text: string): string => redactSensitiveText(text);
    const redactSummary = (summary: SessionSummary): SessionSummary => ({
      request: redact(summary.request),
      investigated: summary.investigated.map(redact),
      learned: summary.learned.map(redact),
      completed: summary.completed.map(redact),
      nextSteps: summary.nextSteps.map(redact),
    });
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const sessionExists = this.db.prepare('SELECT 1 AS found FROM sessions WHERE id = ?');
      for (const session of document.sessions) {
        if (sessionExists.get(session.id) !== undefined) throw new Error(`Session ${session.id} already exists in this database. Nothing was imported.`);
      }
      const observationExists = this.db.prepare('SELECT 1 AS found FROM observations WHERE id = ?');
      for (const observation of document.observations) {
        if (observationExists.get(observation.id) !== undefined) {
          throw new Error(`Observation ${observation.id} already exists in this database. Nothing was imported.`);
        }
      }

      const insertSession = this.db.prepare(`INSERT INTO sessions(id, project_id, cwd, agent, started_at, ended_at, prompt, summary_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const session of document.sessions) {
        insertSession.run(session.id, projectId, session.cwd, session.agent, session.startedAt, session.endedAt, redact(session.prompt),
          session.summary === null ? null : JSON.stringify(redactSummary(session.summary)));
      }
      const insertObservation = this.db.prepare(`INSERT INTO observations(id, session_id, project_id, created_at, tool_name, type, title,
          narrative, facts, files, raw_tokens, tokens, embedding_json, embedding_model, embedding_dim)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const observation of document.observations) {
        insertObservation.run(
          observation.id, observation.sessionId, projectId, observation.createdAt, redact(observation.toolName), observation.type,
          redact(observation.title), redact(observation.narrative),
          JSON.stringify(observation.facts.map(redact)), JSON.stringify(observation.files.map(redact)),
          observation.rawTokens, observation.tokens,
          observation.embedding === undefined ? null : JSON.stringify(observation.embedding),
          observation.embeddingModel ?? null, observation.embeddingDimension ?? null,
        );
      }
      const insertHistory = this.db.prepare(`INSERT INTO session_summary_history(session_id, project_id, prompt, summary_json, ended_at, archived_at)
        VALUES (?, ?, ?, ?, ?, ?)`);
      for (const entry of document.summaryHistory) {
        insertHistory.run(entry.sessionId, projectId, entry.prompt === null ? null : redact(entry.prompt),
          JSON.stringify(redactSummary(entry.summary)), entry.endedAt, entry.archivedAt);
      }
      this.db.exec('COMMIT');
      return {
        sessions: document.sessions.length,
        observations: document.observations.length,
        summaryHistory: document.summaryHistory.length,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  lastSummary(projectId: string): Session | null {
    const row = this.db.prepare(`SELECT * FROM sessions
      WHERE project_id = ? AND summary_json IS NOT NULL
      ORDER BY ended_at DESC LIMIT 1`).get(projectId) as SessionRow | undefined;
    return row ? mapSession(row) : null;
  }

  tokenTotals(projectId: string): { rawTokens: number; compressedTokens: number } {
    const row = this.db.prepare(`SELECT COALESCE(SUM(raw_tokens), 0) AS raw, COALESCE(SUM(tokens), 0) AS compressed
      FROM observations WHERE project_id = ?`).get(projectId) as { raw: number; compressed: number };
    return { rawTokens: row.raw, compressedTokens: row.compressed };
  }
}
