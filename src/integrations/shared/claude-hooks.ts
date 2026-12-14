import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type JsonObject, type PlannedWrite, objectAt, readConfigObject } from './json-config.js';

export const CLAUDE_HOOK_EVENTS = ['SessionStart', 'PostToolUse', 'Stop', 'SessionEnd'] as const;
/** SessionEnd has a 1.5s default budget. The optional local compressor needs up to 30s, so this hook gets 40s. */
const SESSION_END_TIMEOUT_SECONDS = 40;
/**
 * Recognises the kit's hook entries by the script name, not the absolute path. A checkout that moved still has its
 * old entries recognised, so they are repaired or removed rather than left behind. The name is specific to this kit.
 */
const OWN_HOOK_SCRIPT = /claude-code-hook\.js/;

/** Absolute path of the compiled Claude Code hook script. */
export function claudeHookScriptPath(): string {
  return fileURLToPath(new URL('../../adapters/claude-code-hook.js', import.meta.url));
}

/** The hook command: the Node binary and the hook script, each quoted as a JSON string. */
export function claudeHookCommand(execPath: string, scriptPath: string): string {
  return `${JSON.stringify(execPath)} ${JSON.stringify(scriptPath)}`;
}

/**
 * Whether a settings entry runs the hook script at scriptPath. Each command is read as the string it is, not as its
 * JSON text, and must hold the script path quoted exactly as `claudeHookCommand` quotes it. Matching on the JSON text
 * of the entry escaped Windows backslashes twice, so a fresh install read as stale; matching on an unquoted path also
 * accepted a script in a longer path or a renamed copy beside it.
 */
export function hookEntryRunsScript(entry: unknown, scriptPath: string): boolean {
  if (typeof entry !== 'object' || entry === null) return false;
  const hooks = (entry as { hooks?: unknown }).hooks;
  if (!Array.isArray(hooks)) return false;
  const quoted = JSON.stringify(scriptPath);
  return hooks.some((hook) => {
    const command = typeof hook === 'object' && hook !== null ? (hook as { command?: unknown }).command : undefined;
    return typeof command === 'string' && command.includes(quoted);
  });
}

export function claudeSettingsPath(root: string): string {
  return join(root, '.claude', 'settings.local.json');
}

function isOwnEntry(entry: unknown): boolean {
  return OWN_HOOK_SCRIPT.test(JSON.stringify(entry));
}

/**
 * Plans the kit's lifecycle hooks in `.claude/settings.local.json`. A kit entry that already exists is replaced in place,
 * and duplicates are dropped, so a re-install is idempotent and a moved checkout's entry is repaired. Other hooks are kept.
 */
export function planClaudeCodeHooks(root: string): PlannedWrite {
  const path = claudeSettingsPath(root);
  const settings = readConfigObject(path);
  const existingHooks = objectAt(settings, 'hooks', path);
  const hookPath = claudeHookScriptPath();
  const command = claudeHookCommand(process.execPath, hookPath);
  const hooks: JsonObject = { ...existingHooks };
  for (const name of CLAUDE_HOOK_EVENTS) {
    const existing = existingHooks[name];
    const current: unknown[] = Array.isArray(existing) ? [...existing] : [];
    const hook = name === 'SessionEnd'
      ? { type: 'command', command, timeout: SESSION_END_TIMEOUT_SECONDS }
      : { type: 'command', command };
    const entry = { hooks: [hook] };
    const own = current.flatMap((item, index) => (isOwnEntry(item) ? [index] : []));
    const first = own[0];
    if (first === undefined) {
      current.push(entry);
    } else {
      current[first] = entry;
      for (const index of own.slice(1).reverse()) current.splice(index, 1);
    }
    hooks[name] = current;
  }
  return { path, doc: { ...settings, hooks } };
}

/** Removes the kit's hook entries from a settings object, and keeps every other hook and setting. */
export function removeClaudeCodeHooks(settings: JsonObject, path: string): JsonObject {
  const hooks = objectAt(settings, 'hooks', path);
  const kept: JsonObject = {};
  for (const [event, value] of Object.entries(hooks)) {
    if (!Array.isArray(value)) {
      kept[event] = value;
      continue;
    }
    const remaining = value.filter((entry) => !isOwnEntry(entry));
    if (remaining.length > 0) kept[event] = remaining;
  }
  const next = { ...settings };
  if (Object.keys(kept).length === 0) delete next.hooks;
  else next.hooks = kept;
  return next;
}

/**
 * Read-only state of the kit's hooks. `installed` means every event has an entry pointing at this checkout's script.
 * `stale` means kit entries exist but do not match. `invalid` means the settings file cannot be parsed.
 */
export function claudeHookState(root: string): 'installed' | 'stale' | 'absent' | 'invalid' {
  const path = claudeSettingsPath(root);
  if (!existsSync(path)) return 'absent';
  let hooks: JsonObject;
  try {
    hooks = objectAt(readConfigObject(path), 'hooks', path);
  } catch {
    return 'invalid';
  }
  const ownEntries = Object.values(hooks).flatMap((value) => (Array.isArray(value) ? value.filter(isOwnEntry) : []));
  if (ownEntries.length === 0) return 'absent';
  const scriptPath = claudeHookScriptPath();
  const complete = CLAUDE_HOOK_EVENTS.every((event) => {
    const list = hooks[event];
    return Array.isArray(list) && list.some((entry) => hookEntryRunsScript(entry, scriptPath));
  });
  return complete ? 'installed' : 'stale';
}
