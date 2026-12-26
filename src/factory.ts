import { MemoryService } from './core/memory-service.js';
import { MemoryStore } from './storage/sqlite-store.js';
import { OllamaEmbeddingProvider } from './providers/embeddings.js';
import { OpenAICompatibleCompressor, RuleBasedCompressor } from './providers/compressor.js';
import { warnAboutRepositoryEnv } from './config/repository-env.js';
import { defaultUserConfigPath, loadUserConfig, type ModelBinding, type UserConfig } from './config/user-config.js';
import type { EmbeddingProvider, ObservationCompressor } from './core/types.js';

/** Provider settings that earlier versions read from the environment. They are ignored now (R2, DM-10). */
export const LEGACY_PROVIDER_ENV = [
  'MEMORY_LLM_ENABLED', 'MEMORY_LLM_BASE_URL', 'MEMORY_LLM_MODEL', 'MEMORY_LLM_API_KEY',
  'MEMORY_EMBEDDINGS_ENABLED', 'OLLAMA_BASE_URL', 'MEMORY_EMBEDDING_MODEL',
] as const;

export interface CreateMemoryOptions {
  /** Defaults to ~/.config/agent-memory-kit/config.json. Not settable from the environment. */
  userConfigPath?: string;
  /** The project this store is expected to belong to. Persisted on first open and enforced thereafter. */
  projectId?: string;
  /** Where warnings go. Defaults to stderr. Warnings name settings and paths, never values. */
  warn?: (line: string) => void;
  /** Open the database read-only: no file is created, no migration runs and writes are refused. */
  readOnly?: boolean;
}

const warned = new Set<string>();

function warnOnce(key: string, line: string, warn: (line: string) => void): void {
  if (warned.has(key)) return;
  warned.add(key);
  warn(line);
}

function credentialFor(binding: ModelBinding, warn: (line: string) => void): string | undefined {
  const name = binding.provider.apiKeyEnv;
  if (!name) return undefined;
  const value = process.env[name];
  if (value) return value;
  warnOnce(`missing:${name}`, `agent-memory: provider "${binding.provider.name}" names ${name} for its key, but it is not set; calling it without a key.`, warn);
  return undefined;
}

function readUserConfig(path: string, warn: (line: string) => void): UserConfig | undefined {
  try {
    return loadUserConfig(path);
  } catch (error) {
    // Fail closed: an unreadable or invalid configuration means no outbound calls.
    warnOnce(`config:${path}`, `${error instanceof Error ? error.message : 'agent-memory: user configuration could not be loaded'}. Outbound model calls are off.`, warn);
    return undefined;
  }
}

/**
 * Builds the memory service.
 *
 * - The database and project come from the process environment (AGENT_MEMORY_DB, AGENT_MEMORY_PROJECT_ID), which the
 *   host's MCP server entry or the user's shell sets. A `.env` file in the working directory is never loaded (TH-1, TH-12).
 * - Model providers come only from the user's configuration file. Without one, nothing leaves the machine and the
 *   deterministic compressor is used. A provider's key comes from the environment variable the file names, and is sent
 *   only to that provider's origin (DM-10).
 */
export function createMemoryFromEnv(options: CreateMemoryOptions = {}): MemoryService {
  const warn = options.warn ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  if (process.env.AGENT_MEMORY_DB !== undefined) {
    warn('agent-memory: ignored AGENT_MEMORY_DB. The database location comes from the project identity and the user data root (see docs/configuration.md).');
  }
  return createMemory({ ...options, databasePath: '.agent-memory/memory.db' });
}

/**
 * Builds the memory service over an explicit database file. The MCP server, the hooks and the CLI call this with the
 * database their project identity resolved to (see runtime/open-project.ts); `createMemoryFromEnv` remains for library
 * callers that choose the file themselves.
 */
export function createMemory(options: CreateMemoryOptions & { databasePath: string; heldLock?: { release(): void } }): MemoryService {
  const warn = options.warn ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  warnAboutRepositoryEnv(process.cwd());
  const configPath = options.userConfigPath ?? defaultUserConfigPath();
  const legacy = LEGACY_PROVIDER_ENV.filter((name) => process.env[name] !== undefined);
  if (legacy.length > 0) {
    warnOnce('legacy-env', `agent-memory: ignored ${legacy.join(', ')} from the environment. Model providers are configured only in ${configPath} (see docs/configuration.md).`, warn);
  }

  const store = new MemoryStore(options.databasePath, { readOnly: options.readOnly === true, ...(options.heldLock ? { heldLock: options.heldLock } : {}), ...(options.projectId ? { projectId: options.projectId } : {}) });
  try {
    return withProviders(store, configPath, warn);
  } catch (error) {
    // Close the store (and give back its project lock) rather than leave it open until the process exits.
    store.close();
    throw error;
  }
}

function withProviders(store: MemoryStore, configPath: string, warn: (line: string) => void): MemoryService {
  const config = readUserConfig(configPath, warn);

  let compressor: ObservationCompressor = new RuleBasedCompressor();
  let embeddings: EmbeddingProvider | undefined;
  try {
    if (config?.summarization) {
      const apiKey = credentialFor(config.summarization, warn);
      compressor = new OpenAICompatibleCompressor({
        baseUrl: config.summarization.provider.baseUrl,
        model: config.summarization.model,
        allowPrivateNetwork: config.summarization.provider.allowPrivateNetwork,
        ...(apiKey ? { apiKey } : {}),
      });
    }
    if (config?.embeddings) {
      const apiKey = credentialFor(config.embeddings, warn);
      embeddings = new OllamaEmbeddingProvider({
        baseUrl: config.embeddings.provider.baseUrl,
        model: config.embeddings.model,
        allowPrivateNetwork: config.embeddings.provider.allowPrivateNetwork,
        ...(apiKey ? { apiKey } : {}),
      });
    }
  } catch (error) {
    compressor = new RuleBasedCompressor();
    embeddings = undefined;
    warnOnce('provider-init', `agent-memory: a configured provider was refused (${error instanceof Error ? error.message : 'invalid'}). Outbound model calls are off.`, warn);
  }
  return new MemoryService(store, compressor, embeddings);
}
