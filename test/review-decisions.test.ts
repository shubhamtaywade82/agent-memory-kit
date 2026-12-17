import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/storage/sqlite-store.js';

test('review decision persists across reopen and is project-scoped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'amk-review-'));
  const path = join(dir, 'memory.db');
  const store = new MemoryStore(path);
  store.recordReviewDecision(42, 'project-a', 'accepted', 'reviewer-1');
  store.close();

  const reopened = new MemoryStore(path);
  const found = reopened.getReviewDecision(42, 'project-a');
  assert.equal(found?.decision, 'accepted');
  assert.equal(found?.reviewer, 'reviewer-1');
  assert.equal(reopened.getReviewDecision(42, 'project-b'), null);
  reopened.close();
  rmSync(dir, { recursive: true, force: true });
});
