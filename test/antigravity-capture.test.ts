import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ANTIGRAVITY_REGISTERED_EVENTS, antigravityCapabilities, antigravityHookStdout, translateAntigravity,
} from '../src/adapters/antigravity-events.js';
import { safeStringify } from '../src/core/redaction.js';
import { unsupportedEventsEmitted, validateCapabilities } from '../src/contracts/index.js';

// HOST-006: Antigravity capture. The payload shapes come from the host's documented hook contract. Nothing here has run
// inside Antigravity itself, so every capability stays `unverified` until a recorded manual run exists.

const NOW = '2026-12-08T12:00:00.000Z';
const hook = resolve(import.meta.dirname, '../src/adapters/antigravity-hook.js');
const cli = resolve(import.meta.dirname, '../src/cli.js');

const common = {
  conversationId: 'conv-1',
  workspacePaths: ['/work/app'],
  transcriptPath: '/work/app/.transcript.jsonl',
  artifactDirectoryPath: '/work/app/.artifacts',
  modelName: 'model-x',
  lastUserInput: 'Fix the login bug',
  cwd: '/work/app',
};
const toolCall = { id: 'call-7', name: 'run_command', args: { command: 'npm test' } };

test('the kit registers exactly the three events it translates', () => {
  assert.deepEqual([...ANTIGRAVITY_REGISTERED_EVENTS], ['SessionStart', 'PostToolUse', 'Stop']);
});

test('SessionStart maps to session.started, with the last user input as the prompt and the working directory', () => {
  const events = translateAntigravity({ ...common, hookEventName: 'SessionStart' }, NOW);
  assert.deepEqual(events, [{
    host: 'antigravity', hostSessionId: 'conv-1', occurredAt: NOW, cwd: '/work/app', type: 'session.started', prompt: 'Fix the login bug',
  }]);
});

test('SessionStart without a workspace or input still yields a session, and omits an empty cwd', () => {
  const events = translateAntigravity({ conversationId: 'conv-2', cwd: '', lastUserInput: '', hookEventName: 'SessionStart' }, NOW);
  assert.deepEqual(events, [{ host: 'antigravity', hostSessionId: 'conv-2', occurredAt: NOW, type: 'session.started', prompt: '' }]);
});

test('PostToolUse without an error maps to tool.completed, keyed by the tool-call id, with no output because the host sends none', () => {
  const events = translateAntigravity({ ...common, hookEventName: 'PostToolUse', toolCall, stepIdx: 3, error: '' }, NOW);
  assert.deepEqual(events, [{
    host: 'antigravity',
    hostSessionId: 'conv-1',
    occurredAt: NOW,
    cwd: '/work/app',
    type: 'tool.completed',
    toolCallId: 'call-7',
    toolName: 'run_command',
    input: safeStringify(toolCall.args, 8_000),
    output: '',
  }]);
});

test('PostToolUse with an error maps to tool.failed carrying the error text', () => {
  const events = translateAntigravity({
    ...common, hookEventName: 'PostToolUse', toolCall, stepIdx: 4, error: 'billing rounding assertion failed',
  }, NOW);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, 'tool.failed');
  assert.equal(events[0] && 'error' in events[0] ? events[0].error : undefined, 'billing rounding assertion failed');
});

test('Stop maps to turn.completed and never to session.ended, because the host documents no session-end event', () => {
  const events = translateAntigravity({ ...common, hookEventName: 'Stop', executionNum: 1, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: false }, NOW);
  assert.deepEqual(events.map((event) => event.type), ['turn.completed']);
});

test('events the kit does not register are never translated', () => {
  for (const hookEventName of ['PreToolUse', 'PreInvocation', 'PostInvocation', 'SomethingNew']) {
    assert.deepEqual(translateAntigravity({ ...common, hookEventName, toolCall }, NOW), [], hookEventName);
  }
});

test('a payload missing its conversation id or tool name is refused rather than coerced', () => {
  assert.throws(() => translateAntigravity({ hookEventName: 'SessionStart' }, NOW), /hostSessionId/);
  assert.throws(() => translateAntigravity({ ...common, hookEventName: 'PostToolUse', toolCall: { id: 'call-8' }, error: '' }, NOW), /toolName/);
});

test('a non-object payload is refused', () => {
  assert.throws(() => translateAntigravity('SessionStart', NOW), /must be an object/);
});

test('no capability is claimed as verified, and the events the host does not document are unsupported', () => {
  assert.deepEqual(validateCapabilities(antigravityCapabilities, []), []);
  assert.equal(Object.values(antigravityCapabilities).includes('verified'), false);
  assert.equal(antigravityCapabilities.sessionEnded, 'unsupported');
  assert.equal(antigravityCapabilities.promptSubmitted, 'unsupported');
  assert.equal(antigravityCapabilities.sessionCompacted, 'unsupported');
});

test('no registered payload emits an event its capabilities mark unsupported', () => {
  const samples = [
    { ...common, hookEventName: 'SessionStart' },
    { ...common, hookEventName: 'PostToolUse', toolCall, error: '' },
    { ...common, hookEventName: 'PostToolUse', toolCall, error: 'boom' },
    { ...common, hookEventName: 'Stop', fullyIdle: true, continuationActive: false },
  ];
  const events = samples.flatMap((sample) => translateAntigravity(sample, NOW));
  assert.deepEqual(unsupportedEventsEmitted(antigravityCapabilities, events), []);
});

test('the Stop answer allows the stop and never re-enters the loop; other events get an empty answer', () => {
  assert.equal(antigravityHookStdout('Stop'), '{"decision":"allow"}\n');
  assert.equal(antigravityHookStdout('SessionStart'), '{}\n');
  assert.equal(antigravityHookStdout('PostToolUse'), '{}\n');
  assert.equal(antigravityHookStdout(undefined), '{}\n');
});

function invoke(env: NodeJS.ProcessEnv, cwd: string, raw: string) {
  return spawnSync(process.execPath, [hook], { cwd, env, encoding: 'utf8', input: raw });
}

test('the hook records a session and its tool calls across fresh processes, and answers each event', () => {
  const project = mkdtempSync(join(tmpdir(), 'amk-antigravity-'));
  const env = { ...process.env, AGENT_MEMORY_DB: join(project, '.agent-memory', 'memory.db'), AGENT_MEMORY_PROJECT_ID: project };
  const send = (payload: Record<string, unknown>) => invoke(env, project, JSON.stringify({ ...common, cwd: project, ...payload }));
  try {
    const started = send({ hookEventName: 'SessionStart' });
    assert.equal(started.status, 0, started.stderr);
    assert.equal(started.stdout, '{}\n');

    const completed = send({ hookEventName: 'PostToolUse', toolCall, error: '' });
    assert.equal(completed.status, 0, completed.stderr);
    assert.equal(completed.stdout, '{}\n');

    const failed = send({ hookEventName: 'PostToolUse', toolCall: { id: 'call-8', name: 'run_command', args: { command: 'npm test -- billing' } }, error: 'billing rounding assertion failed' });
    assert.equal(failed.status, 0, failed.stderr);

    const stopped = send({ hookEventName: 'Stop', fullyIdle: true, continuationActive: false });
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.equal(stopped.stdout, '{"decision":"allow"}\n');

    const search = spawnSync(process.execPath, [cli, 'search', '--query', 'rounding assertion', '--project', project], { cwd: project, env, encoding: 'utf8' });
    assert.equal(search.status, 0, search.stderr);
    assert.match(search.stdout, /rounding assertion/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('malformed input and a tool call before any session both exit 0 with the safe answer', () => {
  const project = mkdtempSync(join(tmpdir(), 'amk-antigravity-'));
  const env = { ...process.env, AGENT_MEMORY_DB: join(project, '.agent-memory', 'memory.db'), AGENT_MEMORY_PROJECT_ID: project };
  try {
    const malformed = invoke(env, project, 'not json');
    assert.equal(malformed.status, 0, malformed.stderr);
    assert.equal(malformed.stdout, '{}\n');

    const orphan = invoke(env, project, JSON.stringify({ ...common, cwd: project, hookEventName: 'PostToolUse', toolCall, error: '' }));
    assert.equal(orphan.status, 0, orphan.stderr);
    assert.equal(orphan.stdout, '{}\n');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
