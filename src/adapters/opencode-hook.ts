#!/usr/bin/env node
import type { HostLifecycleEvent } from '../contracts/lifecycle.js';
import type { MemoryService } from '../core/memory-service.js';
import { hookProjectId } from '../core/project-identity.js';
import { createMemoryFromEnv } from '../factory.js';
import { translateOpenCode } from './opencode-events.js';

const FALLBACK_PROMPT = 'OpenCode session';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Creates the session row the first time the kit sees it. A session that already exists is left alone, so a later prompt
 * does not reset it. The first prompt names the session. A tool call that arrives first gets the fallback name.
 */
function ensureSession(memory: MemoryService, projectId: string, sessionId: string, cwd: string | undefined, prompt: string): void {
  if (memory.projectOfSession(sessionId) !== null) return;
  memory.startSession({
    sessionId,
    projectId,
    cwd: cwd ?? process.cwd(),
    agent: 'opencode',
    prompt: prompt.trim() === '' ? FALLBACK_PROMPT : prompt,
  });
}

async function apply(memory: MemoryService, projectId: string, events: readonly HostLifecycleEvent[]): Promise<void> {
  for (const event of events) {
    switch (event.type) {
      case 'prompt.submitted':
        ensureSession(memory, projectId, event.hostSessionId, event.cwd, event.prompt);
        break;
      case 'tool.completed':
        ensureSession(memory, projectId, event.hostSessionId, event.cwd, '');
        await memory.recordToolEvent({
          sessionId: event.hostSessionId, projectId, toolName: event.toolName, input: event.input, output: event.output,
        });
        break;
      default:
        break;
    }
  }
}

/**
 * Reads one payload the installed plugin forwarded. The plugin sets `AGENT_MEMORY_PROJECT_ID` and `AGENT_MEMORY_DB`. Without
 * them the project is the checkout root of the directory the host reported, the same rule as every other hook. The hook always exits 0: a memory failure is reported
 * on stderr and never fails the host's tool call.
 */
async function main(): Promise<void> {
  try {
    const raw: unknown = JSON.parse((await readStdin()) || '{}');
    const events = translateOpenCode(raw, new Date().toISOString());
    if (events.length === 0) return;
    const projectId = hookProjectId(events.find((event) => event.cwd !== undefined)?.cwd);
    const memory = createMemoryFromEnv();
    try {
      await apply(memory, projectId, events);
    } finally {
      memory.store.close();
    }
  } catch (error) {
    process.stderr.write(`agent-memory hook: ${error instanceof Error ? error.message : 'unknown error'}\n`);
  }
}

main().catch(() => {
  process.exitCode = 0;
});
