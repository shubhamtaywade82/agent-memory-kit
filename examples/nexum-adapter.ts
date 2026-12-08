import { AgentLifecycleAdapter, createMemoryFromEnv } from '@shubhamtaywade82/agent-memory-kit';

// Call these from Nexum's run/session/tool lifecycle callbacks.
const memory = createMemoryFromEnv();
const lifecycle = new AgentLifecycleAdapter(memory);

export function onRunStarted(run: { id: string; task: string; repositoryPath: string }) {
  lifecycle.onSessionStart({
    sessionId: run.id,
    projectId: run.repositoryPath,
    cwd: run.repositoryPath,
    agent: 'nexum',
    prompt: run.task,
  });
}

export async function onToolCompleted(run: { id: string; repositoryPath: string }, tool: {
  name: string; input: unknown; output: unknown; changedFiles?: string[];
}) {
  return lifecycle.onToolCompleted({
    sessionId: run.id,
    projectId: run.repositoryPath,
    toolName: tool.name,
    input: JSON.stringify(tool.input),
    output: JSON.stringify(tool.output),
    filesChanged: tool.changedFiles ?? [],
  });
}

export async function onRunCompleted(runId: string) {
  return lifecycle.onSessionEnd(runId);
}

export function closeMemory() {
  memory.store.close();
}
