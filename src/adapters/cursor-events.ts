import type { HostCapabilities } from '../contracts/capabilities.js';
import { type HostLifecycleEvent, parseLifecycleEvent } from '../contracts/lifecycle.js';
import { safeStringify } from '../core/redaction.js';

/**
 * Cursor capture, translated from the hook contract on the page that `cursor.com/docs/agent/hooks` redirects to
 * (`docs.grok.com/build/agents-window/hooks`, which describes Grok Build and says it reads `.cursor/hooks.json`).
 * That page is not Cursor's own documentation, so the field names here are unverified against Cursor. Nothing has run
 * inside Cursor, so every capability is `unverified` and the kit never reports one as verified.
 */
export const CURSOR_HOST = 'cursor';

/** The hook events the installer registers. Each is camelCase, as the contract names it. */
export const CURSOR_REGISTERED_EVENTS = [
  'sessionStart',
  'beforeSubmitPrompt',
  'postToolUse',
  'postToolUseFailure',
  'sessionEnd',
] as const;

const TOOL_INPUT_MAX = 8_000;
const TOOL_OUTPUT_MAX = 8_000;

export const cursorCapabilities: HostCapabilities = {
  mcp: 'unverified',
  sessionStart: 'unverified',
  // The contract lists no resume event for this surface.
  sessionResume: 'unsupported',
  promptSubmitted: 'unverified',
  toolStarted: 'unverified',
  toolCompleted: 'unverified',
  toolFailed: 'unverified',
  turnCompleted: 'unverified',
  sessionCompacted: 'unverified',
  sessionEnded: 'unverified',
  contextInjection: 'unverified',
  nativePlugin: 'unverified',
  workspaceInstall: 'unverified',
  globalInstall: 'unverified',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The first workspace root, or the payload's `cwd` when the host sends one. Empty values are absent, not empty strings. */
function workspaceRoot(raw: Record<string, unknown>): string | undefined {
  const roots = Array.isArray(raw.workspace_roots) ? raw.workspace_roots : [];
  const first = roots.find((root): root is string => typeof root === 'string' && root !== '');
  if (first !== undefined) return first;
  return typeof raw.cwd === 'string' && raw.cwd !== '' ? raw.cwd : undefined;
}

/** The host sends the session under `conversation_id`, and sessionStart and sessionEnd also carry it as `session_id`. */
function hostSessionId(raw: Record<string, unknown>): string | undefined {
  if (typeof raw.conversation_id === 'string' && raw.conversation_id !== '') return raw.conversation_id;
  if (typeof raw.session_id === 'string' && raw.session_id !== '') return raw.session_id;
  return undefined;
}

/** Tool values arrive as strings or as structured values, so a structured one is stored as bounded JSON text. */
function asText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : safeStringify(value ?? '', max);
}

/**
 * Translates one hook payload into normalized lifecycle events. A payload without a session cannot be attributed, so it
 * yields nothing. A malformed registered payload throws. An event the kit does not register yields nothing, and no event
 * is invented. `user_email` is read by no branch, so it never reaches storage.
 */
export function translateCursor(raw: unknown, occurredAt: string): HostLifecycleEvent[] {
  if (!isRecord(raw)) throw new Error('cursor hook payload must be an object');
  const sessionId = hostSessionId(raw);
  if (sessionId === undefined) return [];
  const cwd = workspaceRoot(raw);
  const base = {
    host: CURSOR_HOST,
    hostSessionId: sessionId,
    occurredAt,
    ...(cwd === undefined ? {} : { cwd }),
  };

  switch (raw.hook_event_name) {
    case 'sessionStart':
      return [parseLifecycleEvent({ ...base, type: 'session.started' })];
    case 'beforeSubmitPrompt':
      return [parseLifecycleEvent({ ...base, type: 'prompt.submitted', prompt: typeof raw.prompt === 'string' ? raw.prompt : '' })];
    case 'postToolUse':
    case 'postToolUseFailure': {
      const toolCallId = typeof raw.tool_use_id === 'string' && raw.tool_use_id !== '' ? raw.tool_use_id : undefined;
      const fields = {
        ...base,
        ...(toolCallId === undefined ? {} : { toolCallId }),
        toolName: raw.tool_name,
        input: asText(raw.tool_input, TOOL_INPUT_MAX),
      };
      if (raw.hook_event_name === 'postToolUse') {
        return [parseLifecycleEvent({ ...fields, type: 'tool.completed', output: asText(raw.tool_output, TOOL_OUTPUT_MAX) })];
      }
      const message = typeof raw.error_message === 'string' && raw.error_message !== '' ? raw.error_message : 'tool failed';
      return [parseLifecycleEvent({ ...fields, type: 'tool.failed', error: message.slice(0, TOOL_OUTPUT_MAX) })];
    }
    case 'sessionEnd': {
      const reason = typeof raw.reason === 'string' && raw.reason !== '' ? raw.reason : undefined;
      return [parseLifecycleEvent({ ...base, type: 'session.ended', ...(reason === undefined ? {} : { reason }) })];
    }
    default:
      return [];
  }
}

/**
 * The stdout each registered event needs. `beforeSubmitPrompt` can block a prompt, so it always answers `continue: true`.
 * The other events take an empty object, which the contract allows.
 */
export function cursorHookStdout(hookEventName: unknown): string {
  return hookEventName === 'beforeSubmitPrompt' ? '{"continue":true}\n' : '{}\n';
}
