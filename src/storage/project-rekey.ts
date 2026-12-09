import { isAbsolute } from 'node:path';
import { resolveProjectRoot } from '../core/project-identity.js';
import type { ProjectMoveSpec, ProjectRowCount } from './sqlite-store.js';

/** A stored project that sits inside a checkout, and the checkout root its rows should belong to. */
export interface ProjectMove extends ProjectMoveSpec {
  readonly sessions: number;
  readonly observations: number;
}

export interface ProjectRekeyPlan {
  readonly moves: readonly ProjectMove[];
  /** Stored projects that keep their ID, with the reason. Explicit IDs are listed so the operator can see them. */
  readonly unchanged: ReadonlyArray<{ readonly projectId: string; readonly reason: string }>;
}

export interface PlanOptions {
  /** Restricts the plan to one stored project, given as the absolute path a dry run printed. */
  readonly only?: string;
  /** The checkout lookup. Defaults to the same rule the hooks used. Injected so the rule can be tested without a filesystem. */
  readonly resolveRoot?: (directory: string) => string;
}

/**
 * Decides which stored projects move to their checkout root. Before the hook fix, a hook stored the directory the host
 * reported, so a session started in `repo/packages/api` was stored under that directory, not under `repo`. Those IDs are
 * absolute paths, so they are the candidates. A relative ID such as `my-project` is an explicit AGENT_MEMORY_PROJECT_ID
 * and is never moved. An explicit absolute ID that names a subdirectory looks the same in the database, so it is listed
 * as a move. The dry run shows every move, and `only` narrows the apply to one project.
 *
 * A stored directory that is outside any checkout, or already is a checkout root, is not reported.
 */
export function planProjectRekey(counts: readonly ProjectRowCount[], options: PlanOptions = {}): ProjectRekeyPlan {
  const resolveRoot = options.resolveRoot ?? resolveProjectRoot;
  const moves: ProjectMove[] = [];
  const unchanged: Array<{ projectId: string; reason: string }> = [];
  for (const row of counts) {
    if (options.only !== undefined && row.projectId !== options.only) continue;
    if (!isAbsolute(row.projectId)) {
      unchanged.push({ projectId: row.projectId, reason: 'explicit project ID, not a directory path' });
      continue;
    }
    const root = resolveRoot(row.projectId);
    if (root === row.projectId) continue;
    moves.push({ from: row.projectId, to: root, sessions: row.sessions, observations: row.observations });
  }
  return { moves, unchanged };
}
