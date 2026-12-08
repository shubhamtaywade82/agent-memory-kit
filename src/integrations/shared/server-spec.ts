import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ServerSpec } from '../../contracts/adapter.js';

/**
 * Absolute path of the MCP server entry point. It is resolved from this compiled module, so this file must stay in
 * `src/integrations/shared/`: the relative path below depends on that depth.
 */
export function serverEntryPath(): string {
  return fileURLToPath(new URL('../../mcp/server.js', import.meta.url));
}

/** The server every host starts. It is pinned to this project and to the database under its state directory. */
export function serverSpec(root: string): ServerSpec {
  return {
    command: process.execPath,
    args: [serverEntryPath()],
    env: {
      AGENT_MEMORY_PROJECT_ID: root,
      AGENT_MEMORY_DB: join(root, '.agent-memory', 'memory.db'),
    },
  };
}
