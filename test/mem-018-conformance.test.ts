// MEM-018 conformance suite (T-01 through T-07): synthetic temp DBs only, offline only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentMemoryPort, MemoryService, MemoryStore, ProjectScopeError } from '../src/index.js';
import { MemoryError } from '../src/core/errors.js';
import { SCHEMA_VERSION } from '../src/storage/sqlite-store.js';
import { initTestProject } from './support/project-fixture.js';
import { cleanEnv, fileSha256, nodeArgs } from './support/security-helpers.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function withTempDir(run: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'amk-mem018-'));
  return Promise.resolve(run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

async function seedVerifiedAndSpoofed(dbPath: string): Promise<number> {
  const writer = new MemoryStore(dbPath);
  const service = new MemoryService(writer);
  const port = new AgentMemoryPort({ repository: writer, projectId: 'proj-a', reviewer: 'test-reviewer' });
  await port.commit({ id: 'EV-101', summary: 'verified durable acceptance rule', created_at: '2026-12-18T10:00:00Z', review_status: 'accepted', confidence: 'verified' });
  await port.commit({ id: 'EV-102', summary: 'verified rejected anti-pattern rule', created_at: '2026-12-18T10:01:00Z', review_status: 'rejected', confidence: 'verified' });
  writer.startSession({ sessionId: 'memory-port-proj-a', projectId: 'proj-a', prompt: 'spoofed' });
  const spoofed = await service.recordToolEvent({ sessionId: 'memory-port-proj-a', projectId: 'proj-a', toolName: 'memory-port', input: 'i', output: 'spoofed rule without approval' });
  assert.ok(spoofed);
  writer.close();
  return spoofed.id;
}

function seedLegacyReviewDb(dbPath: string, projectKey: string): number {
  const legacyStore = new MemoryStore(dbPath);
  legacyStore.startSession({ sessionId: 's-leg', projectId: projectKey, prompt: 'legacy' });
  const obs = legacyStore.addObservation({
    sessionId: 's-leg', projectId: projectKey, toolName: 'Edit', rawTokens: 5, tokens: 3, createdAt: '2026-12-18T00:00:00Z',
    draft: { type: 'decision', title: 'Keep lock', narrative: 'Keep lock', facts: [], files: [] },
  });
  legacyStore.recordReviewDecision(obs.id, projectKey, 'accepted', 'human');
  legacyStore.close();
  return obs.id;
}

test('T-01 & T-03: commit persists durable review_status across reopen while spoofed rows stay pending', () => withTempDir(async (dir) => {
  const dbPath = join(dir, 'memory.db');
  const spoofedId = await seedVerifiedAndSpoofed(dbPath);
  const reader = new MemoryStore(dbPath, { readOnly: true });
  try {
    const hits = await new AgentMemoryPort({ repository: reader, projectId: 'proj-a', reviewer: 'test-reviewer' }).recall({ query: 'rule' });
    const bySummary = new Map(hits.map((h) => [h.summary, h.review_status]));
    assert.equal(bySummary.get('verified durable acceptance rule\nverified durable acceptance rule'), 'accepted');
    assert.equal(bySummary.get('verified rejected anti-pattern rule\nverified rejected anti-pattern rule'), 'rejected');
    assert.equal(hits.find((h) => h.id === String(spoofedId))?.review_status, 'pending');
  } finally {
    reader.close();
  }
}));

test('T-03: explicit review decision transitions pending observation cleanly and stays project-scoped', () => withTempDir(async (dir) => {
  const store = new MemoryStore(join(dir, 'memory.db'));
  try {
    store.startSession({ sessionId: 's1', projectId: 'proj-a', prompt: 'review transition' });
    const obs = await new MemoryService(store).recordToolEvent({ sessionId: 's1', projectId: 'proj-a', toolName: 'Edit', input: 'edit', output: 'cache key normalized before write' });
    assert.ok(obs);
    const portA = new AgentMemoryPort({ repository: store, projectId: 'proj-a', reviewer: 'test-reviewer' });
    assert.equal((await portA.recall({ query: 'cache key normalized' }))[0]?.review_status, 'pending');
    store.recordReviewDecision(obs.id, 'proj-b', 'accepted', 'cross-proj');
    assert.equal((await portA.recall({ query: 'cache key normalized' }))[0]?.review_status, 'pending');
    store.recordReviewDecision(obs.id, 'proj-a', 'accepted', 'reviewer-1');
    assert.equal((await portA.recall({ query: 'cache key normalized' }))[0]?.review_status, 'accepted');
  } finally {
    store.close();
  }
}));

test('T-02, T-04, T-05: port scope guards and fail-closed corrupt/read-only store handling', () => withTempDir(async (dir) => {
  assert.throws(() => new AgentMemoryPort({ repository: new MemoryStore(':memory:'), projectId: '   ', reviewer: 'test-reviewer' }));
  const emptyFile = join(dir, 'corrupt-empty.db');
  writeFileSync(emptyFile, '');
  assert.throws(() => new MemoryStore(emptyFile), (err: unknown) => err instanceof MemoryError && err.code === 'STORE_CORRUPT');
  assert.equal(readFileSync(emptyFile).length, 0);

  const missingFile = join(dir, 'missing.db');
  assert.throws(() => new MemoryStore(missingFile, { readOnly: true }), (err: unknown) => err instanceof MemoryError && err.code === 'STORE_NOT_FOUND');
  assert.equal(existsSync(missingFile), false);

  const store = new MemoryStore(join(dir, 'valid.db'));
  await assert.rejects(() => new AgentMemoryPort({ repository: store, projectId: 'proj-a', reviewer: 'test-reviewer' }).recall({ query: 'q', namespace: 'proj-a ' }), ProjectScopeError);
  store.close();
}));

test('T-06: dry-run identity migration writes nothing and --apply preserves review_decisions', () => withTempDir((dir) => {
  const home = join(dir, 'home');
  const project = initTestProject(join(dir, 'repo'), home);
  const legacyDb = join(dir, 'legacy.db');
  const obsId = seedLegacyReviewDb(legacyDb, project.root);

  const before = { legacy: fileSha256(legacyDb), dest: fileSha256(project.databasePath) };
  const dry = spawnSync(process.execPath, nodeArgs(CLI, 'migrate-identity', '--dry-run', '--legacy-db', legacyDb), { cwd: project.root, env: cleanEnv(home), encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(fileSha256(legacyDb), before.legacy);
  assert.equal(fileSha256(project.databasePath), before.dest);

  const apply = spawnSync(process.execPath, nodeArgs(CLI, 'migrate-identity', '--apply', '--replace-empty-destination', '--legacy-db', legacyDb), { cwd: project.root, env: cleanEnv(home), encoding: 'utf8' });
  assert.equal(apply.status, 0, apply.stderr);
  const migrated = new MemoryStore(project.databasePath, { readOnly: true });
  try {
    assert.equal(migrated.getReviewDecision(obsId, project.projectId)?.decision, 'accepted');
  } finally {
    migrated.close();
  }
}));

test('T-07: public package entrypoint exports AgentMemoryPort surface and schema >= 6', () => {
  assert.ok(SCHEMA_VERSION >= 6);
  assert.equal(typeof AgentMemoryPort, 'function');
  assert.equal(typeof ProjectScopeError, 'function');
});
