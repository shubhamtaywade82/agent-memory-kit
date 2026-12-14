// Gives a test file or folder to another user, to check that the kit refuses what it does not own.
//
// Run as root (as in a local container), `path` is given to uid/gid 65534 (nobody). Run as an ordinary user (as on
// the CI runners), `path` is given to root with `sudo -n`; that is the non-root case, where the kit's own ownership
// check is all that stands between it and a file someone else controls. Without root or passwordless sudo the case is
// skipped, unless AMK_REQUIRE_FOREIGN_OWNER=1 (set in CI), where it fails instead.

import { spawnSync } from 'node:child_process';
import { chownSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export interface ForeignOwner {
  /** Who ran the test: 'root' or 'non-root'. */
  readonly runner: 'root' | 'non-root';
  /** Gives `path` (and everything under it) back to the test's user. */
  restore(): void;
}

function chownTree(path: string, uid: number, gid: number): void {
  chownSync(path, uid, gid);
  if (lstatSync(path).isDirectory()) for (const entry of readdirSync(path)) chownTree(join(path, entry), uid, gid);
}

/** Why the case cannot run here, or null when it can. */
export function foreignOwnerUnavailable(): string | null {
  if (process.platform === 'win32') return 'POSIX ownership';
  const uid = process.getuid?.();
  if (uid === 0) return null;
  const probe = spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore' });
  if (probe.status === 0) return null;
  if (process.env.AMK_REQUIRE_FOREIGN_OWNER === '1') throw new Error('AMK_REQUIRE_FOREIGN_OWNER=1, but there is neither root nor passwordless sudo to give a file to another user');
  return 'needs root or passwordless sudo';
}

export function giveToAnotherUser(path: string): ForeignOwner {
  const uid = process.getuid?.() ?? -1;
  const gid = process.getgid?.() ?? -1;
  if (uid === 0) {
    chownTree(path, 65534, 65534);
    return { runner: 'root', restore: () => chownTree(path, 0, 0) };
  }
  const given = spawnSync('sudo', ['-n', 'chown', '-R', '0:0', path], { encoding: 'utf8' });
  if (given.status !== 0) throw new Error(`sudo chown failed: ${given.stderr}`);
  return {
    runner: 'non-root',
    restore: () => {
      const back = spawnSync('sudo', ['-n', 'chown', '-R', `${uid}:${gid}`, path], { encoding: 'utf8' });
      if (back.status !== 0) throw new Error(`sudo chown back failed: ${back.stderr}`);
    },
  };
}
