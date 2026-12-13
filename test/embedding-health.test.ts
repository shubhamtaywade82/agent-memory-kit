import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryService } from '../src/core/memory-service.js';
import type { EmbeddingProvider } from '../src/core/types.js';
import { MemoryStore } from '../src/storage/sqlite-store.js';

// AMK-010: semantic retrieval can fail, and keyword retrieval must keep working. A failure is recorded on the observation it
// belonged to, so a later process (a hook, the CLI, the MCP server) can see it. A query-time failure is counted by the process
// that saw it, because no observation holds it.

const SECRET = 'sk-test-12345678901234567890';

class ScriptedProvider implements EmbeddingProvider {
  constructor(
    readonly model: string,
    private mode: 'ok' | 'fail' = 'ok',
    private readonly failure: string = `connect ECONNREFUSED 127.0.0.1:11434 api_key=${SECRET}`,
  ) {}

  setMode(mode: 'ok' | 'fail'): void {
    this.mode = mode;
  }

  async embed(): Promise<number[]> {
    if (this.mode === 'fail') throw new Error(this.failure);
    return [0.5, 0.25, 0.125];
  }
}

function scratch(): { base: string; database: string } {
  const base = mkdtempSync(join(tmpdir(), 'amk-embedding-'));
  return { base, database: join(base, 'memory.db') };
}

function rawCount(database: string, sql: string, ...params: Array<string | number>): number {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return (db.prepare(sql).get(...params) as { n: number }).n;
  } finally {
    db.close();
  }
}

function startSession(memory: MemoryService, sessionId = 's1'): void {
  memory.startSession({ sessionId, projectId: 'p', prompt: 'Refactor the quokka parser', agent: 'test' });
}

async function record(memory: MemoryService, input: string, sessionId = 's1') {
  return memory.recordToolEvent({ sessionId, projectId: 'p', toolName: 'Edit', input, output: 'ok' });
}

test('a failing embedding provider does not stop recording or keyword search', async () => {
  const { base, database } = scratch();
  try {
    const store = new MemoryStore(database);
    const memory = new MemoryService(store, undefined, new ScriptedProvider('nomic', 'fail'));
    startSession(memory);
    const observation = await record(memory, 'quokka parser change');
    assert.ok(observation);
    assert.equal(observation.embedding, undefined);
    const hits = await memory.search({ projectId: 'p', query: 'quokka' });
    assert.deepEqual(hits.map((hit) => hit.sources), [['keyword']]);
    store.close();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a query-time embedding failure leaves keyword results intact, and the process that saw it counts it', async () => {
  const { base, database } = scratch();
  try {
    const store = new MemoryStore(database);
    const provider = new ScriptedProvider('nomic');
    const memory = new MemoryService(store, undefined, provider);
    startSession(memory);
    await record(memory, 'quokka parser change');
    provider.setMode('fail');
    const hits = await memory.search({ projectId: 'p', query: 'quokka' });
    assert.deepEqual(hits.map((hit) => hit.sources), [['keyword']]);
    const health = memory.semanticHealth('p');
    assert.equal(health.process.queryFailures, 1);
    assert.match(health.process.lastQueryError ?? '', /ECONNREFUSED/);
    assert.doesNotMatch(health.process.lastQueryError ?? '', /sk-test-1234/);
    store.close();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a failed write is recorded on its observation, and the semantic status is degraded', async () => {
  const { base, database } = scratch();
  try {
    const store = new MemoryStore(database);
    const memory = new MemoryService(store, undefined, new ScriptedProvider('nomic', 'fail'));
    startSession(memory);
    const observation = await record(memory, 'quokka parser change');
    assert.ok(observation);

    const health = memory.semanticHealth('p');
    assert.equal(health.configured, true);
    assert.equal(health.model, 'nomic');
    assert.equal(health.status, 'degraded');
    assert.deepEqual([health.observations, health.stored, health.failed], [1, 0, 1]);
    assert.deepEqual(health.vectors, []);
    assert.deepEqual(health.failures, [{ model: 'nomic', count: 1 }]);
    assert.equal(health.lastFailure?.observationId, observation.id);
    assert.equal(health.lastFailure?.model, 'nomic');
    assert.equal(health.lastFailure?.at, observation.createdAt);
    assert.match(health.lastFailure?.message ?? '', /ECONNREFUSED/);
    assert.doesNotMatch(health.lastFailure?.message ?? '', /sk-test-1234/);
    store.close();

    // A later process sees the same failure, because it is stored on the row.
    assert.equal(rawCount(database, 'SELECT COUNT(*) AS n FROM observations WHERE embedding_error IS NOT NULL AND embedding_error_model = ?', 'nomic'), 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a recorded failure is redacted and bounded to 200 characters', async () => {
  const { base, database } = scratch();
  try {
    const store = new MemoryStore(database);
    const long = `${'x'.repeat(400)} Authorization: Bearer abc.def.ghi`;
    const memory = new MemoryService(store, undefined, new ScriptedProvider('nomic', 'fail', long));
    startSession(memory);
    await record(memory, 'quokka parser change');
    const message = memory.semanticHealth('p').lastFailure?.message ?? '';
    assert.ok(message.length <= 200, `message is ${message.length} characters`);
    assert.doesNotMatch(message, /abc\.def\.ghi/);
    store.close();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a failure keeps its cause, because fetch reports only "fetch failed" and keeps the reason in its cause', async () => {
  const { base, database } = scratch();
  try {
    const store = new MemoryStore(database);
    const provider: EmbeddingProvider = {
      model: 'nomic',
      async embed(): Promise<number[]> {
        throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:11434') });
      },
    };
    const memory = new MemoryService(store, undefined, provider);
    startSession(memory);
    await record(memory, 'quokka parser change');
    assert.match(memory.semanticHealth('p').lastFailure?.message ?? '', /^fetch failed: connect ECONNREFUSED 127\.0\.0\.1:11434$/);
    store.close();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a later successful write returns the status to ok, and the earlier failure stays on record', async () => {
  const { base, database } = scratch();
  try {
    const store = new MemoryStore(database);
    const provider = new ScriptedProvider('nomic', 'fail');
    const memory = new MemoryService(store, undefined, provider);
    startSession(memory);
    await record(memory, 'quokka parser change');
    provider.setMode('ok');
    await record(memory, 'otter cleanup');

    const health = memory.semanticHealth('p');
    assert.equal(health.status, 'ok');
    assert.deepEqual([health.observations, health.stored, health.failed], [2, 1, 1]);
    assert.deepEqual(health.vectors, [{ model: 'nomic', dimension: 3, count: 1 }]);
    assert.equal(health.lastFailure?.model, 'nomic');
    store.close();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('stats name the searchable model and dimensions, and warn about vectors that search cannot use', () => {
  const { base, database } = scratch();
  try {
    const store = new MemoryStore(database);
    store.startSession({ sessionId: 's1', projectId: 'p', prompt: 'mixed vectors', agent: 'test' });
    const add = (embedding: number[] | undefined, embeddingModel: string | undefined) => store.addObservation({
      sessionId: 's1', projectId: 'p', toolName: 'Edit', createdAt: '2026-01-01T00:00:00.000Z',
      draft: { type: 'change', title: 'Mixed', narrative: 'Mixed vectors', facts: [], files: [] },
      rawTokens: 1, tokens: 1,
      ...(embedding ? { embedding } : {}),
      ...(embeddingModel ? { embeddingModel } : {}),
    });
    add([1, 0, 0], 'nomic');
    add([1, 0], 'nomic');
    add([1, 0, 0], 'other-model');
    add([1, 0, 0], undefined);

    const memory = new MemoryService(store, undefined, new ScriptedProvider('nomic'));
    const health = memory.semanticHealth('p');
    assert.deepEqual(health.vectors, [
      { model: null, dimension: 3, count: 1 },
      { model: 'nomic', dimension: 2, count: 1 },
      { model: 'nomic', dimension: 3, count: 1 },
      { model: 'other-model', dimension: 3, count: 1 },
    ]);
    const warnings = health.warnings.join('\n');
    assert.match(warnings, /model nomic has vectors of dimensions 2, 3/);
    assert.match(warnings, /1 vector from other models is not compared with nomic/);
    assert.match(warnings, /1 vector has no model tag and is never searched/);
    store.close();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('with no provider configured, the status is disabled and no failure is reported', async () => {
  const { base, database } = scratch();
  try {
    const store = new MemoryStore(database);
    const memory = new MemoryService(store);
    startSession(memory);
    await record(memory, 'quokka parser change');
    const health = memory.semanticHealth('p');
    assert.equal(health.configured, false);
    assert.equal(health.model, null);
    assert.equal(health.status, 'disabled');
    assert.deepEqual([health.stored, health.failed], [0, 0]);
    assert.equal(health.lastFailure, null);
    assert.equal(await memory.probeEmbeddings(), null);
    store.close();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a probe reports a failing provider with its redacted error, and writes no row', async () => {
  const { base, database } = scratch();
  try {
    const store = new MemoryStore(database);
    const failing = new MemoryService(store, undefined, new ScriptedProvider('nomic', 'fail'));
    startSession(failing);
    const before = rawCount(database, 'SELECT COUNT(*) AS n FROM observations');
    const probe = await failing.probeEmbeddings();
    assert.ok(probe);
    assert.equal(probe.ok, false);
    assert.equal(probe.model, 'nomic');
    assert.equal(probe.dimension, null);
    assert.match(probe.error ?? '', /ECONNREFUSED/);
    assert.doesNotMatch(probe.error ?? '', /sk-test-1234/);
    assert.equal(typeof probe.latencyMs, 'number');
    assert.equal(rawCount(database, 'SELECT COUNT(*) AS n FROM observations'), before);

    const working = new MemoryService(store, undefined, new ScriptedProvider('nomic'));
    const ok = await working.probeEmbeddings();
    assert.deepEqual([ok?.ok, ok?.dimension, ok?.error], [true, 3, null]);
    store.close();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('AMK-010: a schema 5 database from the previous build migrates to 6 with its rows, vectors and quarantine intact', async () => {
  const { base, database } = scratch();
  try {
    copyFileSync(resolve(import.meta.dirname, '../../test/fixtures/schema-v5.db'), database);
    const before = {
      sessions: rawCount(database, 'SELECT COUNT(*) AS n FROM sessions'),
      observations: rawCount(database, 'SELECT COUNT(*) AS n FROM observations'),
      quarantine: rawCount(database, 'SELECT COUNT(*) AS n FROM quarantine'),
      tagged: rawCount(database, "SELECT COUNT(*) AS n FROM observations WHERE embedding_model = 'fixture-model'"),
    };
    assert.deepEqual(before, { sessions: 2, observations: 4, quarantine: 5, tagged: 1 });

    const store = new MemoryStore(database);
    try {
      assert.equal(rawCount(database, 'SELECT COUNT(*) AS n FROM sessions'), before.sessions);
      assert.equal(rawCount(database, 'SELECT COUNT(*) AS n FROM observations'), before.observations);
      assert.equal(rawCount(database, 'SELECT COUNT(*) AS n FROM quarantine'), before.quarantine);
      assert.equal(rawCount(database, "SELECT COUNT(*) AS n FROM observations WHERE embedding_model = 'fixture-model'"), before.tagged);
      assert.equal(rawCount(database, 'SELECT COUNT(*) AS n FROM observations WHERE embedding_error IS NOT NULL'), 0);
      assert.equal(store.vectorRows('fixture', 'fixture-model', 3).length, 1);

      store.addObservation({
        sessionId: 's-ok', projectId: 'fixture', toolName: 'Edit', createdAt: '2026-01-06T00:00:00.000Z',
        draft: { type: 'change', title: 'After migration', narrative: 'Recorded after the upgrade', facts: [], files: [] },
        rawTokens: 1, tokens: 1,
        embeddingFailure: { model: 'fixture-model', message: 'connect ECONNREFUSED', at: '2026-01-06T00:00:00.000Z' },
      });
      assert.equal(store.embeddingRecords('fixture', 'fixture-model').failed, 1);
    } finally {
      store.close();
    }
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 6);
    } finally {
      db.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
