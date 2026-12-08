import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '../..');
const cli = resolve(root, 'dist/src/cli.js');
const mcp = resolve(root, 'dist/src/mcp/server.js');

test('Claude Code installer merges memory hooks without deleting existing hooks', () => {
  const project = mkdtempSync(join(tmpdir(), 'agent-memory-install-'));
  try {
    const settingsDir = join(project, '.claude');
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(join(settingsDir, 'settings.local.json'), JSON.stringify({ permissions: { allow: ['Read'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo existing' }] }] } }));
    const result = spawnSync(process.execPath, [cli, 'install', 'claude-code', '--project', project], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const settings = JSON.parse(readFileSync(join(settingsDir, 'settings.local.json'), 'utf8')) as {
      permissions: { allow: string[] }; hooks: Record<string, unknown[]>;
    };
    assert.deepEqual(settings.permissions.allow, ['Read']);
    assert.equal(settings.hooks.SessionStart?.length, 1);
    assert.equal(settings.hooks.PostToolUse?.length, 1);
    assert.equal(settings.hooks.Stop?.length, 2);
    assert.equal(settings.hooks.SessionEnd?.length, 1);
    const sessionEndEntry = settings.hooks.SessionEnd?.[0] as { hooks?: Array<{ timeout?: number }> };
    assert.equal(sessionEndEntry.hooks?.[0]?.timeout, 40);
    assert.match(JSON.stringify(settings.hooks), /claude-code-hook\.js/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('MCP stdio server advertises progressive memory retrieval tools', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-memory-mcp-'));
  try {
    const response = spawnSync(process.execPath, [mcp], {
      encoding: 'utf8',
      input: [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        '',
      ].join('\n'),
      env: { ...process.env, AGENT_MEMORY_DB: join(directory, 'memory.db'), AGENT_MEMORY_PROJECT_ID: 'mcp-test' },
    });
    assert.equal(response.status, 0, response.stderr);
    const messages = response.stdout.trim().split('\n').map((line) => JSON.parse(line) as { id: number; result?: { tools?: Array<{ name: string }> } });
    assert.equal(messages.length, 2);
    assert.equal(messages[0]?.id, 1);
    const tools = messages[1]?.result?.tools?.map((tool) => tool.name) ?? [];
    assert.ok(tools.includes('mem_index'));
    assert.ok(tools.includes('mem_search'));
    assert.ok(tools.includes('mem_get'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Claude Code lifecycle hooks persist an event across fresh processes', () => {
  const project = mkdtempSync(join(tmpdir(), 'agent-memory-hooks-'));
  const database = join(project, '.agent-memory', 'memory.db');
  const hook = resolve(root, 'dist/src/adapters/claude-code-hook.js');
  const env = { ...process.env, AGENT_MEMORY_DB: database, AGENT_MEMORY_PROJECT_ID: project };
  const invokeHook = (payload: Record<string, unknown>) => spawnSync(process.execPath, [hook], {
    cwd: project, env, encoding: 'utf8', input: JSON.stringify(payload),
  });
  try {
    const started = invokeHook({ hook_event_name: 'SessionStart', session_id: 'hook-session-1', cwd: project, source: 'startup' });
    assert.equal(started.status, 0, started.stderr);
    const recorded = invokeHook({
      hook_event_name: 'PostToolUse', session_id: 'hook-session-1', cwd: project,
      tool_name: 'Edit', tool_input: { file_path: 'src/auth.ts', old_string: 'timeout = 5' },
      tool_response: 'Updated OAuth callback timeout to 15 seconds',
    });
    assert.equal(recorded.status, 0, recorded.stderr);
    const stopped = invokeHook({ hook_event_name: 'Stop', session_id: 'hook-session-1', cwd: project });
    assert.equal(stopped.status, 0, stopped.stderr);
    const ended = invokeHook({ hook_event_name: 'SessionEnd', session_id: 'hook-session-1', cwd: project, reason: 'other' });
    assert.equal(ended.status, 0, ended.stderr);

    const search = spawnSync(process.execPath, [cli, 'search', '--query', 'OAuth callback timeout', '--project', project], {
      cwd: project, env, encoding: 'utf8',
    });
    assert.equal(search.status, 0, search.stderr);
    assert.match(search.stdout, /OAuth callback timeout/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
