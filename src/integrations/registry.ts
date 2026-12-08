import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ServerSpec } from '../contracts/adapter.js';
import {
  type JsonObject, mergeMcpServers, mergeOpencode, objectAt, removeMcpServer, removeOpencodeServer,
} from './shared/json-config.js';

export const HOST_IDS = ['claude-code', 'cursor', 'antigravity', 'opencode'] as const;
export type HostId = (typeof HOST_IDS)[number];

export const SERVER_NAME = 'agent-memory';

/**
 * Data-level definition of one host's MCP config. Native lifecycle capture is a separate concern and is not implied by
 * registration. `configurationFor` (configurations.ts) turns each definition into the HostConfigurationAdapter contract.
 */
export interface HostDefinition {
  readonly id: HostId;
  readonly label: string;
  /** Project-relative path of the MCP config the host reads. */
  readonly relativeConfigPath: string;
  /** Project-relative paths whose presence suggests the host is used here. Only `--all-detected` relies on them. */
  readonly detectionSignals: readonly string[];
  entry(server: ServerSpec): JsonObject;
  merge(doc: JsonObject, entry: JsonObject, path: string): JsonObject;
  /** Removes only the kit's entry. Sibling servers and unknown keys are kept. */
  unmerge(doc: JsonObject, path: string): JsonObject;
  /** The kit's entry as it is currently written, or undefined. Throws when the config's shape is wrong. */
  own(doc: JsonObject, path: string): unknown;
  /** Throws to refuse an install before anything is written. */
  preflight?(root: string): void;
}

function mcpServersEntry(server: ServerSpec): JsonObject {
  return { command: server.command, args: [...server.args], env: { ...server.env } };
}

/** Claude Code, Cursor and Antigravity keep the kit entry under `mcpServers`. */
const mcpServersHost = {
  entry: mcpServersEntry,
  merge: (doc: JsonObject, entry: JsonObject, path: string) => mergeMcpServers(doc, SERVER_NAME, entry, path),
  unmerge: (doc: JsonObject, path: string) => removeMcpServer(doc, SERVER_NAME, path),
  own: (doc: JsonObject, path: string): unknown => objectAt(doc, 'mcpServers', path)[SERVER_NAME],
} as const;

export const HOSTS: Readonly<Record<HostId, HostDefinition>> = {
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    relativeConfigPath: '.mcp.json',
    detectionSignals: ['.claude', '.mcp.json'],
    ...mcpServersHost,
  },
  cursor: {
    id: 'cursor',
    label: 'Cursor',
    relativeConfigPath: '.cursor/mcp.json',
    detectionSignals: ['.cursor'],
    ...mcpServersHost,
  },
  antigravity: {
    id: 'antigravity',
    label: 'Google Antigravity (agy)',
    relativeConfigPath: '.agents/mcp_config.json',
    detectionSignals: ['.agents'],
    ...mcpServersHost,
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode',
    relativeConfigPath: 'opencode.json',
    detectionSignals: ['opencode.json', 'opencode.jsonc', '.opencode'],
    // Current OpenCode schema (opencode.ai/config.json): type "local", command as an array,
    // "environment" for variables, and no "enabled" key, which the schema rejects.
    entry: (server) => ({ type: 'local', command: [server.command, ...server.args], environment: server.env }),
    merge: (doc, entry, path) => mergeOpencode(doc, SERVER_NAME, entry, path),
    unmerge: (doc, path) => removeOpencodeServer(doc, SERVER_NAME, path),
    own: (doc, path) => objectAt(objectAt(doc, 'mcp', path), 'servers', path)[SERVER_NAME],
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
