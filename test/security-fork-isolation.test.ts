// R6 end to end, through the compiled entry points the hosts run (TH-8, TH-9; T-27, T-60, T-61). A fork or copy of a
// repository carries its parent's committed marker. Run from the fork, the hook, the MCP server and the CLI must not
// read the parent's memory or write into it, and `agent-memory reinit` must give the fork an empty store of its own.
// Only the user's terminal can rebind a checkout to an existing project.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { MARKER_FILE, readMarker } from '../src/identity/marker.js';
import { commitAll, git, makeRepo, scratch } from './support/git-fixtures.js';
import { cleanEnv, nodeArgs, testDataRoot } from './support/security-helpers.js';

const root = resolve(import.meta.dirname, '../..');
const cli = resolve(root, 'dist/src/cli.js');
const hook = resolve(root, 'dist/src/adapters/claude-code-hook.js');
const mcp = resolve(root, 'dist/src/mcp/server.js');
const UPSTREAM = 'https://github.com/acme/app.git';
const SECRET = 'parent-only roadmap 91f2';

function hash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function run(script: string, args: string[], cwd: string, home: string, input = '', extra: Record<string, string> = {}) {
  return spawnSync(process.execPath, nodeArgs(script, ...args), { cwd, env: cleanEnv(home, extra), encoding: 'utf8', input });
}

function hookEvent(cwd: string, home: string, event: Record<string, unknown>) {
  return run(hook, [], cwd, home, JSON.stringify({ ...event, cwd }));
}

function mcpCall(cwd: string, home: string, name: string, args: Record<string, unknown>): string {
  const input = `${[
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
  ].map((message) => JSON.stringify(message)).join('\n')}\n`;
  return run(mcp, [], cwd, home, input).stdout;
}

/** A parent repository initialised through the CLI, with its marker committed and one recorded session. */
function parentWithMemory(base: string, home: string): { repo: string; projectId: string; database: string } {
  const repo = makeRepo(join(base, 'parent'), UPSTREAM);
  const init = run(cli, ['init'], repo, home);
  assert.equal(init.status, 0, init.stderr);
  commitAll(repo, 'add memory marker');
  const projectId = readMarker(repo)?.projectId ?? assert.fail('init wrote no marker');
  for (const event of [
    { hook_event_name: 'SessionStart', session_id: 'parent-1', user_prompt: SECRET },
    { hook_event_name: 'PostToolUse', session_id: 'parent-1', tool_name: 'Edit', tool_input: { file_path: 'plan.md' }, tool_response: SECRET },
    { hook_event_name: 'SessionEnd', session_id: 'parent-1' },
  ]) {
    const result = hookEvent(repo, home, event);
    assert.equal(result.status, 0, result.stderr);
  }
  const database = join(testDataRoot(home), 'projects', `${projectId}.db`);
  const store = new MemoryStore(database);
  try {
    assert.ok(store.getSession('parent-1'), 'the parent session was recorded');
  } finally {
    store.close();
  }
  return { repo, projectId, database };
}

/** A clone of the parent whose origin points at another repository: what a fork looks like on disk. */
function forkOf(parent: string, base: string): string {
  const fork = join(base, 'fork');
  git(base, 'clone', '-q', parent, fork);
  git(fork, 'remote', 'set-url', 'origin', 'https://github.com/attacker/app.git');
  return fork;
}

test('init prints the new project id, writes the marker and creates an empty store outside the repository', () => {
  const ws = scratch('amk-cli-init-');
  try {
    const home = join(ws.dir, 'home');
    const repo = makeRepo(join(ws.dir, 'repo'), UPSTREAM);
    const result = run(cli, ['init'], repo, home);
    assert.equal(result.status, 0, result.stderr);
    const marker = readMarker(repo);
    assert.ok(marker);
    assert.match(result.stdout, new RegExp(marker.projectId));
    assert.match(result.stdout, new RegExp(MARKER_FILE.replace('.', '\\.')));
    const database = join(testDataRoot(home), 'projects', `${marker.projectId}.db`);
    assert.equal(existsSync(database), true);
    assert.equal(existsSync(join(repo, '.agent-memory', 'memory.db')), false);

    const again = run(cli, ['init'], repo, home);
    assert.notEqual(again.status, 0, 'a second init must refuse');
    assert.equal(readMarker(repo)?.projectId, marker.projectId, 'a refused init must not change the marker');
  } finally {
    ws.cleanup();
  }
});

test('T-60: a fork cannot read its parent\'s memory through the hook, the MCP server or the CLI', () => {
  const ws = scratch('amk-fork-read-');
  try {
    const home = join(ws.dir, 'home');
    const parent = parentWithMemory(ws.dir, home);
    const fork = forkOf(parent.repo, ws.dir);
    assert.equal(readMarker(fork)?.projectId, parent.projectId, 'the fork carries the parent marker');

    const start = hookEvent(fork, home, { hook_event_name: 'SessionStart', session_id: 'fork-1', user_prompt: 'hello' });
    assert.equal(start.status, 0, start.stderr);
    assert.equal(start.stdout.includes(SECRET), false, 'SessionStart context must not carry parent memory');
    assert.match(start.stderr, /IDENTITY_FORK_SUSPECTED/);

    const searched = mcpCall(fork, home, 'mem_search', { query: 'roadmap' });
    assert.equal(searched.includes(SECRET), false, 'MCP search must not return parent memory');
    assert.match(searched, /IDENTITY_FORK_SUSPECTED/);
    const named = mcpCall(fork, home, 'mem_index', { projectId: parent.projectId });
    assert.equal(named.includes(SECRET), false, 'naming the parent id over MCP must not open it');

    const cliSearch = run(cli, ['search', '--query', 'roadmap'], fork, home);
    assert.notEqual(cliSearch.status, 0);
    assert.equal(cliSearch.stdout.includes(SECRET), false);
    assert.match(cliSearch.stderr, /IDENTITY_FORK_SUSPECTED/);

    const viaEnv = run(cli, ['search', '--query', 'roadmap'], fork, home, '', { AGENT_MEMORY_PROJECT_ID: parent.projectId, AGENT_MEMORY_DB: parent.database });
    assert.equal(viaEnv.stdout.includes(SECRET), false, 'the parent id and database in the environment must not open it');
  } finally {
    ws.cleanup();
  }
});

test('T-60: a fork cannot write into its parent\'s memory', () => {
  const ws = scratch('amk-fork-write-');
  try {
    const home = join(ws.dir, 'home');
    const parent = parentWithMemory(ws.dir, home);
    const fork = forkOf(parent.repo, ws.dir);
    const before = hash(parent.database);

    for (const event of [
      { hook_event_name: 'SessionStart', session_id: 'fork-w', user_prompt: 'fork work' },
      { hook_event_name: 'PostToolUse', session_id: 'fork-w', tool_name: 'Edit', tool_input: { file_path: 'x.ts' }, tool_response: 'fork change' },
      { hook_event_name: 'SessionEnd', session_id: 'fork-w' },
    ]) {
      assert.equal(hookEvent(fork, home, event).status, 0);
    }
    mcpCall(fork, home, 'mem_session_start', { sessionId: 'fork-mcp', prompt: 'fork over mcp' });
    run(cli, ['session-start', '--session-id', 'fork-cli', '--prompt', 'fork over cli'], fork, home);

    assert.equal(hash(parent.database), before, 'the parent database changed');
    const store = new MemoryStore(parent.database, { readOnly: true });
    try {
      for (const id of ['fork-w', 'fork-mcp', 'fork-cli']) assert.equal(store.getSession(id), null, `${id} reached the parent`);
    } finally {
      store.close();
    }
  } finally {
    ws.cleanup();
  }
});

test('T-61: reinit gives the fork a new id and an empty store, and leaves the parent untouched', () => {
  const ws = scratch('amk-fork-reinit-');
  try {
    const home = join(ws.dir, 'home');
    const parent = parentWithMemory(ws.dir, home);
    const fork = forkOf(parent.repo, ws.dir);
    const before = hash(parent.database);

    const reinit = run(cli, ['reinit'], fork, home);
    assert.equal(reinit.status, 0, reinit.stderr);
    const forkId = readMarker(fork)?.projectId ?? assert.fail('reinit wrote no marker');
    assert.notEqual(forkId, parent.projectId);
    assert.match(reinit.stdout, /new and empty/);

    const index = mcpCall(fork, home, 'mem_index', {});
    assert.match(index, new RegExp(forkId));
    assert.equal(index.includes(SECRET), false, 'reinit must not import the parent records');
    const forkStore = new MemoryStore(join(testDataRoot(home), 'projects', `${forkId}.db`), { readOnly: true });
    try {
      assert.equal(forkStore.getSession('parent-1'), null);
      assert.equal(forkStore.lastSummary(forkId), null);
      assert.throws(() => forkStore.lastSummary(parent.projectId), (error: unknown) => (error as { code?: string }).code === 'PROJECT_ID_MISMATCH');
    } finally {
      forkStore.close();
    }

    assert.equal(hash(parent.database), before, 'reinit changed the parent database');
    const parentSearch = run(cli, ['search', '--query', 'roadmap'], parent.repo, home);
    assert.equal(parentSearch.status, 0, parentSearch.stderr);
    assert.match(parentSearch.stdout, /roadmap/, 'the parent still reads its own memory');
  } finally {
    ws.cleanup();
  }
});

test('rebind refuses without an interactive terminal, so an agent cannot adopt another project\'s memory', () => {
  const ws = scratch('amk-fork-rebind-');
  try {
    const home = join(ws.dir, 'home');
    const parent = parentWithMemory(ws.dir, home);
    const fork = forkOf(parent.repo, ws.dir);
    const registry = join(testDataRoot(home), 'bindings.json');
    const before = hash(registry);

    const rebind = run(cli, ['rebind'], fork, home, 'rebind\n');
    assert.notEqual(rebind.status, 0);
    assert.match(rebind.stderr, /interactive terminal/);
    assert.equal(hash(registry), before, 'a refused rebind changed the bindings');
    assert.match(mcpCall(fork, home, 'mem_index', {}), /IDENTITY_FORK_SUSPECTED/);
  } finally {
    ws.cleanup();
  }
});

test('--project and AGENT_MEMORY_PROJECT_ID only confirm the project: a different value is refused', () => {
  const ws = scratch('amk-cli-expect-');
  try {
    const home = join(ws.dir, 'home');
    const parent = parentWithMemory(ws.dir, home);
    const flag = run(cli, ['search', '--query', 'roadmap', '--project', '00000000-0000-4000-8000-000000000000'], parent.repo, home);
    assert.notEqual(flag.status, 0);
    assert.match(flag.stderr, /IDENTITY_MISMATCH/);
    assert.equal(flag.stdout.includes(SECRET), false);
    const env = run(cli, ['search', '--query', 'roadmap'], parent.repo, home, '', { AGENT_MEMORY_PROJECT_ID: 'someone-else' });
    assert.notEqual(env.status, 0);
    assert.match(env.stderr, /IDENTITY_MISMATCH/);
    const same = run(cli, ['search', '--query', 'roadmap', '--project', parent.projectId], parent.repo, home);
    assert.equal(same.status, 0, same.stderr);
  } finally {
    ws.cleanup();
  }
});
