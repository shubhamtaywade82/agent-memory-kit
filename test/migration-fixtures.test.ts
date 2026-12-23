import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { StoredRecordError } from '../src/storage/stored-values.js';
import { scratchProject } from './support/project-fixture.js';
import { nodeArgs } from './support/security-helpers.js';

// AMK-003. Each previous-version database is built from the SQL fixtures, not from the migration code under test.
const FIXTURES = fileURLToPath(new URL('../../test/fixtures/', import.meta.url));
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const CURRENT_VERSION = 7;

// What the migration must quarantine from seed-v1.sql. Every previous version starts from the same seed rows.
const EXPECTED_QUARANTINE = [
  { sourceTable: 'observations', reason: 'embedding_json invalid', count: 1 },
  { sourceTable: 'observations', reason: 'facts or files invalid', count: 2 },
  { sourceTable: 'observations', reason: 'type invalid', count: 1 },
  { sourceTable: 'sessions', reason: 'summary_json invalid', count: 1 },
];

function workspace(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'amk-migrate-'));
  return { path: join(dir, 'memory.db'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function readSql(name: string): string {
  return readFileSync(join(FIXTURES, name), 'utf8');
}

/** Builds a database as a build at `version` left it: the v1 schema and rows, each later schema step, then user_version. */
function buildPreviousVersion(path: string, version: 0 | 1 | 2 | 3 | 4 | 5, extraSql = ''): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(readSql('seed-v1.sql'));
    if (version >= 2) db.exec(readSql('step-v2.sql'));
    if (version >= 3) db.exec(readSql('step-v3.sql'));
    if (version >= 4) db.exec(readSql('step-v4.sql'));
    if (version >= 5) db.exec(readSql('step-v5.sql'));
    if (extraSql) db.exec(extraSql);
    db.exec(`PRAGMA user_version = ${version}`);
  } finally {
    db.close();
  }
}

function userVersion(path: string): number {
  const db = new DatabaseSync(path);
  try {
    return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
}

for (const version of [0, 1, 2, 3, 4, 5] as const) {
  test(`AMK-003: a schema ${version} database migrates to ${CURRENT_VERSION} and keeps every healthy row`, () => {
    const ws = workspace();
    try {
      buildPreviousVersion(ws.path, version);
      const store = new MemoryStore(ws.path);
      try {
        assert.equal(userVersion(ws.path), CURRENT_VERSION);
        assert.deepEqual(store.quarantineSummary(), EXPECTED_QUARANTINE);

        const healthy = store.getSession('s-ok');
        assert.equal(healthy?.prompt, 'healthy prompt');
        assert.equal(healthy?.summary?.request, 'r');

        const broken = store.getSession('s-bad-summary');
        assert.equal(broken?.prompt, 'prompt with a broken summary', 'the session survives without its broken summary');
        assert.equal(broken?.summary, null);

        const kept = store.getObservations([1, 4, 6], 'fixture');
        assert.deepEqual(kept.map((item) => item.title), ['Healthy observation', 'Broken embedding', 'Healthy vector']);
        assert.equal(kept[1]?.embedding, undefined, 'the malformed embedding is cleared and the observation is kept');
        assert.deepEqual(kept[2]?.embedding, [0.5, 0.25]);

        assert.deepEqual(store.getObservations([2, 3, 5], 'fixture'), [], 'quarantined rows are no longer active');
        assert.deepEqual(store.keywordSearch('fixture', '"two"', 10), [], 'the full-text index no longer matches a quarantined row');
        assert.deepEqual(store.keywordSearch('fixture', '"healthy"', 10).map((hit) => hit.id).sort(), [1, 6]);
      } finally {
        store.close();
      }
    } finally {
      ws.cleanup();
    }
  });
}

test('a schema 4 database gets only migration 5: its quarantine is kept as it was, and nothing is quarantined twice', () => {
  const ws = workspace();
  try {
    buildPreviousVersion(ws.path, 4);
    new MemoryStore(ws.path).close();
    const db = new DatabaseSync(ws.path, { readOnly: true });
    try {
      assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, CURRENT_VERSION);
      const rows = db.prepare('SELECT source_table, source_id, quarantined_at FROM quarantine ORDER BY id').all() as Array<Record<string, string>>;
      assert.deepEqual(rows.map((row) => `${row.source_table}:${row.source_id}`),
        ['sessions:s-bad-summary', 'observations:2', 'observations:3', 'observations:4', 'observations:5']);
      assert.ok(rows.every((row) => row.quarantined_at === '2026-12-08T15:00:00.000Z'), 'migration 4 ran again on a schema 4 database');
      const history = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index') AND name LIKE 'session_summary_history%' ORDER BY name").all() as Array<{ name: string }>;
      assert.deepEqual(history.map((row) => row.name), ['session_summary_history', 'session_summary_history_by_session']);
      assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM session_summary_history').get() as { n: unknown }).n), 0);
      assert.equal(Number((db.prepare('PRAGMA foreign_key_check').all() as unknown[]).length), 0);
      assert.equal((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
    } finally {
      db.close();
    }
  } finally {
    ws.cleanup();
  }
});

test('AMK-003: stats reports quarantined records by table and reason, so the count is visible to operators', () => {
  const ws = workspace();
  try {
    // A v1 database in the place an initialised project's store lives, as an older build of the kit would leave it.
    const project = scratchProject('amk-migrate-cli-');
    try {
      rmSync(project.databasePath);
      buildPreviousVersion(project.databasePath, 1);
      const result = spawnSync(process.execPath, nodeArgs(CLI, 'stats'), { encoding: 'utf8', cwd: project.root, env: project.env });
      assert.equal(result.status, 0, result.stderr);
      const stats = JSON.parse(result.stdout) as { quarantined?: unknown };
      assert.deepEqual(stats.quarantined, EXPECTED_QUARANTINE);
    } finally {
      project.cleanup();
    }
  } finally {
    ws.cleanup();
  }
});

test('AMK-003: reopening a migrated database quarantines nothing new', () => {
  const ws = workspace();
  try {
    buildPreviousVersion(ws.path, 1);
    new MemoryStore(ws.path).close();
    const store = new MemoryStore(ws.path);
    try {
      assert.deepEqual(store.quarantineSummary(), EXPECTED_QUARANTINE);
    } finally {
      store.close();
    }
  } finally {
    ws.cleanup();
  }
});

test('AMK-003: a malformed row written after migration throws and names the row, never a default', () => {
  const ws = workspace();
  try {
    buildPreviousVersion(ws.path, 1);
    new MemoryStore(ws.path).close();
    const raw = new DatabaseSync(ws.path);
    raw.prepare("UPDATE observations SET facts = '{broken' WHERE id = 1").run();
    raw.close();

    const store = new MemoryStore(ws.path);
    try {
      assert.throws(
        () => store.getObservations([1], 'fixture'),
        (error: unknown) => error instanceof StoredRecordError
          && error.table === 'observations' && error.column === 'facts' && error.id === 1,
      );
    } finally {
      store.close();
    }
  } finally {
    ws.cleanup();
  }
});

test('AMK-003: credentials in malformed rows are redacted in the quarantine table, and healthy rows keep their content', () => {
  const ws = workspace();
  try {
    buildPreviousVersion(ws.path, 1, `
      INSERT INTO sessions(id, project_id, cwd, agent, started_at, ended_at, prompt, summary_json) VALUES
        ('s-secret', 'fixture', NULL, NULL, '2026-01-03T00:00:00.000Z', NULL,
         'Rotate OPENAI_API_KEY=plain-secret-value for billing', '{"request":"api_key=plain-secret-value" broken');
      INSERT INTO observations(id, session_id, project_id, created_at, tool_name, type, title, narrative, facts, files, raw_tokens, tokens, embedding_json) VALUES
        (7, 's-secret', 'fixture', '2026-01-03T00:01:00.000Z', 'Edit', 'other', 'Secret title', 'Narrative seven.', '["token=plain-secret-value"]', '[]', 10, 5, NULL),
        (8, 's-secret', 'fixture', '2026-01-03T00:02:00.000Z', 'Edit', 'other', 'Malformed secret', 'Narrative eight.', '["token=plain-secret-value"', '[]', 10, 5, NULL);
    `);
    new MemoryStore(ws.path).close();

    const raw = new DatabaseSync(ws.path);
    let everything: string;
    try {
      everything = JSON.stringify([
        raw.prepare('SELECT * FROM sessions').all(),
        raw.prepare('SELECT * FROM observations').all(),
        raw.prepare('SELECT * FROM quarantine').all(),
      ]);
    } finally {
      raw.close();
    }
    assert.doesNotMatch(everything, /plain-secret-value/);
    assert.match(everything, /Secret title/, 'the healthy row with a credential-bearing fact is kept');
    assert.match(everything, /Malformed secret/, 'the malformed row is moved to quarantine, not dropped');
  } finally {
    ws.cleanup();
  }
});
