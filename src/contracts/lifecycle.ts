import { createHash } from 'node:crypto';
import type { CapabilityKey, HostCapabilities } from './capabilities.js';

export const LIFECYCLE_EVENT_TYPES = [
  'session.started',
  'session.resumed',
  'prompt.submitted',
  'tool.started',
  'tool.completed',
  'tool.failed',
  'turn.completed',
  'session.compacted',
  'session.ended',
  'context.requested',
] as const;

export type LifecycleEventType = (typeof LIFECYCLE_EVENT_TYPES)[number];

/** The capability an adapter must support before it may emit each event type. */
export const EVENT_CAPABILITY: Readonly<Record<LifecycleEventType, CapabilityKey>> = {
  'session.started': 'sessionStart',
  'session.resumed': 'sessionResume',
  'prompt.submitted': 'promptSubmitted',
  'tool.started': 'toolStarted',
  'tool.completed': 'toolCompleted',
  'tool.failed': 'toolFailed',
  'turn.completed': 'turnCompleted',
  'session.compacted': 'sessionCompacted',
  'session.ended': 'sessionEnded',
  'context.requested': 'contextInjection',
};

interface EventBase {
  readonly host: string;
  readonly hostSessionId: string;
  /** ISO-8601 timestamp supplied by the host. */
  readonly occurredAt: string;
  /** Stable identifier assigned by the host, when it provides one. */
  readonly eventId?: string;
  readonly cwd?: string;
}

interface ToolFields {
  readonly toolCallId?: string;
  readonly toolName: string;
}

export type HostLifecycleEvent =
  | (EventBase & { readonly type: 'session.started'; readonly prompt?: string })
  | (EventBase & { readonly type: 'session.resumed'; readonly prompt?: string })
  | (EventBase & { readonly type: 'prompt.submitted'; readonly prompt: string })
  | (EventBase & ToolFields & { readonly type: 'tool.started'; readonly input: string })
  | (EventBase & ToolFields & { readonly type: 'tool.completed'; readonly input: string; readonly output: string })
  | (EventBase & ToolFields & { readonly type: 'tool.failed'; readonly input: string; readonly error: string })
  | (EventBase & { readonly type: 'turn.completed' })
  | (EventBase & { readonly type: 'session.compacted' })
  | (EventBase & { readonly type: 'session.ended'; readonly reason?: string })
  | (EventBase & { readonly type: 'context.requested' });

type Fields = Readonly<Record<string, unknown>>;

const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const MAX_TEXT = 1_000_000;

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(fields: Fields, field: string, options: { optional?: boolean; allowEmpty?: boolean; max?: number } = {}): string | undefined {
  const raw = fields[field];
  if (raw === undefined && options.optional) return undefined;
  const max = options.max ?? MAX_TEXT;
  const minimum = options.allowEmpty ? 0 : 1;
  if (typeof raw !== 'string' || raw.length < minimum || raw.length > max) {
    throw new Error(`lifecycle event field "${field}" must be a string of ${minimum}..${max} characters`);
  }
  return raw;
}

function timestamp(fields: Fields): string {
  const raw = text(fields, 'occurredAt', { max: 64 }) ?? '';
  if (!ISO_8601.test(raw) || Number.isNaN(Date.parse(raw))) throw new Error('lifecycle event field "occurredAt" must be an ISO-8601 timestamp');
  return raw;
}

/** Validates an adapter's output at the boundary. Unknown or malformed events are rejected, never coerced. */
function isLifecycleEventType(value: unknown): value is LifecycleEventType {
  return typeof value === 'string' && (LIFECYCLE_EVENT_TYPES as readonly string[]).includes(value);
}

export function parseLifecycleEvent(value: unknown): HostLifecycleEvent {
  if (!isRecord(value)) throw new Error('lifecycle event must be an object');
  const type: unknown = value.type;
  if (!isLifecycleEventType(type)) throw new Error(`unknown lifecycle event type: ${String(type)}`);
  const eventId = text(value, 'eventId', { optional: true, max: 256 });
  const cwd = text(value, 'cwd', { optional: true, max: 4096 });
  const base = {
    host: text(value, 'host', { max: 128 }) ?? '',
    hostSessionId: text(value, 'hostSessionId', { max: 256 }) ?? '',
    occurredAt: timestamp(value),
    ...(eventId === undefined ? {} : { eventId }),
    ...(cwd === undefined ? {} : { cwd }),
  };
  // Tool fields are read only for tool events: other types must not fail on their absence.
  const toolFields = (): { toolName: string; toolCallId?: string } => {
    const toolCallId = text(value, 'toolCallId', { optional: true, max: 256 });
    return { toolName: text(value, 'toolName', { max: 200 }) ?? '', ...(toolCallId === undefined ? {} : { toolCallId }) };
  };

  switch (type) {
    case 'session.started':
    case 'session.resumed': {
      const prompt = text(value, 'prompt', { optional: true, allowEmpty: true });
      return { ...base, type, ...(prompt === undefined ? {} : { prompt }) };
    }
    case 'prompt.submitted':
      return { ...base, type, prompt: text(value, 'prompt', { allowEmpty: true }) ?? '' };
    case 'tool.started':
      return { ...base, ...toolFields(), type, input: text(value, 'input', { allowEmpty: true }) ?? '' };
    case 'tool.completed':
      return {
        ...base, ...toolFields(), type,
        input: text(value, 'input', { allowEmpty: true }) ?? '',
        output: text(value, 'output', { allowEmpty: true }) ?? '',
      };
    case 'tool.failed':
      return {
        ...base, ...toolFields(), type,
        input: text(value, 'input', { allowEmpty: true }) ?? '',
        error: text(value, 'error', { allowEmpty: true }) ?? '',
      };
    case 'session.ended': {
      const reason = text(value, 'reason', { optional: true, max: 256 });
      return { ...base, type, ...(reason === undefined ? {} : { reason }) };
    }
    case 'turn.completed':
    case 'session.compacted':
    case 'context.requested':
      return { ...base, type };
  }
}

/** Event types an adapter emitted while its capabilities say they are unsupported. Each one is a contract violation. */
export function unsupportedEventsEmitted(capabilities: HostCapabilities, events: readonly HostLifecycleEvent[]): string[] {
  return events
    .filter((event) => capabilities[EVENT_CAPABILITY[event.type]] === 'unsupported')
    .map((event) => event.type);
}

const SEPARATOR = '\u001f';

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Deduplication key. Preference order:
 *   1. the host's event id (stable across retried deliveries),
 *   2. the host's tool-call id plus the event type (started, completed and failed stay distinct),
 *   3. a content hash of the normalized event. This fallback treats identical content
 *      with the same timestamp, host and session as one event, which is the accepted trade-off
 *      for hosts that give no ids.
 */
export function idempotencyKey(event: HostLifecycleEvent): string {
  if (event.eventId !== undefined) return ['event', event.host, event.hostSessionId, event.eventId].join(SEPARATOR);
  if (event.type.startsWith('tool.') && 'toolCallId' in event && event.toolCallId !== undefined) {
    return ['tool', event.host, event.hostSessionId, event.toolCallId, event.type].join(SEPARATOR);
  }
  return ['derived', createHash('sha256').update(stableStringify(event)).digest('hex')].join(SEPARATOR);
}
