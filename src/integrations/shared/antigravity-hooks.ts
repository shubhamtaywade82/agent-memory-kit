import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type JsonObject, readConfigObject } from './json-config.js';

/** Project-relative path of the hooks file. Antigravity reads it at the workspace, project or open-project root. */
export const ANTIGRAVITY_HOOKS_RELATIVE_PATH = '.agents/hooks.json';

/** The top-level key the kit owns in the hooks file. Antigravity lets the author choose these names. */
export const ANTIGRAVITY_HOOK_NAME = 'agent-memory';

/** Absolute path of the compiled Antigravity hook script. */
export function antigravityHookScriptPath(): string {
  return fileURLToPath(new URL('../../adapters/antigravity-hook.js', import.meta.url));
}

export function antigravityHooksPath(root: string): string {
  return join(root, ANTIGRAVITY_HOOKS_RELATIVE_PATH);
}

/** The kit's hook entry for this checkout: one command handler per registered event. */
export function antigravityHookEntry(): JsonObject {
  const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(antigravityHookScriptPath())}`;
  const handler = { type: 'command', command };
  return {
    SessionStart: [handler],
    PostToolUse: [{ matcher: '*', hooks: [handler] }],
    Stop: [handler],
  };
}

/** Plans the hooks file. The kit's key is replaced whole, and every other key is kept. Throws on a malformed file. */
export function planAntigravityHooks(root: string): { path: string; doc: JsonObject } {
  const path = antigravityHooksPath(root);
  const doc = readConfigObject(path);
  return { path, doc: { ...doc, [ANTIGRAVITY_HOOK_NAME]: antigravityHookEntry() } };
}

/** The document without the kit's key. Other keys are kept exactly as they were. */
export function removeAntigravityHooks(doc: JsonObject): JsonObject {
  const next: JsonObject = { ...doc };
  delete next[ANTIGRAVITY_HOOK_NAME];
  return next;
}

/**
 * Read-only state of the kit's hooks. `installed` means the kit's key matches this checkout exactly. `stale` means the key
 * exists but points elsewhere. `invalid` means the file cannot be parsed.
 */
export function antigravityHookState(root: string): 'installed' | 'stale' | 'absent' | 'invalid' {
  const path = antigravityHooksPath(root);
  if (!existsSync(path)) return 'absent';
  let doc: JsonObject;
  try {
    doc = readConfigObject(path);
  } catch {
    return 'invalid';
  }
  if (!(ANTIGRAVITY_HOOK_NAME in doc)) return 'absent';
  return JSON.stringify(doc[ANTIGRAVITY_HOOK_NAME]) === JSON.stringify(antigravityHookEntry()) ? 'installed' : 'stale';
}
