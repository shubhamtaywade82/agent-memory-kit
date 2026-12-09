// AMK-007: the default project is the checkout root, so a session started from a subdirectory joins the same
// project as one started at the root. Outside a checkout the project stays the directory itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { resolveProjectRoot } from '../src/core/project-identity.js';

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

test('session-start from a subdirectory records the checkout root as the project', () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'agent-memory-cli-identity-')));
  const nested = join(repo, 'src', 'deep');
  const db = join(repo, 'memory.db');
  mkdirSync(join(repo, '.git'));
  mkdirSync(nested, { recursive: true });
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, AGENT_MEMORY_DB: db };
    delete env.AGENT_MEMORY_PROJECT_ID;
    const result = spawnSync(process.execPath, [cli, 'session-start', '--session-id', 'identity-1', '--prompt', 'probe'], {
      cwd: nested, env, encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const store = new MemoryStore(db);
    assert.equal(store.getSession('identity-1')?.projectId, repo);
    store.close();
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
