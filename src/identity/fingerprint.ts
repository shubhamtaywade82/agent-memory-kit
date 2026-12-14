// The repository fingerprint (DM-2): what a marker is bound to on this machine.
//
// - In a git repository with commits: the root commit (the lowest-sorting parentless commit reachable from HEAD) and
//   the origin remote, normalised. A copy of the marker in another history has a different root commit; a fork has the
//   same root commit and a different (or no) origin.
// - Anywhere else (no git, or a repository with no commits yet): the directory's real path.
//
// git runs with every GIT_* variable removed and with fsmonitor and hooks off, so neither the process environment (which
// a host's MCP entry can set) nor the repository's own configuration can point it at another repository or run code.

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { MemoryError } from '../core/errors.js';
import { accountHome } from '../config/user-scope.js';

export type Fingerprint =
  | { readonly kind: 'git'; readonly rootCommit: string; readonly remote: string | null }
  | { readonly kind: 'path'; readonly path: string };

function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  env.HOME = accountHome();
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.LC_ALL = 'C';
  return env;
}

function git(root: string, args: string[]): { ok: boolean; stdout: string } {
  try {
    const stdout = execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', root, ...args], {
      env: gitEnvironment(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000,
    });
    return { ok: true, stdout: stdout.trim() };
  } catch (error) {
    const status = (error as { status?: number | null }).status;
    if (typeof status === 'number') return { ok: false, stdout: '' };
    throw new MemoryError('IDENTITY_BINDING_CORRUPT', `git could not be run to read the repository at ${root}.`, { cause: error });
  }
}

/**
 * Normalises a remote URL for comparison: credentials, scheme and a trailing `.git` or slash are dropped and the host
 * is lowercased, so https and ssh forms of one repository compare equal. scp-style `user@host:path` is read as a URL.
 */
export function normalizeRemote(raw: string): string {
  const value = raw.trim();
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(value);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    return `${scp[1]?.toLowerCase()}/${scp[2]}`.replace(/\.git$/i, '').replace(/\/+$/, '');
  }
  try {
    const url = new URL(value);
    if (url.protocol === 'file:') return `file:${decodeURIComponent(url.pathname)}`.replace(/\/+$/, '');
    const defaultPort = url.protocol === 'ssh:' && url.port === '22';
    const host = `${url.hostname.toLowerCase()}${url.port && !defaultPort ? `:${url.port}` : ''}`;
    return `${host}${decodeURIComponent(url.pathname)}`.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  } catch {
    // A local path used as a remote.
    return `file:${value}`.replace(/\/+$/, '').replace(/\.git$/i, '');
  }
}

export function computeFingerprint(root: string, isGitRepository: boolean): Fingerprint {
  const real = realpathSync(root);
  if (!isGitRepository) return { kind: 'path', path: real };
  if (!git(real, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']).ok) return { kind: 'path', path: real };
  const roots = git(real, ['rev-list', '--max-parents=0', 'HEAD']);
  if (!roots.ok || roots.stdout === '') {
    throw new MemoryError('IDENTITY_BINDING_CORRUPT', `git could not list the root commit of ${real}.`);
  }
  const rootCommit = roots.stdout.split('\n').map((line) => line.trim()).filter(Boolean).sort()[0] ?? '';
  const remote = git(real, ['config', '--get', 'remote.origin.url']);
  return { kind: 'git', rootCommit, remote: remote.ok && remote.stdout !== '' ? normalizeRemote(remote.stdout) : null };
}

export function describeFingerprint(fingerprint: Fingerprint): string {
  return fingerprint.kind === 'path'
    ? `directory ${fingerprint.path}`
    : `root commit ${fingerprint.rootCommit.slice(0, 12)}, origin ${fingerprint.remote ?? '(none)'}`;
}
