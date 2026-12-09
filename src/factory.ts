import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MemoryService } from './core/memory-service.js';
import { MemoryStore } from './storage/sqlite-store.js';
import { OllamaEmbeddingProvider } from './providers/embeddings.js';
import { OpenAICompatibleCompressor, RuleBasedCompressor } from './providers/compressor.js';

let envLoaded = false;
function loadDotEnv(): void {
  if (envLoaded) return;
  envLoaded = true;
  const path = resolve(process.cwd(), '.env');
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator < 1) continue;
    const key = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

/** The database the CLI and the MCP server open, after the same .env loading as createMemoryFromEnv. */
export function databasePathFromEnv(): string {
  loadDotEnv();
  return process.env.AGENT_MEMORY_DB ?? '.agent-memory/memory.db';
}

export function createMemoryFromEnv(): MemoryService {
  const databasePath = databasePathFromEnv();
  const store = new MemoryStore(databasePath);
  const localBaseUrl = process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434';
  const useLlm = process.env.MEMORY_LLM_ENABLED === 'true';
  const compressor = useLlm
    ? new OpenAICompatibleCompressor({
      baseUrl: process.env.MEMORY_LLM_BASE_URL ?? `${localBaseUrl}/v1`,
      model: process.env.MEMORY_LLM_MODEL ?? 'qwen3.5:9b',
      ...(process.env.MEMORY_LLM_API_KEY ? { apiKey: process.env.MEMORY_LLM_API_KEY } : {}),
    })
    : new RuleBasedCompressor();
  const embeddings = process.env.MEMORY_EMBEDDINGS_ENABLED === 'true'
    ? new OllamaEmbeddingProvider({
      baseUrl: localBaseUrl,
      model: process.env.MEMORY_EMBEDDING_MODEL ?? 'nomic-embed-text',
    })
    : undefined;
  return new MemoryService(store, compressor, embeddings);
}
