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
  /**
   * The reviewer that decisions committed through this port are attributed to. The host sets it when it builds
   * the port. A caller cannot set it per record: a decision attributed to a name the port chose is not a review.
   */
  readonly reviewer: string;
  /** Maximum observations returned by `recall`. Defaults to 10. */
  readonly limit?: number;
}

/** Thrown when a query names a namespace other than the project this port is bound to (TH-3). */
export class ProjectScopeError extends Error {
  readonly code = 'PROJECT_SCOPE_DENIED';
  constructor() {
    super('MemoryPort refused the query: its namespace is not the project this port is bound to');
    this.name = 'ProjectScopeError';
  }
}

export class AgentMemoryPort implements MemoryPort {
  private readonly limit: number;

  constructor(private readonly opts: MemoryPortOptions) {
    if (typeof opts.projectId !== 'string' || opts.projectId.trim() === '') {
      throw new Error('MemoryPort needs a non-empty project to bind to');
    }
    if (typeof opts.reviewer !== 'string' || opts.reviewer.trim() === '') {
      throw new Error('MemoryPort needs a non-empty reviewer to attribute decisions to');
    }
    this.limit = opts.limit ?? 10;
  }

  /**
   * The port is bound to one project when it is built. A caller-supplied namespace can only restate that
   * project; it never selects another one, and a mismatch is refused instead of answered (TH-3).
   */
  private projectIdOf(q: MemoryQuery): string {
    if (q.namespace !== undefined && q.namespace !== this.opts.projectId) throw new ProjectScopeError();
    return this.opts.projectId;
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
    // Defence in depth at the storage boundary: a row from another project is never returned.
    if (obs.some((o) => o.projectId !== projectId)) throw new ProjectScopeError();
    // Unreviewed captured observations have no row in review_decisions and always default to 'pending' (TH-4, DM-9);
    // durable decisions come exclusively from storage rather than caller-supplied toolName or sessionId fields.
    return obs.map((o) => ({
      id: String(o.id),
      summary: o.title + (o.narrative ? `\n${o.narrative}` : ''),
      created_at: o.createdAt,
      review_status: this.opts.repository.getReviewDecision(o.id, projectId)?.decision ?? 'pending',
    }));
  }

  async commit(record: VerifiedMemoryRecord): Promise<void> {
    // Reject at the boundary before creating any session/observation rows if redaction alters the summary.
    if (redactSensitiveText(record.summary) !== record.summary) {
      throw new Error('MemoryPort commit refused: summary contains a redacted secret');
    }
    const projectId = this.opts.projectId;
    const now = record.created_at || new Date().toISOString();
    const sessionId = `memory-port-${projectId}`;
    this.opts.repository.startSession({ sessionId, projectId, prompt: record.summary.slice(0, 200) }, now);
    const created = this.opts.repository.addObservation({
      sessionId,
      projectId,
      toolName: 'memory-port',
      draft: { type: 'decision', title: record.summary.slice(0, 200), narrative: record.summary, facts: [], files: [] },
      rawTokens: 0,
      tokens: 0,
      createdAt: now,
    });
    this.opts.repository.recordReviewDecision(created.id, projectId, record.review_status, this.opts.reviewer, now);
  }
}
