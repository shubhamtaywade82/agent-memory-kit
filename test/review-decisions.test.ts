import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryStore, SCHEMA_VERSION } from '../src/storage/sqlite-store.js';
import { MemoryError } from '../src/core/errors.js';
import { fileSha256 } from './support/security-helpers.js';

const FIXTURES = resolve(import.meta.dirname, '../../test/fixtures');

function withTempDb(run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'amk-review-'));
  try {
    run(join(dir, 'memory.db'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function seedV5Database(path: string): void {
  const db = new DatabaseSync(path);
  for (const file of ['seed-v1.sql', 'step-v2.sql', 'step-v3.sql', 'step-v4.sql', 'step-v5.sql']) {
    db.exec(readFileSync(join(FIXTURES, file), 'utf8'));
  }
  db.exec('PRAGMA user_version = 5');
  db.close();
}

test('review decision persists across reopen and is project-scoped', () => withTempDb((path) => {
  const store = new MemoryStore(path);
  store.recordReviewDecision(42, 'project-a', 'accepted', 'reviewer-1');
  store.close();

  const reopened = new MemoryStore(path);
  const found = reopened.getReviewDecision(42, 'project-a');
  assert.equal(found?.decision, 'accepted');
  assert.equal(found?.reviewer, 'reviewer-1');
  assert.equal(reopened.getReviewDecision(42, 'project-b'), null);
  reopened.close();
}));

test('read-only store reads review decisions without DDL and refuses writes with READ_ONLY', () => withTempDb((path) => {
  const writer = new MemoryStore(path);
  writer.recordReviewDecision(7, 'project-a', 'rejected', 'reviewer-ro', '2026-12-18T00:00:00Z');
  writer.close();

  const before = fileSha256(path);
  const reader = new MemoryStore(path, { readOnly: true });
  try {
    assert.deepEqual(reader.getReviewDecision(7, 'project-a'), { decision: 'rejected', reviewer: 'reviewer-ro', createdAt: '2026-12-18T00:00:00Z' });
    assert.throws(
      () => reader.recordReviewDecision(8, 'project-a', 'accepted', 'reviewer-ro'),
      (err: unknown) => err instanceof MemoryError && err.code === 'READ_ONLY',
    );
  } finally {
    reader.close();
  }
  assert.equal(fileSha256(path), before);
}));

test('schema v5 upgrades to v6 with review_decisions and rejects read-only unmigrated open', () => withTempDb((path) => {
  seedV5Database(path);
  const before = fileSha256(path);
  assert.throws(
    () => new MemoryStore(path, { readOnly: true }),
    (err: unknown) => err instanceof MemoryError && err.code === 'MIGRATION_REQUIRED',
  );
  assert.equal(fileSha256(path), before);

  assert.ok(SCHEMA_VERSION >= 6);
  const upgraded = new MemoryStore(path);
  upgraded.recordReviewDecision(1, 'fixture', 'accepted', 'reviewer-v6');
  assert.equal(upgraded.getReviewDecision(1, 'fixture')?.decision, 'accepted');
  upgraded.close();
}));

test('incomplete schema v6 store missing review_decisions fails closed as STORE_CORRUPT', () => withTempDb((path) => {
  seedV5Database(path);
  new MemoryStore(path).close();
  const raw = new DatabaseSync(path);
  raw.exec('DROP TABLE review_decisions');
  raw.close();

  const before = fileSha256(path);
  assert.throws(
    () => new MemoryStore(path),
    (err: unknown) => err instanceof MemoryError && err.code === 'STORE_CORRUPT',
  );
  assert.equal(fileSha256(path), before);
}));
