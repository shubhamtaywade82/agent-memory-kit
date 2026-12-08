import { DatabaseSync } from 'node:sqlite';
import type { KeywordCandidate, Observation, Session, SessionInput, SessionSummary } from '../core/types.js';
import { redactSensitiveText } from '../core/redaction.js';
import type { MemoryRepository, NewObservation } from './memory-repository.js';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ensureOwnerOnlyDirectory, ensureOwnerOnlyFile } from './file-modes.js';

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
export const SCHEMA_VERSION = 3;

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

  const sessions = db.prepare('SELECT id, prompt, summary_json FROM sessions').all() as Array<
    { id: string; prompt: string; summary_json: string | null }
  >;
  const updateSession = db.prepare('UPDATE sessions SET prompt = ?, summary_json = ? WHERE id = ?');
  for (const row of sessions) {
    const prompt = redactSensitiveText(row.prompt);
    const summaryJson = row.summary_json === null ? null : redactJsonText(row.summary_json);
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
    const facts = redactJsonText(row.facts) ?? '[]';
    const files = redactJsonText(row.files) ?? '[]';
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

const MIGRATIONS: Array<{ version: number; up: (db: DatabaseSync) => void }> = [
  { version: 1, up: (db) => db.exec(SCHEMA_V1) },
  { version: 2, up: migrateToV2 },
  { version: 3, up: migrateToV3 },
];

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function mapSession(row: SessionRow): Session {
  return {
    id: row.id,
    projectId: row.project_id,
    cwd: row.cwd,
    agent: row.agent,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    prompt: row.prompt,
    summary: parseJson<SessionSummary | null>(row.summary_json, null),
  };
}

function mapObservation(row: ObservationRow): Observation {
  const embedding = parseJson<number[] | null>(row.embedding_json, null);
  return {
    id: row.id,
    sessionId: row.session_id,
    projectId: row.project_id,
    createdAt: row.created_at,
    toolName: row.tool_name,
    type: row.type as Observation['type'],
    title: row.title,
    narrative: row.narrative,
    facts: parseJson<string[]>(row.facts, []),
    files: parseJson<string[]>(row.files, []),
    rawTokens: row.raw_tokens,
    tokens: row.tokens,
    ...(embedding ? { embedding } : {}),
  };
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
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    if (databasePath !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL;');
    this.migrate();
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

  startSession(input: SessionInput, now = new Date().toISOString()): Session {
    this.db.prepare(`INSERT INTO sessions(id, project_id, cwd, agent, started_at, prompt)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET ended_at = NULL, summary_json = NULL, prompt = excluded.prompt
      WHERE sessions.project_id = excluded.project_id`)
      .run(input.sessionId, input.projectId, input.cwd ?? null, input.agent ?? null, now, input.prompt);
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(input.sessionId) as unknown as SessionRow;
    if (row.project_id !== input.projectId) throw new Error('Session ID is already owned by another project');
    return mapSession(row);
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
    return rows.map((row) => ({ id: row.id, embedding: parseJson<number[]>(row.embedding_json, []) }));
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

  deleteSession(sessionId: string, projectId: string): boolean {
    // Observations go with the session through the foreign-key cascade. The delete trigger removes their FTS rows.
    // The project_id predicate stops a caller from deleting another project's session by its ID.
    const result = this.db.prepare('DELETE FROM sessions WHERE id = ? AND project_id = ?').run(sessionId, projectId);
    return Number(result.changes) > 0;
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
