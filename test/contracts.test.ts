import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  CAPABILITY_KEYS,
  type AgentAdapter,
  type HostCapabilities,
  type HostLifecycleEvent,
  idempotencyKey,
  parseLifecycleEvent,
  unsupportedEventsEmitted,
  validateCapabilities,
} from '../src/contracts/index.js';

const src = resolve(import.meta.dirname, '../../src');
const base = { host: 'fake-host', hostSessionId: 'sess-1', occurredAt: '2026-12-08T10:00:00.000Z' } as const;

function allCapabilities(state: HostCapabilities[keyof HostCapabilities]): HostCapabilities {
  return Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, state])) as HostCapabilities;
}

test('parseLifecycleEvent accepts every normalized event type with its required fields', () => {
  const samples: unknown[] = [
    { ...base, type: 'session.started', prompt: 'Fix billing' },
    { ...base, type: 'session.resumed' },
    { ...base, type: 'prompt.submitted', prompt: 'Add a test' },
    { ...base, type: 'tool.started', toolName: 'Edit', input: 'src/a.ts' },
    { ...base, type: 'tool.completed', toolName: 'Edit', input: 'src/a.ts', output: 'ok' },
    { ...base, type: 'tool.failed', toolName: 'Edit', input: 'src/a.ts', error: 'denied' },
    { ...base, type: 'turn.completed' },
    { ...base, type: 'session.compacted' },
    { ...base, type: 'session.ended', reason: 'exit' },
    { ...base, type: 'context.requested' },
  ];
  for (const sample of samples) {
    const parsed = parseLifecycleEvent(sample);
    assert.equal(parsed.host, 'fake-host');
  }
});

test('parseLifecycleEvent rejects unknown types, missing identity, bad timestamps and non-objects', () => {
  assert.throws(() => parseLifecycleEvent({ ...base, type: 'session.exploded' }), /unknown lifecycle event type/);
  assert.throws(() => parseLifecycleEvent({ ...base, hostSessionId: '', type: 'turn.completed' }), /hostSessionId/);
  assert.throws(() => parseLifecycleEvent({ ...base, occurredAt: 'yesterday', type: 'turn.completed' }), /occurredAt/);
  assert.throws(() => parseLifecycleEvent({ ...base, type: 'tool.started', toolName: 'Edit' }), /input/);
  assert.throws(() => parseLifecycleEvent('SessionEnd'), /must be an object/);
});

test('a verified capability needs evidence, and an unverified one does not', () => {
  const caps = { ...allCapabilities('unsupported'), sessionEnded: 'verified' as const };
  assert.deepEqual(validateCapabilities(caps, []), ['sessionEnded is verified but has no evidence reference']);
  assert.deepEqual(validateCapabilities(caps, [{ capability: 'sessionEnded', reference: '' }]), ['sessionEnded is verified but has no evidence reference']);
  assert.deepEqual(validateCapabilities(caps, [{ capability: 'sessionEnded', reference: 'test/cursor.test.ts#end' }]), []);
  assert.deepEqual(validateCapabilities({ ...allCapabilities('unsupported'), mcp: 'unverified' }, []), []);
});

test('an event whose capability is unsupported is reported, and an unverified one is not', () => {
  const caps = { ...allCapabilities('unsupported'), toolCompleted: 'verified' as const, turnCompleted: 'unverified' as const };
  const emitted: HostLifecycleEvent[] = [
    { ...base, type: 'tool.completed', toolName: 'Edit', input: 'a', output: 'b' },
    { ...base, type: 'turn.completed' },
    { ...base, type: 'session.ended' },
  ];
  assert.deepEqual(unsupportedEventsEmitted(caps, emitted), ['session.ended']);
});

test('idempotency keys use the host event id, then the tool call and phase, and a stable content hash as the last resort', () => {
  const withId = { ...base, type: 'tool.completed', eventId: 'evt-9', toolName: 'Edit', input: 'a', output: 'b' } as HostLifecycleEvent;
  const retried = { ...withId, occurredAt: '2026-12-08T10:00:05.000Z' } as HostLifecycleEvent;
  assert.equal(idempotencyKey(withId), idempotencyKey(retried), 'a retried delivery with the same event id is the same event');

  const started = { ...base, type: 'tool.started', toolCallId: 'call-1', toolName: 'Edit', input: 'a' } as HostLifecycleEvent;
  const completed = { ...base, type: 'tool.completed', toolCallId: 'call-1', toolName: 'Edit', input: 'a', output: 'b' } as HostLifecycleEvent;
  assert.notEqual(idempotencyKey(started), idempotencyKey(completed), 'started and completed for one tool call are distinct events');

  const derivedA = { ...base, type: 'prompt.submitted', prompt: 'Add a test' } as HostLifecycleEvent;
  const derivedB = { ...base, type: 'prompt.submitted', prompt: 'Add a test' } as HostLifecycleEvent;
  const derivedC = { ...base, type: 'prompt.submitted', prompt: 'Remove a test' } as HostLifecycleEvent;
  assert.equal(idempotencyKey(derivedA), idempotencyKey(derivedB), 'no stable id: identical content at one instant is one event');
  assert.notEqual(idempotencyKey(derivedA), idempotencyKey(derivedC));
});

test('a conforming fake adapter emits only events its capabilities support', () => {
  const adapter: AgentAdapter = {
    host: { id: 'fake-host', label: 'Fake host' },
    capabilities: { ...allCapabilities('unsupported'), promptSubmitted: 'unverified' },
    configuration: {
      relativeConfigPaths: ['fake.json'],
      gitignoreEntries: ['fake.json'],
      inspect: (root) => ({ hostId: 'fake-host', root, state: 'missing', configPaths: [] }),
      plan: () => [],
      uninstall: () => [],
    },
    // Raw payload says SessionEnd, but sessionEnded is unsupported, so no session.ended is synthesized.
    translate: (raw) => {
      const value = raw as { hook: string; prompt?: string };
      if (value.hook === 'UserPromptSubmit' && value.prompt) {
        return [parseLifecycleEvent({ ...base, type: 'prompt.submitted', prompt: value.prompt })];
      }
      return [];
    },
    diagnose: () => [{ check: 'capabilities', status: 'unverified', message: 'session end is not supported by this fake host' }],
  };
  const events = adapter.translate({ hook: 'UserPromptSubmit', prompt: 'Add a test' });
  assert.deepEqual(unsupportedEventsEmitted(adapter.capabilities, events), []);
  assert.deepEqual(adapter.translate({ hook: 'SessionEnd' }), [], 'an unsupported end-of-session event is not fabricated');
  assert.deepEqual(adapter.diagnose('/x').map((d) => d.status), ['unverified']);
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith('.ts') ? [path] : [];
  });
}

test('memory core, storage, providers and contracts never import host, adapter, MCP or CLI code', () => {
  const forbidden = /from\s+['"][^'"]*\/(integrations|adapters|mcp)\/|from\s+['"][^'"]*\/cli\.js['"]/;
  const offenders = ['core', 'storage', 'providers', 'contracts']
    .flatMap((area) => sourceFiles(join(src, area)))
    .filter((path) => forbidden.test(readFileSync(path, 'utf8')));
  assert.deepEqual(offenders, []);
});
