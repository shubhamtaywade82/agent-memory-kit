#!/usr/bin/env node
import type { HostLifecycleEvent } from '../contracts/lifecycle.js';
import type { MemoryService } from '../core/memory-service.js';
import { openProjectMemory } from '../runtime/open-project.js';
import { antigravityHookStdout, translateAntigravity } from './antigravity-events.js';

const FAILURE_OUTPUT_MAX = 8_000;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function payloadField(payload: unknown, field: string): unknown {
  return typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>)[field] : undefined;
}

/** Writes the state changes. `turn.completed` carries no durable state, because observations are stored per tool call. */
async function apply(memory: MemoryService, projectId: string, events: readonly HostLifecycleEvent[]): Promise<void> {
  for (const event of events) {
    switch (event.type) {
      case 'session.started':
        memory.startSession({
          sessionId: event.hostSessionId,
          projectId,
          cwd: event.cwd ?? process.cwd(),
          agent: 'antigravity',
          prompt: event.prompt && event.prompt.trim() !== '' ? event.prompt : 'Antigravity session',
        });
        break;
      case 'tool.completed':
        await memory.recordToolEvent({
          sessionId: event.hostSessionId, projectId, toolName: event.toolName, input: event.input, output: event.output,
        });
        break;
      case 'tool.failed':
        await memory.recordToolEvent({
          sessionId: event.hostSessionId,
          projectId,
          toolName: event.toolName,
          input: event.input,
          output: `error: ${event.error.slice(0, FAILURE_OUTPUT_MAX)}`,
        });
        break;
      default:
        break;
    }
  }
}

async function main(): Promise<void> {
  let hookEventName: unknown;
  try {
    const payload: unknown = JSON.parse((await readStdin()) || '{}');
    hookEventName = payloadField(payload, 'hookEventName');
    const occurredAt = new Date().toISOString();
    const writes = translateAntigravity(payload, occurredAt).filter((event) => event.type !== 'turn.completed');
    if (writes.length > 0) {
      const cwd = payloadField(payload, 'cwd');
      const opened = openProjectMemory({ cwd: typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd() });
      const projectId = opened.identity.projectId;
      const memory = opened.memory;
      try {
        await apply(memory, projectId, writes);
      } finally {
        memory.store.close();
      }
    }
  } catch (error) {
    // Hooks must not break the host's workflow. The failure is reported on stderr, and the host still gets its answer.
    process.stderr.write(`agent-memory hook: ${error instanceof Error ? error.message : 'unknown error'}\n`);
  } finally {
    process.stdout.write(antigravityHookStdout(hookEventName));
  }
}

main().catch(() => {
  process.exitCode = 0;
});
