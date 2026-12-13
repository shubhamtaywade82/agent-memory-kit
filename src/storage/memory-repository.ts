import type { KeywordCandidate, Observation, ObservationDraft, Session, SessionInput, SessionSummary } from '../core/types.js';

/** Longest embedding error kept on an observation. Longer text is cut after redaction. */
export const EMBEDDING_ERROR_MAX = 200;

/** A failed embedding attempt. It is stored on the observation it belonged to, so it outlives the process that saw it. */
export interface EmbeddingFailureRecord {
  readonly model: string;
  readonly message: string;
  readonly at: string;
}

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
  /** Mutually exclusive with `embedding`: an observation holds a vector or a failed attempt, not both. */
  embeddingFailure?: EmbeddingFailureRecord;
}

/** What the store holds about embeddings for one project. Counts come from rows, so every process sees the same answer. */
export interface EmbeddingRecords {
  readonly observations: number;
  readonly stored: number;
  readonly failed: number;
  readonly vectors: Array<{ model: string | null; dimension: number | null; count: number }>;
  readonly failures: Array<{ model: string | null; count: number }>;
  readonly lastFailure: { observationId: number; model: string | null; message: string; at: string } | null;
  /** The newest attempt that used `model`, and whether it stored a vector. Null when no attempt used that model. */
  readonly latestAttempt: { observationId: number; stored: boolean } | null;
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
  /** Embedding outcomes for a project. `model` selects which model's latest attempt is reported. */
  embeddingRecords(projectId: string, model?: string): EmbeddingRecords;
}
