import type { HostConfigurationAdapter } from '../contracts/adapter.js';
import { antigravityConfiguration } from './antigravity.js';
import { claudeCodeConfiguration } from './claude-code.js';
import { cursorConfiguration } from './cursor.js';
import { registryConfiguration } from './host-configuration.js';
import { opencodeConfiguration } from './opencode.js';
import { HOSTS, type HostId } from './registry.js';

/**
 * Hosts whose files need more than one registry definition: a hook or plugin file as well as the MCP entry.
 */
const DEDICATED: Partial<Record<HostId, HostConfigurationAdapter>> = {
  'claude-code': claudeCodeConfiguration,
  antigravity: antigravityConfiguration,
  cursor: cursorConfiguration,
  opencode: opencodeConfiguration,
};

/**
 * The configuration contract for one host. Install, uninstall, status and doctor all reach a host through this.
 */
export function configurationFor(hostId: HostId): HostConfigurationAdapter {
  return DEDICATED[hostId] ?? registryConfiguration(HOSTS[hostId]);
}
