-- Schema change added by the v5 build (AMK-008): session_summary_history archive table and index.
-- Applied on top of step-v4.sql when building a version-5 database in migration tests.

CREATE TABLE IF NOT EXISTS session_summary_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  prompt TEXT,
  summary_json TEXT NOT NULL,
  ended_at TEXT,
  archived_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS session_summary_history_by_session ON session_summary_history(project_id, session_id, id);
