import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** What happened to one file. `content: null` in a step removes the file. */
export type StepOutcome = 'created' | 'updated' | 'unchanged' | 'removed' | 'absent';
export interface FileStep { path: string; content: string | null }
export interface StepResult { path: string; outcome: StepOutcome }

/** Replaces a file atomically: a sibling temp file is written, then renamed over the target. The temp file is removed on failure. */
export function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, content, 'utf8');
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

interface Touched { path: string; original: string | null }

/**
 * Applies file steps in order, and rolls them back if any step fails. Each step is atomic on its own.
 * Rollback restores the original content of every file this run changed, removes files it created,
 * and rethrows the original error. Rollback failures are reported in the error message, not swallowed.
 */
export function applyFileSteps(steps: readonly FileStep[]): StepResult[] {
  const results: StepResult[] = [];
  const touched: Touched[] = [];
  try {
    for (const step of steps) {
      const original = existsSync(step.path) ? readFileSync(step.path, 'utf8') : null;
      const outcome = applyOne(step, original);
      if (outcome === 'created' || outcome === 'updated' || outcome === 'removed') touched.push({ path: step.path, original });
      results.push({ path: step.path, outcome });
    }
    return results;
  } catch (error) {
    const failures = rollback(touched);
    if (failures.length === 0) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${reason}. Rollback could not restore: ${failures.join(', ')}. Restore these files from version control or a backup.`, { cause: error });
  }
}

function applyOne(step: FileStep, original: string | null): StepOutcome {
  if (step.content === null) {
    if (original === null) return 'absent';
    rmSync(step.path);
    return 'removed';
  }
  if (original === step.content) return 'unchanged';
  atomicWrite(step.path, step.content);
  return original === null ? 'created' : 'updated';
}

/** Undoes changes in reverse order. Returns the paths that could not be restored. */
function rollback(touched: readonly Touched[]): string[] {
  const failures: string[] = [];
  for (const change of [...touched].reverse()) {
    try {
      if (change.original === null) rmSync(change.path, { force: true });
      else atomicWrite(change.path, change.original);
    } catch {
      failures.push(change.path);
    }
  }
  return failures;
}
