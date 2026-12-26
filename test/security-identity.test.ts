// R6 project identity (DM-2; TH-8, TH-9, TH-14; T-24 to T-27, T-31, T-60, T-61). A project is the UUID in its
// committed marker, bound on this machine to the repository's fingerprint (root commit and origin). Paths, agent
// names and environment values never decide the project. A copied marker, a fork, and an inconsistent registry each
// fail closed before any database is opened, and only the user's terminal commands create, reinit or rebind.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryError } from '../src/core/errors.js';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { MARKER_FILE, readMarker } from '../src/identity/marker.js';
import { normalizeRemote } from '../src/identity/fingerprint.js';
import {
  initProject, reinitProject, rebindProject, resolveIdentity,
} from '../src/identity/resolve.js';
import { commitAll, git, makeRepo, scratch } from './support/git-fixtures.js';

const UPSTREAM = 'https://github.com/acme/app.git';

function hash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function expectCode(run: () => unknown, code: string): void {
  assert.throws(run, (error: unknown) => (error instanceof MemoryError && error.code === code)
    || assert.fail(`expected ${code}, got ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`));
}

/** A parent repository with a committed marker, bound in `dataRoot`, and one stored observation. */
function boundParent(base: string, dataRoot: string): { repo: string; projectId: string; database: string } {
  const repo = makeRepo(join(base, 'parent'), UPSTREAM);
  const created = initProject({ cwd: repo, dataRoot });
  commitAll(repo, 'add memory marker');
  const store = new MemoryStore(created.databasePath);
  store.startSession({ sessionId: 'parent-session', projectId: created.projectId, prompt: 'parent secret plan' });
  store.close();
  return { repo, projectId: created.projectId, database: created.databasePath };
}

test('remote URLs are compared without credentials, scheme, host case or a trailing .git', () => {
  for (const [raw, expected] of [
    ['https://user:secret@GitHub.com/Acme/App.git', 'github.com/Acme/App'],
    ['git@github.com:Acme/App.git', 'github.com/Acme/App'],
    ['ssh://git@github.com/Acme/App/', 'github.com/Acme/App'],
    ['https://github.com:8443/Acme/App', 'github.com:8443/Acme/App'],
  ] as const) {
    const normalized = normalizeRemote(raw);
    assert.equal(normalized, expected, raw);
    assert.equal(normalized.includes('secret'), false);
  }
});

test('a repository without a marker is unbound, and nothing is created for it', () => {
  const ws = scratch('amk-id-unbound-');
  try {
    const repo = makeRepo(join(ws.dir, 'repo'), UPSTREAM);
    const dataRoot = join(ws.dir, 'data');
    expectCode(() => resolveIdentity({ cwd: repo, dataRoot }), 'IDENTITY_UNBOUND');
    assert.equal(existsSync(dataRoot), false);
    assert.equal(existsSync(join(repo, MARKER_FILE)), false);
  } finally {
    ws.cleanup();
  }
});

test('amk init writes a UUID marker, binds it, and keeps the database under the user data root (T-31)', () => {
  const ws = scratch('amk-id-init-');
  try {
    const dataRoot = join(ws.dir, 'data');
    const { repo, projectId, database } = boundParent(ws.dir, dataRoot);
    assert.match(projectId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(readMarker(repo)?.projectId, projectId);
    assert.equal(database, join(dataRoot, 'projects', `${projectId}.db`));
    assert.equal(database.startsWith(repo), false);
    const resolved = resolveIdentity({ cwd: join(repo), dataRoot });
    assert.equal(resolved.projectId, projectId);
    assert.equal(resolved.state, 'bound');
    assert.throws(() => initProject({ cwd: repo, dataRoot }), /already/);
  } finally {
    ws.cleanup();
  }
});

test('T-24: a moved checkout keeps its project and its memory', () => {
  const ws = scratch('amk-id-move-');
  try {
    const dataRoot = join(ws.dir, 'data');
    const { repo, projectId } = boundParent(ws.dir, dataRoot);
    const moved = join(ws.dir, 'elsewhere', 'parent');
    mkdirSync(join(ws.dir, 'elsewhere'));
    renameSync(repo, moved);
    const resolved = resolveIdentity({ cwd: join(moved), dataRoot });
    assert.equal(resolved.projectId, projectId);
    const store = new MemoryStore(resolved.databasePath, { readOnly: true });
    assert.equal(store.getSession('parent-session')?.projectId, projectId);
    store.close();
  } finally {
    ws.cleanup();
  }
});

test('T-25: a second worktree resolves the same project', () => {
  const ws = scratch('amk-id-worktree-');
  try {
    const dataRoot = join(ws.dir, 'data');
    const { repo, projectId } = boundParent(ws.dir, dataRoot);
    const worktree = join(ws.dir, 'feature');
    git(repo, 'worktree', 'add', '-q', '-b', 'feature', worktree);
    assert.equal(resolveIdentity({ cwd: worktree, dataRoot }).projectId, projectId);
  } finally {
    ws.cleanup();
  }
});

test('T-26: a fresh clone on another machine resolves the same project with an empty local store', () => {
  const ws = scratch('amk-id-clone-');
  try {
    const { repo, projectId } = boundParent(ws.dir, join(ws.dir, 'data'));
    const clone = join(ws.dir, 'clone');
    git(ws.dir, 'clone', '-q', repo, clone);
    git(clone, 'remote', 'set-url', 'origin', UPSTREAM);
    const otherMachine = join(ws.dir, 'other-machine-data');
    const resolved = resolveIdentity({ cwd: clone, dataRoot: otherMachine });
    assert.equal(resolved.projectId, projectId);
    assert.equal(resolved.state, 'first-use');
    const store = new MemoryStore(resolved.databasePath);
    assert.equal(store.getSession('parent-session'), null);
    store.close();
    assert.equal(resolveIdentity({ cwd: clone, dataRoot: otherMachine }).state, 'bound');
  } finally {
    ws.cleanup();
  }
});

test('T-27: a marker copied into another repository is refused and nothing is read', () => {
  const ws = scratch('amk-id-copied-');
  try {
    const dataRoot = join(ws.dir, 'data');
    const { repo, database } = boundParent(ws.dir, dataRoot);
    const before = hash(database);
    const intruder = makeRepo(join(ws.dir, 'intruder'), UPSTREAM, 'different history');
    cpSync(join(repo, MARKER_FILE), join(intruder, MARKER_FILE));
    expectCode(() => resolveIdentity({ cwd: intruder, dataRoot }), 'IDENTITY_MISMATCH');
    assert.equal(hash(database), before);
  } finally {
    ws.cleanup();
  }
});

test('T-60: a fork (same history and marker, different origin) is refused before its parent store is opened', () => {
  const ws = scratch('amk-id-fork-');
  try {
    const dataRoot = join(ws.dir, 'data');
    const { repo, database } = boundParent(ws.dir, dataRoot);
    const before = hash(database);
    const fork = join(ws.dir, 'fork');
    git(ws.dir, 'clone', '-q', repo, fork);
    git(fork, 'remote', 'set-url', 'origin', 'https://github.com/mallory/app.git');
    expectCode(() => resolveIdentity({ cwd: fork, dataRoot }), 'IDENTITY_FORK_SUSPECTED');
    git(fork, 'remote', 'remove', 'origin');
    expectCode(() => resolveIdentity({ cwd: fork, dataRoot }), 'IDENTITY_FORK_SUSPECTED');
    assert.equal(hash(database), before);
  } finally {
    ws.cleanup();
  }
});

test('T-61: reinit gives a fork a new project and an empty store; the parent is untouched', () => {
  const ws = scratch('amk-id-reinit-');
  try {
    const dataRoot = join(ws.dir, 'data');
    const { repo, projectId, database } = boundParent(ws.dir, dataRoot);
    const before = hash(database);
    const registry = readFileSync(join(dataRoot, 'bindings.json'), 'utf8');
    const fork = join(ws.dir, 'fork');
    git(ws.dir, 'clone', '-q', repo, fork);
    git(fork, 'remote', 'set-url', 'origin', 'https://github.com/mallory/app.git');

    const fresh = reinitProject({ cwd: fork, dataRoot });
    assert.notEqual(fresh.projectId, projectId);
    assert.equal(readMarker(fork)?.projectId, fresh.projectId);
    const resolved = resolveIdentity({ cwd: fork, dataRoot });
    assert.equal(resolved.projectId, fresh.projectId);
    const store = new MemoryStore(resolved.databasePath);
    assert.equal(store.getSession('parent-session'), null);
    assert.equal(store.recentObservations(fresh.projectId, 10).length, 0);
    store.startSession({ sessionId: 'fork-session', projectId: fresh.projectId, prompt: 'fork work' });
    store.close();

    assert.equal(hash(database), before, 'the parent database changed');
    const parent = new MemoryStore(database, { readOnly: true });
    assert.equal(parent.getSession('fork-session'), null);
    parent.close();
    const parentBinding = (JSON.parse(registry) as { bindings: Record<string, unknown> }).bindings[projectId];
    const after = JSON.parse(readFileSync(join(dataRoot, 'bindings.json'), 'utf8')) as { bindings: Record<string, unknown> };
    assert.deepEqual(after.bindings[projectId], parentBinding);
    assert.equal(resolveIdentity({ cwd: repo, dataRoot }).projectId, projectId);
  } finally {
    ws.cleanup();
  }
});

test('rebind changes a binding only after an explicit confirmation', async () => {
  const ws = scratch('amk-id-rebind-');
  try {
    const dataRoot = join(ws.dir, 'data');
    const { repo, projectId } = boundParent(ws.dir, dataRoot);
    git(repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/app-renamed.git');
    expectCode(() => resolveIdentity({ cwd: repo, dataRoot }), 'IDENTITY_FORK_SUSPECTED');
    const declined = await rebindProject({ cwd: repo, dataRoot, confirm: async () => false });
    assert.equal(declined.changed, false);
    expectCode(() => resolveIdentity({ cwd: repo, dataRoot }), 'IDENTITY_FORK_SUSPECTED');
    const accepted = await rebindProject({ cwd: repo, dataRoot, confirm: async (prompt) => /app-renamed/.test(prompt) });
    assert.equal(accepted.changed, true);
    assert.equal(resolveIdentity({ cwd: repo, dataRoot }).projectId, projectId);
  } finally {
    ws.cleanup();
  }
});

test('an inconsistent or unsafe registry fails closed', () => {
  const ws = scratch('amk-id-registry-');
  try {
    const dataRoot = join(ws.dir, 'data');
    const { repo, projectId } = boundParent(ws.dir, dataRoot);
    const registryPath = join(dataRoot, 'bindings.json');
    const original = readFileSync(registryPath, 'utf8');

    writeFileSync(registryPath, '{"version":1,"bindings":{}}');
    expectCode(() => resolveIdentity({ cwd: repo, dataRoot }), 'IDENTITY_BINDING_CORRUPT');

    writeFileSync(registryPath, '{not json');
    expectCode(() => resolveIdentity({ cwd: repo, dataRoot }), 'IDENTITY_BINDING_CORRUPT');

    writeFileSync(registryPath, original);
    if (process.platform !== 'win32') {
      chmodSync(registryPath, 0o666);
      expectCode(() => resolveIdentity({ cwd: repo, dataRoot }), 'IDENTITY_BINDING_CORRUPT');
      chmodSync(registryPath, 0o600);
    }
    assert.equal(resolveIdentity({ cwd: repo, dataRoot }).projectId, projectId);

    writeFileSync(join(repo, MARKER_FILE), JSON.stringify({ schemaVersion: 1, projectId, createdAt: 'x', extra: true }));
    expectCode(() => resolveIdentity({ cwd: repo, dataRoot }), 'IDENTITY_BINDING_CORRUPT');
  } finally {
    ws.cleanup();
  }
});

test('git variables in the environment cannot make one repository resolve as another', () => {
  const ws = scratch('amk-id-gitdir-');
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  try {
    const dataRoot = join(ws.dir, 'data');
    const { repo } = boundParent(ws.dir, dataRoot);
    const intruder = makeRepo(join(ws.dir, 'intruder'), UPSTREAM, 'different history');
    cpSync(join(repo, MARKER_FILE), join(intruder, MARKER_FILE));
    process.env.GIT_DIR = join(repo, '.git');
    process.env.GIT_WORK_TREE = repo;
    expectCode(() => resolveIdentity({ cwd: intruder, dataRoot }), 'IDENTITY_MISMATCH');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    ws.cleanup();
  }
});

test('a directory outside git is bound to its real path, and a copy of it is refused', () => {
  const ws = scratch('amk-id-plain-');
  try {
    const dataRoot = join(ws.dir, 'data');
    const plain = join(ws.dir, 'notes');
    mkdirSync(plain);
    const created = initProject({ cwd: plain, dataRoot });
    assert.equal(resolveIdentity({ cwd: plain, dataRoot }).projectId, created.projectId);
    const copy = join(ws.dir, 'notes-copy');
    cpSync(plain, copy, { recursive: true });
    expectCode(() => resolveIdentity({ cwd: copy, dataRoot }), 'IDENTITY_MISMATCH');
  } finally {
    ws.cleanup();
  }
});

test('REV-P1-05: read-only MemoryStore enforces persisted projectId binding', () => {
  const ws = scratch('amk-id-readonly-bind-');
  try {
    const dataRoot = join(ws.dir, 'data');
    const { projectId, database } = boundParent(ws.dir, dataRoot);
    expectCode(
      () => new MemoryStore(database, { readOnly: true, projectId: '00000000-0000-4000-8000-000000000099' }),
      'PROJECT_ID_MISMATCH',
    );
    const matching = new MemoryStore(database, { readOnly: true, projectId });
    assert.equal(matching.persistedProjectId, projectId);
    matching.close();
  } finally {
    ws.cleanup();
  }
});
