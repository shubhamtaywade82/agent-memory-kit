import type { EmbeddingProvider } from '../core/types.js';
import { parseProviderUrl, postJson, providerFailure, type ProviderDestination } from './secure-http.js';

export interface OllamaEmbeddingOptions {
  /** Defaults to the local Ollama at http://127.0.0.1:11434. https, or http for a loopback host only. */
  baseUrl?: string;
  model: string;
  timeoutMs?: number;
  /** Sent as a bearer token to the origin of baseUrl and nowhere else. Redirects are refused. */
  apiKey?: string;
  /** Accept loopback, RFC 1918, ULA and CGNAT addresses for a remote name (a trusted local deployment). */
  allowPrivateNetwork?: boolean;
}

/** Local embeddings through Ollama's /api/embed endpoint. No cloud account is needed. */
export class OllamaEmbeddingProvider implements EmbeddingProvider {
  private readonly destination: ProviderDestination;

  constructor(private readonly options: OllamaEmbeddingOptions) {
    this.destination = parseProviderUrl(options.baseUrl ?? 'http://127.0.0.1:11434', { allowPrivateNetwork: options.allowPrivateNetwork === true });
  }

  get model(): string {
    return this.options.model;
  }

  async embed(text: string): Promise<number[]> {
    let payload: unknown;
    try {
      payload = await postJson(this.destination, '/api/embed', { model: this.options.model, input: text }, {
        ...(this.options.apiKey ? { credential: this.options.apiKey } : {}),
        timeoutMs: this.options.timeoutMs ?? 20_000,
      });
    } catch (error) {
      throw providerFailure('Ollama embedding failed', error);
    }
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
