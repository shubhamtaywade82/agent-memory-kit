#!/usr/bin/env node
import type { MemoryService } from '../core/memory-service.js';
import { openProjectMemory } from '../runtime/open-project.js';
import { isMemoryError } from '../core/errors.js';
import { safeStringify } from '../core/redaction.js';
import { wrapEvidence } from '../core/evidence.js';

interface ClaudeHookPayload {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  prompt?: string;
  user_prompt?: string;
  source?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_response?: unknown;
  tool_result?: unknown;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function formatContext(projectId: string, index: ReturnType<MemoryService['getIndex']>): string {
  const body = [`Persistent project memory for ${projectId}. Use mem_search and mem_get for details.`];
  if (index.summary) {
    body.push('Latest completed session:');
    body.push(`Request: ${index.summary.request}`);
    for (const item of index.summary.completed.slice(0, 5)) body.push(`Completed: ${item}`);
    for (const item of index.summary.nextSteps.slice(0, 5)) body.push(`Next: ${item}`);
  }
  body.push('Recent observation index:');
  for (const item of index.observations.slice(-30).reverse()) body.push(`#${item.id} [${item.type}] ${item.title}`);
  return wrapEvidence(body);
}

async function main(): Promise<void> {
  const raw = await readStdin();
  const payload = JSON.parse(raw || '{}') as ClaudeHookPayload;
  const event = payload.hook_event_name ?? '';
  const sessionId = payload.session_id ?? `claude-${process.pid}`;
  const cwd = payload.cwd ?? process.cwd();
  let opened: ReturnType<typeof openProjectMemory>;
  try {
    opened = openProjectMemory({ cwd });
  } catch (error) {
    // Memory stays off for this project; the host's workflow continues. Said once per session, at SessionStart.
    if (event === 'SessionStart' || !isMemoryError(error, 'IDENTITY_UNBOUND')) {
      process.stderr.write(`agent-memory hook: ${error instanceof Error ? error.message : 'memory could not be opened'}\n`);
    }
    return;
  }
  const { memory } = opened;
  const projectId = opened.identity.projectId;

  try {
    if (event === 'SessionStart') {
      memory.startSession({
        sessionId,
        projectId,
        cwd,
        agent: 'claude-code',
        prompt: payload.user_prompt ?? payload.prompt ?? `Claude Code session (${payload.source ?? 'unknown source'})`,
      });
      const context = formatContext(projectId, memory.getIndex(projectId, 50));
      process.stdout.write(`${JSON.stringify({
        hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context },
      })}\n`);
      return;
    }

    if (event === 'PostToolUse') {
      const toolName = payload.tool_name ?? 'UnknownTool';
      const input = safeStringify(payload.tool_input ?? '', 8_000);
      const output = safeStringify(payload.tool_response ?? payload.tool_result ?? '', 8_000);
      const inputObject = payload.tool_input && typeof payload.tool_input === 'object'
        ? payload.tool_input as Record<string, unknown> : {};
      const pathValue = inputObject.file_path ?? inputObject.path;
      const path = typeof pathValue === 'string' ? pathValue : undefined;
      const lower = toolName.toLowerCase();
      const filesRead = /^(read|ls|glob|grep)$/.test(lower) && path ? [path] : [];
      const filesChanged = /^(edit|write|multiedit|notebookedit)$/.test(lower) && path ? [path] : [];
      await memory.recordToolEvent({ sessionId, projectId, toolName, input, output, filesRead, filesChanged });
      return;
    }

    if (event === 'Stop') {
      // Stop fires after every assistant turn. Observations are already persisted per tool call, so no
      // summary is generated here. Regenerating it each turn reran the compressor and any LLM provider for no
      // new durable state. The summary is produced once, at SessionEnd.
      return;
    }

    if (event === 'SessionEnd') {
      // SessionEnd is the final lifecycle boundary (exit, clear, or session switch).
      if (memory.store.getSession(sessionId)) await memory.completeSession(sessionId);
      return;
    }
  } finally {
    memory.store.close();
  }
}

main().catch((error: unknown) => {
  // Hooks must not break the host coding-agent workflow.
  process.stderr.write(`agent-memory hook: ${error instanceof Error ? error.message : 'unknown error'}\n`);
  process.exitCode = 0;
});
