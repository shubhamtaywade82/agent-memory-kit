import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { MemoryService } from '../src/core/memory-service.js';
import { restoreDatabaseFile, verifyDatabaseFile } from '../src/storage/backup.js';
import { MemoryStore } from '../src/storage/sqlite-store.js';

// AMK-009: lifecycle. Deletion is the user's explicit act, so it removes everything derived from what is deleted and nothing
// else. Retention is deterministic: the same database and cutoff always select the same sessions. Export, import, backup and
// restore carry a format or schema version, and a refused input changes nothing.

const cli = resolve(import.meta.dirname, '../src/cli.js');
const fixture = resolve(import.meta.dirname, '../../test/fixtures/export-v1.json');

function scratch(): { base: string; database: string } {
  const base = mkdtempSync(join(tmpdir(), 'amk-lifecycle-'));
  return { base, database: join(base, 'memory.db') };
}

function count(database: string, sql: string, ...params: Array<string | number>): number {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return (db.prepare(sql).get(...params) as { n: number }).n;
  } finally {
    db.close();
  }
}

function setEndedAt(database: string, sessionId: string, endedAt: string): void {
  const db = new DatabaseSync(database);
  try {
    db.prepare('UPDATE sessions SET ended_at = ? WHERE id = ?').run(endedAt, sessionId);
  } finally {
    db.close();
  }
}

function insertQuarantine(database: string, rows: Array<[string, string, string, string]>): void {
  const db = new DatabaseSync(database);
  const now = new Date().toISOString();
  try {
    const statement = db.prepare('INSERT INTO quarantine(source_table, source_id, project_id, reason, payload, quarantined_at) VALUES (?, ?, ?, ?, ?, ?)');
    for (const [table, id, payload, reason] of rows) statement.run(table, id, 'p', reason, payload, now);
  } finally {
    db.close();
  }
}

/**
 * Project `p`: session `doomed` (two observations, then a reopen that archived its summary) and session `kept` (two
 * observations, one with an embedding). Session `kept` is active; the reopen leaves `doomed` active too.
 */
async function seedProject(database: string): Promise<void> {
  const store = new MemoryStore(database);
  const memory = new MemoryService(store);
  memory.startSession({ sessionId: 'doomed', projectId: 'p', prompt: 'Refactor the quokka parser', agent: 'test' });
  memory.startSession({ sessionId: 'kept', projectId: 'p', prompt: 'Unrelated work', agent: 'test' });
  await memory.recordToolEvent({ sessionId: 'doomed', projectId: 'p', toolName: 'Edit', input: 'quokka parser change', output: 'ok' });
  await memory.recordToolEvent({ sessionId: 'doomed', projectId: 'p', toolName: 'Edit', input: 'otter cleanup', output: 'ok' });
  await memory.recordToolEvent({ sessionId: 'kept', projectId: 'p', toolName: 'Edit', input: 'wombat notes', output: 'ok' });
  store.addObservation({
    sessionId: 'kept', projectId: 'p', toolName: 'Embed',
    draft: { type: 'discovery', title: 'Vector sample', narrative: 'Stored with a vector', facts: ['vector stored'], files: [] },
    rawTokens: 10, tokens: 5, createdAt: '2026-01-02T00:00:00.000Z', embedding: [0.25, 0.5, 0.75], embeddingModel: 'test-model',
  });
  await memory.completeSession('doomed', 'p');
  memory.startSession({ sessionId: 'doomed', projectId: 'p', prompt: 'Reopen the quokka parser', agent: 'test' });
  store.close();
}

/** Quarantined copies: two of the doomed session (its row, and one observation whose payload names it), one of kept, one not JSON. */
function seedQuarantine(database: string, doomedObservationId: number): void {
  insertQuarantine(database, [
    ['sessions', 'doomed', '{"request": 1}', 'summary_json invalid'],
    ['observations', '900', JSON.stringify({ session_id: 'doomed', title: 'quokka' }), 'type invalid'],
    ['observations', '901', JSON.stringify({ session_id: 'kept', title: 'wombat' }), 'type invalid'],
    ['observations', '902', 'not json at all', 'facts or files invalid'],
    ['observations', String(doomedObservationId), '{"title":"live row copy"}', 'embedding_json invalid'],
  ]);
}

function doomedObservationIds(database: string): number[] {
  const store = new MemoryStore(database);
  try {
    return store.sessionObservations('p', 'doomed').map((observation) => observation.id);
  } finally {
    store.close();
  }
}

// ---- Deletion -------------------------------------------------------------------------------------------------------

test('deleting a session removes its observations, search entries, archived summaries and quarantined copies only', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    const [firstDoomed] = doomedObservationIds(database);
    seedQuarantine(database, firstDoomed ?? -1);
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM session_summary_history WHERE session_id = ?', 'doomed'), 1);

    const store = new MemoryStore(database);
    const memory = new MemoryService(store);
    assert.ok((await memory.search({ projectId: 'p', query: 'quokka' })).length > 0);

    assert.equal(memory.deleteSession('doomed', 'p'), true);

    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM sessions WHERE id = ?', 'doomed'), 0);
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM observations WHERE session_id = ?', 'doomed'), 0);
    assert.equal(count(database, "SELECT COUNT(*) AS n FROM observations_fts WHERE observations_fts MATCH 'quokka'"), 0);
    assert.equal(count(database, "SELECT COUNT(*) AS n FROM observations_fts WHERE observations_fts MATCH 'otter'"), 0);
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM session_summary_history WHERE session_id = ?', 'doomed'), 0);
    // Kept: the copy of the other session's observation and the one that is not JSON. The copies of the doomed session's
    // row and observations are gone, including the one whose payload names it.
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM quarantine'), 2);
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM quarantine WHERE source_id = ? OR payload LIKE ?', 'doomed', '%"session_id":"doomed"%'), 0);
    assert.deepEqual(await memory.search({ projectId: 'p', query: 'quokka' }), []);
    // The other session is untouched.
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM observations WHERE session_id = ?', 'kept'), 2);
    store.close();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('deleting a session that another project owns changes nothing', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    seedQuarantine(database, doomedObservationIds(database)[0] ?? -1);
    const store = new MemoryStore(database);
    const memory = new MemoryService(store);
    assert.equal(memory.deleteSession('doomed', 'other-project'), false);
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM sessions WHERE id = ?', 'doomed'), 1);
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM session_summary_history WHERE session_id = ?', 'doomed'), 1);
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM quarantine'), 5);
    store.close();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('deleting one observation removes it, its search entry and its quarantined copy, and keeps the session', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    const [quokka, otter] = doomedObservationIds(database);
    seedQuarantine(database, quokka ?? -1);
    const store = new MemoryStore(database);
    try {
      assert.equal(store.deleteObservation(quokka ?? -1, 'other-project'), false);
      assert.equal(store.deleteObservation(quokka ?? -1, 'p'), true);
      assert.equal(store.deleteObservation(quokka ?? -1, 'p'), false);
    } finally {
      store.close();
    }
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM observations WHERE id = ?', quokka ?? -1), 0);
    assert.equal(count(database, "SELECT COUNT(*) AS n FROM observations_fts WHERE observations_fts MATCH 'quokka'"), 0);
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM quarantine WHERE source_table = ? AND source_id = ?', 'observations', String(quokka ?? -1)), 0);
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM sessions WHERE id = ?', 'doomed'), 1);
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM observations WHERE id = ?', otter ?? -1), 1);
    assert.equal(count(database, "SELECT COUNT(*) AS n FROM observations_fts WHERE observations_fts MATCH 'otter'"), 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---- Retention ------------------------------------------------------------------------------------------------------

test('retention selects only sessions that ended before the cutoff, within one project, and never an active session', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    setEndedAt(database, 'kept', '2020-01-01T00:00:00.000Z');
    const store = new MemoryStore(database);
    try {
      // `doomed` is active after its reopen, so it is never a candidate, however old its earlier run was.
      assert.deepEqual(store.retentionCandidates('p', '2025-01-01T00:00:00.000Z').map((candidate) => candidate.id), ['kept']);
      assert.deepEqual(store.retentionCandidates('p', '2019-01-01T00:00:00.000Z'), []);
      assert.deepEqual(store.retentionCandidates('other-project', '2025-01-01T00:00:00.000Z'), []);
      // The cutoff is exclusive: a session that ended exactly at the cutoff is kept.
      assert.deepEqual(store.retentionCandidates('p', '2020-01-01T00:00:00.000Z'), []);
    } finally {
      store.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('applying retention removes each candidate with everything derived from it, and keeps the rest', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    setEndedAt(database, 'kept', '2020-01-01T00:00:00.000Z');
    const store = new MemoryStore(database);
    try {
      const removed = store.applyRetention('p', '2025-01-01T00:00:00.000Z');
      assert.deepEqual(removed.map((candidate) => [candidate.id, candidate.observations]), [['kept', 2]]);
    } finally {
      store.close();
    }
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM sessions WHERE id = ?', 'kept'), 0);
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM observations WHERE session_id = ?', 'kept'), 0);
    assert.equal(count(database, "SELECT COUNT(*) AS n FROM observations_fts WHERE observations_fts MATCH 'wombat'"), 0);
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM sessions WHERE id = ?', 'doomed'), 1);
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM session_summary_history WHERE session_id = ?', 'doomed'), 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---- Export and import ----------------------------------------------------------------------------------------------

test('an export restores into a clean database with the same sessions, observations, ids, summaries, vectors and search results', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    const source = new MemoryStore(database);
    const exported = JSON.parse(JSON.stringify(source.exportProject('p', '2026-01-03T00:00:00.000Z')));
    const target = join(base, 'restored.db');
    const restored = new MemoryStore(target);
    try {
      assert.deepEqual(restored.importProject(exported), { sessions: 2, observations: 4, summaryHistory: 1 });
      assert.deepEqual(restored.projectRowCounts(), source.projectRowCounts());
      assert.deepEqual(restored.getSession('doomed'), source.getSession('doomed'));
      assert.deepEqual(restored.getSummaryHistory('doomed', 'p'), source.getSummaryHistory('doomed', 'p'));
      const ids = source.recentObservations('p').map((observation) => observation.id);
      assert.deepEqual(restored.getObservations(ids, 'p'), source.getObservations(ids, 'p'));
      assert.deepEqual(restored.vectorRows('p', 'test-model', 3), source.vectorRows('p', 'test-model', 3));
      assert.ok((await new MemoryService(restored).search({ projectId: 'p', query: 'otter' })).length > 0);
    } finally {
      restored.close();
      source.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('an import is refused, and writes nothing, when a session already exists in the target', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    const source = new MemoryStore(database);
    const exported = source.exportProject('p');
    source.close();
    const target = join(base, 'occupied.db');
    const store = new MemoryStore(target);
    try {
      store.startSession({ sessionId: 'kept', projectId: 'elsewhere', prompt: 'Already here', agent: 'test' });
      assert.throws(() => store.importProject(exported), /Session kept already exists/);
      assert.deepEqual(store.projectRowCounts(), [{ projectId: 'elsewhere', sessions: 1, observations: 0 }]);
    } finally {
      store.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('an import names the record that does not match the format, and writes nothing', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    const source = new MemoryStore(database);
    const exported = JSON.parse(JSON.stringify(source.exportProject('p')));
    source.close();
    exported.observations[0].type = 'bogus';
    const store = new MemoryStore(join(base, 'clean.db'));
    try {
      assert.throws(() => store.importProject(exported), /observations\[0\]\.type/);
      assert.deepEqual(store.projectRowCounts(), []);
    } finally {
      store.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('an import refuses an unsupported format version, a schema newer than this build, and an observation with no session in the file', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    const source = new MemoryStore(database);
    const exported = JSON.parse(JSON.stringify(source.exportProject('p')));
    source.close();
    const store = new MemoryStore(join(base, 'clean.db'));
    try {
      assert.throws(() => store.importProject({ ...exported, formatVersion: 2 }), /formatVersion 2 is not supported/);
      assert.throws(() => store.importProject({ ...exported, schemaVersion: 99 }), /schema version 99 is newer/);
      const orphaned = structuredClone(exported);
      orphaned.observations[0].sessionId = 'no-such-session';
      assert.throws(() => store.importProject(orphaned), /observations\[0\]\.sessionId/);
      assert.deepEqual(store.projectRowCounts(), []);
    } finally {
      store.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('an import into another project id moves every row there and leaves the source project alone', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    const source = new MemoryStore(database);
    const exported = source.exportProject('p');
    const before = source.projectRowCounts();
    const store = new MemoryStore(join(base, 'moved.db'));
    try {
      store.importProject(exported, 'p-renamed');
      assert.deepEqual(store.projectRowCounts(), before.map((row) => ({ ...row, projectId: 'p-renamed' })));
    } finally {
      store.close();
    }
    assert.deepEqual(source.projectRowCounts(), before);
    source.close();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('an import redacts a credential in the text it stores', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    const source = new MemoryStore(database);
    const exported = JSON.parse(JSON.stringify(source.exportProject('p')));
    source.close();
    exported.observations[0].narrative = 'OPENAI_API_KEY=sk-test-12345678901234567890';
    const store = new MemoryStore(join(base, 'redacted.db'));
    try {
      store.importProject(exported);
      const stored = store.getObservations([exported.observations[0].id], 'p')[0];
      assert.ok(stored);
      assert.doesNotMatch(stored.narrative, /sk-test-12345678901234567890/);
    } finally {
      store.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('the version 1 fixture imports into a clean database', () => {
  const { base } = scratch();
  try {
    const store = new MemoryStore(join(base, 'fixture.db'));
    try {
      const document = JSON.parse(readFileSync(fixture, 'utf8')) as unknown;
      assert.deepEqual(store.importProject(document), { sessions: 1, observations: 1, summaryHistory: 0 });
      assert.deepEqual(store.getObservations([7], 'fixture-project').map((observation) => observation.title), ['Rounded invoice total once']);
    } finally {
      store.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('an import refuses a timestamp that is not ISO 8601 UTC, because retention compares timestamps as text', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    const source = new MemoryStore(database);
    const exported = JSON.parse(JSON.stringify(source.exportProject('p')));
    source.close();
    const store = new MemoryStore(join(base, 'timestamps.db'));
    try {
      const shortEnd = structuredClone(exported);
      shortEnd.sessions[0].endedAt = '2020-1-1';
      assert.throws(() => store.importProject(shortEnd), /sessions\[0\]\.endedAt/);
      const vagueCreated = structuredClone(exported);
      vagueCreated.observations[0].createdAt = 'yesterday';
      assert.throws(() => store.importProject(vagueCreated), /observations\[0\]\.createdAt/);
      assert.deepEqual(store.projectRowCounts(), []);
    } finally {
      store.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---- Backup and restore ---------------------------------------------------------------------------------------------

test('a backup verifies and restores into a clean path with the same counts', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    const backup = join(base, 'backup.db');
    const store = new MemoryStore(database);
    store.backupTo(backup);
    store.close();

    const summary = verifyDatabaseFile(backup);
    assert.deepEqual(summary, { integrity: 'ok', schemaVersion: 6, sessions: 2, observations: 4 });

    const target = join(base, 'restored.db');
    assert.deepEqual(restoreDatabaseFile(backup, target, { replace: false }), { movedAside: [] });
    assert.deepEqual(verifyDatabaseFile(target), summary);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('restore refuses an existing database unless replacing is requested, and then moves the old file aside instead of deleting it', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    const backup = join(base, 'backup.db');
    const store = new MemoryStore(database);
    store.backupTo(backup);
    store.close();

    const target = join(base, 'live.db');
    const other = new MemoryStore(target);
    other.startSession({ sessionId: 'live-only', projectId: 'live', prompt: 'Live work', agent: 'test' });
    other.close();

    assert.throws(() => restoreDatabaseFile(backup, target, { replace: false }), /--replace/);
    assert.equal(count(target, 'SELECT COUNT(*) AS n FROM sessions WHERE id = ?', 'live-only'), 1);

    const result = restoreDatabaseFile(backup, target, { replace: true });
    assert.equal(result.movedAside.length, 1);
    assert.equal(count(result.movedAside[0] ?? '', 'SELECT COUNT(*) AS n FROM sessions WHERE id = ?', 'live-only'), 1);
    assert.equal(verifyDatabaseFile(target).sessions, 2);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('restore refuses a file that is not a memory database, and leaves the target alone', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    const garbage = join(base, 'garbage.db');
    writeFileSync(garbage, 'this is not sqlite');
    const target = join(base, 'target.db');
    assert.throws(() => restoreDatabaseFile(garbage, target, { replace: false }));
    assert.equal(readdirSync(base).includes('target.db'), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('restore refuses a backup written by a newer schema', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    const copy = join(base, 'newer-schema.db');
    const source = new DatabaseSync(database);
    source.exec(`VACUUM INTO '${copy}'`);
    source.close();
    const newer = new DatabaseSync(copy);
    newer.exec('PRAGMA user_version = 99');
    newer.close();
    const target = join(base, 'x.db');
    assert.throws(() => restoreDatabaseFile(copy, target, { replace: false }), /schema version 99/);
    assert.equal(readdirSync(base).includes('x.db'), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---- CLI ------------------------------------------------------------------------------------------------------------

function runCli(args: string[], cwd: string, database: string) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, AGENT_MEMORY_DB: database },
  });
}

test('delete-observation and delete-session report what they removed, and fail when there is nothing to delete', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    const store = new MemoryStore(database);
    const [keptObservation] = store.sessionObservations('p', 'kept').map((observation) => observation.id);
    store.close();

    const observation = runCli(['delete-observation', '--id', String(keptObservation ?? -1), '--project', 'p'], base, database);
    assert.equal(observation.status, 0, observation.stderr);
    assert.match(observation.stdout, new RegExp(`Deleted observation ${keptObservation}`));
    const observationAgain = runCli(['delete-observation', '--id', String(keptObservation ?? -1), '--project', 'p'], base, database);
    assert.equal(observationAgain.status, 1);
    assert.match(observationAgain.stderr, /No observation/);

    const session = runCli(['delete-session', '--session-id', 'doomed', '--project', 'p'], base, database);
    assert.equal(session.status, 0, session.stderr);
    assert.match(session.stdout, /Deleted session doomed/);
    const again = runCli(['delete-session', '--session-id', 'doomed', '--project', 'p'], base, database);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /No session doomed in project p/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('export writes an owner-only file, and import restores it into another database', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    const out = join(base, 'export.json');
    const exported = runCli(['export', '--out', out, '--project', 'p'], base, database);
    assert.equal(exported.status, 0, exported.stderr);
    assert.match(exported.stdout, /Exported 2 session\(s\), 4 observation\(s\)/);
    if (process.platform !== 'win32') assert.equal(statSync(out).mode & 0o777, 0o600);

    const target = join(base, 'imported.db');
    const imported = runCli(['import', '--in', out], base, target);
    assert.equal(imported.status, 0, imported.stderr);
    assert.match(imported.stdout, /Imported 2 session\(s\), 4 observation\(s\)/);
    assert.equal(count(target, 'SELECT COUNT(*) AS n FROM observations'), 4);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a malformed export is refused by the CLI, and no database file is created for it', () => {
  const { base } = scratch();
  try {
    const file = join(base, 'malformed.json');
    writeFileSync(file, JSON.stringify({
      format: 'agent-memory-export', formatVersion: 1, schemaVersion: 5, exportedAt: '2026-01-03T00:00:00.000Z',
      projectId: 'p', sessions: [], summaryHistory: [], observations: [{ id: 1 }],
    }));
    const target = join(base, 'never-created.db');
    const result = runCli(['import', '--in', file], base, target);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /observations\[0\]\.sessionId/);
    assert.equal(existsSync(target), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('retain is a dry run by default, and --apply writes a backup before it deletes', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    setEndedAt(database, 'kept', '2020-01-01T00:00:00.000Z');
    const dry = runCli(['retain', '--older-than-days', '30', '--project', 'p'], base, database);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /dry run, nothing deleted/);
    assert.match(dry.stdout, /kept/);
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM sessions'), 2);

    const applied = runCli(['retain', '--older-than-days', '30', '--project', 'p', '--apply'], base, database);
    assert.equal(applied.status, 0, applied.stderr);
    assert.match(applied.stdout, /Deleted 1 session\(s\) and 2 observation\(s\)/);
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM sessions'), 1);
    assert.equal(readdirSync(base).filter((name) => name.startsWith('memory.db.before-retain-')).length, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('backup and restore through the CLI verify the copy, and refuse to replace a database without --replace', async () => {
  const { base, database } = scratch();
  try {
    await seedProject(database);
    const out = join(base, 'cli-backup.db');
    const backup = runCli(['backup', '--out', out], base, database);
    assert.equal(backup.status, 0, backup.stderr);
    assert.match(backup.stdout, /integrity ok/);
    if (process.platform !== 'win32') assert.equal(statSync(out).mode & 0o777, 0o600);

    const refused = runCli(['restore', '--from', out], base, database);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /--replace/);

    const replaced = runCli(['restore', '--from', out, '--replace'], base, database);
    assert.equal(replaced.status, 0, replaced.stderr);
    assert.match(replaced.stdout, /Moved the previous database aside/);
    assert.equal(count(database, 'SELECT COUNT(*) AS n FROM observations'), 4);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
