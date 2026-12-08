import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from './write-plan.js';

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

/**
 * Removes the kit's own entry from an MCP config, keeping every sibling server. Returns the same object when the entry is absent.
 * A `mcpServers` map left empty is removed, so no empty scaffolding remains.
 */
export function removeMcpServer(doc: JsonObject, name: string, path: string): JsonObject {
  const servers = objectAt(doc, 'mcpServers', path);
  if (!(name in servers)) return doc;
  const { [name]: _removed, ...rest } = servers;
  const next = { ...doc };
  if (Object.keys(rest).length === 0) delete next.mcpServers;
  else next.mcpServers = rest;
  return next;
}

/** OpenCode counterpart of removeMcpServer. Removes `mcp.servers.<name>` and drops `mcp` and `servers` when they end up empty. */
export function removeOpencodeServer(doc: JsonObject, name: string, path: string): JsonObject {
  const mcp = objectAt(doc, 'mcp', path);
  const servers = objectAt(mcp, 'servers', path);
  if (!(name in servers)) return doc;
  const { [name]: _removed, ...rest } = servers;
  const nextMcp: JsonObject = { ...mcp };
  if (Object.keys(rest).length === 0) delete nextMcp.servers;
  else nextMcp.servers = rest;
  const next = { ...doc };
  if (Object.keys(nextMcp).length === 0) delete next.mcp;
  else next.mcp = nextMcp;
  return next;
}

/** Atomic replace that skips identical content. Delegates the write to the shared atomic primitive. */
export function writeTextIfChanged(path: string, next: string): WriteOutcome {
  const existed = existsSync(path);
  if (existed && readFileSync(path, 'utf8') === next) return 'unchanged';
  atomicWrite(path, next);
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

/**
 * Plans removal of the given entries from the agent-memory block. Lines outside the block are untouched. A block with
 * no entries left is removed with its markers. Throws on an unterminated block. `changed` is false when nothing matched.
 */
export function planGitignoreRemoval(root: string, entries: readonly string[]): GitignorePlan & { changed: boolean } {
  const path = join(root, '.gitignore');
  if (!existsSync(path)) return { path, content: '', changed: false };
  const current = readFileSync(path, 'utf8');
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  const lines = current.split(/\r?\n/);
  const start = lines.indexOf(GITIGNORE_BLOCK_START);
  if (start === -1) return { path, content: current, changed: false };
  const end = lines.indexOf(GITIGNORE_BLOCK_END, start + 1);
  if (end === -1) {
    throw new Error(`${path} has an unterminated agent-memory block (missing "${GITIGNORE_BLOCK_END}"); refusing to edit it.`);
  }
  const before = lines.slice(start + 1, end).map((line) => line.trim()).filter((line) => line !== '');
  if (!before.some((line) => entries.includes(line))) return { path, content: current, changed: false };
  const remaining = before.filter((line) => !entries.includes(line));
  const content = remaining.length === 0
    ? [...lines.slice(0, start), ...lines.slice(end + 1)].join(eol)
    : [...lines.slice(0, start), GITIGNORE_BLOCK_START, ...remaining, GITIGNORE_BLOCK_END, ...lines.slice(end + 1)].join(eol);
  return { path, content, changed: true };
}

/** Read-only check: is `entry` listed in the agent-memory block? An unterminated block is reported, not repaired. */
export function gitignoreEntryState(root: string, entry: string): 'listed' | 'absent' | 'unreadable' {
  const path = join(root, '.gitignore');
  if (!existsSync(path)) return 'absent';
  const lines = readFileSync(path, 'utf8').split(/\r?\n/);
  const start = lines.indexOf(GITIGNORE_BLOCK_START);
  if (start === -1) return 'absent';
  const end = lines.indexOf(GITIGNORE_BLOCK_END, start + 1);
  if (end === -1) return 'unreadable';
  return lines.slice(start + 1, end).some((line) => line.trim() === entry) ? 'listed' : 'absent';
}
