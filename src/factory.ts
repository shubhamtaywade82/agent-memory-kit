import { MemoryService } from './core/memory-service.js';
import { MemoryStore } from './storage/sqlite-store.js';
import { OllamaEmbeddingProvider } from './providers/embeddings.js';
import { OpenAICompatibleCompressor, RuleBasedCompressor } from './providers/compressor.js';
import { warnAboutRepositoryEnv } from './config/repository-env.js';

/**
 * Builds the memory service from the process environment. A `.env` file in the working directory is never
 * loaded: a repository must not choose the database, the project, a provider or a credential (TH-1, TH-12).
 */
export function createMemoryFromEnv(): MemoryService {
  warnAboutRepositoryEnv(process.cwd());
  const databasePath = process.env.AGENT_MEMORY_DB ?? '.agent-memory/memory.db';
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
