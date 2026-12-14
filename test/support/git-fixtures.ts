// Temporary git repositories for the identity tests. Not a test file: node --test runs only *.test.js.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'amk-test', GIT_AUTHOR_EMAIL: 'amk-test@example.invalid',
  GIT_COMMITTER_NAME: 'amk-test', GIT_COMMITTER_EMAIL: 'amk-test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args], { cwd, env: gitEnv, encoding: 'utf8' }).trim();
}

/** A scratch directory that is removed by cleanup(). Paths are real paths, so comparisons are stable on macOS. */
export function scratch(prefix: string): { dir: string; cleanup: () => void } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A repository with one commit and, when given, an origin remote. */
export function makeRepo(path: string, remote?: string, content = 'initial'): string {
  mkdirSync(path, { recursive: true });
  git(path, 'init', '-q');
  writeFileSync(join(path, 'README.md'), `${content}\n`);
  git(path, 'add', 'README.md');
  git(path, 'commit', '-q', '-m', 'initial');
  if (remote) git(path, 'remote', 'add', 'origin', remote);
  return path;
}

export function commitAll(path: string, message: string): void {
  git(path, 'add', '-A');
  git(path, 'commit', '-q', '-m', message);
}
