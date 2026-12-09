import test from 'node:test';
import assert from 'node:assert/strict';
import { translateAntigravity, antigravityCapabilities } from '../src/adapters/antigravity-events.js';
import { opencodeCapabilities, translateOpenCode } from '../src/adapters/opencode-events.js';
import { cursorCapabilities, translateCursor } from '../src/adapters/cursor-events.js';
import {
  CAPABILITY_KEYS, type HostCapabilities, type HostLifecycleEvent, unsupportedEventsEmitted, validateCapabilities,
} from '../src/contracts/index.js';

// One table for every host that captures through the lifecycle contract. A new capture adapter belongs here, so it is
// checked by the same rules: complete capability flags, no unevidenced `verified`, and no event it declares unsupported.
// Claude Code is not listed: its hook writes through its own code and has no HostCapabilities declaration yet.
const NOW = '2026-12-09T10:00:00.000Z';

interface CaptureHost {
  readonly id: string;
  readonly capabilities: HostCapabilities;
  readonly translate: (raw: unknown, occurredAt: string) => HostLifecycleEvent[];
  readonly payloads: readonly unknown[];
}

const antigravityCommon = {
  conversationId: 'conv-1',
  workspacePaths: ['/work/app'],
  transcriptPath: '/work/app/.transcript.jsonl',
  artifactDirectoryPath: '/work/app/.artifacts',
  modelName: 'model-x',
  lastUserInput: 'Fix the login bug',
  cwd: '/work/app',
};
const antigravityToolCall = { id: 'call-7', name: 'run_command', args: { command: 'npm test' } };

const cursorCommon = {
  conversation_id: 'conv-9',
  generation_id: 'gen-1',
  model: 'model-x',
  cursor_version: '1.0.0',
  workspace_roots: ['/work/app'],
  transcript_path: null,
};

const HOSTS: readonly CaptureHost[] = [
  {
    id: 'cursor',
    capabilities: cursorCapabilities,
    translate: translateCursor,
    payloads: [
      { ...cursorCommon, hook_event_name: 'sessionStart', session_id: 'conv-9' },
      { ...cursorCommon, hook_event_name: 'beforeSubmitPrompt', prompt: 'Fix the login bug' },
      { ...cursorCommon, hook_event_name: 'postToolUse', tool_name: 'Shell', tool_input: { command: 'npm test' }, tool_output: 'ok', tool_use_id: 'call-7' },
      { ...cursorCommon, hook_event_name: 'postToolUseFailure', tool_name: 'Shell', tool_input: { command: 'npm test' }, error_message: 'boom' },
      { ...cursorCommon, hook_event_name: 'sessionEnd', session_id: 'conv-9', reason: 'completed' },
    ],
  },
  {
    id: 'antigravity',
    capabilities: antigravityCapabilities,
    translate: translateAntigravity,
    payloads: [
      { ...antigravityCommon, hookEventName: 'SessionStart' },
      { ...antigravityCommon, hookEventName: 'PostToolUse', toolCall: antigravityToolCall, error: '' },
      { ...antigravityCommon, hookEventName: 'PostToolUse', toolCall: antigravityToolCall, error: 'boom' },
      { ...antigravityCommon, hookEventName: 'Stop', fullyIdle: true, continuationActive: false },
    ],
  },
  {
    id: 'opencode',
    capabilities: opencodeCapabilities,
    translate: translateOpenCode,
    payloads: [
      {
        kind: 'chat.message',
        directory: '/work/app',
        sessionID: 'ses-1',
        parts: [{ text: 'Fix the login bug', synthetic: false, ignored: false }],
      },
      {
        kind: 'tool.execute.after',
        directory: '/work/app',
        sessionID: 'ses-1',
        callID: 'call-7',
        tool: 'bash',
        args: { command: 'npm test' },
        output: 'ok 12 tests',
      },
    ],
  },
];

const STATES = ['verified', 'unverified', 'unsupported'];

test('every capture host declares every capability key, each in one of the three states', () => {
  for (const host of HOSTS) {
    assert.deepEqual(Object.keys(host.capabilities).sort(), [...CAPABILITY_KEYS].sort(), `${host.id} keys`);
    for (const key of CAPABILITY_KEYS) {
      assert.ok(STATES.includes(host.capabilities[key]), `${host.id}.${key} is ${host.capabilities[key]}`);
    }
  }
});

test('no capture host reports a capability as verified without an evidence reference', () => {
  // No host has been run inside its own application, so no evidence exists. Recording a manual run adds an entry here.
  for (const host of HOSTS) {
    assert.deepEqual(validateCapabilities(host.capabilities, []), [], `${host.id} claims a verified capability`);
  }
});

test('every capture host emits only events it does not declare unsupported, for its own sample payloads', () => {
  for (const host of HOSTS) {
    const events = host.payloads.flatMap((payload) => host.translate(payload, NOW));
    assert.ok(events.length > 0, `${host.id} translated no sample payload`);
    assert.deepEqual(unsupportedEventsEmitted(host.capabilities, events), [], `${host.id} emitted an unsupported event`);
  }
});

test('the unsupported-event check is not vacuous: a session end under a host that cannot end sessions is reported', () => {
  const [sessionEnd] = translateCursor({ ...cursorCommon, hook_event_name: 'sessionEnd', session_id: 'conv-9' }, NOW);
  assert.ok(sessionEnd !== undefined);
  assert.deepEqual(
    unsupportedEventsEmitted({ ...cursorCapabilities, sessionEnded: 'unsupported' }, [sessionEnd]),
    ['session.ended'],
  );
});
