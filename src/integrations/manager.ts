import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { HOST_IDS, HOSTS, type HostId } from './registry.js';
import { claudeHookState, claudeSettingsPath, removeClaudeCodeHooks } from './shared/claude-hooks.js';
import { type InstallReport, installHost, planInstall, serializeConfig, serverEntryPath, serverSpec, trackedWarnings } from './shared/install.js';
import {
  type JsonObject, gitignoreEntryState, planGitignoreRemoval, readConfigObject,
} from './shared/json-config.js';
import { applyFileSteps, type FileStep, type StepResult } from './shared/write-plan.js';
import { MODE_BITS_ENFORCED, OWNER_ONLY_DIRECTORY, OWNER_ONLY_FILE } from '../storage/file-modes.js';

/** What a host integration looks like on disk. `absent` means the kit has no entry there. */
export type ConfigState = 'installed' | 'stale' | 'absent' | 'invalid';

export interface HostListing { id: HostId; label: string; configPath: string; detectionSignals: string[] }

export interface HostStatus {
  hostId: HostId;
  config: ConfigState;
  hooks: ConfigState | 'not-applicable';
  gitignore: 'listed' | 'absent' | 'unreadable';
  detected: boolean;
}

export interface UninstallReport {
  hostId: HostId;
  root: string;
  writes: StepResult[];
}

export interface DoctorCheck {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
  host?: HostId;
}

export function listHosts(): HostListing[] {
  return HOST_IDS.map((id) => ({
    id,
    label: HOSTS[id].label,
    configPath: HOSTS[id].relativeConfigPath,
    detectionSignals: [...HOSTS[id].detectionSignals],
  }));
}

/** A host is detected when one of its project signals exists. Detection is a hint for `--all-detected`, never a gate. */
export function detectHost(hostId: HostId, root: string): boolean {
  return HOSTS[hostId].detectionSignals.some((signal) => existsSync(join(root, signal)));
}

/** Compares the kit's own entry with what this checkout would write. Malformed JSON or a malformed shape is `invalid`. */
function configState(hostId: HostId, root: string): ConfigState {
  const host = HOSTS[hostId];
  const path = join(root, host.relativeConfigPath);
  if (!existsSync(path)) return 'absent';
  try {
    const current = host.own(readConfigObject(path), path);
    if (current === undefined) return 'absent';
    return JSON.stringify(current) === JSON.stringify(host.entry(serverSpec(root))) ? 'installed' : 'stale';
  } catch {
    return 'invalid';
  }
}

/** Read-only. Never writes, never creates the memory store. */
export function hostStatus(hostId: HostId, root: string): HostStatus {
  return {
    hostId,
    config: configState(hostId, root),
    hooks: hostId === 'claude-code' ? claudeHookState(root) : 'not-applicable',
    gitignore: gitignoreEntryState(root, HOSTS[hostId].relativeConfigPath),
    detected: detectHost(hostId, root),
  };
}

/**
 * Installs every host whose signal is present. Every host is planned first, so a refusal for any host writes nothing.
 * The writes then run host by host. Each host rolls back its own files if it fails. Hosts that finished before a
 * failure stay installed, and the error names the failing host.
 */
export function installDetectedHosts(root: string): InstallReport[] {
  const hosts = HOST_IDS.filter((hostId) => detectHost(hostId, root));
  for (const hostId of hosts) planInstall(hostId, root);
  return hosts.map((hostId) => installHost(hostId, root));
}

function isEmptyConfig(doc: JsonObject, hostId: HostId): boolean {
  // OpenCode's `$schema` is added by the installer. On its own it does not justify keeping the file.
  return Object.keys(doc).filter((key) => !(hostId === 'opencode' && key === '$schema')).length === 0;
}

/**
 * Plans the removal of the kit's entries only: its MCP entry, its Claude Code hooks (matched by script name), and
 * its line in the agent-memory block of .gitignore. Every config is read and validated before any write is planned.
 * A file left empty by the removal is deleted. The memory directory and database are never touched.
 */
function planUninstall(hostId: HostId, root: string): FileStep[] {
  const host = HOSTS[hostId];
  const steps: FileStep[] = [];

  const configPath = join(root, host.relativeConfigPath);
  if (existsSync(configPath)) {
    const doc = readConfigObject(configPath);
    const next = host.unmerge(doc, configPath);
    if (JSON.stringify(next) !== JSON.stringify(doc)) {
      steps.push({ path: configPath, content: isEmptyConfig(next, hostId) ? null : serializeConfig(next) });
    }
  }

  if (hostId === 'claude-code') {
    const settingsPath = claudeSettingsPath(root);
    if (existsSync(settingsPath)) {
      const settings = readConfigObject(settingsPath);
      const next = removeClaudeCodeHooks(settings, settingsPath);
      if (JSON.stringify(next) !== JSON.stringify(settings)) {
        steps.push({ path: settingsPath, content: isEmptyConfig(next, hostId) ? null : serializeConfig(next) });
      }
    }
  }

  const gitignore = planGitignoreRemoval(root, [host.relativeConfigPath]);
  if (gitignore.changed) {
    steps.push({ path: gitignore.path, content: gitignore.content.trim() === '' ? null : gitignore.content });
  }
  return steps;
}

/** Removes the kit's own entries for one host. Planning refuses first, so a malformed file is reported and nothing changes. */
export function uninstallHost(hostId: HostId, root: string): UninstallReport {
  const steps = planUninstall(hostId, root);
  return { hostId, root, writes: applyFileSteps(steps) };
}

function check(name: string, status: DoctorCheck['status'], detail: string, host?: HostId): DoctorCheck {
  return { name, status, detail, ...(host === undefined ? {} : { host }) };
}

/** Node.js 22.16.0 is the floor declared in package.json `engines`. */
function nodeCheck(): DoctorCheck {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  const supported = major > 22 || (major === 22 && minor >= 16);
  return supported
    ? check('node', 'ok', `Node.js ${process.versions.node}`)
    : check('node', 'fail', `Node.js ${process.versions.node}; 22.16.0 or later is required`);
}

function modeCheck(name: string, path: string, expected: number): DoctorCheck {
  const actual = statSync(path).mode & 0o777;
  if (actual === expected) return check(name, 'ok', `${path} is ${actual.toString(8)}`);
  return check(name, 'warn', `${path} is ${actual.toString(8)}; expected ${expected.toString(8)}. Run: chmod ${expected.toString(8)} ${path}`);
}

/**
 * Read-only health check for a project. Fails when a config cannot be read, when the MCP server build is missing,
 * or when the gitignore block is unterminated. Warns on stale entries, loose file modes and git-tracked configs.
 */
export function doctor(root: string): DoctorCheck[] {
  const checks: DoctorCheck[] = [nodeCheck()];

  const entry = serverEntryPath();
  checks.push(existsSync(entry)
    ? check('server entry', 'ok', entry)
    : check('server entry', 'fail', `${entry} is missing. Build the package with npm run build.`));

  const stateDirectory = join(root, '.agent-memory');
  const database = join(stateDirectory, 'memory.db');
  if (MODE_BITS_ENFORCED && existsSync(stateDirectory)) checks.push(modeCheck('state directory mode', stateDirectory, OWNER_ONLY_DIRECTORY));
  if (MODE_BITS_ENFORCED && existsSync(database)) checks.push(modeCheck('database file mode', database, OWNER_ONLY_FILE));

  try {
    planGitignoreRemoval(root, []);
    checks.push(check('gitignore block', 'ok', 'readable'));
  } catch (error) {
    checks.push(check('gitignore block', 'fail', error instanceof Error ? error.message : String(error)));
  }

  for (const hostId of HOST_IDS) {
    const state = configState(hostId, root);
    const configPath = HOSTS[hostId].relativeConfigPath;
    if (state === 'absent') {
      checks.push(check(`${hostId} config`, 'ok', 'not configured', hostId));
    } else if (state === 'installed') {
      checks.push(check(`${hostId} config`, 'ok', `${configPath} registers the server for this checkout`, hostId));
      const tracked = trackedWarnings(root, [configPath]);
      for (const warning of tracked) checks.push(check(`${hostId} tracked`, 'warn', warning, hostId));
    } else if (state === 'stale') {
      checks.push(check(`${hostId} config`, 'warn', `${configPath} points at another checkout. Run: agent-memory integrations install ${hostId}`, hostId));
    } else {
      checks.push(check(`${hostId} config`, 'fail', `${configPath} cannot be read. Fix or remove it, then run the install again.`, hostId));
    }

    if (hostId === 'claude-code') {
      const hooks = claudeHookState(root);
      if (hooks === 'installed') checks.push(check('claude-code hooks', 'ok', 'registered for this checkout', hostId));
      else if (hooks === 'stale') checks.push(check('claude-code hooks', 'warn', 'hooks point at another checkout. Run: agent-memory integrations install claude-code', hostId));
      else if (hooks === 'invalid') checks.push(check('claude-code hooks', 'fail', '.claude/settings.local.json cannot be read', hostId));
    }

    if (hostId === 'opencode' && state !== 'absent' && existsSync(join(root, 'opencode.jsonc'))) {
      checks.push(check('opencode config', 'fail', 'opencode.jsonc exists beside opencode.json. Keep one OpenCode config.', hostId));
    }
  }
  return checks;
}
