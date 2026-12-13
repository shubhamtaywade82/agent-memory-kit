import type { KeywordCandidate, Observation, ObservationDraft, Session, SessionInput, SessionSummary } from '../core/types.js';

export interface NewObservation {
  sessionId: string;
  projectId: string;
  toolName: string;
  draft: ObservationDraft;
  rawTokens: number;
  tokens: number;
  createdAt: string;
  embedding?: number[];
  embeddingModel?: string;
}

/** Persistence contract. Alternative adapters (PostgreSQL, remote service) can implement this interface. */
export interface MemoryRepository {
  close(): void;
  startSession(input: SessionInput, now?: string): Session;
  getSession(sessionId: string): Session | null;
  saveSummary(sessionId: string, summary: SessionSummary, endedAt?: string): void;
  addObservation(input: NewObservation): Observation;
  keywordSearch(projectId: string, matchQuery: string, limit: number): KeywordCandidate[];
  /** Vectors produced by exactly this model and dimension. Other vectors are excluded, not compared. */
  vectorRows(projectId: string, embeddingModel: string, dimension: number): Array<{ id: number; embedding: number[] }>;
  getObservations(ids: number[], projectId: string): Observation[];
  recentObservations(projectId: string, limit?: number): Observation[];
  /** The newest `limit` observations of one session, oldest first. Scoped by session, not by project window. */
  sessionObservations(projectId: string, sessionId: string, limit?: number): Observation[];
  /**
   * Deletes a session, its observations, its archived summaries and quarantined copies of them. Returns false, and changes
   * nothing, when the session does not exist in that project.
   */
  deleteSession(sessionId: string, projectId: string): boolean;
  lastSummary(projectId: string): Session | null;
  tokenTotals(projectId: string): { rawTokens: number; compressedTokens: number };
  quarantineSummary(): Array<{ sourceTable: string; reason: string; count: number }>;
}
