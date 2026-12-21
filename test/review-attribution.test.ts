// packages/.../agent-memory-kit test/review-attribution.test.ts
//
// Blocker 1 of #16. A review decision is attributed to the reviewer the host set when it built the port, not
// to a name the port chose for itself. The kit supplies the verdict it reached. A caller cannot choose who
// reached it.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VerifiedMemoryRecord } from '@agentic-sdlc-kit/contracts';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { AgentMemoryPort } from '../src/adapters/memory-port.js';

const openStore = (): MemoryStore => new MemoryStore(join(mkdtempSync(join(tmpdir(), 'amk-review-')), 'mem.db'));

const verified = (
  id: string,
  summary: string,
  review_status: VerifiedMemoryRecord['review_status'],
): VerifiedMemoryRecord => ({
  id,
  summary,
  created_at: '2026-12-20T10:00:00Z',
  review_status,
  confidence: 'verified',
});

describe('AgentMemoryPort review attribution (#16 blocker 1)', () => {
  it('attributes a committed decision to the reviewer the host set, not to the port', async () => {
    const store = openStore();
    const port = new AgentMemoryPort({ repository: store, projectId: 'proj-1', reviewer: 'kit-verifier' });
    await port.commit(verified('R-1', 'attributed rule', 'accepted'));

    const hits = await port.recall({ query: 'attributed rule' });
    assert.equal(hits.length, 1);
    const [hit] = hits;
    assert.ok(hit);
    assert.equal(hit.review_status, 'accepted');
    assert.equal(store.getReviewDecision(Number(hit.id), 'proj-1')?.reviewer, 'kit-verifier');
    store.close();
  });

  it('ignores a reviewer a caller slips into the record', async () => {
    const store = openStore();
    const port = new AgentMemoryPort({ repository: store, projectId: 'proj-1', reviewer: 'kit-verifier' });
    const spoofed = { ...verified('R-2', 'spoofed reviewer rule', 'rejected'), reviewer: 'someone-else' };
    await port.commit(spoofed as VerifiedMemoryRecord);

    const [hit] = await port.recall({ query: 'spoofed reviewer rule' });
    assert.ok(hit);
    assert.equal(hit.review_status, 'rejected');
    assert.equal(store.getReviewDecision(Number(hit.id), 'proj-1')?.reviewer, 'kit-verifier');
    store.close();
  });

  it('refuses to build a port without a reviewer to attribute decisions to', () => {
    const store = openStore();
    assert.throws(
      () => new AgentMemoryPort({ repository: store, projectId: 'proj-1', reviewer: '   ' }),
      /non-empty reviewer/,
    );
    store.close();
  });
});
