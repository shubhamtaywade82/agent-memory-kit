export type ObservationType =
  | 'decision'
  | 'bugfix'
  | 'feature'
  | 'refactor'
  | 'discovery'
  | 'change'
  | 'security_alert'
  | 'test'
  | 'other';

export interface SessionInput {
  sessionId: string;
  projectId: string;
  prompt: string;
  cwd?: string;
  agent?: string;
}

export interface ToolEventInput {
  sessionId: string;
  projectId: string;
  toolName: string;
  input: string;
  output: string;
  filesRead?: string[];
  filesChanged?: string[];
  occurredAt?: string;
}

export interface ObservationDraft {
  type: ObservationType;
  title: string;
  narrative: string;
  facts: string[];
  files: string[];
}

export interface Observation extends ObservationDraft {
  id: number;
  sessionId: string;
  projectId: string;
  createdAt: string;
  toolName: string;
  rawTokens: number;
  tokens: number;
  embedding?: number[];
}

export interface SessionSummary {
  request: string;
  investigated: string[];
  learned: string[];
  completed: string[];
  nextSteps: string[];
}

export interface Session {
  id: string;
  projectId: string;
  cwd: string | null;
  agent: string | null;
  startedAt: string;
  endedAt: string | null;
  prompt: string;
  summary: SessionSummary | null;
}

export interface SearchInput {
  projectId: string;
  query: string;
  limit?: number;
  maxDistance?: number;
  rrfK?: number;
}

export interface SearchHit {
  id: number;
  title: string;
  type: ObservationType;
  createdAt: string;
  score: number;
  sources: Array<'keyword' | 'vector'>;
}

export interface ObservationCompressor {
  compress(event: ToolEventInput): Promise<ObservationDraft> | ObservationDraft;
  summarize(input: {
    prompt: string;
    observations: Observation[];
  }): Promise<SessionSummary> | SessionSummary;
}

export interface EmbeddingProvider {
  /** Identifies the model that produced the vectors. Vectors from a different model are never compared. */
  readonly model: string;
  embed(text: string): Promise<number[]>;
}

export interface KeywordCandidate {
  id: number;
  title: string;
  type: ObservationType;
  createdAt: string;
  score: number;
}

export interface VectorCandidate {
  id: number;
  distance: number;
}

export type ReviewDecisionStatus = 'accepted' | 'rejected' | 'pending';

export interface ReviewDecision {
  decision: ReviewDecisionStatus;
  reviewer: string;
  createdAt: string;
}
