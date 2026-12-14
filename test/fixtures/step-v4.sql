-- Schema change and data made by the v4 build (commit 7109f62, Dec 8): the quarantine table, with the malformed
-- seed rows already moved into it. Applied on top of step-v3.sql when building a version-4 database.
-- Written by hand from that build's migration, not produced by the code under test. Every quarantined_at is the
-- fixed time below, so a test can tell these rows from any the current build would add.

CREATE TABLE IF NOT EXISTS quarantine (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_table TEXT NOT NULL,
  source_id TEXT NOT NULL,
  project_id TEXT,
  reason TEXT NOT NULL,
  payload TEXT NOT NULL,
  quarantined_at TEXT NOT NULL
);

INSERT INTO quarantine(source_table, source_id, project_id, reason, payload, quarantined_at) VALUES
  ('sessions', 's-bad-summary', 'fixture', 'summary_json invalid', '{"request":"r", truncated', '2026-12-08T15:00:00.000Z'),
  ('observations', '2', 'fixture', 'facts or files invalid', '{"id":2,"title":"Broken facts JSON"}', '2026-12-08T15:00:00.000Z'),
  ('observations', '3', 'fixture', 'facts or files invalid', '{"id":3,"title":"Facts not an array"}', '2026-12-08T15:00:00.000Z'),
  ('observations', '4', 'fixture', 'embedding_json invalid', '[0.1, 0.2', '2026-12-08T15:00:00.000Z'),
  ('observations', '5', 'fixture', 'type invalid', '{"id":5,"title":"Unknown type"}', '2026-12-08T15:00:00.000Z');

UPDATE sessions SET summary_json = NULL WHERE id = 's-bad-summary' AND project_id = 'fixture';
DELETE FROM observations WHERE id IN (2, 3, 5);
UPDATE observations SET embedding_json = NULL, embedding_model = NULL, embedding_dim = NULL WHERE id = 4;
