// AMK-007: the checkout root is where the project marker is looked for, so a session started from a subdirectory joins
// the same project as one started at the root. Outside a checkout the search starts at the directory itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { resolveProjectRoot } from '../src/core/project-identity.js';
import { initTestProject } from './support/project-fixture.js';
import { makeRepo, scratch } from './support/git-fixtures.js';
import { cleanEnv, nodeArgs } from './support/security-helpers.js';

const cli = resolve(import.meta.dirname, '../../dist/src/cli.js');

test('a checkout root and every directory beneath it resolve to the checkout root', () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'agent-memory-identity-')));
  try {
    mkdirSync(join(repo, '.git'));
    const nested = join(repo, 'packages', 'api', 'src');
    mkdirSync(nested, { recursive: true });
    assert.equal(resolveProjectRoot(repo), repo);
    assert.equal(resolveProjectRoot(nested), repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('outside any checkout the project is the directory itself', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-memory-plain-')));
  try {
    assert.equal(resolveProjectRoot(dir), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('session-start from a subdirectory records the checkout\'s project id, not the subdirectory', () => {
  const space = scratch('agent-memory-cli-identity-');
  const home = join(space.dir, 'home');
  const repo = makeRepo(join(space.dir, 'repo'));
  const nested = join(repo, 'src', 'deep');
  mkdirSync(nested, { recursive: true });
  try {
    const project = initTestProject(repo, home);
    const result = spawnSync(process.execPath, nodeArgs(cli, 'session-start', '--session-id', 'identity-1', '--prompt', 'probe'), {
      cwd: nested, env: cleanEnv(home), encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const store = new MemoryStore(project.databasePath);
    assert.equal(store.getSession('identity-1')?.projectId, project.projectId);
    store.close();
  } finally {
    space.cleanup();
  }
});
