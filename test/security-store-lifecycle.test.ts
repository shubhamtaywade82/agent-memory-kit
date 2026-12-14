// R5 database lifecycle (TH-5, TH-6; T-35, T-49). A database file the kit did not finish creating, a damaged or
// foreign file, and an older schema opened read-only must each fail closed with a named error, read nothing as an
// empty store, and leave the file's bytes unchanged. A new database is created only where no file exists, and an
// upgrade either completes or leaves the previous schema and rows exactly as they were.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { MemoryError } from '../src/core/errors.js';
import type { NewObservation } from '../src/storage/memory-repository.js';
import { cleanEnv, runNode } from './support/security-helpers.js';
import { initTestProject } from './support/project-fixture.js';

const FIXTURES = resolve(import.meta.dirname, '../../test/fixtures');
const mcp = resolve(import.meta.dirname, '../../dist/src/mcp/server.js');

function hash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function withDirectory(run: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'amk-lifecycle-'));
  return Promise.resolve(run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function observation(title: string, narrative: string): NewObservation {
  return {
    sessionId: 's1', projectId: 'p', toolName: 'Edit', rawTokens: 1, tokens: 1, createdAt: '2026-12-14T00:00:00Z',
    draft: { type: 'change', title, narrative, facts: [], files: [] },
  };
}

function populated(path: string): void {
  const store = new MemoryStore(path);
  store.startSession({ sessionId: 's1', projectId: 'p', prompt: 'populated' });
  for (let index = 0; index < 200; index += 1) {
    store.addObservation(observation(`t${index}`, 'x'.repeat(400)));
  }
  store.close();
}

function seedV1(path: string, extraSql = ''): void {
  const db = new DatabaseSync(path);
  db.exec(readFileSync(join(FIXTURES, 'seed-v1.sql'), 'utf8'));
  if (extraSql) db.exec(extraSql);
  db.exec('PRAGMA user_version = 1');
  db.close();
}

function snapshot(path: string): { version: number; sessions: number; observations: number } {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    return {
      version: one('SELECT user_version AS n FROM pragma_user_version'),
      sessions: one('SELECT COUNT(*) AS n FROM sessions'),
      observations: one('SELECT COUNT(*) AS n FROM observations'),
    };
  } finally {
    db.close();
  }
}

function assertCode(run: () => unknown, code: string): void {
  assert.throws(run, (error: unknown) => error instanceof MemoryError && error.code === code
    || assert.fail(`expected ${code}, got ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`));
}

test('T-49: an empty database file fails closed and is never initialised over', () => withDirectory((dir) => {
  const path = join(dir, 'memory.db');
  writeFileSync(path, '');
  assertCode(() => new MemoryStore(path), 'STORE_CORRUPT');
  assert.equal(statSync(path).size, 0);
  assertCode(() => new MemoryStore(path, { readOnly: true }), 'STORE_CORRUPT');
  assert.equal(statSync(path).size, 0);
}));

test('T-49: a database truncated to half its size fails closed and its bytes are unchanged', () => withDirectory((dir) => {
  const path = join(dir, 'memory.db');
  populated(path);
  truncateSync(path, Math.floor(statSync(path).size / 2));
  const before = hash(path);
  assertCode(() => new MemoryStore(path), 'STORE_CORRUPT');
  assertCode(() => new MemoryStore(path, { readOnly: true }), 'STORE_CORRUPT');
  assert.equal(hash(path), before);
}));

test('T-49: a file that is not SQLite, and a SQLite file of another application, fail closed unchanged', () => withDirectory((dir) => {
  const text = join(dir, 'text.db');
  writeFileSync(text, 'this is not a database file, but it is long enough to have a header-sized prefix.'.repeat(4));
  const foreign = join(dir, 'foreign.db');
  const db = new DatabaseSync(foreign);
  db.exec('CREATE TABLE ledger(id INTEGER PRIMARY KEY, amount INTEGER); INSERT INTO ledger(amount) VALUES (5);');
  db.close();
  const uninitialised = join(dir, 'uninitialised.db');
  const empty = new DatabaseSync(uninitialised);
  empty.exec('PRAGMA journal_mode = WAL;');
  empty.close();
  for (const path of [text, foreign, uninitialised]) {
    const before = hash(path);
    assertCode(() => new MemoryStore(path), 'STORE_CORRUPT');
    assert.equal(hash(path), before, path);
  }
}));

test('T-49: a store whose schema version claims tables it does not have is reported incomplete', () => withDirectory((dir) => {
  const path = join(dir, 'memory.db');
  populated(path);
  const raw = new DatabaseSync(path);
  raw.exec('DROP TABLE session_summary_history;');
  raw.close();
  const before = hash(path);
  assertCode(() => new MemoryStore(path), 'STORE_CORRUPT');
  assert.equal(hash(path), before);
}));

test('a new database is created only where no file exists, with nothing left behind', () => withDirectory((dir) => {
  const path = join(dir, 'state', 'memory.db');
  new MemoryStore(path).close();
  assert.equal(snapshot(path).version, 5);
  const leftovers = readdirSync(join(dir, 'state')).filter((name) => name.includes('.creating-'));
  assert.deepEqual(leftovers, []);
}));

test('T-35: a read-only open never migrates an older schema and never creates a file', () => withDirectory((dir) => {
  const path = join(dir, 'memory.db');
  seedV1(path);
  const before = hash(path);
  assertCode(() => new MemoryStore(path, { readOnly: true }), 'MIGRATION_REQUIRED');
  assert.equal(hash(path), before);
  assert.equal(snapshot(path).version, 1);
  const missing = join(dir, 'missing.db');
  assertCode(() => new MemoryStore(missing, { readOnly: true }), 'STORE_NOT_FOUND');
  assert.equal(existsSync(missing), false);
}));

test('T-35: a read-only store reads, refuses writes with READ_ONLY, and leaves the file unchanged', () => withDirectory((dir) => {
  const path = join(dir, 'memory.db');
  populated(path);
  const before = hash(path);
  const store = new MemoryStore(path, { readOnly: true });
  try {
    assert.equal(store.recentObservations('p', 5).length, 5);
    assertCode(() => store.startSession({ sessionId: 's2', projectId: 'p', prompt: 'write' }), 'READ_ONLY');
    assertCode(() => store.addObservation(observation('t', 'n')), 'READ_ONLY');
  } finally {
    store.close();
  }
  assert.equal(hash(path), before);
}));

test('T-35: the MCP server in read-only mode does not migrate the database it serves', () => withDirectory(async (dir) => {
  const home = join(dir, 'home');
  const project = initTestProject(join(dir, 'project'), home);
  const path = project.databasePath;
  rmSync(path);
  seedV1(path);
  const before = hash(path);
  const input = `${[
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mem_index', arguments: {} } },
  ].map((message) => JSON.stringify(message)).join('\n')}\n`;
  const result = await runNode(mcp, {
    cwd: project.root, input,
    env: cleanEnv(home, { AGENT_MEMORY_MCP_READ_ONLY: 'true' }),
  });
  assert.equal(hash(path), before, 'the read-only server changed the database file');
  assert.equal(snapshot(path).version, 1);
  assert.match(result.stdout + result.stderr, /MIGRATION_REQUIRED/);
}));

test('a failed upgrade leaves the previous schema version and every row as they were', () => withDirectory((dir) => {
  const path = join(dir, 'memory.db');
  // A table the v5 step does not expect makes that step fail after the v2 to v4 steps have run.
  seedV1(path, 'CREATE TABLE session_summary_history(unexpected TEXT);');
  const before = snapshot(path);
  assertCode(() => new MemoryStore(path), 'MIGRATION_FAILED');
  assert.deepEqual(snapshot(path), before);
  const db = new DatabaseSync(path, { readOnly: true });
  const quarantine = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'quarantine'").get() as { n: number };
  db.close();
  assert.equal(quarantine.n, 0, 'an earlier step of the failed upgrade was kept');
}));
