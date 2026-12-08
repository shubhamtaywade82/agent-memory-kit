import type { HostCapabilities } from '../contracts/capabilities.js';
import { type HostLifecycleEvent, parseLifecycleEvent } from '../contracts/lifecycle.js';
import { safeStringify } from '../core/redaction.js';

/**
 * Antigravity capture, translated from the host's documented hook contract. Nothing here has run inside Antigravity:
 * every capability is `unverified` until a recorded manual run exists. The documented events the kit does not register
 * (PreToolUse, PreInvocation, PostInvocation) are never translated, and no event the host does not document is invented.
 */
export const ANTIGRAVITY_HOST = 'antigravity';

/** The hook events the installer registers. */
export const ANTIGRAVITY_REGISTERED_EVENTS = ['SessionStart', 'PostToolUse', 'Stop'] as const;

const TOOL_INPUT_MAX = 8_000;

/**
 * `unsupported` means the host's documented event list has no such event. `unverified` means the event is documented
 * or plausible but nothing here has checked it. Nothing is `verified` yet.
 */
export const antigravityCapabilities: HostCapabilities = {
  mcp: 'unverified',
  sessionStart: 'unverified',
  sessionResume: 'unverified',
  promptSubmitted: 'unsupported',
  toolStarted: 'unverified',
  toolCompleted: 'unverified',
  toolFailed: 'unverified',
  turnCompleted: 'unverified',
  sessionCompacted: 'unsupported',
  sessionEnded: 'unsupported',
  contextInjection: 'unverified',
  nativePlugin: 'unverified',
  workspaceInstall: 'unverified',
  globalInstall: 'unverified',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Translates one hook payload into normalized lifecycle events. Malformed payloads throw, and the events the kit does not
 * register return nothing. `occurredAt` is the time the hook ran, because the host's payload carries no timestamp.
 *
 * Known limit: PostToolUse carries the tool's arguments and an error string, but not its output. Completed calls are
 * therefore recorded with an empty output.
 */
export function translateAntigravity(raw: unknown, occurredAt: string): HostLifecycleEvent[] {
  if (!isRecord(raw)) throw new Error('antigravity hook payload must be an object');
  const cwd = typeof raw.cwd === 'string' && raw.cwd !== '' ? raw.cwd : undefined;
  const base = {
    host: ANTIGRAVITY_HOST,
    hostSessionId: raw.conversationId,
    occurredAt,
    ...(cwd === undefined ? {} : { cwd }),
  };

  switch (raw.hookEventName) {
    case 'SessionStart':
      return [parseLifecycleEvent({
        ...base,
        type: 'session.started',
        prompt: typeof raw.lastUserInput === 'string' ? raw.lastUserInput : '',
      })];
    case 'PostToolUse': {
      const call = isRecord(raw.toolCall) ? raw.toolCall : {};
      const fields = {
        toolCallId: call.id,
        toolName: call.name,
        input: safeStringify(call.args ?? '', TOOL_INPUT_MAX),
      };
      const error = typeof raw.error === 'string' ? raw.error : '';
      return error === ''
        ? [parseLifecycleEvent({ ...base, ...fields, type: 'tool.completed', output: '' })]
        : [parseLifecycleEvent({ ...base, ...fields, type: 'tool.failed', error })];
    }
    case 'Stop':
      // Stop fires when the execution loop terminates. It is not a session end: the conversation may continue.
      return [parseLifecycleEvent({ ...base, type: 'turn.completed' })];
    default:
      return [];
  }
}

/**
 * The stdout each registered event needs. Stop must carry a decision, and any value other than "continue" allows the
 * stop, so the kit never keeps the agent running. The other events take an empty object, which the host documents as valid.
 */
export function antigravityHookStdout(hookEventName: unknown): string {
  return hookEventName === 'Stop' ? '{"decision":"allow"}\n' : '{}\n';
}
