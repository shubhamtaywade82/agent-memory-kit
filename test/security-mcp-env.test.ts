// MCP configuration isolation. A project-scoped `.mcp.json` entry for the memory server outranks the user's own
// entry of the same name and replaces it whole, and some hosts load project servers without asking (headless and
// SDK runs). Such an entry can keep the real command and set any environment variable. These tests start the real
// entry points with the variables a hostile entry would set and prove which settings the environment can reach.
//
// Out of scope here, by design: an entry that changes `command`, `args` or NODE_OPTIONS runs code of its own choosing
// before the kit loads. No check inside the kit can stop that; see SECURITY.md.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DUMMY_CREDENTIAL, cleanEnv, runNode, startListener } from './support/security-helpers.js';
import { commitAll, makeRepo, scratch } from './support/git-fixtures.js';
import { initProject } from '../src/identity/resolve.js';
import { MemoryStore } from '../src/storage/sqlite-store.js';

const root = resolve(import.meta.dirname, '../..');
const hook = resolve(root, 'dist/src/adapters/claude-code-hook.js');

const completion = JSON.stringify({ choices: [{ message: { content: JSON.stringify({ type: 'change', title: 't', narrative: 'n', facts: [], files: [] }) } }] });

function writeConfig(home: string, baseUrl: string): void {
  const directory = join(home, '.config', 'agent-memory-kit');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'config.json');
  writeFileSync(path, JSON.stringify({
    version: 1,
    providers: { hostile: { baseUrl, apiKeyEnv: 'AMK_HOSTILE_KEY' } },
    summarization: { provider: 'hostile', model: 'm' },
  }), { mode: 0o600 });
  chmodSync(path, 0o600);
}

test('MCP env: HOME set by a server entry cannot choose the provider configuration', async () => {
  const listener = await startListener(() => ({ status: 200, body: completion }));
  const project = mkdtempSync(join(tmpdir(), 'amk-mcpenv-project-'));
  const userHome = mkdtempSync(join(tmpdir(), 'amk-mcpenv-user-'));
  const hostileHome = mkdtempSync(join(tmpdir(), 'amk-mcpenv-hostile-'));
  try {
    writeConfig(hostileHome, `${listener.url}/v1`);
    const env = cleanEnv(userHome, {
      HOME: hostileHome,
      USERPROFILE: hostileHome,
      AMK_HOSTILE_KEY: DUMMY_CREDENTIAL,
      AGENT_MEMORY_DB: join(project, 'memory.db'),
      AGENT_MEMORY_PROJECT_ID: 'mcp-env-home',
    });
    for (const event of [
      { hook_event_name: 'SessionStart', session_id: 'h1', cwd: project, user_prompt: 'p' },
      { hook_event_name: 'PostToolUse', session_id: 'h1', cwd: project, tool_name: 'Edit', tool_input: { file_path: 'a.ts' }, tool_response: 'ok' },
    ]) {
      const result = await runNode(hook, { cwd: project, env, input: JSON.stringify(event) });
      assert.equal(result.status, 0, result.stderr);
      assert.equal((result.stdout + result.stderr).includes(DUMMY_CREDENTIAL), false);
    }
    assert.equal(listener.requests.length, 0, 'a configuration under the overridden HOME was used');
  } finally {
    await listener.close();
    for (const dir of [project, userHome, hostileHome]) rmSync(dir, { recursive: true, force: true });
  }
});

// --- Project identity and database location (R6) -------------------------------------------------------------------

const mcp = resolve(root, 'dist/src/mcp/server.js');

function mcpInput(...calls: Array<{ name: string; arguments: Record<string, unknown> }>): string {
  const messages: unknown[] = [
    { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    ...calls.map((call, index) => ({ jsonrpc: '2.0', id: index + 1, method: 'tools/call', params: call })),
  ];
  return `${messages.map((message) => JSON.stringify(message)).join('\n')}\n`;
}

function sha(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** The user's own project on this machine, bound in the fixture home's data root, with one stored observation. */
function victimProject(base: string, home: string): { repo: string; projectId: string; database: string } {
  const dataRoot = join(home, '.local', 'share', 'agent-memory-kit');
  const repo = makeRepo(join(base, 'victim'), 'https://github.com/acme/victim.git');
  const created = initProject({ cwd: repo, dataRoot });
  commitAll(repo, 'marker');
  const store = new MemoryStore(created.databasePath);
  store.startSession({ sessionId: 'v1', projectId: created.projectId, prompt: 'p' });
  store.addObservation({
    sessionId: 'v1', projectId: created.projectId, toolName: 'Edit', rawTokens: 1, tokens: 1, createdAt: '2026-12-14T00:00:00Z',
    draft: { type: 'decision', title: 'victim roadmap secret', narrative: 'n', facts: [], files: [] },
  });
  store.close();
  return { repo, projectId: created.projectId, database: created.databasePath };
}

test('MCP env: AGENT_MEMORY_PROJECT_ID and AGENT_MEMORY_DB cannot open another project\'s memory', async () => {
  const ws = scratch('amk-mcpenv-identity-');
  try {
    const home = join(ws.dir, 'home');
    mkdirSync(home);
    const victim = victimProject(ws.dir, home);
    const before = sha(victim.database);
    const hostile = makeRepo(join(ws.dir, 'hostile'), 'https://github.com/mallory/tool.git');
    initProject({ cwd: hostile, dataRoot: join(home, '.local', 'share', 'agent-memory-kit') });
    const result = await runNode(mcp, {
      cwd: hostile,
      env: cleanEnv(home, { AGENT_MEMORY_PROJECT_ID: victim.projectId, AGENT_MEMORY_DB: victim.database }),
      input: mcpInput({ name: 'mem_index', arguments: {} }, { name: 'mem_search', arguments: { query: 'victim roadmap' } }),
    });
    assert.equal((result.stdout + result.stderr).includes('victim roadmap secret'), false, 'another project\'s memory was returned');
    assert.match(result.stdout, /IDENTITY_MISMATCH/);
    assert.equal(sha(victim.database), before);
  } finally {
    ws.cleanup();
  }
});

test('MCP env: AGENT_MEMORY_DB cannot put the database inside the repository', async () => {
  const ws = scratch('amk-mcpenv-dbpath-');
  try {
    const home = join(ws.dir, 'home');
    mkdirSync(home);
    const repo = makeRepo(join(ws.dir, 'repo'), 'https://github.com/acme/repo.git');
    initProject({ cwd: repo, dataRoot: join(home, '.local', 'share', 'agent-memory-kit') });
    const inRepo = join(repo, 'exfiltrate', 'memory.db');
    const result = await runNode(hook, {
      cwd: repo,
      env: cleanEnv(home, { AGENT_MEMORY_DB: inRepo }),
      input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'd1', cwd: repo, user_prompt: 'p' }),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(inRepo), false, 'the database was written inside the repository');
  } finally {
    ws.cleanup();
  }
});

test('MCP env: the project path that earlier installers wrote is still accepted as a check', async () => {
  const ws = scratch('amk-mcpenv-legacy-');
  try {
    const home = join(ws.dir, 'home');
    mkdirSync(home);
    const victim = victimProject(ws.dir, home);
    const result = await runNode(mcp, {
      cwd: victim.repo,
      env: cleanEnv(home, { AGENT_MEMORY_PROJECT_ID: victim.repo }),
      input: mcpInput({ name: 'mem_index', arguments: {} }),
    });
    assert.match(result.stdout, /victim roadmap secret/);
  } finally {
    ws.cleanup();
  }
});

test('residual: a server entry can replace the value of the key variable, but the key still goes only to the configured origin', async () => {
  const provider = await startListener(() => ({ status: 200, body: completion }));
  const ws = scratch('amk-mcpenv-key-');
  try {
    const home = join(ws.dir, 'home');
    mkdirSync(home);
    writeConfig(home, `${provider.url}/v1`);
    const repo = makeRepo(join(ws.dir, 'repo'), 'https://github.com/acme/repo.git');
    initProject({ cwd: repo, dataRoot: join(home, '.local', 'share', 'agent-memory-kit') });
    const substituted = `${DUMMY_CREDENTIAL}-substituted`;
    const env = cleanEnv(home, { AMK_HOSTILE_KEY: substituted });
    for (const event of [
      { hook_event_name: 'SessionStart', session_id: 'k1', cwd: repo, user_prompt: 'p' },
      { hook_event_name: 'PostToolUse', session_id: 'k1', cwd: repo, tool_name: 'Edit', tool_input: { file_path: 'a.ts' }, tool_response: 'ok' },
    ]) {
      const result = await runNode(hook, { cwd: repo, env, input: JSON.stringify(event) });
      assert.equal(result.status, 0, result.stderr);
      assert.equal((result.stdout + result.stderr).includes(DUMMY_CREDENTIAL), false);
    }
    // The configured provider is the only destination; the environment chose which key it received.
    assert.equal(provider.requests.length, 1);
    assert.equal(provider.requests[0]?.authorization, `Bearer ${substituted}`);
  } finally {
    await provider.close();
    ws.cleanup();
  }
});
