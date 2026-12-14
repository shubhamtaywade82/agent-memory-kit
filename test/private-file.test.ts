// Private backups (identity/private-file.ts). A backup holds the legacy memory exactly as it was, so it must be
// readable by the current user only, checked as it really is on disk, and never written over an existing file. Every
// failure fails closed: nothing private is left behind and the source is only read.
//
// The POSIX cases run on Linux and macOS. The Windows access-rule logic is exercised everywhere through a simulated
// platform, and against the real operating system only on Windows.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  aclProblem, copyToPrivateFile, defaultPrivacyPlatform, ensurePrivateDirectory, parseAclReport, restrictAclWithPowerShell,
  type AclReport, type PrivacyPlatform,
} from '../src/identity/private-file.js';

const POSIX = process.platform !== 'win32';
const USER = 'S-1-5-21-1000-1000-1000-1001';

function sha(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function scratch(): { dir: string; source: string; cleanup(): void } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'amk-private-')));
  const source = join(dir, 'source.db');
  writeFileSync(source, Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(3 * 1024 * 1024, 7)]));
  return { dir, source, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A Windows platform simulated on any system: access rules come from `report`, and each call is recorded. */
function simulatedWindows(report: (path: string) => AclReport, calls: Array<{ path: string; size: number }> = []): PrivacyPlatform {
  return {
    ...defaultPrivacyPlatform,
    platform: 'win32',
    createExclusive: (path) => openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600),
    restrictAcl: (path) => {
      calls.push({ path, size: statSync(path).isFile() ? statSync(path).size : -1 });
      return report(path);
    },
  };
}

const onlyMe: AclReport = { protected: true, user: USER, rules: [{ sid: USER, type: 'Allow', inherited: false }] };

test('POSIX: the copy is a new 0600 file in a 0700 folder, byte-identical, and the source is only read', { skip: !POSIX && 'POSIX modes' }, () => {
  const s = scratch();
  try {
    const before = sha(s.source);
    const sourceMode = statSync(s.source).mode;
    const folder = join(s.dir, 'backups');
    ensurePrivateDirectory(folder);
    const target = join(folder, 'legacy.db');
    copyToPrivateFile(s.source, target);
    assert.equal(statSync(folder).mode & 0o777, 0o700);
    assert.equal(statSync(target).mode & 0o777, 0o600);
    assert.equal(sha(target), before);
    assert.equal(sha(s.source), before);
    assert.equal(statSync(s.source).mode, sourceMode);
  } finally {
    s.cleanup();
  }
});

test('an existing backup is never opened or overwritten, and a link in its place is refused', () => {
  const s = scratch();
  try {
    const target = join(s.dir, 'legacy.db');
    writeFileSync(target, 'an earlier backup');
    assert.throws(() => copyToPrivateFile(s.source, target), /BACKUP_NOT_PRIVATE: .*already exists; an existing backup is never overwritten/);
    assert.equal(readFileSync(target, 'utf8'), 'an earlier backup');
    if (POSIX) {
      const linked = join(s.dir, 'linked.db');
      symlinkSync(join(s.dir, 'nowhere.db'), linked);
      assert.throws(() => copyToPrivateFile(s.source, linked), /BACKUP_NOT_PRIVATE/);
      assert.equal(existsSync(join(s.dir, 'nowhere.db')), false, 'the link was followed');
    }
  } finally {
    s.cleanup();
  }
});

test('POSIX: a filesystem that ignores modes fails closed before any data is written, and leaves no file', { skip: !POSIX && 'POSIX modes' }, () => {
  const s = scratch();
  try {
    const ignoresModes: PrivacyPlatform = {
      ...defaultPrivacyPlatform,
      createExclusive: (path) => {
        const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
        chmodSync(path, 0o644);
        return fd;
      },
      fchmod: () => {},
      chmod: () => {},
    };
    const target = join(s.dir, 'legacy.db');
    assert.throws(() => copyToPrivateFile(s.source, target, ignoresModes), /BACKUP_NOT_PRIVATE: .*its mode is 644/);
    assert.equal(existsSync(target), false, 'a file that could not be made private must be removed');

    const folder = join(s.dir, 'open-folder');
    mkdirSync(folder, { mode: 0o755 });
    chmodSync(folder, 0o755);
    assert.throws(() => ensurePrivateDirectory(folder, ignoresModes), /BACKUP_NOT_PRIVATE: .*its mode is 755/);
  } finally {
    s.cleanup();
  }
});

test('POSIX: an existing folder of yours with open modes is tightened; a link in place of the folder is refused', { skip: !POSIX && 'POSIX modes' }, () => {
  const s = scratch();
  try {
    const folder = join(s.dir, 'backups');
    mkdirSync(folder, { mode: 0o755 });
    chmodSync(folder, 0o755);
    ensurePrivateDirectory(folder);
    assert.equal(statSync(folder).mode & 0o777, 0o700);

    const real = join(s.dir, 'real');
    mkdirSync(real, { mode: 0o700 });
    const linked = join(s.dir, 'linked');
    symlinkSync(real, linked);
    assert.throws(() => ensurePrivateDirectory(linked), /BACKUP_NOT_PRIVATE: .*not a plain directory/);
    assert.equal(lstatSync(linked).isSymbolicLink(), true);
  } finally {
    s.cleanup();
  }
});

test('Windows (simulated): access rules are restricted on the empty file before the copy, and checked again after', () => {
  const s = scratch();
  try {
    const calls: Array<{ path: string; size: number }> = [];
    const platform = simulatedWindows(() => onlyMe, calls);
    const folder = join(s.dir, 'backups');
    ensurePrivateDirectory(folder, platform);
    const target = join(folder, 'legacy.db');
    copyToPrivateFile(s.source, target, platform);
    assert.deepEqual(calls.map((call) => [call.path, call.size]), [[folder, -1], [target, 0], [target, statSync(s.source).size]]);
    assert.equal(sha(target), sha(s.source));
  } finally {
    s.cleanup();
  }
});

test('Windows (simulated): inherited, shared, deny or unreadable access rules fail closed and leave no file', () => {
  const s = scratch();
  try {
    const cases: Array<[string, (path: string) => AclReport, RegExp]> = [
      ['inherits', () => ({ ...onlyMe, protected: false }), /still inherits access rules/],
      ['shared', () => ({ ...onlyMe, rules: [...onlyMe.rules, { sid: 'S-1-5-32-545', type: 'Allow', inherited: false }] }), /has 2 access rules/],
      ['someone else', () => ({ ...onlyMe, rules: [{ sid: 'S-1-5-32-545', type: 'Allow', inherited: false }] }), /not an explicit allow for you/],
      ['deny', () => ({ ...onlyMe, rules: [{ sid: USER, type: 'Deny', inherited: false }] }), /not an explicit allow for you/],
      ['tool failed', () => { throw new Error('PowerShell could not set the access rules (exit 1)'); }, /PowerShell could not set the access rules/],
    ];
    for (const [name, report, expected] of cases) {
      const target = join(s.dir, `legacy-${name.replace(/\s/g, '-')}.db`);
      assert.throws(() => copyToPrivateFile(s.source, target, simulatedWindows(report)), (error: Error) => {
        assert.match(error.message, /^BACKUP_NOT_PRIVATE: /, name);
        assert.match(error.message, expected, name);
        return true;
      });
      assert.equal(existsSync(target), false, `${name}: the file must be removed`);
    }
    // The second check (after the copy) fails too: the file is removed, not left with the data in it.
    let call = 0;
    const target = join(s.dir, 'legacy-late.db');
    assert.throws(() => copyToPrivateFile(s.source, target, simulatedWindows(() => (call++ === 0 ? onlyMe : { ...onlyMe, protected: false }))), /BACKUP_NOT_PRIVATE/);
    assert.equal(existsSync(target), false);
  } finally {
    s.cleanup();
  }
});

test('the access-rule report is parsed strictly; one rule serialised as an object is accepted', () => {
  assert.deepEqual(parseAclReport(JSON.stringify({ protected: true, user: USER, rules: { sid: USER, type: 'Allow', inherited: false } })), onlyMe);
  assert.equal(aclProblem(parseAclReport(JSON.stringify(onlyMe))), null);
  assert.throws(() => parseAclReport('not json'));
  assert.throws(() => parseAclReport(JSON.stringify({ protected: 'yes', user: USER, rules: [] })), /malformed/);
  assert.throws(() => parseAclReport(JSON.stringify({ protected: true, user: USER, rules: [{ sid: USER }] })), /malformed/);
  assert.equal(aclProblem({ protected: true, user: USER, rules: [] }), 'it has 0 access rules, not one');
});

test('Windows (real): the backup and its folder end with one access rule, full control for the current user', { skip: POSIX && 'Windows only' }, () => {
  const s = scratch();
  try {
    const folder = join(s.dir, 'backups');
    ensurePrivateDirectory(folder);
    const target = join(folder, 'legacy.db');
    copyToPrivateFile(s.source, target);
    assert.equal(sha(target), sha(s.source));
    for (const path of [folder, target]) {
      const report = restrictAclWithPowerShell(path);
      assert.equal(aclProblem(report), null, `${path}: ${JSON.stringify(report)}`);
    }
    const fd = openSync(s.source, 'r');
    closeSync(fd);
  } finally {
    s.cleanup();
  }
});
