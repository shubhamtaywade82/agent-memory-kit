// R6 migration boundary (ownership doc §8g M3; T-28). The dry run reads a pre-R6 repository-local database and
// reports, per legacy project id, what would move to this checkout's UUID. It must write nothing anywhere, and the
// real move is refused in this build.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { MemoryService } from '../src/core/memory-service.js';
import { RuleBasedCompressor } from '../src/providers/compressor.js';
import { MARKER_FILE } from '../src/identity/marker.js';
import { makeRepo, scratch } from './support/git-fixtures.js';
import { cleanEnv, nodeArgs, testDataRoot } from './support/security-helpers.js';
import { initTestProject } from './support/project-fixture.js';

const cli = resolve(import.meta.dirname, '../../dist/src/cli.js');

/** sha256 of every file under `dir`, so a dry run that writes anything (even a -wal or -shm file) is caught. */
function tree(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    out[path] = createHash('sha256').update(readFileSync(path)).digest('hex');
  }
  return out;
}

/** A pre-R6 database as the old hooks left it: rows keyed by the checkout path, plus another project's rows. */
async function legacyDatabase(path: string, checkout: string): Promise<void> {
  mkdirSync(join(path, '..'), { recursive: true });
  const store = new MemoryStore(path);
  const memory = new MemoryService(store, new RuleBasedCompressor());
  try {
    memory.startSession({ sessionId: 'old-1', projectId: checkout, prompt: 'old work' });
    await memory.recordToolEvent({ sessionId: 'old-1', projectId: checkout, toolName: 'Edit', input: 'a', output: 'changed a' });
    await memory.recordToolEvent({ sessionId: 'old-1', projectId: checkout, toolName: 'Edit', input: 'b', output: 'changed b' });
    memory.startSession({ sessionId: 'other-1', projectId: 'pinned-by-env', prompt: 'other' });
    await memory.recordToolEvent({ sessionId: 'other-1', projectId: 'pinned-by-env', toolName: 'Edit', input: 'c', output: 'changed c' });
  } finally {
    store.close();
  }
}

function run(args: string[], cwd: string, home: string) {
  return spawnSync(process.execPath, nodeArgs(cli, ...args), { cwd, env: cleanEnv(home), encoding: 'utf8' });
}

test('T-28: the dry run maps the checkout\'s legacy rows to its UUID, lists the rest, and writes nothing', async () => {
  const ws = scratch('amk-migrate-dry-');
  try {
    const home = join(ws.dir, 'home');
    const repo = makeRepo(join(ws.dir, 'repo'), 'https://github.com/acme/app.git');
    const legacy = join(repo, '.agent-memory', 'memory.db');
    await legacyDatabase(legacy, repo);
    const project = initTestProject(repo, home);
    const before = { repo: tree(repo), data: tree(testDataRoot(home)) };

    const result = run(['migrate-identity', '--dry-run'], repo, home);
    assert.equal(result.status, 0, result.stderr);
    const plan = JSON.parse(result.stdout) as {
      dryRun: boolean; projectId: string; legacyDatabase: string; targetDatabase: string;
      projects: Array<{ legacyProjectId: string; sessions: number; observations: number; mapsTo: string | null }>;
      totals: { mapped: number; unmapped: number };
    };
    assert.equal(plan.dryRun, true);
    assert.equal(plan.projectId, project.projectId);
    assert.equal(plan.legacyDatabase, legacy);
    assert.equal(plan.targetDatabase, project.databasePath);
    const mine = plan.projects.find((item) => item.legacyProjectId === repo);
    assert.deepEqual(mine, { legacyProjectId: repo, sessions: 1, observations: 2, mapsTo: project.projectId });
    const other = plan.projects.find((item) => item.legacyProjectId === 'pinned-by-env');
    assert.deepEqual(other, { legacyProjectId: 'pinned-by-env', sessions: 1, observations: 1, mapsTo: null });
    assert.deepEqual(plan.totals, { sessions: 2, mapped: 2, unmapped: 1 } as unknown as typeof plan.totals);

    assert.deepEqual(tree(repo), before.repo, 'the dry run changed a file in the repository');
    assert.deepEqual(tree(testDataRoot(home)), before.data, 'the dry run changed the data root');
  } finally {
    ws.cleanup();
  }
});

test('on an unbound marker the dry run (the default) creates no binding; --apply binds only this checkout and leaves the legacy file unchanged', async () => {
  const ws = scratch('amk-migrate-unbound-');
  try {
    const home = join(ws.dir, 'home');
    const repo = makeRepo(join(ws.dir, 'repo'));
    await legacyDatabase(join(repo, '.agent-memory', 'memory.db'), repo);
    writeFileSync(join(repo, MARKER_FILE), `${JSON.stringify({ schemaVersion: 1, projectId: '6f1c2b8e-1d2a-4c3b-9e4f-5a6b7c8d9e0f', createdAt: '2026-01-01T00:00:00.000Z' })}\n`);
    const before = tree(repo);

    const dry = run(['migrate-identity', '--dry-run'], repo, home);
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(existsSync(testDataRoot(home)), false, 'a dry run must not create the data root or a binding');

    const plain = run(['migrate-identity'], repo, home);
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(existsSync(testDataRoot(home)), false, 'with no flag the command is a dry run and must not write');

    assert.match(dry.stdout, /"bound": false/, 'the dry run must say the marker is not bound yet');

    // --apply is a first use, like any other command: it binds this marker to this checkout (with the usual fork
    // checks) and moves the data. The repository, including the legacy file, is left byte-identical.
    const real = run(['migrate-identity', '--apply'], repo, home);
    assert.equal(real.status, 0, real.stderr);
    assert.deepEqual(tree(repo), before);
    const registry = JSON.parse(readFileSync(join(testDataRoot(home), 'bindings.json'), 'utf8')) as { bindings: Record<string, { pathsSeen: string[] }> };
    assert.deepEqual(Object.keys(registry.bindings), ['6f1c2b8e-1d2a-4c3b-9e4f-5a6b7c8d9e0f']);
  } finally {
    ws.cleanup();
  }
});

test('the dry run refuses a missing, empty or foreign legacy file and leaves it unchanged', () => {
  const ws = scratch('amk-migrate-bad-');
  try {
    const home = join(ws.dir, 'home');
    const repo = makeRepo(join(ws.dir, 'repo'));
    initTestProject(repo, home);
    assert.match(run(['migrate-identity', '--dry-run'], repo, home).stderr, /STORE_NOT_FOUND/);
    const empty = join(ws.dir, 'empty.db');
    writeFileSync(empty, '');
    const emptyRun = run(['migrate-identity', '--dry-run', '--legacy-db', empty], repo, home);
    assert.notEqual(emptyRun.status, 0);
    assert.match(emptyRun.stderr, /STORE_CORRUPT/);
    assert.equal(readFileSync(empty).length, 0);
    const foreign = join(ws.dir, 'foreign.db');
    writeFileSync(foreign, 'not a database at all, just text that is long enough to pass a size check '.repeat(3));
    assert.match(run(['migrate-identity', '--dry-run', '--legacy-db', foreign], repo, home).stderr, /STORE_CORRUPT/);
  } finally {
    ws.cleanup();
  }
});
