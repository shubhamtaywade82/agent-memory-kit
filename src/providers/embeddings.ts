import type { EmbeddingProvider } from '../core/types.js';

export interface OllamaEmbeddingOptions {
  baseUrl?: string;
  model: string;
  timeoutMs?: number;
}

/** Local embeddings through Ollama's /api/embed endpoint. No cloud account is needed. */
export class OllamaEmbeddingProvider implements EmbeddingProvider {
  constructor(private readonly options: OllamaEmbeddingOptions) {}

  get model(): string {
    return this.options.model;
  }

  async embed(text: string): Promise<number[]> {
    const response = await fetch(`${(this.options.baseUrl ?? 'http://127.0.0.1:11434').replace(/\/$/, '')}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: this.options.model, input: text }),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 20_000),
    });
    if (!response.ok) throw new Error(`Ollama embedding failed (${response.status}): ${await response.text()}`);
    const payload: unknown = await response.json();
    if (!payload || typeof payload !== 'object') throw new Error('Ollama returned an invalid embedding response');
    const embeddings = (payload as { embeddings?: unknown }).embeddings;
    const vector = Array.isArray(embeddings) ? embeddings[0] : undefined;
    if (!Array.isArray(vector) || vector.length === 0 || !vector.every((value) => typeof value === 'number' && Number.isFinite(value))) {
      throw new Error('Ollama response did not contain a valid embedding vector');
    }
    return vector as number[];
  }
}

export function cosineDistance(left: number[], right: number[]): number {
  if (left.length === 0 || left.length !== right.length) return 1;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) return 1;
  const similarity = Math.max(-1, Math.min(1, dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm))));
  return 1 - similarity;
}
