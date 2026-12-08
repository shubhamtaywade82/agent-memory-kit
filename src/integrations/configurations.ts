import type { HostConfigurationAdapter } from '../contracts/adapter.js';
import { claudeCodeConfiguration } from './claude-code.js';
import { registryConfiguration } from './host-configuration.js';
import { HOSTS, type HostId } from './registry.js';

/**
 * The configuration contract for one host. Install, uninstall, status and doctor all reach a host through this.
 * Claude Code owns a hooks file as well as its MCP entry. The other hosts own one MCP config each, so they use the
 * registry definition. HOST-004..006 give each of them a dedicated adapter as its capture is verified.
 */
export function configurationFor(hostId: HostId): HostConfigurationAdapter {
  return hostId === 'claude-code' ? claudeCodeConfiguration : registryConfiguration(HOSTS[hostId]);
}
