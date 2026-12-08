import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type JsonObject, mergeMcpServers, mergeOpencode } from './shared/json-config.js';

export const HOST_IDS = ['claude-code', 'cursor', 'antigravity', 'opencode'] as const;
export type HostId = (typeof HOST_IDS)[number];

export const SERVER_NAME = 'agent-memory';

export interface ServerSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * Config-level definition of one host. Native lifecycle capture is a separate concern
 * and is not implied by registration. Each host's own adapter replaces this in HOST-003..006.
 */
export interface HostDefinition {
  readonly id: HostId;
  readonly label: string;
  /** Project-relative path of the MCP config the host reads. */
  readonly relativeConfigPath: string;
  entry(server: ServerSpec): JsonObject;
  merge(doc: JsonObject, entry: JsonObject, path: string): JsonObject;
  /** Throws to refuse an install before anything is written. */
  preflight?(root: string): void;
}

function mcpServersEntry(server: ServerSpec): JsonObject {
  return { command: server.command, args: server.args, env: server.env };
}

export const HOSTS: Readonly<Record<HostId, HostDefinition>> = {
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    relativeConfigPath: '.mcp.json',
    entry: mcpServersEntry,
    merge: (doc, entry, path) => mergeMcpServers(doc, SERVER_NAME, entry, path),
  },
  cursor: {
    id: 'cursor',
    label: 'Cursor',
    relativeConfigPath: '.cursor/mcp.json',
    entry: mcpServersEntry,
    merge: (doc, entry, path) => mergeMcpServers(doc, SERVER_NAME, entry, path),
  },
  antigravity: {
    id: 'antigravity',
    label: 'Google Antigravity (agy)',
    relativeConfigPath: '.agents/mcp_config.json',
    entry: mcpServersEntry,
    merge: (doc, entry, path) => mergeMcpServers(doc, SERVER_NAME, entry, path),
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode',
    relativeConfigPath: 'opencode.json',
    // Current OpenCode schema (opencode.ai/config.json): type "local", command as an array,
    // "environment" for variables, and no "enabled" key, which the schema rejects.
    entry: (server) => ({ type: 'local', command: [server.command, ...server.args], environment: server.env }),
    merge: (doc, entry, path) => mergeOpencode(doc, SERVER_NAME, entry, path),
    preflight: (root) => {
      const jsonc = join(root, 'opencode.jsonc');
      if (existsSync(jsonc)) {
        throw new Error(`${jsonc} exists. Add the "${SERVER_NAME}" server to it under mcp.servers instead. The installer will not create a second OpenCode config.`);
      }
    },
  },
};

export function isHostId(value: string): value is HostId {
  return (HOST_IDS as readonly string[]).includes(value);
}
