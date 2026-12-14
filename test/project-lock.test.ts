// The cross-process project lock (identity/project-lock.ts). Each case uses real processes: the lock must hold between
// processes, fail at once on conflict, be dropped by the operating system when its holder dies however it dies, and
// never be removed from disk. Runs on Linux, macOS and Windows; POSIX-only checks are skipped on Windows.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { acquireProjectLock, projectLockPath, withExclusiveProjectLock } from '../src/identity/project-lock.js';
import { foreignOwnerUnavailable, giveToAnotherUser } from './support/foreign-owner.js';

const POSIX = process.platform !== 'win32';
const lockModule = pathToFileURL(resolve(import.meta.dirname, '../src/identity/project-lock.js')).href;

function scratchRoot(): { dataRoot: string; database: string; cleanup(): void } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'amk-lock-')));
  const dataRoot = join(dir, 'data');
  mkdirSync(join(dataRoot, 'projects'), { recursive: true, mode: 0o700 });
  if (POSIX) chmodSync(dataRoot, 0o700);
  return { dataRoot, database: join(dataRoot, 'projects', '6f1c2b8e-1d2a-4c3b-9e4f-5a6b7c8d9e0f.db'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A child process that takes the lock and holds it until killed. Resolves once it holds it. */
function holder(database: string, mode: 'shared' | 'exclusive'): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { acquireProjectLock } from ${JSON.stringify(lockModule)};
    acquireProjectLock(${JSON.stringify(database)}, ${JSON.stringify(mode)});
    process.stdout.write('held\\n');
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolvePromise, reject) => {
    let err = '';
    child.stderr?.on('data', (chunk: Buffer) => { err += chunk.toString(); });
    child.stdout?.on('data', (chunk: Buffer) => { if (chunk.toString().includes('held')) resolvePromise(child); });
    child.on('exit', (code) => reject(new Error(`holder exited (${code}) before taking the lock: ${err}`)));
  });
}

function killed(child: ChildProcess): Promise<void> {
  return new Promise((resolvePromise) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolvePromise();
    child.once('exit', () => resolvePromise());
    child.kill('SIGKILL');
  });
}

test('the lock file lives in the data root\'s locks folder, one per project', () => {
  const s = scratchRoot();
  try {
    assert.equal(projectLockPath(s.database), join(s.dataRoot, 'locks', '6f1c2b8e-1d2a-4c3b-9e4f-5a6b7c8d9e0f.lock'));
  } finally {
    s.cleanup();
  }
});

test('an exclusive lock held by another process refuses a second exclusive and any shared lock, at once', async () => {
  const s = scratchRoot();
  const child = await holder(s.database, 'exclusive');
  try {
    const started = Date.now();
    assert.throws(() => acquireProjectLock(s.database, 'exclusive'), /PROJECT_LOCKED: another process holds the lock/);
    assert.throws(() => acquireProjectLock(s.database, 'shared'), /PROJECT_LOCKED: this project's memory is locked by a migration/);
    assert.ok(Date.now() - started < 2000, 'taking a conflicting lock must fail at once, not wait');
  } finally {
    await killed(child);
    s.cleanup();
  }
});

test('shared locks coexist, and any shared lock held by another process refuses an exclusive one', async () => {
  const s = scratchRoot();
  const child = await holder(s.database, 'shared');
  try {
    const mine = acquireProjectLock(s.database, 'shared');
    assert.throws(() => acquireProjectLock(s.database, 'exclusive'), /PROJECT_LOCKED/);
    mine.release();
    assert.throws(() => acquireProjectLock(s.database, 'exclusive'), /PROJECT_LOCKED/, 'the other process still holds its shared lock');
  } finally {
    await killed(child);
  }
  try {
    acquireProjectLock(s.database, 'exclusive').release();
  } finally {
    s.cleanup();
  }
});

test('a holder that is killed leaves no stale lock: the system drops it, and the lock file is kept, not removed', async () => {
  const s = scratchRoot();
  try {
    const child = await holder(s.database, 'exclusive');
    const path = projectLockPath(s.database);
    const before = statSync(path);
    await killed(child);
    const lock = acquireProjectLock(s.database, 'exclusive');
    lock.release();
    const after = statSync(path);
    assert.equal(after.ino, before.ino, 'the lock file must never be deleted and recreated');
    assert.equal(after.size, 0, 'the lock file holds no data');
    if (POSIX) assert.equal(after.mode & 0o777, 0o600);
  } finally {
    s.cleanup();
  }
});

test('the lock is released on success and on failure, and releasing twice is harmless', () => {
  const s = scratchRoot();
  try {
    assert.equal(withExclusiveProjectLock(s.database, () => 'done'), 'done');
    assert.throws(() => withExclusiveProjectLock(s.database, () => { throw new Error('work failed'); }), /work failed/);
    const lock = acquireProjectLock(s.database, 'exclusive');
    assert.throws(() => acquireProjectLock(s.database, 'shared'), /PROJECT_LOCKED/, 'a second connection in the same process is refused too');
    lock.release();
    lock.release();
    acquireProjectLock(s.database, 'shared').release();
    assert.ok(existsSync(projectLockPath(s.database)));
  } finally {
    s.cleanup();
  }
});

test('a lock file that is not our own plain, empty, private file is refused, and left as it is', { skip: !POSIX && 'POSIX modes and symlinks' }, () => {
  const s = scratchRoot();
  try {
    const path = projectLockPath(s.database);
    mkdirSync(join(s.dataRoot, 'locks'), { mode: 0o700 });

    writeFileSync(join(s.dataRoot, 'elsewhere'), '');
    symlinkSync(join(s.dataRoot, 'elsewhere'), path);
    assert.throws(() => acquireProjectLock(s.database, 'exclusive'), /PROJECT_LOCKED: .*could not be opened as a lock file/);
    rmSync(path);

    writeFileSync(path, 'not a lock', { mode: 0o600 });
    assert.throws(() => acquireProjectLock(s.database, 'exclusive'), /PROJECT_LOCKED: .*is not empty/);
    rmSync(path);

    writeFileSync(path, '', { mode: 0o644 });
    chmodSync(path, 0o644);
    assert.throws(() => acquireProjectLock(s.database, 'exclusive'), /PROJECT_LOCKED: .*not accessible to others/);
    assert.equal(statSync(path).mode & 0o777, 0o644, 'a refused lock file is not changed');
    rmSync(path);

    chmodSync(join(s.dataRoot, 'locks'), 0o755);
    assert.throws(() => acquireProjectLock(s.database, 'exclusive'), /PROJECT_LOCKED: .*locks must be owned by you/);
  } finally {
    s.cleanup();
  }
});

const foreignSkip = foreignOwnerUnavailable();

test('a locks folder or lock file owned by another user is refused (non-root in CI)', { skip: foreignSkip ?? false }, () => {
  const s = scratchRoot();
  try {
    const locks = join(s.dataRoot, 'locks');
    mkdirSync(locks, { mode: 0o700 });
    chmodSync(locks, 0o700);
    const folder = giveToAnotherUser(locks);
    try {
      assert.throws(() => acquireProjectLock(s.database, 'shared'), /PROJECT_LOCKED: .*locks must be owned by you/, folder.runner);
      assert.throws(() => acquireProjectLock(s.database, 'exclusive'), /PROJECT_LOCKED: .*locks must be owned by you/, folder.runner);
    } finally {
      folder.restore();
    }
    assert.equal(existsSync(projectLockPath(s.database)), false, 'a lock file was made in a folder we do not own');

    const path = projectLockPath(s.database);
    writeFileSync(path, '', { mode: 0o600 });
    chmodSync(path, 0o600);
    const file = giveToAnotherUser(path);
    try {
      // Root can open it and is refused by the owner check; an ordinary user cannot even open it.
      assert.throws(() => acquireProjectLock(s.database, 'exclusive'),
        file.runner === 'root' ? /PROJECT_LOCKED: .*must be owned by you/ : /PROJECT_LOCKED: .*could not be opened as a lock file \(EACCES\)/);
    } finally {
      file.restore();
    }
    acquireProjectLock(s.database, 'exclusive').release();
  } finally {
    s.cleanup();
  }
});
