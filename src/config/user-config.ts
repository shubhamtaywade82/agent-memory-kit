// Model providers come only from the user's own configuration file (R2, DM-10).
//
// A repository, its .env file, and the environment a host passes to the MCP server or a hook cannot name a
// provider or turn outbound calls on. The file lives in the user's home, must be owned by the user and must not
// be writable by anyone else. It never holds a credential: a provider names the environment variable that does.
// With no file, or an invalid one, there are no outbound calls.

import { readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { userConfigPath } from './user-scope.js';
import { parseProviderUrl, ProviderRequestError } from '../providers/secure-http.js';

export interface ProviderEntry {
  readonly name: string;
  readonly baseUrl: string;
  /** Name of the environment variable that holds the key. The key itself is never stored in the file. */
  readonly apiKeyEnv?: string;
  readonly allowPrivateNetwork: boolean;
}

export interface ModelBinding {
  readonly provider: ProviderEntry;
  readonly model: string;
}

export interface UserConfig {
  readonly path: string;
  readonly found: boolean;
  readonly providers: ReadonlyMap<string, ProviderEntry>;
  readonly summarization?: ModelBinding;
  readonly embeddings?: ModelBinding;
}

export class UserConfigError extends Error {
  constructor(path: string, problem: string) {
    super(`agent-memory: user configuration ${path}: ${problem}`);
    this.name = 'UserConfigError';
  }
}

/** The configuration file under the account's home (see user-scope.ts). HOME and other variables are not read. */
export function defaultUserConfigPath(): string {
  return userConfigPath();
}

const PROVIDER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const SECRET_LIKE = /key|token|secret|password|credential|auth/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkOwnership(path: string, target: 'file' | 'directory'): void {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return;
  const stats = statSync(path);
  if (target === 'file' && !stats.isFile()) throw new UserConfigError(path, 'is not a regular file');
  const uid = process.getuid();
  if (stats.uid !== uid && stats.uid !== 0) throw new UserConfigError(path, `${target} is not owned by the current user`);
  if ((stats.mode & 0o022) !== 0) throw new UserConfigError(path, `${target} is writable by other users; run chmod go-w on it`);
}

function onlyKeys(path: string, where: string, value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (allowed.includes(key)) continue;
    const hint = SECRET_LIKE.test(key) ? '; keep keys in an environment variable and name it with apiKeyEnv' : '';
    const shown = /^[A-Za-z0-9_$.-]{1,64}$/.test(key) ? key : '?';
    throw new UserConfigError(path, `${where} has unknown setting "${shown}"${hint}`);
  }
}

function binding(path: string, where: string, value: unknown, providers: Map<string, ProviderEntry>): ModelBinding | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new UserConfigError(path, `${where} must be an object`);
  onlyKeys(path, where, value, ['provider', 'model']);
  if (typeof value.provider !== 'string') throw new UserConfigError(path, `${where}.provider must be a provider name`);
  const provider = providers.get(value.provider);
  if (!provider) {
    const shown = PROVIDER_NAME.test(value.provider) ? value.provider : '?';
    throw new UserConfigError(path, `${where} names unknown provider "${shown}"`);
  }
  if (typeof value.model !== 'string' || value.model.trim() === '' || value.model.length > 200) {
    throw new UserConfigError(path, `${where}.model must be a non-empty model name`);
  }
  return { provider, model: value.model.trim() };
}

/**
 * Loads and validates the user configuration. A missing file is an empty configuration. Any other problem throws
 * a UserConfigError whose message names the setting but never repeats a value from the file.
 */
export function loadUserConfig(path = defaultUserConfigPath()): UserConfig {
  let text: string;
  try {
    checkOwnership(dirname(path), 'directory');
    checkOwnership(path, 'file');
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return { path, found: false, providers: new Map() };
    if (error instanceof UserConfigError) throw error;
    throw new UserConfigError(path, 'could not be read');
  }

  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new UserConfigError(path, 'is not valid JSON'); }
  if (!isRecord(raw)) throw new UserConfigError(path, 'must be a JSON object');
  onlyKeys(path, 'the file', raw, ['$schema', 'version', 'providers', 'summarization', 'embeddings']);
  if (raw.version !== 1) throw new UserConfigError(path, 'version must be 1');

  const providers = new Map<string, ProviderEntry>();
  const rawProviders = raw.providers ?? {};
  if (!isRecord(rawProviders)) throw new UserConfigError(path, 'providers must be an object');
  for (const [name, entry] of Object.entries(rawProviders)) {
    if (!PROVIDER_NAME.test(name)) throw new UserConfigError(path, 'provider names may use letters, digits, ".", "_" and "-" only');
    const where = `provider "${name}"`;
    if (!isRecord(entry)) throw new UserConfigError(path, `${where} must be an object`);
    onlyKeys(path, where, entry, ['baseUrl', 'apiKeyEnv', 'allowPrivateNetwork']);
    if (typeof entry.baseUrl !== 'string') throw new UserConfigError(path, `${where}.baseUrl must be a URL`);
    if (entry.allowPrivateNetwork !== undefined && typeof entry.allowPrivateNetwork !== 'boolean') {
      throw new UserConfigError(path, `${where}.allowPrivateNetwork must be true or false`);
    }
    const allowPrivateNetwork = entry.allowPrivateNetwork === true;
    try {
      parseProviderUrl(entry.baseUrl, { allowPrivateNetwork });
    } catch (error) {
      throw new UserConfigError(path, `${where}.baseUrl: ${error instanceof ProviderRequestError ? error.message : 'is not valid'}`);
    }
    if (entry.apiKeyEnv !== undefined && (typeof entry.apiKeyEnv !== 'string' || !ENV_NAME.test(entry.apiKeyEnv))) {
      throw new UserConfigError(path, `${where}.apiKeyEnv must name an environment variable (A-Z, 0-9 and _)`);
    }
    providers.set(name, {
      name,
      baseUrl: entry.baseUrl,
      allowPrivateNetwork,
      ...(typeof entry.apiKeyEnv === 'string' ? { apiKeyEnv: entry.apiKeyEnv } : {}),
    });
  }

  const summarization = binding(path, 'summarization', raw.summarization, providers);
  const embeddings = binding(path, 'embeddings', raw.embeddings, providers);
  return {
    path,
    found: true,
    providers,
    ...(summarization ? { summarization } : {}),
    ...(embeddings ? { embeddings } : {}),
  };
}
