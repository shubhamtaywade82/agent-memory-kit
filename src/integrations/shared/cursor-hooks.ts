import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURSOR_REGISTERED_EVENTS } from '../../adapters/cursor-events.js';
import { type JsonObject, readConfigObject } from './json-config.js';

/** Project-relative path of the hooks file. Cursor reads it at the project root. */
export const CURSOR_HOOKS_RELATIVE_PATH = '.cursor/hooks.json';

/** The file name of the compiled hook script. A hook entry whose command names it belongs to the kit. */
const CURSOR_HOOK_FILE = 'cursor-hook.js';

/** The file version the page this integration is built from documents. A file that declares another version is refused. */
const SUPPORTED_VERSION = 1;

export type CursorHookState = 'installed' | 'stale' | 'absent' | 'invalid';

export function cursorHookScriptPath(): string {
  return fileURLToPath(new URL('../../adapters/cursor-hook.js', import.meta.url));
}

export function cursorHooksPath(root: string): string {
  return join(root, CURSOR_HOOKS_RELATIVE_PATH);
}

/** The command the host runs for each registered event. */
export function cursorHookCommand(): string {
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(cursorHookScriptPath())}`;
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An entry is the kit's when its command names the kit's hook script. Other entries are never touched. */
function isKitEntry(entry: unknown): boolean {
  return isRecord(entry) && typeof entry.command === 'string' && entry.command.includes(CURSOR_HOOK_FILE);
}

function assertVersion(doc: JsonObject, path: string): void {
  if (doc.version !== undefined && doc.version !== SUPPORTED_VERSION) {
    throw new Error(`${path}: unsupported hooks file version ${JSON.stringify(doc.version)}; expected ${SUPPORTED_VERSION}`);
  }
}

/** The hooks map. An absent map is empty; a present value that is not an object is malformed and is refused. */
function hooksMap(doc: JsonObject, path: string): JsonObject {
  const hooks = doc.hooks;
  if (hooks === undefined) return {};
  if (!isRecord(hooks)) throw new Error(`${path}: "hooks" must be an object`);
  return { ...hooks };
}

function eventEntries(hooks: JsonObject, event: string, path: string): unknown[] {
  const value = hooks[event];
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${path}: "hooks.${event}" must be an array`);
  return value;
}

/**
 * Plans the hooks file. Each registered event keeps every entry that is not the kit's, then gains one kit entry at the end.
 * Other events and other top-level keys are kept as they are. Throws on a malformed or unsupported file, before anything
 * is written.
 */
export function planCursorHooks(root: string): { path: string; doc: JsonObject } {
  const path = cursorHooksPath(root);
  const doc = readConfigObject(path);
  assertVersion(doc, path);
  const hooks = hooksMap(doc, path);
  for (const event of CURSOR_REGISTERED_EVENTS) {
    const kept = eventEntries(hooks, event, path).filter((entry) => !isKitEntry(entry));
    hooks[event] = [...kept, { command: cursorHookCommand() }];
  }
  return { path, doc: { ...doc, version: SUPPORTED_VERSION, hooks } };
}

/** The document without the kit's entries. Events left with no entries are dropped, and other entries are kept. */
export function removeCursorHooks(doc: JsonObject, path: string): JsonObject {
  const hooks = hooksMap(doc, path);
  const remaining: JsonObject = {};
  for (const [event, value] of Object.entries(hooks)) {
    if (!Array.isArray(value)) {
      remaining[event] = value;
      continue;
    }
    const kept = value.filter((entry) => !isKitEntry(entry));
    if (kept.length > 0) remaining[event] = kept;
  }
  const next: JsonObject = { ...doc };
  delete next.hooks;
  if (Object.keys(remaining).length > 0) next.hooks = remaining;
  return next;
}

/**
 * Read-only state of the kit's hook entries. `installed` means every registered event has exactly one kit entry, with the
 * command for this checkout, and no other kit entry exists. `stale` means kit entries exist but differ. `invalid` means the
 * file cannot be read or does not match the documented shape.
 */
export function cursorHookState(root: string): CursorHookState {
  const path = cursorHooksPath(root);
  if (!existsSync(path)) return 'absent';
  let hooks: JsonObject;
  try {
    const doc = readConfigObject(path);
    assertVersion(doc, path);
    hooks = hooksMap(doc, path);
  } catch {
    return 'invalid';
  }
  const expected = cursorHookCommand();
  const kitEntries = Object.values(hooks).reduce<number>(
    (count, value) => count + (Array.isArray(value) ? value.filter(isKitEntry).length : 0),
    0,
  );
  if (kitEntries === 0) return 'absent';
  const everyEventRegistered = CURSOR_REGISTERED_EVENTS.every((event) => {
    const value = hooks[event];
    return Array.isArray(value)
      && value.filter(isKitEntry).length === 1
      && value.some((entry) => isRecord(entry) && entry.command === expected);
  });
  return everyEventRegistered && kitEntries === CURSOR_REGISTERED_EVENTS.length ? 'installed' : 'stale';
}
