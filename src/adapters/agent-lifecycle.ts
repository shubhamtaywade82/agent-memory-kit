import type { Observation, SessionInput, ToolEventInput } from '../core/types.js';
import { MemoryService } from '../core/memory-service.js';

/** Host-neutral adapter. Map your runtime's lifecycle callbacks to these methods. */
export class AgentLifecycleAdapter {
  constructor(private readonly memory: MemoryService) {}

  onSessionStart(input: SessionInput): void {
    this.memory.startSession(input);
  }

  onToolCompleted(input: ToolEventInput): Promise<Observation | null> {
    return this.memory.recordToolEvent(input);
  }

  onSessionEnd(sessionId: string) {
    return this.memory.completeSession(sessionId);
  }
}
