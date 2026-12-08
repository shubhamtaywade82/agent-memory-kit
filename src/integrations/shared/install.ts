import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOSTS, type HostId, type ServerSpec } from '../registry.js';
import { ensureOwnerOnlyDirectory } from '../../storage/file-modes.js';
import { planClaudeCodeHooks } from './claude-hooks.js';
import { type JsonObject, planGitignoreEntries, type PlannedWrite, readConfigObject, type WriteOutcome } from './json-config.js';
import { applyFileSteps, type StepOutcome } from './write-plan.js';

export interface InstallReport {
  hostId: HostId;
  root: string;
  writes: Array<{ path: string; outcome: WriteOutcome }>;
  gitignorePath: string;
  gitignore: WriteOutcome;
  warnings: string[];
}

/** Absolute path of the MCP server entry point, resolved from this compiled module. */
export function serverEntryPath(): string {
  return fileURLToPath(new URL('../../mcp/server.js', import.meta.url));
}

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

/** Plans the MCP registration for one host. Runs the host's preflight first. */
export function planHostConfig(hostId: HostId, root: string): PlannedWrite {
  const host = HOSTS[hostId];
  host.preflight?.(root);
  const path = join(root, host.relativeConfigPath);
  const doc = readConfigObject(path);
  return { path, doc: host.merge(doc, host.entry(serverSpec(root)), path) };
}

/** Every write for an install, planned before any file is touched. Any refusal throws here and nothing is written. */
export function planInstall(hostId: HostId, root: string): { configs: PlannedWrite[]; gitignore: { path: string; content: string } } {
  const configs: PlannedWrite[] = [];
  if (hostId === 'claude-code') configs.push(planClaudeCodeHooks(root));
  configs.push(planHostConfig(hostId, root));
  const gitignore = planGitignoreEntries(root, [HOSTS[hostId].relativeConfigPath]);
  return { configs, gitignore };
}

export function serializeConfig(doc: JsonObject): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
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
    ...plan.configs.map((config) => ({ path: config.path, content: serializeConfig(config.doc) })),
    { path: join(root, '.agent-memory', '.gitignore'), content: '*\n!.gitignore\n' },
    { path: plan.gitignore.path, content: plan.gitignore.content },
  ]);
  const configResults = results.slice(0, plan.configs.length);
  const gitignoreResult = results[results.length - 1];
  if (!gitignoreResult) throw new Error('Install produced no gitignore result');
  const warnings = trackedWarnings(root, [HOSTS[hostId].relativeConfigPath]);
  return {
    hostId,
    root,
    writes: configResults.map((result) => ({ path: result.path, outcome: installOutcome(result.outcome) })),
    gitignorePath: plan.gitignore.path,
    gitignore: installOutcome(gitignoreResult.outcome),
    warnings,
  };
}
