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
