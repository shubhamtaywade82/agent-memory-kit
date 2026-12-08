import type { HostConfigurationAdapter, ServerSpec } from '../contracts/adapter.js';
import { installation, mcpEntryState, planMcpEntry, uninstallMcpEntry } from './host-configuration.js';
import { HOSTS } from './registry.js';
import {
  OPENCODE_PLUGIN_RELATIVE_PATH, opencodePluginState, planOpencodePlugin, removeOpencodePlugin,
} from './shared/opencode-plugin.js';

const definition = HOSTS.opencode;

/**
 * OpenCode owns two files: the MCP entry in `opencode.json` and the kit's plugin module in `.opencode/plugins/`.
 * Both hold absolute paths for this machine, so both are gitignored. The plugin is the only capture path for OpenCode.
 */
export const opencodeConfiguration: HostConfigurationAdapter = {
  relativeConfigPaths: [definition.relativeConfigPath, OPENCODE_PLUGIN_RELATIVE_PATH],
  gitignoreEntries: [definition.relativeConfigPath, OPENCODE_PLUGIN_RELATIVE_PATH],
  inspect: (root) => installation(
    'opencode',
    root,
    [definition.relativeConfigPath, OPENCODE_PLUGIN_RELATIVE_PATH],
    [mcpEntryState(definition, root), opencodePluginState(root)],
  ),
  // The plugin first, then the MCP entry. Planning refuses on a malformed config or a foreign plugin file, before any write.
  plan: (root: string, server: ServerSpec) => [planOpencodePlugin(root), planMcpEntry(definition, root, server)],
  uninstall: (root) => [...uninstallMcpEntry(definition, root), ...removeOpencodePlugin(root)],
};
