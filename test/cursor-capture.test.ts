import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CURSOR_REGISTERED_EVENTS, cursorCapabilities, cursorHookStdout, translateCursor,
} from '../src/adapters/cursor-events.js';
import { safeStringify } from '../src/core/redaction.js';
import { MemoryStore } from '../src/storage/sqlite-store.js';

// Cursor capture. The payload fields come from the hook contract on the page the kit could reach
// (docs.grok.com/build/agents-window/hooks, which describes Grok Build). That page is not Cursor's own documentation, so
// nothing here is verified against Cursor, and every capability stays `unverified`.

const NOW = '2026-12-09T10:00:00.000Z';
const hook = resolve(import.meta.dirname, '../src/adapters/cursor-hook.js');

const common = {
  conversation_id: 'conv-9',
  generation_id: 'gen-1',
  model: 'model-x',
  cursor_version: '1.0.0',
  workspace_roots: ['/work/app'],
  user_email: 'user@example.test',
  transcript_path: null,
};

test('the kit registers exactly the five events it translates', () => {
  assert.deepEqual([...CURSOR_REGISTERED_EVENTS], ['sessionStart', 'beforeSubmitPrompt', 'postToolUse', 'postToolUseFailure', 'sessionEnd']);
});

test('sessionStart maps to session.started with the workspace root and no prompt', () => {
  const events = translateCursor({ ...common, hook_event_name: 'sessionStart', session_id: 'conv-9', is_background_agent: false }, NOW);
  assert.deepEqual(events, [{ host: 'cursor', hostSessionId: 'conv-9', occurredAt: NOW, cwd: '/work/app', type: 'session.started' }]);
});

test('beforeSubmitPrompt maps to prompt.submitted carrying the prompt text', () => {
  const events = translateCursor({
    ...common, hook_event_name: 'beforeSubmitPrompt', prompt: 'Fix the payment rounding', attachments: [],
  }, NOW);
  assert.deepEqual(events, [{
    host: 'cursor', hostSessionId: 'conv-9', occurredAt: NOW, cwd: '/work/app', type: 'prompt.submitted', prompt: 'Fix the payment rounding',
  }]);
});

test('postToolUse maps to tool.completed, keyed by tool_use_id, with the input as JSON and the output as text', () => {
  const events = translateCursor({
    ...common,
    hook_event_name: 'postToolUse',
    tool_name: 'Shell',
    tool_input: { command: 'npm test' },
    tool_output: '{"exitCode":0,"stdout":"All tests passed"}',
    tool_use_id: 'call-3',
    duration: 5432,
  }, NOW);
  assert.deepEqual(events, [{
    host: 'cursor',
    hostSessionId: 'conv-9',
    occurredAt: NOW,
    cwd: '/work/app',
    type: 'tool.completed',
    toolCallId: 'call-3',
    toolName: 'Shell',
    input: safeStringify({ command: 'npm test' }, 8_000),
    output: '{"exitCode":0,"stdout":"All tests passed"}',
  }]);
});

test('postToolUseFailure maps to tool.failed with the error message, or a fixed text when none is sent', () => {
  const withMessage = translateCursor({
    ...common, hook_event_name: 'postToolUseFailure', tool_name: 'Shell', tool_input: { command: 'npm test' },
    tool_use_id: 'call-4', error_message: 'Command timed out after 30s', failure_type: 'timeout',
  }, NOW);
  assert.equal(withMessage[0]?.type, 'tool.failed');
  assert.equal(withMessage[0] && 'error' in withMessage[0] ? withMessage[0].error : undefined, 'Command timed out after 30s');

  const withoutMessage = translateCursor({ ...common, hook_event_name: 'postToolUseFailure', tool_name: 'Shell', tool_input: {} }, NOW);
  assert.equal(withoutMessage[0] && 'error' in withoutMessage[0] ? withoutMessage[0].error : undefined, 'tool failed');
});

test('sessionEnd maps to session.ended with its reason, and a missing reason is omitted', () => {
  const events = translateCursor({ ...common, hook_event_name: 'sessionEnd', session_id: 'conv-9', reason: 'completed', duration_ms: 45000 }, NOW);
  assert.deepEqual(events, [{ host: 'cursor', hostSessionId: 'conv-9', occurredAt: NOW, cwd: '/work/app', type: 'session.ended', reason: 'completed' }]);
  const bare = translateCursor({ ...common, hook_event_name: 'sessionEnd', session_id: 'conv-9' }, NOW);
  assert.equal(bare[0] && 'reason' in bare[0] ? 'reason' : 'none', 'none');
});

test('events the kit does not register yield nothing, and nothing is invented for them', () => {
  for (const name of ['stop', 'afterFileEdit', 'afterAgentResponse', 'beforeShellExecution', 'preCompact']) {
    assert.deepEqual(translateCursor({ ...common, hook_event_name: name }, NOW), [], name);
  }
});

test('a payload with no session identifier cannot be attributed, so it yields nothing', () => {
  assert.deepEqual(translateCursor({ hook_event_name: 'beforeSubmitPrompt', prompt: 'orphan' }, NOW), []);
});

test('a non-object payload is rejected', () => {
  assert.throws(() => translateCursor(['not', 'an', 'object'], NOW), /must be an object/);
});

test('the user email in the payload never appears in any translated event', () => {
  const payloads = [
    { ...common, hook_event_name: 'sessionStart' },
    { ...common, hook_event_name: 'beforeSubmitPrompt', prompt: 'x' },
    { ...common, hook_event_name: 'postToolUse', tool_name: 'Read', tool_input: {}, tool_output: '' },
    { ...common, hook_event_name: 'sessionEnd' },
  ];
  for (const payload of payloads) {
    const serialized = JSON.stringify(translateCursor(payload, NOW));
    assert.equal(serialized.includes('user@example.test'), false, `${payload.hook_event_name} must not carry the email`);
  }
});

test('no Cursor capability is reported as verified', () => {
  for (const [key, value] of Object.entries(cursorCapabilities)) {
    assert.notEqual(value, 'verified', `${key} must stay unverified until a recorded run exists`);
  }
});

test('the hook answers continue for a prompt, and an empty object for every other event', () => {
  assert.equal(cursorHookStdout('beforeSubmitPrompt'), '{"continue":true}\n');
  for (const name of ['sessionStart', 'postToolUse', 'postToolUseFailure', 'sessionEnd', 'stop', undefined]) {
    assert.equal(cursorHookStdout(name), '{}\n', String(name));
  }
});

function runHook(payload: string, env: Record<string, string>, cwd: string) {
  return spawnSync(process.execPath, [hook], {
    cwd,
    encoding: 'utf8',
    input: payload,
    env: { ...process.env, ...env },
  });
}

test('the hook persists a Cursor session across fresh processes, and never stores the user email', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-memory-cursor-hook-'));
  const project = join(directory, 'app');
  mkdirSync(project);
  const database = join(directory, 'memory.db');
  const env = { AGENT_MEMORY_DB: database, AGENT_MEMORY_PROJECT_ID: project };
  const payloads = [
    { ...common, hook_event_name: 'sessionStart', session_id: 'conv-9', workspace_roots: [project] },
    { ...common, hook_event_name: 'beforeSubmitPrompt', prompt: 'Fix the payment rounding', workspace_roots: [project] },
    {
      ...common, hook_event_name: 'postToolUse', tool_name: 'Shell', tool_input: { command: 'npm test' },
      tool_output: 'All tests passed', tool_use_id: 'call-1', workspace_roots: [project],
    },
    { ...common, hook_event_name: 'sessionEnd', session_id: 'conv-9', reason: 'completed', workspace_roots: [project] },
  ];
  try {
    const answers = payloads.map((payload) => {
      const result = runHook(JSON.stringify(payload), env, project);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    });
    assert.deepEqual(answers, ['{}\n', '{"continue":true}\n', '{}\n', '{}\n']);

    const store = new MemoryStore(database);
    try {
      const session = store.getSession('conv-9');
      assert.equal(session?.agent, 'cursor');
      assert.equal(session?.prompt, 'Fix the payment rounding');
      assert.notEqual(session?.summary, null, 'sessionEnd must produce a summary');
      const observations = store.recentObservations(project);
      assert.equal(observations.length, 1);
      assert.equal(observations[0]?.toolName, 'Shell');
      assert.equal(JSON.stringify([session, observations]).includes('user@example.test'), false, 'the email must not be stored');
    } finally {
      store.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('malformed hook input still answers and exits 0, so the host is never blocked', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-memory-cursor-bad-'));
  try {
    const result = runHook('{not json', { AGENT_MEMORY_DB: join(directory, 'memory.db'), AGENT_MEMORY_PROJECT_ID: directory }, directory);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '{}\n');
    assert.match(result.stderr, /agent-memory hook:/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
