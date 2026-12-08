import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ConfigDocument, ConfigWrite } from '../../contracts/adapter.js';
import { ensureOwnerOnlyDirectory } from '../../storage/file-modes.js';
import { configurationFor } from '../configurations.js';
import type { HostId } from '../registry.js';
import { planGitignoreEntries, type GitignorePlan, type WriteOutcome } from './json-config.js';
import { serverSpec } from './server-spec.js';
import { applyFileSteps, type FileStep, type StepOutcome } from './write-plan.js';

export interface InstallReport {
  hostId: HostId;
  root: string;
  writes: Array<{ path: string; outcome: WriteOutcome }>;
  gitignorePath: string;
  gitignore: WriteOutcome;
  warnings: string[];
}

export interface InstallPlan {
  configs: ConfigWrite[];
  gitignore: GitignorePlan;
}

/** Every write for an install, planned through the host's configuration contract before any file is touched. */
export function planInstall(hostId: HostId, root: string): InstallPlan {
  const configuration = configurationFor(hostId);
  return {
    configs: configuration.plan(root, serverSpec(root)),
    gitignore: planGitignoreEntries(root, configuration.gitignoreEntries),
  };
}

export function serializeConfig(doc: ConfigDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** The complete content a planned write puts on disk, or `null` when the write removes the file. */
export function writeContent(write: ConfigWrite): string | null {
  if (write.text !== undefined) return write.text;
  return write.doc === null ? null : serializeConfig(write.doc);
}

/** An install never removes a file, so a removal in the contract is a contract violation and throws. */
function installStep(write: ConfigWrite): FileStep {
  const content = writeContent(write);
  if (content === null) throw new Error(`${write.path}: an install must not plan a removal`);
  return { path: write.path, content };
}

/** Narrows a step outcome for an install. An install never removes a file, so the other outcomes cannot occur here. */
function installOutcome(outcome: StepOutcome): WriteOutcome {
  if (outcome === 'removed' || outcome === 'absent') throw new Error(`Unexpected ${outcome} during install`);
  return outcome;
}

export function trackedWarnings(root: string, entries: readonly string[]): string[] {
  const warnings: string[] = [];
  for (const entry of entries) {
    const probe = spawnSync('git', ['-C', root, 'ls-files', '--error-unmatch', '--', entry], { encoding: 'utf8' });
    if (probe.status === 0) {
      warnings.push(`${entry} is tracked by git. The installer does not untrack it. To stop tracking it, run: git rm --cached -- ${entry}`);
    }
  }
  return warnings;
}

/**
 * Installs one host. Planning refuses first, so a refusal writes nothing. Then every file is applied as one step
 * sequence: if any step fails, the files already written are rolled back, including the project gitignore.
 */
export function installHost(hostId: HostId, projectPath: string): InstallReport {
  const root = resolve(projectPath);
  const plan = planInstall(hostId, root);
  mkdirSync(root, { recursive: true });
  ensureOwnerOnlyDirectory(join(root, '.agent-memory'));
  const results = applyFileSteps([
    ...plan.configs.map(installStep),
    { path: join(root, '.agent-memory', '.gitignore'), content: '*\n!.gitignore\n' },
    { path: plan.gitignore.path, content: plan.gitignore.content },
  ]);
  const configResults = results.slice(0, plan.configs.length);
  const gitignoreResult = results[results.length - 1];
  if (!gitignoreResult) throw new Error('Install produced no gitignore result');
  const warnings = trackedWarnings(root, configurationFor(hostId).gitignoreEntries);
  return {
    hostId,
    root,
    writes: configResults.map((result) => ({ path: result.path, outcome: installOutcome(result.outcome) })),
    gitignorePath: plan.gitignore.path,
    gitignore: installOutcome(gitignoreResult.outcome),
    warnings,
  };
}
