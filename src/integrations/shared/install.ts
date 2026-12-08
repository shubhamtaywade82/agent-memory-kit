import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOSTS, type HostId, type ServerSpec } from '../registry.js';
import { ensureOwnerOnlyDirectory } from '../../storage/file-modes.js';
import {
  objectAt,
  planGitignoreEntries,
  type JsonObject,
  type PlannedWrite,
  readConfigObject,
  writeConfigIfChanged,
  writeTextIfChanged,
  type WriteOutcome,
} from './json-config.js';

const CLAUDE_HOOK_EVENTS = ['SessionStart', 'PostToolUse', 'Stop', 'SessionEnd'] as const;
/** SessionEnd has a 1.5s default budget. The optional local compressor needs up to 30s, so this hook gets 40s. */
const SESSION_END_TIMEOUT_SECONDS = 40;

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

/** Plans the Claude Code lifecycle hooks in `.claude/settings.local.json`. Existing hooks and settings are kept. */
export function planClaudeCodeHooks(root: string): PlannedWrite {
  const path = join(root, '.claude', 'settings.local.json');
  const settings = readConfigObject(path);
  const existingHooks = objectAt(settings, 'hooks', path);
  const hookPath = fileURLToPath(new URL('../../adapters/claude-code-hook.js', import.meta.url));
  const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(hookPath)}`;
  const hooks: JsonObject = { ...existingHooks };
  for (const name of CLAUDE_HOOK_EVENTS) {
    const existing = existingHooks[name];
    const current: unknown[] = Array.isArray(existing) ? [...existing] : [];
    if (!current.some((entry) => JSON.stringify(entry).includes(hookPath))) {
      const hook = name === 'SessionEnd'
        ? { type: 'command', command, timeout: SESSION_END_TIMEOUT_SECONDS }
        : { type: 'command', command };
      current.push({ hooks: [hook] });
    }
    hooks[name] = current;
  }
  return { path, doc: { ...settings, hooks } };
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

function trackedWarnings(root: string, entries: readonly string[]): string[] {
  const warnings: string[] = [];
  for (const entry of entries) {
    const probe = spawnSync('git', ['-C', root, 'ls-files', '--error-unmatch', '--', entry], { encoding: 'utf8' });
    if (probe.status === 0) {
      warnings.push(`${entry} is tracked by git. The installer does not untrack it. To stop tracking it, run: git rm --cached -- ${entry}`);
    }
  }
  return warnings;
}

export function installHost(hostId: HostId, projectPath: string): InstallReport {
  const root = resolve(projectPath);
  const plan = planInstall(hostId, root);
  mkdirSync(root, { recursive: true });
  const writes = plan.configs.map((config) => ({ path: config.path, outcome: writeConfigIfChanged(config.path, config.doc) }));
  ensureOwnerOnlyDirectory(join(root, '.agent-memory'));
  writeTextIfChanged(join(root, '.agent-memory', '.gitignore'), '*\n!.gitignore\n');
  const gitignore = writeTextIfChanged(plan.gitignore.path, plan.gitignore.content);
  const warnings = trackedWarnings(root, [HOSTS[hostId].relativeConfigPath]);
  return { hostId, root, writes, gitignorePath: plan.gitignore.path, gitignore, warnings };
}
