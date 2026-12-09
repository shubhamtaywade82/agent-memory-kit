#!/usr/bin/env node
import type { HostLifecycleEvent } from '../contracts/lifecycle.js';
import type { MemoryService } from '../core/memory-service.js';
import { resolveProjectRoot } from '../core/project-identity.js';
import { createMemoryFromEnv } from '../factory.js';
import { cursorHookStdout, translateCursor } from './cursor-events.js';

const FALLBACK_PROMPT = 'Cursor session';
const FAILURE_OUTPUT_MAX = 8_000;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function payloadField(payload: unknown, field: string): unknown {
  return typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>)[field] : undefined;
}

/**
 * Creates the session the first time the kit sees it. An existing session is left alone, so a later prompt does not
 * reset its summary. The first prompt names the session. A tool call or a start event that arrives first gets the fallback.
 */
function ensureSession(memory: MemoryService, projectId: string, sessionId: string, cwd: string | undefined, prompt: string): void {
  if (memory.projectOfSession(sessionId) !== null) return;
  memory.startSession({
    sessionId,
    projectId,
    cwd: cwd ?? process.cwd(),
    agent: 'cursor',
    prompt: prompt.trim() === '' ? FALLBACK_PROMPT : prompt,
  });
}

async function apply(memory: MemoryService, projectId: string, events: readonly HostLifecycleEvent[]): Promise<void> {
  for (const event of events) {
    switch (event.type) {
      // sessionStart fires before the first prompt, and the first prompt names the session. Writing here would
      // name the session with the fallback, so the start event writes nothing. The session is created by its first prompt,
      // or by its first tool call when no prompt arrives.
      case 'session.started':
        break;
      case 'prompt.submitted':
        ensureSession(memory, projectId, event.hostSessionId, event.cwd, event.prompt);
        break;
      case 'tool.completed':
        ensureSession(memory, projectId, event.hostSessionId, event.cwd, '');
        await memory.recordToolEvent({
          sessionId: event.hostSessionId, projectId, toolName: event.toolName, input: event.input, output: event.output,
        });
        break;
      case 'tool.failed':
        ensureSession(memory, projectId, event.hostSessionId, event.cwd, '');
        await memory.recordToolEvent({
          sessionId: event.hostSessionId,
          projectId,
          toolName: event.toolName,
          input: event.input,
          output: `error: ${event.error.slice(0, FAILURE_OUTPUT_MAX)}`,
        });
        break;
      case 'session.ended':
        // Only a session this project owns is summarised. A session owned elsewhere is left alone.
        if (memory.projectOfSession(event.hostSessionId) === projectId) {
          await memory.completeSession(event.hostSessionId, projectId);
        }
        break;
      default:
        break;
    }
  }
}

/**
 * Reads one payload the installed hook file forwarded. The project is `AGENT_MEMORY_PROJECT_ID` when set, otherwise the git
 * checkout root of the workspace, the same rule as the CLI and the MCP server. The hook always exits 0: a memory failure is
 * reported on stderr and never blocks the host.
 */
async function main(): Promise<void> {
  let hookEventName: unknown;
  try {
    const payload: unknown = JSON.parse((await readStdin()) || '{}');
    hookEventName = payloadField(payload, 'hook_event_name');
    const events = translateCursor(payload, new Date().toISOString());
    if (events.length > 0) {
      const root = events.find((event) => event.cwd !== undefined)?.cwd ?? process.cwd();
      const projectId = process.env.AGENT_MEMORY_PROJECT_ID ?? resolveProjectRoot(root);
      const memory = createMemoryFromEnv();
      try {
        await apply(memory, projectId, events);
      } finally {
        memory.store.close();
      }
    }
  } catch (error) {
    process.stderr.write(`agent-memory hook: ${error instanceof Error ? error.message : 'unknown error'}\n`);
  } finally {
    process.stdout.write(cursorHookStdout(hookEventName));
  }
}

main().catch(() => {
  process.exitCode = 0;
});
