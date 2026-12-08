import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type JsonObject = Record<string, unknown>;
export type WriteOutcome = 'created' | 'updated' | 'unchanged';
export interface PlannedWrite { path: string; doc: JsonObject }
export interface GitignorePlan { path: string; content: string }

export const GITIGNORE_BLOCK_START = '# >>> agent-memory: generated host configs (machine-specific paths) >>>';
export const GITIGNORE_BLOCK_END = '# <<< agent-memory <<<';

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads a JSON object config. A missing or whitespace-only file is an empty config.
 * Anything else that is not a JSON object throws, so a damaged user file is never replaced.
 */
export function readConfigObject(path: string): JsonObject {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, 'utf8');
  if (raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${path} is not valid JSON; refusing to overwrite it. Fix or remove the file, then run the install again.`);
  }
  if (!isJsonObject(parsed)) throw new Error(`${path} must contain a JSON object; refusing to overwrite it.`);
  return parsed;
}

/** Returns `parent[key]` as an object, `{}` when absent, and throws when present but not an object. */
export function objectAt(parent: JsonObject, key: string, path: string): JsonObject {
  const value = parent[key];
  if (value === undefined) return {};
  if (!isJsonObject(value)) throw new Error(`${path}: "${key}" must be a JSON object; refusing to overwrite it.`);
  return value;
}

/** Claude Code, Cursor and Antigravity: `{ "mcpServers": { <name>: entry } }`. Sibling servers are kept. */
export function mergeMcpServers(doc: JsonObject, name: string, entry: JsonObject, path: string): JsonObject {
  const servers = objectAt(doc, 'mcpServers', path);
  return { ...doc, mcpServers: { ...servers, [name]: entry } };
}

/** OpenCode: `{ "$schema", "mcp": { "servers": { <name>: entry } } }`. Other keys are kept. */
export function mergeOpencode(doc: JsonObject, name: string, entry: JsonObject, path: string): JsonObject {
  const mcp = objectAt(doc, 'mcp', path);
  const servers = objectAt(mcp, 'servers', path);
  return {
    $schema: 'https://opencode.ai/config.json',
    ...doc,
    mcp: { ...mcp, servers: { ...servers, [name]: entry } },
  };
}

/** Atomic replace: writes a sibling temp file and renames it over the target. Skips the write when content is identical. */
export function writeTextIfChanged(path: string, next: string): WriteOutcome {
  const existed = existsSync(path);
  if (existed && readFileSync(path, 'utf8') === next) return 'unchanged';
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, next, 'utf8');
  renameSync(temp, path);
  return existed ? 'updated' : 'created';
}

export function writeConfigIfChanged(path: string, doc: JsonObject): WriteOutcome {
  return writeTextIfChanged(path, `${JSON.stringify(doc, null, 2)}\n`);
}

/**
 * Computes the project .gitignore after the generated host configs are added to one
 * marker block. Entries from earlier installs stay, new ones are appended, and lines
 * outside the block are untouched. Throws on an unterminated block. Nothing is written.
 */
export function planGitignoreEntries(root: string, entries: readonly string[]): GitignorePlan {
  const path = join(root, '.gitignore');
  const existed = existsSync(path);
  const current = existed ? readFileSync(path, 'utf8') : '';
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  const lines = current === '' ? [] : current.split(/\r?\n/);
  const start = lines.indexOf(GITIGNORE_BLOCK_START);
  const end = start === -1 ? -1 : lines.indexOf(GITIGNORE_BLOCK_END, start + 1);
  if (start !== -1 && end === -1) {
    throw new Error(`${path} has an unterminated agent-memory block (missing "${GITIGNORE_BLOCK_END}"); refusing to edit it.`);
  }
  const hasBlock = end !== -1;
  const merged = hasBlock ? lines.slice(start + 1, end).map((line) => line.trim()).filter((line) => line !== '') : [];
  for (const entry of entries) if (!merged.includes(entry)) merged.push(entry);
  const block = [GITIGNORE_BLOCK_START, ...merged, GITIGNORE_BLOCK_END];

  let content: string;
  if (hasBlock) {
    content = [...lines.slice(0, start), ...block, ...lines.slice(end + 1)].join(eol);
  } else {
    const prefix = current === '' || current.endsWith('\n') ? current : `${current}${eol}`;
    content = `${prefix}${block.join(eol)}${eol}`;
  }
  return { path, content };
}
