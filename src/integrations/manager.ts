import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ConfigWrite, HostInstallState } from '../contracts/adapter.js';
import { configurationFor } from './configurations.js';
import { type ConfigState, mcpEntryState } from './host-configuration.js';
import { HOST_IDS, HOSTS, type HostId } from './registry.js';
import { ANTIGRAVITY_HOOKS_RELATIVE_PATH, antigravityHookState } from './shared/antigravity-hooks.js';
import { claudeHookState } from './shared/claude-hooks.js';
import {
  type InstallReport, installHost, planInstall, trackedWarnings, writeContent,
} from './shared/install.js';
import { gitignoreEntryState, planGitignoreRemoval } from './shared/json-config.js';
import { OPENCODE_PLUGIN_RELATIVE_PATH, opencodePluginState } from './shared/opencode-plugin.js';
import { serverEntryPath } from './shared/server-spec.js';
import { applyFileSteps, type FileStep, type StepResult } from './shared/write-plan.js';
import { MODE_BITS_ENFORCED, OWNER_ONLY_DIRECTORY, OWNER_ONLY_FILE } from '../storage/file-modes.js';

export interface HostListing { id: HostId; label: string; configPath: string; detectionSignals: string[] }

export interface HostStatus {
  hostId: HostId;
  /** The host's aggregate state, read through its configuration contract. */
  state: HostInstallState;
  /** The kit's MCP entry. */
  config: ConfigState;
  /** The lifecycle hooks file, for hosts that have one: Claude Code and Antigravity. */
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

/** `listed` only when every entry is listed. `unreadable` when any gitignore block cannot be parsed. */
function gitignoreState(root: string, entries: readonly string[]): 'listed' | 'absent' | 'unreadable' {
  const states = entries.map((entry) => gitignoreEntryState(root, entry));
  if (states.includes('unreadable')) return 'unreadable';
  return states.every((state) => state === 'listed') ? 'listed' : 'absent';
}

/** The state of a host's hooks file, or `not-applicable` for a host that has none. Read-only. */
function hookState(hostId: HostId, root: string): ConfigState | 'not-applicable' {
  if (hostId === 'claude-code') return claudeHookState(root);
  if (hostId === 'antigravity') return antigravityHookState(root);
  if (hostId === 'opencode') return opencodePluginState(root);
  return 'not-applicable';
}

/** Read-only. Never writes, never creates the memory store. */
export function hostStatus(hostId: HostId, root: string): HostStatus {
  const configuration = configurationFor(hostId);
  return {
    hostId,
    state: configuration.inspect(root).state,
    config: mcpEntryState(HOSTS[hostId], root),
    hooks: hookState(hostId, root),
    gitignore: gitignoreState(root, configuration.gitignoreEntries),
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

function removalStep(write: ConfigWrite): FileStep {
  return { path: write.path, content: writeContent(write) };
}

/**
 * Plans the removal of one host's kit entries: the files its configuration contract changes, and its line in the
 * agent-memory block of .gitignore. The contract reads and validates every file before returning, so a malformed
 * file is reported and nothing is written. The memory directory and database are never touched.
 */
function planUninstall(hostId: HostId, root: string): FileStep[] {
  const configuration = configurationFor(hostId);
  const steps: FileStep[] = configuration.uninstall(root).map(removalStep);
  const gitignore = planGitignoreRemoval(root, configuration.gitignoreEntries);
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
/** The project file that holds a host's kit hooks, named in doctor messages. */
function hooksFileFor(hostId: HostId): string {
  if (hostId === 'claude-code') return '.claude/settings.local.json';
  if (hostId === 'opencode') return OPENCODE_PLUGIN_RELATIVE_PATH;
  return ANTIGRAVITY_HOOKS_RELATIVE_PATH;
}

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
    const state = mcpEntryState(HOSTS[hostId], root);
    const configPath = HOSTS[hostId].relativeConfigPath;
    if (state === 'absent') {
      checks.push(check(`${hostId} config`, 'ok', 'not configured', hostId));
    } else if (state === 'installed') {
      checks.push(check(`${hostId} config`, 'ok', `${configPath} registers the server for this checkout`, hostId));
      const tracked = trackedWarnings(root, configurationFor(hostId).gitignoreEntries);
      for (const warning of tracked) checks.push(check(`${hostId} tracked`, 'warn', warning, hostId));
    } else if (state === 'stale') {
      checks.push(check(`${hostId} config`, 'warn', `${configPath} points at another checkout. Run: agent-memory integrations install ${hostId}`, hostId));
    } else {
      checks.push(check(`${hostId} config`, 'fail', `${configPath} cannot be read. Fix or remove it, then run the install again.`, hostId));
    }

    const hooks = hookState(hostId, root);
    if (hooks !== 'not-applicable' && hooks !== 'absent') {
      const hooksFile = hooksFileFor(hostId);
      if (hooks === 'installed') checks.push(check(`${hostId} hooks`, 'ok', 'registered for this checkout', hostId));
      else if (hooks === 'stale') checks.push(check(`${hostId} hooks`, 'warn', `hooks point at another checkout. Run: agent-memory integrations install ${hostId}`, hostId));
      else checks.push(check(`${hostId} hooks`, 'fail', `${hooksFile} cannot be read, or it was not written by agent-memory`, hostId));
    }

    if (hostId === 'opencode' && state !== 'absent' && existsSync(join(root, 'opencode.jsonc'))) {
      checks.push(check('opencode config', 'fail', 'opencode.jsonc exists beside opencode.json. Keep one OpenCode config.', hostId));
    }
  }
  return checks;
}
