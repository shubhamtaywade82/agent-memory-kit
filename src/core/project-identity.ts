import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * The default project for a directory. Inside a git checkout it is the checkout root, so a session started from
 * a subdirectory joins the same project as one started at the root. Outside any checkout it is the directory
 * itself. An explicit AGENT_MEMORY_PROJECT_ID or --project still takes precedence; callers apply it first.
 *
 * The nearest `.git` entry wins, so a nested repository (a submodule) is its own project.
 */
export function resolveProjectRoot(cwd: string): string {
  const start = path.resolve(cwd);
  let dir = start;
  for (;;) {
    if (existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

/**
 * The project a hook writes to. An explicit AGENT_MEMORY_PROJECT_ID wins, as it does for the CLI and the MCP server.
 * Otherwise it is the checkout root of the directory the host reported, or of the process directory when the host
 * reported none. Every hook uses this one rule, so a hook and the MCP server agree on the project.
 */
export function hookProjectId(hostCwd: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.AGENT_MEMORY_PROJECT_ID;
  if (explicit !== undefined) return explicit;
  const directory = hostCwd !== undefined && hostCwd !== '' ? hostCwd : process.cwd();
  return resolveProjectRoot(directory);
}
