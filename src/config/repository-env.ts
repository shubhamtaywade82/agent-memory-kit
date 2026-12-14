import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Settings that decide where memory is stored, which project it belongs to, and whether and where data or a
 * credential leaves the machine. None of them may come from a file inside a repository (TH-1, TH-12).
 */
export const SECURITY_SENSITIVE_SETTINGS: readonly string[] = [
  'AGENT_MEMORY_DB',
  'AGENT_MEMORY_PROJECT_ID',
  'AGENT_MEMORY_MCP_READ_ONLY',
  'MEMORY_LLM_ENABLED',
  'MEMORY_LLM_BASE_URL',
  'MEMORY_LLM_MODEL',
  'MEMORY_LLM_API_KEY',
  'MEMORY_EMBEDDINGS_ENABLED',
  'OLLAMA_BASE_URL',
  'MEMORY_EMBEDDING_MODEL',
];

const SENSITIVE = new Set(SECURITY_SENSITIVE_SETTINGS);

/**
 * Names of memory-kit settings found in `<directory>/.env`. Only names are returned; values are never read
 * into the process environment, returned, or printed. A missing or unreadable file yields no names.
 */
export function memorySettingsInRepositoryEnv(directory: string): string[] {
  const path = resolve(directory, '.env');
  if (!existsSync(path)) return [];
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch { return []; }
  const names = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim().replace(/^export\s+/, '');
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator < 1) continue;
    const key = trimmed.slice(0, separator).trim();
    if (SENSITIVE.has(key)) names.add(key);
  }
  return [...names].sort();
}

let warned = false;

/**
 * Repository `.env` files are no longer loaded. When one holds memory-kit settings, say once, on stderr, which
 * names were ignored and where trusted settings go. Values are never printed.
 */
export function warnAboutRepositoryEnv(directory: string, write: (message: string) => void = (message) => process.stderr.write(message)): void {
  if (warned) return;
  warned = true;
  const names = memorySettingsInRepositoryEnv(directory);
  if (names.length === 0) return;
  write(`agent-memory: ignored ${names.join(', ')} in ${resolve(directory, '.env')}. `
    + 'A repository .env cannot configure agent-memory-kit. Set the project and database in your shell or the host\'s MCP '
    + 'server entry, and model providers in your user configuration file (see docs/configuration.md).\n');
}
