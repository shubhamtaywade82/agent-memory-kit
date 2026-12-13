// packages/.../agent-memory-kit/src/adapters/memory-port.ts
//
// MemoryPort (PROGRAM RP-10): the kit's durable-memory contract over
// agent-memory-kit's storage. The kit decides what is verified; this
// adapter only persists verified records and retrieves them. It adds no
// promotion logic, no gate logic, and no second redaction policy — the
// kit's verification already ran.
//
// Secrets are rejected at the boundary (PROGRAM RP-10): a record whose
// summary changes under redaction never lands.

import type {
  MemoryPort,
  MemoryQuery,
  MemoryRecord,
  VerifiedMemoryRecord,
} from '@agentic-sdlc-kit/contracts';
import type { MemoryRepository } from '../storage/memory-repository.js';
import { toFtsQuery } from '../core/memory-service.js';
import { redactSensitiveText } from '../core/redaction.js';

export interface MemoryPortOptions {
  readonly repository: MemoryRepository;
  readonly projectId: string;
  /** Maximum observations returned by `recall`. Defaults to 10. */
  readonly limit?: number;
}

export class AgentMemoryPort implements MemoryPort {
  private readonly limit: number;

  constructor(private readonly opts: MemoryPortOptions) {
    this.limit = opts.limit ?? 10;
  }

  private projectIdOf(q: MemoryQuery): string {
    return q.namespace ?? this.opts.projectId;
  }

  async recall(q: MemoryQuery): Promise<MemoryRecord[]> {
    const projectId = this.projectIdOf(q);
    const candidates = this.opts.repository.keywordSearch(
      projectId,
      toFtsQuery(q.query),
      this.limit,
    );
    if (candidates.length === 0) return [];
    const obs = this.opts.repository.getObservations(
      candidates.map((c) => c.id),
      projectId,
    );
    return obs.map((o) => ({
      id: String(o.id),
      summary: o.title + (o.narrative ? `\n${o.narrative}` : ''),
      created_at: o.createdAt,
      review_status: 'accepted',
    }));
  }

  async commit(record: VerifiedMemoryRecord): Promise<void> {
    // Boundary rejection: a record that changes under redaction carried
    // a secret. The kit verified the record, but a secret never lands.
    if (redactSensitiveText(record.summary) !== record.summary) {
      throw new Error('MemoryPort commit refused: summary contains a redacted secret');
    }
    const projectId = this.opts.projectId;
    const now = record.created_at || new Date().toISOString();
    const sessionId = `memory-port-${projectId}`;
    // addObservation requires the session to exist (foreign key).
    this.opts.repository.startSession(
      { sessionId, projectId, prompt: record.summary.slice(0, 200) },
      now,
    );
    this.opts.repository.addObservation({
      sessionId,
      projectId,
      toolName: 'memory-port',
      draft: {
        type: 'decision',
        title: record.summary.slice(0, 200),
        narrative: record.summary,
        facts: [],
        files: [],
      },
      rawTokens: 0,
      tokens: 0,
      createdAt: now,
    });
  }
}
