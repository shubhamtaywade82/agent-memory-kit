import { existsSync } from 'node:fs';
import type { ConfigWrite, HostConfigurationAdapter, ServerSpec } from '../contracts/adapter.js';
import {
  installation, isEmptyConfig, mcpEntryState, planMcpEntry, uninstallMcpEntry,
} from './host-configuration.js';
import { HOSTS } from './registry.js';
import {
  claudeHookState, claudeSettingsPath, planClaudeCodeHooks, removeClaudeCodeHooks,
} from './shared/claude-hooks.js';
import { readConfigObject } from './shared/json-config.js';

const definition = HOSTS['claude-code'];
const SETTINGS_RELATIVE_PATH = '.claude/settings.local.json';

/** Removes the kit's hooks. A settings file the removal leaves empty is marked for deletion, and user settings are kept. */
function uninstallHooks(root: string): ConfigWrite[] {
  const path = claudeSettingsPath(root);
  if (!existsSync(path)) return [];
  const settings = readConfigObject(path);
  const next = removeClaudeCodeHooks(settings, path);
  if (JSON.stringify(next) === JSON.stringify(settings)) return [];
  return [{ path, doc: isEmptyConfig(next, 'claude-code') ? null : next }];
}

/**
 * Claude Code is the only host with two owned files: the MCP entry in `.mcp.json` and the lifecycle hooks in
 * `.claude/settings.local.json`. Its state is the aggregate of both.
 */
export const claudeCodeConfiguration: HostConfigurationAdapter = {
  relativeConfigPaths: [definition.relativeConfigPath, SETTINGS_RELATIVE_PATH],
  // The hooks file also holds absolute paths. It is not listed here: listing it would change the gitignore block of
  // every existing install, which this change does not do.
  gitignoreEntries: [definition.relativeConfigPath],
  inspect: (root) => installation(
    'claude-code',
    root,
    [definition.relativeConfigPath, SETTINGS_RELATIVE_PATH],
    [mcpEntryState(definition, root), claudeHookState(root)],
  ),
  // Hooks first, then the MCP entry. This is the order the installer has always written them in.
  plan: (root: string, server: ServerSpec) => [planClaudeCodeHooks(root), planMcpEntry(definition, root, server)],
  uninstall: (root) => [...uninstallMcpEntry(definition, root), ...uninstallHooks(root)],
};
