import { existsSync } from 'node:fs';
import type { ConfigWrite, HostConfigurationAdapter, ServerSpec } from '../contracts/adapter.js';
import {
  installation, isEmptyConfig, mcpEntryState, planMcpEntry, uninstallMcpEntry,
} from './host-configuration.js';
import { HOSTS } from './registry.js';
import {
  ANTIGRAVITY_HOOK_NAME, ANTIGRAVITY_HOOKS_RELATIVE_PATH, antigravityHookState, antigravityHooksPath,
  planAntigravityHooks, removeAntigravityHooks,
} from './shared/antigravity-hooks.js';
import { readConfigObject } from './shared/json-config.js';

const definition = HOSTS.antigravity;

/** Removes the kit's hook key. A hooks file the removal leaves empty is marked for deletion, and other keys are kept. */
function uninstallHooks(root: string): ConfigWrite[] {
  const path = antigravityHooksPath(root);
  if (!existsSync(path)) return [];
  const doc = readConfigObject(path);
  if (!(ANTIGRAVITY_HOOK_NAME in doc)) return [];
  const next = removeAntigravityHooks(doc);
  return [{ path, doc: isEmptyConfig(next, 'antigravity') ? null : next }];
}

/**
 * Antigravity owns two files: the MCP entry in `.agents/mcp_config.json` and the kit's hooks in `.agents/hooks.json`.
 * Both hold absolute paths for this machine, so both are gitignored.
 */
export const antigravityConfiguration: HostConfigurationAdapter = {
  relativeConfigPaths: [definition.relativeConfigPath, ANTIGRAVITY_HOOKS_RELATIVE_PATH],
  gitignoreEntries: [definition.relativeConfigPath, ANTIGRAVITY_HOOKS_RELATIVE_PATH],
  inspect: (root) => installation(
    'antigravity',
    root,
    [definition.relativeConfigPath, ANTIGRAVITY_HOOKS_RELATIVE_PATH],
    [mcpEntryState(definition, root), antigravityHookState(root)],
  ),
  // Hooks first, then the MCP entry, the same order as Claude Code. Every file is read before any is returned.
  plan: (root: string, server: ServerSpec) => {
    const hooks = planAntigravityHooks(root);
    return [hooks, planMcpEntry(definition, root, server)];
  },
  uninstall: (root) => [...uninstallMcpEntry(definition, root), ...uninstallHooks(root)],
};
