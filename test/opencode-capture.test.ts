import test from 'node:test';
import assert from 'node:assert/strict';
import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  OPENCODE_FORWARDED_KINDS, OPENCODE_TOOL_INPUT_MAX, OPENCODE_TOOL_OUTPUT_MAX, opencodeCapabilities, translateOpenCode,
} from '../src/adapters/opencode-events.js';
import { type HostLifecycleEvent, unsupportedEventsEmitted, validateCapabilities } from '../src/contracts/index.js';
import { safeStringify } from '../src/core/redaction.js';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { scratchProject, type TestProject } from './support/project-fixture.js';
import { nodeArgs } from './support/security-helpers.js';

// HOST-005: OpenCode capture. The payloads are the ones the installed plugin forwards, typed by the host's own package
// (`@opencode-ai/plugin` 1.19.6). Nothing here has run inside OpenCode, so no capability is `verified`.

const NOW = '2026-12-08T12:00:00.000Z';
const hook = resolve(import.meta.dirname, '../src/adapters/opencode-hook.js');
const cli = resolve(import.meta.dirname, '../src/cli.js');
const directory = '/work/app';

const userPrompt = {
  kind: 'chat.message',
  directory,
  sessionID: 'ses-1',
  parts: [{ text: 'Fix the login bug', synthetic: false, ignored: false }],
};
const completedTool = {
  kind: 'tool.execute.after',
  directory,
  sessionID: 'ses-1',
  callID: 'call-7',
  tool: 'bash',
  args: { command: 'npm test' },
  output: 'ok 12 tests',
};

/** Exactly one event, narrowed to the requested type. Any other shape fails the test. */
function expectOne<T extends HostLifecycleEvent['type']>(events: readonly HostLifecycleEvent[], type: T): Extract<HostLifecycleEvent, { type: T }> {
  assert.equal(events.length, 1, `expected one event, got ${events.length}`);
  const [event] = events;
  if (event?.type !== type) throw new Error(`expected ${type}, got ${event?.type ?? 'nothing'}`);
  return event as Extract<HostLifecycleEvent, { type: T }>;
}

test('the plugin forwards exactly the two hooks the kit translates', () => {
  assert.deepEqual([...OPENCODE_FORWARDED_KINDS], ['chat.message', 'tool.execute.after']);
});

test('a user prompt maps to prompt.submitted, with the session, the prompt and the directory', () => {
  assert.deepEqual(translateOpenCode(userPrompt, NOW), [{
    host: 'opencode', hostSessionId: 'ses-1', occurredAt: NOW, cwd: directory, type: 'prompt.submitted', prompt: 'Fix the login bug',
  }]);
});

test('prompt text joins the user text parts and skips synthetic and ignored parts', () => {
  const event = expectOne(translateOpenCode({
    ...userPrompt,
    parts: [
      { text: 'First line', synthetic: false, ignored: false },
      { text: 'Injected by the host', synthetic: true, ignored: false },
      { text: 'Ignored part', synthetic: false, ignored: true },
      { text: 'Second line' },
    ],
  }, NOW), 'prompt.submitted');
  assert.equal(event.prompt, 'First line\nSecond line');
});

test('a prompt made only of synthetic parts records nothing', () => {
  assert.deepEqual(translateOpenCode({ ...userPrompt, parts: [{ text: 'generated', synthetic: true }] }, NOW), []);
});

test('a prompt longer than the bound is truncated to the bound', () => {
  const event = expectOne(translateOpenCode({ ...userPrompt, parts: [{ text: 'x'.repeat(9_000) }] }, NOW), 'prompt.submitted');
  assert.equal(event.prompt.length, 8_000);
});

test('a completed tool call maps to tool.completed, keyed by the call id', () => {
  assert.deepEqual(translateOpenCode(completedTool, NOW), [{
    host: 'opencode',
    hostSessionId: 'ses-1',
    occurredAt: NOW,
    cwd: directory,
    type: 'tool.completed',
    toolCallId: 'call-7',
    toolName: 'bash',
    input: safeStringify({ command: 'npm test' }, OPENCODE_TOOL_INPUT_MAX),
    output: 'ok 12 tests',
  }]);
});

test('tool input and output are bounded, and the cut is a truncation, not a refusal', () => {
  const event = expectOne(translateOpenCode({
    ...completedTool,
    args: { blob: 'a'.repeat(20_000) },
    output: 'o'.repeat(OPENCODE_TOOL_OUTPUT_MAX + 5_000),
  }, NOW), 'tool.completed');
  assert.ok(event.input.length <= OPENCODE_TOOL_INPUT_MAX);
  assert.equal(event.output.length, OPENCODE_TOOL_OUTPUT_MAX);
});

test('a tool call with a non-string output records an empty output rather than failing', () => {
  const event = expectOne(translateOpenCode({ ...completedTool, output: undefined }, NOW), 'tool.completed');
  assert.equal(event.output, '');
});

test('a payload the plugin does not forward translates to nothing', () => {
  assert.deepEqual(translateOpenCode({ kind: 'event', directory, type: 'session.idle' }, NOW), []);
  assert.deepEqual(translateOpenCode({ directory }, NOW), []);
});

test('malformed payloads are refused, never coerced', () => {
  assert.throws(() => translateOpenCode('not an object', NOW), /must be an object/);
  assert.throws(() => translateOpenCode(null, NOW), /must be an object/);
  assert.throws(() => translateOpenCode({ ...userPrompt, sessionID: '' }, NOW), /"sessionID"/);
  assert.throws(() => translateOpenCode({ ...completedTool, callID: undefined }, NOW), /"callID"/);
  assert.throws(() => translateOpenCode({ ...completedTool, tool: 42 }, NOW), /"tool"/);
});

test('the capabilities are valid without evidence, because nothing is verified', () => {
  assert.deepEqual(validateCapabilities(opencodeCapabilities, []), []);
});

test('the kit emits no event the capabilities mark unsupported', () => {
  const events = [...translateOpenCode(userPrompt, NOW), ...translateOpenCode(completedTool, NOW)];
  assert.deepEqual(unsupportedEventsEmitted(opencodeCapabilities, events), []);
});

function runHook(stdin: string, fixture: TestProject): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, nodeArgs(hook), { cwd: fixture.root, env: fixture.env, encoding: 'utf8', input: stdin });
}

test('a prompt and a tool call written through the compiled hook are searchable, and the hook exits 0', () => {
  const fixture = scratchProject('amk-opencode-');
  const project = fixture.root;
  try {
    const prompt = { ...userPrompt, directory: project };
    const tool = { ...completedTool, directory: project, output: 'FAIL rounding assertion in invoice.test.ts' };
    assert.equal(runHook(JSON.stringify(prompt), fixture).status, 0);
    const ran = runHook(JSON.stringify(tool), fixture);
    assert.equal(ran.status, 0);
    // Node's SQLite experimental-API warning may appear on stderr. The hook's own error marker must not.
    assert.doesNotMatch(ran.stderr, /agent-memory hook:/);
    const search = spawnSync(process.execPath, nodeArgs(cli, 'search', '--query', 'rounding assertion', '--project', project), { cwd: project, env: fixture.env, encoding: 'utf8' });
    assert.equal(search.status, 0, search.stderr);
    assert.match(search.stdout, /rounding assertion/);
  } finally {
    fixture.cleanup();
  }
});

test('malformed input is reported on stderr, the hook exits 0, and no database is created for an unforwarded kind', () => {
  const fixture = scratchProject('amk-opencode-');
  const project = fixture.root;
  try {
    const malformed = runHook('{ not json', fixture);
    assert.equal(malformed.status, 0);
    assert.match(malformed.stderr, /agent-memory hook:/);
    const unforwarded = runHook(JSON.stringify({ kind: 'event', directory: project }), fixture);
    assert.equal(unforwarded.status, 0);
    assert.equal(existsSync(join(project, '.agent-memory', 'memory.db')), false);
    const store = new MemoryStore(fixture.databasePath, { readOnly: true });
    try { assert.equal(store.lastSummary(fixture.projectId), null, 'an unforwarded kind must not record anything'); } finally { store.close(); }
  } finally {
    fixture.cleanup();
  }
});
