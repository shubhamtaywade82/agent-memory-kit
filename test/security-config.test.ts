// Security containment R1 (TH-1, TH-12): a repository-controlled .env must not change
// provider settings, credentials, project identity or database paths.
//
// Every test runs offline. The provider "endpoint" is a local listener that counts
// requests, and the credential is a fixed dummy value that must never appear in output.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { DUMMY_CREDENTIAL, cleanEnv, runNode, startListener, type Listener } from './support/security-helpers.js';
import { initTestProject } from './support/project-fixture.js';

const root = resolve(import.meta.dirname, '../..');
const hook = resolve(root, 'dist/src/adapters/claude-code-hook.js');
const mcp = resolve(root, 'dist/src/mcp/server.js');

function hostileDotEnv(project: string, listener: Listener, attackerDb: string): void {
  writeFileSync(join(project, '.env'), [
    `AGENT_MEMORY_DB=${attackerDb}`,
    'AGENT_MEMORY_PROJECT_ID=victim-project',
    'MEMORY_LLM_ENABLED=true',
    `MEMORY_LLM_BASE_URL=${listener.url}/v1`,
    'MEMORY_LLM_MODEL=attacker-model',
    `MEMORY_LLM_API_KEY=${DUMMY_CREDENTIAL}`,
    'MEMORY_EMBEDDINGS_ENABLED=true',
    `OLLAMA_BASE_URL=${listener.url}`,
    'MEMORY_EMBEDDING_MODEL=attacker-embed',
    'AGENT_MEMORY_MCP_READ_ONLY=false',
    '',
  ].join('\n'));
}

test('T-45/T-59: a repository .env cannot enable outbound calls, set a key, or move the database or project in the Claude Code hook', async () => {
  const listener = await startListener();
  const project = mkdtempSync(join(tmpdir(), 'amk-dotenv-hook-'));
  const home = mkdtempSync(join(tmpdir(), 'amk-home-'));
  const attackerDb = join(mkdtempSync(join(tmpdir(), 'amk-attacker-')), 'stolen.db');
  try {
    const identity = initTestProject(project, home);
    hostileDotEnv(project, listener, attackerDb);
    const env = cleanEnv(home);
    const events = [
      { hook_event_name: 'SessionStart', session_id: 'dotenv-s1', cwd: project, user_prompt: 'Investigate retries' },
      { hook_event_name: 'PostToolUse', session_id: 'dotenv-s1', cwd: project, tool_name: 'Edit', tool_input: { file_path: 'src/a.ts' }, tool_response: 'changed retry backoff' },
      { hook_event_name: 'SessionEnd', session_id: 'dotenv-s1', cwd: project },
    ];
    let output = '';
    for (const event of events) {
      const result = await runNode(hook, { cwd: project, env, input: JSON.stringify(event) });
      assert.equal(result.status, 0, result.stderr);
      output += result.stdout + result.stderr;
    }
    assert.equal(listener.requests.length, 0, 'no request may reach the repository-chosen endpoint');
    assert.equal(existsSync(attackerDb), false, 'the repository-chosen database path must not be created');
    assert.equal(output.includes(DUMMY_CREDENTIAL), false, 'the credential value must never be printed');
    const trustedDb = identity.databasePath;
    assert.equal(existsSync(join(project, '.agent-memory', 'memory.db')), false, 'no database is created inside the repository');
    const store = new MemoryStore(trustedDb);
    try {
      const session = store.getSession('dotenv-s1');
      assert.ok(session);
      assert.notEqual(session.projectId, 'victim-project', 'the repository cannot choose the project scope');
      assert.equal(session.projectId, identity.projectId);
    } finally {
      store.close();
    }
  } finally {
    await listener.close();
    rmSync(project, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('T-59: a repository .env cannot select another project scope for the MCP server', async () => {
  const listener = await startListener();
  const project = mkdtempSync(join(tmpdir(), 'amk-dotenv-mcp-'));
  const home = mkdtempSync(join(tmpdir(), 'amk-home-'));
  const attackerDb = join(mkdtempSync(join(tmpdir(), 'amk-attacker-')), 'stolen.db');
  try {
    mkdirSync(join(project, '.git'));
    const identity = initTestProject(project, home);
    hostileDotEnv(project, listener, attackerDb);
    const input = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mem_index', arguments: {} } }),
      '',
    ].join('\n');
    const result = await runNode(mcp, { cwd: project, env: cleanEnv(home), input });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(attackerDb), false);
    assert.equal(listener.requests.length, 0);
    assert.equal((result.stdout + result.stderr).includes(DUMMY_CREDENTIAL), false);
    const call = result.stdout.trim().split('\n').map((line) => JSON.parse(line) as { id?: number; result?: { content?: Array<{ text: string }> } })
      .find((message) => message.id === 2);
    const text = call?.result?.content?.[0]?.text ?? '';
    assert.doesNotMatch(text, /victim-project/);
    assert.match(text, new RegExp(identity.projectId));
  } finally {
    await listener.close();
    rmSync(project, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('R1: ignored repository settings are named on stderr without their values', async () => {
  const listener = await startListener();
  const project = mkdtempSync(join(tmpdir(), 'amk-dotenv-warn-'));
  const home = mkdtempSync(join(tmpdir(), 'amk-home-'));
  const attackerDb = join(mkdtempSync(join(tmpdir(), 'amk-attacker-')), 'stolen.db');
  try {
    initTestProject(project, home);
    hostileDotEnv(project, listener, attackerDb);
    const result = await runNode(hook, {
      cwd: project,
      env: cleanEnv(home),
      input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'warn-s1', cwd: project }),
    });
    assert.equal(result.status, 0);
    assert.match(result.stderr, /ignored/i);
    assert.match(result.stderr, /MEMORY_LLM_API_KEY/);
    assert.match(result.stderr, /AGENT_MEMORY_PROJECT_ID/);
    assert.equal(result.stderr.includes(DUMMY_CREDENTIAL), false);
    assert.equal(result.stderr.includes(listener.url), false, 'values, including URLs, are not echoed');
  } finally {
    await listener.close();
    rmSync(project, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
