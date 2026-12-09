import type { HostConfigurationAdapter } from '../contracts/adapter.js';
import { antigravityConfiguration } from './antigravity.js';
import { claudeCodeConfiguration } from './claude-code.js';
import { registryConfiguration } from './host-configuration.js';
import { opencodeConfiguration } from './opencode.js';
import { HOSTS, type HostId } from './registry.js';

/**
 * Hosts whose files need more than one registry definition: a hook or plugin file as well as the MCP entry.
 * Cursor has one MCP config only, so it uses the registry definition until HOST-004 gives it a capture adapter.
 */
const DEDICATED: Partial<Record<HostId, HostConfigurationAdapter>> = {
  'claude-code': claudeCodeConfiguration,
  antigravity: antigravityConfiguration,
  opencode: opencodeConfiguration,
};

/**
 * The configuration contract for one host. Install, uninstall, status and doctor all reach a host through this.
 */
export function configurationFor(hostId: HostId): HostConfigurationAdapter {
  return DEDICATED[hostId] ?? registryConfiguration(HOSTS[hostId]);
}
