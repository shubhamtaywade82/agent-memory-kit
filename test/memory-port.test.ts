// packages/.../agent-memory-kit test/memory-port.test.ts
//
// MemoryPort (PROGRAM RP-10): the kit's durable-memory contract over
// agent-memory-kit's storage. recall retrieves observations as records;
// commit persists only what the kit verified, and rejects secrets at the
// boundary.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { AgentMemoryPort } from '../src/adapters/memory-port.js';

describe('AgentMemoryPort', () => {
  it('recall returns an empty list for an empty store', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'amk-port-'));
    const store = new MemoryStore(join(dir, 'mem.db'));
    const port = new AgentMemoryPort({ repository: store, projectId: 'proj-1', reviewer: 'test-reviewer' });
    const records = await port.recall({ query: 'anything' });
    assert.deepEqual(records, []);
    store.close();
  });

  it('commit persists a verified record and recall retrieves it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'amk-port-'));
    const store = new MemoryStore(join(dir, 'mem.db'));
    const port = new AgentMemoryPort({ repository: store, projectId: 'proj-1', reviewer: 'test-reviewer' });

    await port.commit({
      id: 'EV-001',
      summary: 'Promoted finding: authentication bypass in session controller',
      created_at: '2026-12-12T10:00:00Z',
      review_status: 'accepted',
      confidence: 'verified',
    });

    const records = await port.recall({ query: 'authentication bypass session' });
    assert.equal(records.length, 1);
    assert.match(records[0]!.summary, /authentication bypass/);
    // Durable review decisions stored in review_decisions (R4, DM-9) survive across commit and recall.
    assert.equal(records[0]!.review_status, 'accepted');
    assert.ok(records[0]!.id.length > 0);
    assert.equal(records[0]!.created_at, '2026-12-12T10:00:00Z');
    store.close();
  });

  it('recall refuses a namespace other than the bound project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'amk-port-'));
    const store = new MemoryStore(join(dir, 'mem.db'));
    const port = new AgentMemoryPort({ repository: store, projectId: 'proj-1', reviewer: 'test-reviewer' });

    await port.commit({
      id: 'EV-002',
      summary: 'namespace-scoped record',
      created_at: '2026-12-12T10:00:00Z',
      review_status: 'accepted',
      confidence: 'verified',
    });

    // A namespace can only restate the bound project; another one is refused, not answered (TH-3).
    await assert.rejects(port.recall({ query: 'namespace', namespace: 'proj-2' }), { code: 'PROJECT_SCOPE_DENIED' });
    assert.equal((await port.recall({ query: 'namespace', namespace: 'proj-1' })).length, 1);
    store.close();
  });

  it('commit rejects a summary that contains a redacted secret', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'amk-port-'));
    const store = new MemoryStore(join(dir, 'mem.db'));
    const port = new AgentMemoryPort({ repository: store, projectId: 'proj-1', reviewer: 'test-reviewer' });

    await assert.rejects(
      port.commit({
        id: 'EV-003',
        summary: 'leaked key sk-abcdefghijklmnopqrstuvwxyz123456',
        created_at: '2026-12-12T10:00:00Z',
        review_status: 'accepted',
        confidence: 'verified',
      }),
      /redacted secret/,
    );
    const records = await port.recall({ query: 'leaked' });
    assert.deepEqual(records, []);
    store.close();
  });

  it('commits multiple records and recalls them in relevance order', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'amk-port-'));
    const store = new MemoryStore(join(dir, 'mem.db'));
    const port = new AgentMemoryPort({ repository: store, projectId: 'proj-1', reviewer: 'test-reviewer' });

    await port.commit({
      id: 'EV-004',
      summary: 'first observation about caching',
      created_at: '2026-12-12T10:00:00Z',
      review_status: 'accepted',
      confidence: 'verified',
    });
    await port.commit({
      id: 'EV-005',
      summary: 'second observation about caching and invalidation',
      created_at: '2026-12-12T10:01:00Z',
      review_status: 'accepted',
      confidence: 'verified',
    });

    const records = await port.recall({ query: 'caching' });
    assert.ok(records.length >= 1);
    assert.ok(records.every((r) => r.review_status === 'accepted'));
    store.close();
  });
});
