import type { HostConfigurationAdapter } from '../contracts/adapter.js';
import { antigravityConfiguration } from './antigravity.js';
import { claudeCodeConfiguration } from './claude-code.js';
import { registryConfiguration } from './host-configuration.js';
import { HOSTS, type HostId } from './registry.js';

/** Hosts whose files need more than one registry definition: a hooks file as well as the MCP entry. */
const DEDICATED: Partial<Record<HostId, HostConfigurationAdapter>> = {
  'claude-code': claudeCodeConfiguration,
  antigravity: antigravityConfiguration,
};

/**
 * The configuration contract for one host. Install, uninstall, status and doctor all reach a host through this.
 * Claude Code and Antigravity own a hooks file as well as an MCP entry. Cursor and OpenCode own one MCP config each,
 * so they use the registry definition. HOST-004 and HOST-005 give each of them a dedicated adapter once its capture is verified.
 */
export function configurationFor(hostId: HostId): HostConfigurationAdapter {
  return DEDICATED[hostId] ?? registryConfiguration(HOSTS[hostId]);
}
