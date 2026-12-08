-- Schema as written by the v1 build (SCHEMA_V1 in src/storage/sqlite-store.ts), plus seed rows.
-- Used with PRAGMA user_version = 0 or 1. The seed rows include deliberately malformed values:
--   s-bad-summary: summary_json is not JSON
--   observation 2: facts is not JSON
--   observation 3: facts is JSON but not an array
--   observation 4: embedding_json is not JSON
--   observation 5: type is not an observation type
-- Healthy rows that must survive every migration: session s-ok; observations 1, 4 (title only), 6.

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

INSERT INTO sessions(id, project_id, cwd, agent, started_at, ended_at, prompt, summary_json) VALUES
  ('s-ok', 'fixture', NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:05:00.000Z', 'healthy prompt',
   '{"request":"r","investigated":["i"],"learned":[],"completed":[],"nextSteps":[]}'),
  ('s-bad-summary', 'fixture', NULL, NULL, '2026-01-02T00:00:00.000Z', '2026-01-02T00:05:00.000Z', 'prompt with a broken summary',
   '{"request":"r", truncated');

INSERT INTO observations(id, session_id, project_id, created_at, tool_name, type, title, narrative, facts, files, raw_tokens, tokens, embedding_json) VALUES
  (1, 's-ok', 'fixture', '2026-01-01T00:01:00.000Z', 'Edit', 'other', 'Healthy observation', 'Healthy narrative.', '["fact a"]', '[]', 10, 5, NULL),
  (2, 's-ok', 'fixture', '2026-01-01T00:02:00.000Z', 'Edit', 'other', 'Broken facts JSON', 'Narrative two.', '["fact b"', '[]', 10, 5, NULL),
  (3, 's-ok', 'fixture', '2026-01-01T00:03:00.000Z', 'Edit', 'other', 'Facts not an array', 'Narrative three.', '{"not":"an array"}', '[]', 10, 5, NULL),
  (4, 's-ok', 'fixture', '2026-01-01T00:04:00.000Z', 'Edit', 'other', 'Broken embedding', 'Narrative four.', '["fact d"]', '[]', 10, 5, '[0.1, 0.2'),
  (5, 's-ok', 'fixture', '2026-01-01T00:05:00.000Z', 'Edit', 'not-a-type', 'Unknown type', 'Narrative five.', '["fact e"]', '[]', 10, 5, NULL),
  (6, 's-ok', 'fixture', '2026-01-01T00:06:00.000Z', 'Edit', 'decision', 'Healthy vector', 'Narrative six.', '["fact f"]', '[]', 10, 5, '[0.5, 0.25]');
