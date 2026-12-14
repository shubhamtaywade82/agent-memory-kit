import { fileURLToPath } from 'node:url';
import type { ServerSpec } from '../../contracts/adapter.js';

/**
 * Absolute path of the MCP server entry point. It is resolved from this compiled module, so this file must stay in
 * `src/integrations/shared/`: the relative path below depends on that depth.
 */
export function serverEntryPath(): string {
  return fileURLToPath(new URL('../../mcp/server.js', import.meta.url));
}

/**
 * The server every host starts. It carries no project or database setting: the server resolves its project from the
 * working directory's marker and this machine's binding (R6), so nothing in a host's configuration can choose it.
 * The root is kept in the signature for the hosts' configuration writers.
 */
export function serverSpec(_root: string): ServerSpec {
  return { command: process.execPath, args: [serverEntryPath()], env: {} };
}
