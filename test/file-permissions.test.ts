import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { MemoryService } from '../src/core/memory-service.js';
import { installHost } from '../src/integrations/shared/install.js';

// AMK-001: POSIX mode bits. Windows ignores them and uses ACLs instead (see SECURITY.md).
const skip = process.platform === 'win32' ? 'POSIX mode bits are not enforced on Windows (see SECURITY.md)' : false;
const modeOf = (path: string): number => statSync(path).mode & 0o777;

/** Runs with umask 0 so the store must enforce modes itself; a permissive umask would hide a missing chmod. */
function withUmaskZero<T>(run: () => T): T {
  const previous = process.umask(0);
  try { return run(); } finally { process.umask(previous); }
}

test('AMK-001: the .agent-memory directory is 0700 and the database and WAL files are 0600', { skip }, () => {
  const root = mkdtempSync(join(tmpdir(), 'amk-perm-'));
  try {
    const directory = join(root, '.agent-memory');
    const dbPath = join(directory, 'memory.db');
    withUmaskZero(() => {
      const store = new MemoryStore(dbPath);
      const memory = new MemoryService(store);
      memory.startSession({ sessionId: 's-perm', projectId: 'perm', prompt: 'check file modes' });
      assert.equal(modeOf(directory), 0o700, 'directory mode');
      assert.equal(modeOf(dbPath), 0o600, 'database mode');
      assert.ok(existsSync(`${dbPath}-wal`), 'WAL file must exist after a write, or the check below proves nothing');
      assert.equal(modeOf(`${dbPath}-wal`), 0o600, 'WAL mode');
      if (existsSync(`${dbPath}-shm`)) assert.equal(modeOf(`${dbPath}-shm`), 0o600, 'SHM mode');
      store.close();
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AMK-001: a database file left with wider permissions is tightened on open', { skip }, () => {
  const root = mkdtempSync(join(tmpdir(), 'amk-perm-'));
  try {
    const dbPath = join(root, '.agent-memory', 'memory.db');
    withUmaskZero(() => {
      new MemoryStore(dbPath).close();
      chmodSync(dbPath, 0o644);
      new MemoryStore(dbPath).close();
      assert.equal(modeOf(dbPath), 0o600);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AMK-001: install creates the kit-owned .agent-memory directory owner-only, before any store opens', { skip }, () => {
  const root = mkdtempSync(join(tmpdir(), 'amk-perm-'));
  try {
    withUmaskZero(() => { installHost('cursor', root); });
    assert.equal(modeOf(join(root, '.agent-memory')), 0o700);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AMK-001: a directory the kit does not own keeps its mode', { skip }, () => {
  const root = mkdtempSync(join(tmpdir(), 'amk-perm-'));
  try {
    const shared = join(root, 'shared');
    mkdirSync(shared, { mode: 0o755 });
    chmodSync(shared, 0o755);
    withUmaskZero(() => {
      new MemoryStore(join(shared, 'memory.db')).close();
    });
    assert.equal(modeOf(shared), 0o755, 'only the kit-owned .agent-memory directory may be re-moded');
    assert.equal(modeOf(join(shared, 'memory.db')), 0o600, 'the database file is always owner-only');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
