import { existsSync } from 'node:fs';
import type { ConfigWrite, HostConfigurationAdapter, ServerSpec } from '../contracts/adapter.js';
import {
  installation, mcpEntryState, planMcpEntry, uninstallMcpEntry,
} from './host-configuration.js';
import { HOSTS } from './registry.js';
import {
  CURSOR_HOOKS_RELATIVE_PATH, cursorHookState, cursorHooksPath, planCursorHooks, removeCursorHooks,
} from './shared/cursor-hooks.js';
import { readConfigObject } from './shared/json-config.js';

const definition = HOSTS.cursor;

/**
 * Removes the kit's hook entries. A file left with nothing but its version is marked for deletion, and a file the kit never
 * touched is left alone.
 */
function uninstallHooks(root: string): ConfigWrite[] {
  const path = cursorHooksPath(root);
  if (!existsSync(path)) return [];
  const doc = readConfigObject(path);
  const next = removeCursorHooks(doc, path);
  if (JSON.stringify(next) === JSON.stringify(doc)) return [];
  const remaining = Object.keys(next).filter((key) => key !== 'version');
  return [{ path, doc: remaining.length === 0 ? null : next }];
}

/**
 * Cursor owns two files: the MCP entry in `.cursor/mcp.json` and the kit's hook entries in `.cursor/hooks.json`. The hooks
 * file is not gitignored, because a team may share hooks through it. The kit's entries hold absolute paths for this machine,
 * so review them before committing the file.
 */
export const cursorConfiguration: HostConfigurationAdapter = {
  relativeConfigPaths: [definition.relativeConfigPath, CURSOR_HOOKS_RELATIVE_PATH],
  gitignoreEntries: [definition.relativeConfigPath],
  inspect: (root) => installation(
    'cursor',
    root,
    [definition.relativeConfigPath, CURSOR_HOOKS_RELATIVE_PATH],
    [mcpEntryState(definition, root), cursorHookState(root)],
  ),
  // Hooks first, then the MCP entry, the same order as the other hosts with a hook file. Every file is read before any is returned.
  plan: (root: string, server: ServerSpec) => {
    const hooks = planCursorHooks(root);
    return [hooks, planMcpEntry(definition, root, server)];
  },
  uninstall: (root) => [...uninstallMcpEntry(definition, root), ...uninstallHooks(root)],
};
