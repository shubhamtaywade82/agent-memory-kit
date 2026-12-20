// The legacy identity data migration (`migrate-identity --apply`, `--rollback`), stacked on the R6 identity work.
//
// Every database here is synthetic and lives in a scratch directory; the data root is a scratch user home. The
// invariants under test: the legacy file is never written, a verified backup comes first, the new store is verified
// before it is linked and is never linked over an existing store, several legacy ids never merge into one project
// without --map, a fork or another project's rows are refused, an interrupted or failed run leaves nothing half done
// and the next run finishes or starts over, and a rollback never discards memory recorded after the migration.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, constants, cpSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { MemoryService } from '../src/core/memory-service.js';
import { RuleBasedCompressor } from '../src/providers/compressor.js';
import { MARKER_FILE } from '../src/identity/marker.js';
import { reinitProject } from '../src/identity/resolve.js';
import { applyIdentityMigration, rollbackIdentityMigration, type MigrationResult } from '../src/identity/migrate-apply.js';
import { readLedger } from '../src/identity/migration-ledger.js';
import { openProjectMemory } from '../src/runtime/open-project.js';
import { acquireProjectLock } from '../src/identity/project-lock.js';
import { defaultPrivacyPlatform, type AclReport, type PrivacyPlatform } from '../src/identity/private-file.js';
import { git, makeRepo, scratch } from './support/git-fixtures.js';
import { cleanEnv, nodeArgs, testDataRoot } from './support/security-helpers.js';
import { initTestProject } from './support/project-fixture.js';
import { foreignOwnerUnavailable, giveToAnotherUser } from './support/foreign-owner.js';

const cli = resolve(import.meta.dirname, '../../dist/src/cli.js');
const applyModule = pathToFileURL(resolve(import.meta.dirname, '../../dist/src/identity/migrate-apply.js')).href;
const FIXTURES = resolve(import.meta.dirname, '../../test/fixtures');

const MINE = 'mine-marker-qx7';
const THEIRS = 'other-project-marker-zq9';

function sha(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** sha256 of every file under `dir`. */
function tree(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    out[path] = sha(path);
  }
  return out;
}

function filesIn(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** A pre-R6 database: rows keyed by `checkout`, by any `extra` ids, and by another project's id. */
async function legacyDatabase(path: string, checkout: string, extra: readonly string[] = []): Promise<void> {
  mkdirSync(join(path, '..'), { recursive: true });
  const store = new MemoryStore(path);
  const memory = new MemoryService(store, new RuleBasedCompressor());
  try {
    memory.startSession({ sessionId: 'old-1', projectId: checkout, prompt: 'old work' });
    await memory.recordToolEvent({ sessionId: 'old-1', projectId: checkout, toolName: 'Edit', input: 'a', output: `${MINE} changed a` });
    await memory.recordToolEvent({ sessionId: 'old-1', projectId: checkout, toolName: 'Edit', input: 'b', output: `${MINE} changed b` });
    await memory.completeSession('old-1', checkout);
    memory.startSession({ sessionId: 'other-1', projectId: 'pinned-by-env', prompt: 'other' });
    await memory.recordToolEvent({ sessionId: 'other-1', projectId: 'pinned-by-env', toolName: 'Edit', input: 'c', output: `${THEIRS} changed c` });
    for (const [index, id] of extra.entries()) {
      memory.startSession({ sessionId: `extra-${index}`, projectId: id, prompt: 'extra' });
      await memory.recordToolEvent({ sessionId: `extra-${index}`, projectId: id, toolName: 'Edit', input: 'e', output: `extra ${index}` });
    }
  } finally {
    store.close();
  }
}

/** A repository with a committed marker that this machine has not bound yet (first use). */
function firstUseRepo(path: string, remote?: string): { root: string; projectId: string } {
  const root = makeRepo(path, remote);
  const projectId = randomUUID();
  writeFileSync(join(root, MARKER_FILE), `${JSON.stringify({ schemaVersion: 1, projectId, createdAt: '2026-01-01T00:00:00.000Z' })}\n`);
  return { root, projectId };
}

function closeOpened(opened: ReturnType<typeof openProjectMemory>): void {
  (opened.memory.store as MemoryStore).close();
}

function run(args: string[], cwd: string, home: string) {
  return spawnSync(process.execPath, nodeArgs(cli, ...args), { cwd, env: cleanEnv(home), encoding: 'utf8' });
}

/** project_id values in each record table of a store, read without writing. */
function projectIdsIn(path: string): string[] {
  const url = pathToFileURL(path);
  url.searchParams.set('immutable', '1');
  const db = new DatabaseSync(url, { readOnly: true });
  try {
    const ids = new Set<string>();
    for (const table of ['sessions', 'observations', 'quarantine', 'session_summary_history']) {
      for (const row of db.prepare(`SELECT DISTINCT project_id AS id FROM ${table}`).all() as Array<{ id: string | null }>) ids.add(String(row.id));
    }
    return [...ids].sort();
  } finally {
    db.close();
  }
}

interface Fixture { ws: { dir: string; cleanup(): void }; home: string; dataRoot: string; root: string; projectId: string; legacy: string }

async function fixture(prefix: string, extra: (root: string, projectId: string) => string[] = () => []): Promise<Fixture> {
  const ws = scratch(prefix);
  const home = join(ws.dir, 'home');
  const { root, projectId } = firstUseRepo(join(ws.dir, 'repo'), 'https://github.com/acme/app.git');
  const legacy = join(root, '.agent-memory', 'memory.db');
  await legacyDatabase(legacy, root, extra(root, projectId));
  return { ws, home, dataRoot: testDataRoot(home), root, projectId, legacy };
}

test('migrate-identity with no flag is a dry run that writes nothing, and --dry-run with --apply is refused', async () => {
  const f = await fixture('amk-mig-default-');
  try {
    const before = { repo: tree(f.root), data: tree(f.dataRoot) };
    const result = run(['migrate-identity'], f.root, f.home);
    assert.equal(result.status, 0, result.stderr);
    const plan = JSON.parse(result.stdout) as { dryRun: boolean; apply: { ready: boolean; legacyProjectIds: string[]; problems: string[] } };
    assert.equal(plan.dryRun, true);
    assert.deepEqual(plan.apply, { ready: true, legacyProjectIds: [f.root], problems: [] });
    const both = run(['migrate-identity', '--dry-run', '--apply'], f.root, f.home);
    assert.notEqual(both.status, 0);
    assert.match(both.stderr, /not both/);
    assert.deepEqual(tree(f.root), before.repo);
    assert.deepEqual(tree(f.dataRoot), before.data);
    assert.equal(existsSync(f.dataRoot), false, 'a dry run must not create the data root');
  } finally {
    f.ws.cleanup();
  }
});

test('--apply moves only this checkout\'s rows into a new verified store, backs up first and never writes the legacy file', async () => {
  const f = await fixture('amk-mig-apply-');
  try {
    const legacyBefore = sha(f.legacy);
    assert.ok(readFileSync(f.legacy).includes(THEIRS), 'fixture sanity: the other project\'s text is in the legacy file');
    const result = run(['migrate-identity', '--apply'], f.root, f.home);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout) as MigrationResult;
    assert.equal(report.status, 'migrated');
    assert.equal(report.projectId, f.projectId);
    assert.deepEqual(report.legacyProjectIds, [f.root]);
    assert.deepEqual(report.moved, { sessions: 1, observations: 2, quarantine: 0, summaryHistory: 0 });
    assert.deepEqual(report.checks, { integrity: 'ok', foreignKeys: 'unchanged', fullText: 'ok', content: 'match' });
    assert.equal(report.sourcePreserved, true);
    assert.deepEqual(report.leftInSource.map((item) => item.legacyProjectId), ['pinned-by-env']);

    assert.equal(sha(f.legacy), legacyBefore, 'the legacy file changed');
    assert.equal(existsSync(`${f.legacy}-wal`), false);
    assert.equal(sha(report.backup.path), legacyBefore, 'the backup is not a byte copy of the legacy file');
    const destination = join(f.dataRoot, 'projects', `${f.projectId}.db`);
    assert.equal(report.destination.path, destination);
    assert.equal(sha(destination), report.destination.sha256);
    assert.deepEqual(projectIdsIn(destination), [f.projectId]);
    assert.equal(readFileSync(destination).includes(THEIRS), false, 'another project\'s text survived in the new store');
    assert.deepEqual(filesIn(join(f.dataRoot, 'projects')), [`${f.projectId}.db`], 'a staging or lock file was left behind');
    const ledger = readLedger(f.dataRoot);
    assert.deepEqual(ledger.entries.map((entry) => entry.status), ['complete']);

    // A second run is a no-op.
    const before = tree(f.dataRoot);
    const again = run(['migrate-identity', '--apply'], f.root, f.home);
    assert.equal(again.status, 0, again.stderr);
    assert.equal((JSON.parse(again.stdout) as MigrationResult).status, 'already-migrated');
    assert.deepEqual(tree(f.dataRoot), before, 'a repeated migration changed the data root');

    // The moved memory is readable through the normal path, full-text index included.
    const search = run(['search', '--query', 'changed'], f.root, f.home);
    assert.equal(search.status, 0, search.stderr);
    assert.match(search.stdout, /changed a|changed b/);
    assert.doesNotMatch(search.stdout, new RegExp(THEIRS));
    assert.equal(sha(f.legacy), legacyBefore);
  } finally {
    f.ws.cleanup();
  }
});

test('an existing store is never overwritten: an empty one is set aside only on request, a non-empty one is refused', async () => {
  const f = await fixture('amk-mig-dest-');
  try {
    // A first use through the normal path creates the project's empty store.
    closeOpened(openProjectMemory({ cwd: f.root, dataRoot: f.dataRoot, warn: () => {} }));
    const destination = join(f.dataRoot, 'projects', `${f.projectId}.db`);
    const emptySha = sha(destination);
    const legacyBefore = sha(f.legacy);
    const before = tree(f.dataRoot);

    const refused = run(['migrate-identity', '--apply'], f.root, f.home);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /MIGRATION_CONFLICT.*exists and is empty.*--replace-empty-destination/);
    assert.deepEqual(tree(f.dataRoot), before, 'a refused migration changed the data root');

    const replaced = run(['migrate-identity', '--apply', '--replace-empty-destination'], f.root, f.home);
    assert.equal(replaced.status, 0, replaced.stderr);
    const report = JSON.parse(replaced.stdout) as MigrationResult;
    assert.ok(report.destination.setAside, 'the empty store was not set aside');
    assert.equal(sha(report.destination.setAside), emptySha, 'the set-aside store is not the empty store that was there');
    assert.deepEqual(projectIdsIn(destination), [f.projectId]);
    assert.equal(sha(f.legacy), legacyBefore);

    // Memory recorded after the migration makes the store non-empty; a second, different migration is refused.
    const opened = openProjectMemory({ cwd: f.root, dataRoot: f.dataRoot, warn: () => {} });
    opened.memory.startSession({ sessionId: 'new-1', projectId: f.projectId, prompt: 'new work' });
    closeOpened(opened);
    const again = run(['migrate-identity', '--apply', '--replace-empty-destination', '--map', 'pinned-by-env'], f.root, f.home);
    assert.notEqual(again.status, 0);
    assert.match(again.stderr, /already holds \d+ record\(s\); a migration never overwrites/);
    assert.deepEqual(projectIdsIn(destination), [f.projectId]);
  } finally {
    f.ws.cleanup();
  }
});

test('another project\'s text does not survive in the new store\'s free pages', async () => {
  const f = await fixture('amk-mig-pages-');
  try {
    const store = new MemoryStore(f.legacy);
    const memory = new MemoryService(store, new RuleBasedCompressor());
    try {
      memory.startSession({ sessionId: 'bulk', projectId: 'pinned-by-env', prompt: 'bulk' });
      for (let index = 0; index < 300; index += 1) {
        await memory.recordToolEvent({ sessionId: 'bulk', projectId: 'pinned-by-env', toolName: 'Edit', input: `i${index}`, output: `${THEIRS} ${'x'.repeat(200)} ${index}` });
      }
    } finally {
      store.close();
    }
    const report = applyIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot });
    assert.equal(report.status, 'migrated');
    assert.equal(readFileSync(report.destination.path).includes(THEIRS), false, 'deleted rows of another project are still in the file');
  } finally {
    f.ws.cleanup();
  }
});

test('a store that appears at the destination during the run is never overwritten', async () => {
  // 'pending-recorded' is before the existence check; 'set-aside' is between that check and the link,
  // so only the link's own refusal (EEXIST) protects the agent's file there.
  for (const stage of ['pending-recorded', 'set-aside'] as const) {
    const f = await fixture('amk-mig-race-');
    try {
      const destination = join(f.dataRoot, 'projects', `${f.projectId}.db`);
      assert.throws(() => applyIdentityMigration({
        cwd: f.root, dataRoot: f.dataRoot,
        fault: (at) => { if (at === stage) writeFileSync(destination, 'an agent created this'); },
      }), /MIGRATION_CONFLICT: a store appeared at .* It was not overwritten/, stage);
      assert.equal(readFileSync(destination, 'utf8'), 'an agent created this', stage);
      assert.deepEqual(filesIn(join(f.dataRoot, 'projects')), [`${f.projectId}.db`], `a staging or lock file was left (${stage})`);
      assert.deepEqual(readLedger(f.dataRoot).entries.map((entry) => entry.status), ['rolled-back'], stage);
    } finally {
      f.ws.cleanup();
    }
  }
});

test('two legacy ids naming this checkout are ambiguous: refused without --map, and --map chooses exactly what moves', async () => {
  const f = await fixture('amk-mig-ambiguous-', (_root, projectId) => [projectId]);
  try {
    const legacyBefore = sha(f.legacy);
    const refused = run(['migrate-identity', '--apply'], f.root, f.home);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /ambiguous: 2 legacy ids name this checkout/);
    assert.equal(existsSync(join(f.dataRoot, 'projects', `${f.projectId}.db`)), false);

    const dry = JSON.parse(run(['migrate-identity', '--map', f.root], f.root, f.home).stdout) as { apply: { ready: boolean; legacyProjectIds: string[] } };
    assert.deepEqual(dry.apply, { ready: true, legacyProjectIds: [f.root], problems: [] } as unknown as typeof dry.apply);

    const one = run(['migrate-identity', '--apply', '--map', f.root], f.root, f.home);
    assert.equal(one.status, 0, one.stderr);
    const report = JSON.parse(one.stdout) as MigrationResult;
    assert.deepEqual(report.moved, { sessions: 1, observations: 2, quarantine: 0, summaryHistory: 0 });
    assert.deepEqual(report.leftInSource.map((item) => item.legacyProjectId).sort(), [f.projectId, 'pinned-by-env'].sort());

    const missing = run(['migrate-identity', '--map', 'no-such-project'], f.root, f.home);
    assert.match(missing.stdout, /the legacy database has no rows for this id/);
    assert.equal(sha(f.legacy), legacyBefore);
  } finally {
    f.ws.cleanup();
  }
});

test('merging two legacy ids into one project happens only when both are named with --map', async () => {
  const f = await fixture('amk-mig-merge-', (_root, projectId) => [projectId]);
  try {
    const both = run(['migrate-identity', '--apply', '--map', f.root, '--map', f.projectId], f.root, f.home);
    assert.equal(both.status, 0, both.stderr);
    const report = JSON.parse(both.stdout) as MigrationResult;
    assert.deepEqual([...report.legacyProjectIds].sort(), [f.root, f.projectId].sort());
    assert.deepEqual(report.moved, { sessions: 2, observations: 3, quarantine: 0, summaryHistory: 0 });
  } finally {
    f.ws.cleanup();
  }
});

test('a fork cannot migrate its parent\'s legacy rows: refused before and after reinit, and the parent is untouched', async () => {
  const ws = scratch('amk-mig-fork-');
  try {
    const home = join(ws.dir, 'home');
    const dataRoot = testDataRoot(home);
    const parent = makeRepo(join(ws.dir, 'parent'), 'https://github.com/acme/app.git');
    const legacy = join(parent, '.agent-memory', 'memory.db');
    await legacyDatabase(legacy, parent);
    const parentProject = initTestProject(parent, home);
    const parentStore = sha(parentProject.databasePath);

    const fork = join(ws.dir, 'fork');
    cpSync(parent, fork, { recursive: true });
    git(fork, 'remote', 'set-url', 'origin', 'https://github.com/someone-else/app.git');
    const forkLegacy = join(fork, '.agent-memory', 'memory.db');
    const forkLegacyBefore = sha(forkLegacy);

    const suspected = run(['migrate-identity', '--apply', '--map', parent], fork, home);
    assert.notEqual(suspected.status, 0);
    assert.match(suspected.stderr, /IDENTITY_FORK_SUSPECTED/);

    const forkProject = reinitProject({ cwd: fork, dataRoot });
    const auto = run(['migrate-identity', '--apply', '--replace-empty-destination'], fork, home);
    assert.notEqual(auto.status, 0);
    assert.match(auto.stderr, /no legacy rows name this checkout/);
    const named = run(['migrate-identity', '--apply', '--replace-empty-destination', '--map', parent], fork, home);
    assert.notEqual(named.status, 0);
    assert.match(named.stderr, new RegExp(`is a checkout of project ${parentProject.projectId}`));

    assert.deepEqual(projectIdsIn(forkProject.databasePath), [], 'the fork\'s store received rows');
    assert.equal(sha(parentProject.databasePath), parentStore, 'the parent\'s store changed');
    assert.equal(sha(forkLegacy), forkLegacyBefore);
  } finally {
    ws.cleanup();
  }
});

test('rows already moved into one project, or keyed by another project\'s id, cannot be moved into a second project', async () => {
  const ws = scratch('amk-mig-dup-');
  try {
    const home = join(ws.dir, 'home');
    const dataRoot = testDataRoot(home);
    const a = firstUseRepo(join(ws.dir, 'a'), 'https://github.com/acme/a.git');
    const b = firstUseRepo(join(ws.dir, 'b'), 'https://github.com/acme/b.git');
    const legacy = join(a.root, '.agent-memory', 'memory.db');
    await legacyDatabase(legacy, a.root, [b.projectId]);

    const first = applyIdentityMigration({ cwd: a.root, dataRoot, map: ['pinned-by-env'] });
    assert.equal(first.status, 'migrated');
    assert.throws(
      () => applyIdentityMigration({ cwd: b.root, dataRoot, legacyDatabase: legacy, map: ['pinned-by-env'] }),
      new RegExp(`MIGRATION_CONFLICT.*already moved from this database into project ${a.projectId}`),
    );
    const c = firstUseRepo(join(ws.dir, 'c'), 'https://github.com/acme/c.git');
    assert.throws(
      () => applyIdentityMigration({ cwd: c.root, dataRoot, legacyDatabase: legacy, map: [b.projectId] }),
      /is the id of another project/,
    );
    assert.equal(existsSync(join(dataRoot, 'projects', `${b.projectId}.db`)), false);
    assert.equal(existsSync(join(dataRoot, 'projects', `${c.projectId}.db`)), false);
  } finally {
    ws.cleanup();
  }
});

test('every older schema version is upgraded in the copy only, with malformed rows kept in quarantine and verified', async () => {
  // Versions 0 to 5 are built from the SQL fixtures (as the builds of those versions left them), not from the
  // migration code under test; the current version is covered by every other test here.
  for (const version of [0, 1, 2, 3, 4, 5] as const) {
    const ws = scratch(`amk-mig-v${version}-`);
    try {
      const home = join(ws.dir, 'home');
      const dataRoot = testDataRoot(home);
      const repo = firstUseRepo(join(ws.dir, 'repo'));
      const legacy = join(ws.dir, `legacy-v${version}.db`);
      const db = new DatabaseSync(legacy);
      db.exec(readFileSync(join(FIXTURES, 'seed-v1.sql'), 'utf8'));
      if (version >= 2) db.exec(readFileSync(join(FIXTURES, 'step-v2.sql'), 'utf8'));
      if (version >= 3) db.exec(readFileSync(join(FIXTURES, 'step-v3.sql'), 'utf8'));
      if (version >= 4) db.exec(readFileSync(join(FIXTURES, 'step-v4.sql'), 'utf8'));
      if (version >= 5) db.exec(readFileSync(join(FIXTURES, 'step-v5.sql'), 'utf8'));
      db.exec(`PRAGMA user_version = ${version}`);
      db.close();
      const before = { sha: sha(legacy), stat: statSync(legacy) };

      const report = applyIdentityMigration({ cwd: repo.root, dataRoot, legacyDatabase: legacy, map: ['fixture'] });
      assert.equal(report.status, 'migrated', `v${version}`);
      // The seed holds 2 sessions and 6 observations; the upgrade quarantines 3 observations whole, one embedding and one summary.
      assert.deepEqual(report.moved, { sessions: 2, observations: 3, quarantine: 5, summaryHistory: 0 }, `v${version}`);
      assert.equal(report.sourcePreserved, true, `v${version}`);
      assert.equal(sha(legacy), before.sha, `v${version}: the legacy file was upgraded in place`);
      assert.equal(statSync(legacy).mtimeMs, before.stat.mtimeMs, `v${version}: the legacy file was touched`);
      assert.equal(existsSync(`${legacy}-wal`) || existsSync(`${legacy}-journal`), false, `v${version}: a journal was created beside the legacy file`);
      const check = new DatabaseSync(legacy, { readOnly: true });
      assert.equal((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, version);
      check.close();
      assert.equal(sha(report.backup.path), before.sha, `v${version}: the backup is not the legacy file`);
      if (version === 4) {
        // A v4 database already holds its quarantine. It moves as it was: nothing is quarantined a second time.
        const moved = new DatabaseSync(report.destination.path, { readOnly: true });
        try {
          const times = moved.prepare('SELECT DISTINCT quarantined_at AS at FROM quarantine').all() as Array<{ at: string }>;
          assert.deepEqual(times.map((row) => row.at), ['2026-12-08T15:00:00.000Z'], 'v4: migration 4 ran again on the copy');
        } finally {
          moved.close();
        }
      }
    } finally {
      ws.cleanup();
    }
  }
});

test('a legacy database another process is still writing (changes only in its -wal) is refused, and left as it is', async () => {
  const f = await fixture('amk-mig-live-wal-');
  const writer = new DatabaseSync(f.legacy);
  try {
    writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    writer.exec(`UPDATE observations SET title = title || ' (edited)' WHERE id = (SELECT MIN(id) FROM observations)`);
    const before = { main: sha(f.legacy), wal: sha(`${f.legacy}-wal`) };
    const dry = run(['migrate-identity'], f.root, f.home);
    const plan = JSON.parse(dry.stdout || '{}') as { apply?: { ready: boolean } };
    assert.ok(dry.status !== 0 || plan.apply?.ready === false, `the dry run did not report the live -wal: ${dry.stdout} ${dry.stderr}`);
    assert.throws(() => applyIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot }), /-wal/);
    assert.equal(sha(f.legacy), before.main, 'the legacy file changed');
    assert.equal(sha(`${f.legacy}-wal`), before.wal, 'the legacy -wal changed');
    assert.equal(existsSync(join(f.dataRoot, 'projects', `${f.projectId}.db`)), false);
  } finally {
    writer.close();
    f.ws.cleanup();
  }
});

test('a failure at any stage before the link leaves no store, no staging file and no lock, and the next run succeeds', async () => {
  for (const stage of ['locked', 'backed-up', 'upgraded', 'filtered', 'verified', 'pending-recorded'] as const) {
    const f = await fixture(`amk-mig-fail-${stage}-`);
    try {
      const legacyBefore = sha(f.legacy);
      assert.throws(() => applyIdentityMigration({
        cwd: f.root, dataRoot: f.dataRoot,
        fault: (at) => { if (at === stage) throw new Error(`injected failure at ${stage}`); },
      }), new RegExp(`injected failure at ${stage}`));
      assert.deepEqual(filesIn(join(f.dataRoot, 'projects')), [], `${stage}: a store, staging or lock file was left`);
      assert.equal(sha(f.legacy), legacyBefore, `${stage}: the legacy file changed`);
      assert.equal(readLedger(f.dataRoot).entries.some((entry) => entry.status === 'complete'), false);

      const retry = applyIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot });
      assert.equal(retry.status, 'migrated', `${stage}: the retry did not migrate`);
      assert.deepEqual(retry.moved, { sessions: 1, observations: 2, quarantine: 0, summaryHistory: 0 });
      assert.deepEqual(filesIn(join(f.dataRoot, 'projects')), [`${f.projectId}.db`]);
    } finally {
      f.ws.cleanup();
    }
  }
});

test('a store that does not match its legacy rows is never linked (verification failure)', async () => {
  const f = await fixture('amk-mig-verify-');
  try {
    assert.throws(() => applyIdentityMigration({
      cwd: f.root, dataRoot: f.dataRoot,
      fault: (stage, context) => {
        if (stage !== 'filtered' || !context.stagingPath) return;
        const tamper = new DatabaseSync(context.stagingPath);
        tamper.exec('DELETE FROM observations WHERE id = (SELECT MIN(id) FROM observations)');
        tamper.close();
      },
    }), /MIGRATION_FAILED: verification failed: .*observations 2->1/);
    assert.deepEqual(filesIn(join(f.dataRoot, 'projects')), []);
  } finally {
    f.ws.cleanup();
  }
});

/** Runs a migration in a child process that exits abruptly at `stage`, as a killed terminal or a crash would. */
function interruptedRun(f: Fixture, stage: string): number | null {
  const script = join(f.ws.dir, `interrupt-${stage}.mjs`);
  writeFileSync(script, `import { applyIdentityMigration } from ${JSON.stringify(applyModule)};
applyIdentityMigration({ cwd: ${JSON.stringify(f.root)}, dataRoot: ${JSON.stringify(f.dataRoot)},
  fault: (at) => { if (at === ${JSON.stringify(stage)}) process.exit(9); } });
process.exit(0);
`);
  return spawnSync(process.execPath, [script], { cwd: f.root, env: cleanEnv(f.home), encoding: 'utf8' }).status;
}

/** The exclusive project lock can be taken right now (nothing holds it), and is given back at once. */
function lockIsFree(f: Fixture): boolean {
  try {
    acquireProjectLock(join(f.dataRoot, 'projects', `${f.projectId}.db`), 'exclusive').release();
    return true;
  } catch (error) {
    if (error instanceof Error && /PROJECT_LOCKED/.test(error.message)) return false;
    throw error;
  }
}

test('a run killed after linking is finished by the next run; one killed before linking is cleaned up and redone', async () => {
  for (const [stage, expected] of [['linked', 'completed-after-interruption'], ['verified', 'migrated'], ['pending-recorded', 'migrated']] as const) {
    const f = await fixture(`amk-mig-kill-${stage}-`);
    try {
      const legacyBefore = sha(f.legacy);
      assert.equal(interruptedRun(f, stage), 9, `${stage}: the child did not stop where expected`);
      // The system dropped the dead run's lock; its lock file is kept (never removed), and empty.
      const lockFile = join(f.dataRoot, 'locks', `${f.projectId}.lock`);
      assert.equal(statSync(lockFile).size, 0, `${stage}: the lock file is not empty`);
      assert.equal(lockIsFree(f), true, `${stage}: the killed run left a lock that is still held`);

      const result = run(['migrate-identity', '--apply'], f.root, f.home);
      assert.equal(result.status, 0, `${stage}: ${result.stderr}`);
      assert.equal((JSON.parse(result.stdout) as MigrationResult).status, expected);
      assert.deepEqual(filesIn(join(f.dataRoot, 'projects')), [`${f.projectId}.db`], `${stage}: leftovers after recovery`);
      assert.deepEqual(projectIdsIn(join(f.dataRoot, 'projects', `${f.projectId}.db`)), [f.projectId]);
      assert.deepEqual(readLedger(f.dataRoot).entries.filter((entry) => entry.status === 'complete').length, 1);
      assert.equal(sha(f.legacy), legacyBefore);
      assert.ok(existsSync(lockFile), `${stage}: the lock file was removed`);
    } finally {
      f.ws.cleanup();
    }
  }
});

test('a run killed by SIGKILL while holding the lock leaves no stale lock, and the next run migrates', async () => {
  const f = await fixture('amk-mig-sigkill-');
  try {
    const legacyBefore = sha(f.legacy);
    const script = join(f.ws.dir, 'sigkill.mjs');
    writeFileSync(script, `import { applyIdentityMigration } from ${JSON.stringify(applyModule)};
applyIdentityMigration({ cwd: ${JSON.stringify(f.root)}, dataRoot: ${JSON.stringify(f.dataRoot)},
  fault: (at) => { if (at === 'backed-up') process.kill(process.pid, 'SIGKILL'); } });
`);
    const killed = spawnSync(process.execPath, [script], { cwd: f.root, env: cleanEnv(f.home), encoding: 'utf8' });
    // POSIX reports the signal; on Windows the process is terminated with no signal and a non-zero status.
    if (process.platform === 'win32') assert.notEqual(killed.status, 0); else assert.equal(killed.signal, 'SIGKILL');
    assert.equal(lockIsFree(f), true, 'a killed run left its lock held');
    assert.equal(existsSync(join(f.dataRoot, 'projects', `${f.projectId}.db`)), false);

    const result = run(['migrate-identity', '--apply'], f.root, f.home);
    assert.equal(result.status, 0, result.stderr);
    assert.equal((JSON.parse(result.stdout) as MigrationResult).status, 'migrated');
    assert.equal(sha(f.legacy), legacyBefore);
  } finally {
    f.ws.cleanup();
  }
});

test('a second migration, or an agent, cannot start while a migration holds the lock; the first one completes', async () => {
  const f = await fixture('amk-mig-concurrent-');
  try {
    const destination = join(f.dataRoot, 'projects', `${f.projectId}.db`);
    let second: ReturnType<typeof run> | null = null;
    let agentError: unknown = null;
    const first = applyIdentityMigration({
      cwd: f.root, dataRoot: f.dataRoot,
      fault: (at) => {
        if (at !== 'backed-up') return;
        second = run(['migrate-identity', '--apply'], f.root, f.home);
        try {
          closeOpened(openProjectMemory({ cwd: f.root, dataRoot: f.dataRoot, warn: () => {} }));
        } catch (error) {
          agentError = error;
        }
        assert.equal(existsSync(destination), false, 'an agent created the store during the migration');
      },
    });
    assert.ok(second, 'the second migration did not run');
    const refused = second as ReturnType<typeof run>;
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /PROJECT_LOCKED: another process holds the lock on this project's memory/);
    assert.match(String(agentError), /PROJECT_LOCKED: this project's memory is locked by a migration or rollback/);

    assert.equal(first.status, 'migrated');
    assert.equal(filesIn(join(f.dataRoot, 'backups', f.projectId)).length, 1, 'the refused run made a backup');
    assert.equal(readLedger(f.dataRoot).entries.length, 1, 'the refused run wrote to the ledger');
    assert.equal(readLedger(f.dataRoot).entries[0]?.status, 'complete');
    assert.equal(lockIsFree(f), true, 'the lock was not released after success');
  } finally {
    f.ws.cleanup();
  }
});

test('a migration is refused, changing nothing, while an agent has the project open; it runs once the agent closes', async () => {
  const f = await fixture('amk-mig-agent-open-');
  try {
    const opened = openProjectMemory({ cwd: f.root, dataRoot: f.dataRoot, warn: () => {} });
    const before = tree(f.dataRoot);
    try {
      assert.throws(() => applyIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot, replaceEmptyDestination: true }),
        /PROJECT_LOCKED: another process holds the lock/);
      assert.deepEqual(tree(f.dataRoot), before, 'a refused migration changed the data root');
    } finally {
      closeOpened(opened);
    }
    const after = applyIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot, replaceEmptyDestination: true });
    assert.equal(after.status, 'migrated');
    assert.ok(after.destination.setAside, 'the empty store the agent made was not set aside');
  } finally {
    f.ws.cleanup();
  }
});

test('an agent in another process blocks the migration until it ends, even when it is killed', async () => {
  const f = await fixture('amk-mig-agent-proc-');
  const openModule = pathToFileURL(resolve(import.meta.dirname, '../../dist/src/runtime/open-project.js')).href;
  const agent = spawn(process.execPath, ['--input-type=module', '-e', `import { openProjectMemory } from ${JSON.stringify(openModule)};
openProjectMemory({ cwd: ${JSON.stringify(f.root)}, dataRoot: ${JSON.stringify(f.dataRoot)}, warn: () => {} });
process.stdout.write('held\\n');
setInterval(() => {}, 1000);
`], { cwd: f.root, env: cleanEnv(f.home), stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise<void>((done, fail) => {
      agent.stdout.on('data', (chunk: Buffer) => { if (chunk.toString().includes('held')) done(); });
      agent.on('exit', (code) => fail(new Error(`the agent exited early (${code})`)));
    });
    const refused = run(['migrate-identity', '--apply', '--replace-empty-destination'], f.root, f.home);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /PROJECT_LOCKED/);
    assert.equal(filesIn(join(f.dataRoot, 'backups')).length, 0, 'a refused migration made a backup');

    const exited = new Promise((done) => agent.once('exit', done));
    agent.kill('SIGKILL');
    await exited;
    const result = run(['migrate-identity', '--apply', '--replace-empty-destination'], f.root, f.home);
    assert.equal(result.status, 0, result.stderr);
    assert.equal((JSON.parse(result.stdout) as MigrationResult).status, 'migrated');
  } finally {
    if (agent.exitCode === null && agent.signalCode === null) agent.kill('SIGKILL');
    f.ws.cleanup();
  }
});

test('the lock is released after a failed migration and after a rollback', async () => {
  const f = await fixture('amk-mig-release-');
  try {
    assert.throws(() => applyIdentityMigration({
      cwd: f.root, dataRoot: f.dataRoot, fault: (at) => { if (at === 'verified') throw new Error('injected failure'); },
    }), /injected failure/);
    assert.equal(lockIsFree(f), true, 'the lock was kept after a failure');
    applyIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot });
    rollbackIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot, apply: true });
    assert.equal(lockIsFree(f), true, 'the lock was kept after a rollback');
  } finally {
    f.ws.cleanup();
  }
});

test('POSIX: the backup is 0600 in 0700 folders, a loose folder is tightened, and the discarded folder is 0700', { skip: process.platform === 'win32' && 'POSIX modes' }, async () => {
  const f = await fixture('amk-mig-modes-');
  try {
    mkdirSync(join(f.dataRoot, 'backups'), { recursive: true, mode: 0o755 });
    chmodSync(join(f.dataRoot, 'backups'), 0o755);
    closeOpened(openProjectMemory({ cwd: f.root, dataRoot: f.dataRoot, warn: () => {} }));
    const result = applyIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot, replaceEmptyDestination: true });
    assert.equal(statSync(result.backup.path).mode & 0o777, 0o600);
    assert.equal(statSync(join(f.dataRoot, 'backups')).mode & 0o777, 0o700, 'the loose backups folder was not tightened');
    assert.equal(statSync(join(f.dataRoot, 'backups', f.projectId)).mode & 0o777, 0o700);
    assert.ok(result.destination.setAside);
    assert.equal(statSync(join(f.dataRoot, 'discarded')).mode & 0o777, 0o700);
    assert.equal(sha(result.backup.path), result.legacySha256);
  } finally {
    f.ws.cleanup();
  }
});

/** A filesystem that accepts mode changes but keeps 0644, as some mounts do. */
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

const SIM_USER = 'S-1-5-21-1000-1000-1000-1001';
function simulatedWindows(report: AclReport): PrivacyPlatform {
  return {
    ...defaultPrivacyPlatform,
    platform: 'win32',
    createExclusive: (path) => openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600),
    restrictAcl: () => report,
  };
}

test('a backup that cannot be made private stops the migration before anything else: no backup, store or ledger entry', async () => {
  const cases: Array<[string, PrivacyPlatform | undefined, RegExp]> = [
    ['modes ignored', process.platform === 'win32' ? undefined : ignoresModes, /BACKUP_NOT_PRIVATE: .*its mode is 644/],
    ['Windows rules inherited', simulatedWindows({ protected: false, user: SIM_USER, rules: [{ sid: SIM_USER, type: 'Allow', inherited: false }] }), /BACKUP_NOT_PRIVATE: .*still inherits access rules/],
    ['Windows rule for a group', simulatedWindows({ protected: true, user: SIM_USER, rules: [{ sid: 'S-1-5-32-545', type: 'Allow', inherited: false }] }), /BACKUP_NOT_PRIVATE: .*not an explicit allow for you/],
  ];
  for (const [name, privacy, expected] of cases) {
    if (!privacy) continue;
    const f = await fixture('amk-mig-private-');
    try {
      const legacyBefore = sha(f.legacy);
      assert.throws(() => applyIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot, privacy }), expected, name);
      assert.deepEqual(filesIn(join(f.dataRoot, 'backups', f.projectId)), [], `${name}: a backup was left`);
      assert.deepEqual(filesIn(join(f.dataRoot, 'projects')), [], `${name}: a store or staging file was left`);
      assert.deepEqual(readLedger(f.dataRoot).entries, [], `${name}: the ledger was written`);
      assert.equal(sha(f.legacy), legacyBefore, `${name}: the legacy file changed`);
      assert.equal(lockIsFree(f), true, `${name}: the lock was kept`);
    } finally {
      f.ws.cleanup();
    }
  }
  // The same simulated Windows platform with one explicit rule for the user migrates.
  const f = await fixture('amk-mig-private-ok-');
  try {
    const result = applyIdentityMigration({
      cwd: f.root, dataRoot: f.dataRoot,
      privacy: simulatedWindows({ protected: true, user: SIM_USER, rules: [{ sid: SIM_USER, type: 'Allow', inherited: false }] }),
    });
    assert.equal(result.status, 'migrated');
    assert.equal(sha(result.backup.path), result.legacySha256);
  } finally {
    f.ws.cleanup();
  }
});

test('an existing backup is never overwritten, and a linked backup folder is refused', async () => {
  const f = await fixture('amk-mig-backup-exists-');
  try {
    const folder = join(f.dataRoot, 'backups', f.projectId);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, 'legacy-fixed.db'), 'an earlier backup');
    assert.throws(() => applyIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot, stamp: () => 'fixed' }),
      /BACKUP_NOT_PRIVATE: .*already exists; an existing backup is never overwritten/);
    assert.equal(readFileSync(join(folder, 'legacy-fixed.db'), 'utf8'), 'an earlier backup');
    assert.deepEqual(filesIn(join(f.dataRoot, 'projects')), []);
    assert.deepEqual(readLedger(f.dataRoot).entries, []);
  } finally {
    f.ws.cleanup();
  }
  if (process.platform === 'win32') return;
  const g = await fixture('amk-mig-backup-link-');
  try {
    const elsewhere = join(g.ws.dir, 'elsewhere');
    mkdirSync(elsewhere, { mode: 0o700 });
    mkdirSync(join(g.dataRoot, 'backups'), { recursive: true, mode: 0o700 });
    symlinkSync(elsewhere, join(g.dataRoot, 'backups', g.projectId));
    assert.throws(() => applyIdentityMigration({ cwd: g.root, dataRoot: g.dataRoot }), /BACKUP_NOT_PRIVATE: .*not a plain directory/);
    assert.deepEqual(filesIn(elsewhere), [], 'the backup was written through the link');
    assert.deepEqual(filesIn(join(g.dataRoot, 'projects')), []);
  } finally {
    g.ws.cleanup();
  }
});

test('a backup or discarded folder owned by another user stops the migration, and nothing is written into it (non-root in CI)', { skip: foreignOwnerUnavailable() ?? false }, async () => {
  for (const which of ['backups', 'discarded'] as const) {
    const f = await fixture(`amk-mig-foreign-${which}-`);
    try {
      const legacyBefore = sha(f.legacy);
      let replace = false;
      if (which === 'discarded') {
        closeOpened(openProjectMemory({ cwd: f.root, dataRoot: f.dataRoot, warn: () => {} }));
        replace = true;
      }
      const folder = which === 'backups' ? join(f.dataRoot, 'backups', f.projectId) : join(f.dataRoot, 'discarded');
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      chmodSync(folder, 0o700);
      const destination = join(f.dataRoot, 'projects', `${f.projectId}.db`);
      const destinationBefore = existsSync(destination) ? sha(destination) : null;
      const given = giveToAnotherUser(folder);
      try {
        assert.throws(() => applyIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot, replaceEmptyDestination: replace }),
          /BACKUP_NOT_PRIVATE: .*it is owned by another user/, `${which} (${given.runner})`);
      } finally {
        given.restore();
      }
      assert.deepEqual(filesIn(folder), [], `${which}: something was written into a folder we do not own`);
      assert.equal(existsSync(destination) ? sha(destination) : null, destinationBefore, `${which}: the destination changed`);
      assert.equal(readLedger(f.dataRoot).entries.some((entry) => entry.status === 'complete'), false, `${which}: recorded as complete`);
      assert.equal(sha(f.legacy), legacyBefore, `${which}: the legacy file changed`);
      assert.equal(lockIsFree(f), true, `${which}: the lock was kept`);
    } finally {
      f.ws.cleanup();
    }
  }
});

test('an empty store is set aside only under a new name: a discarded store with that name is left as it is', async () => {
  const f = await fixture('amk-mig-discard-exists-');
  try {
    closeOpened(openProjectMemory({ cwd: f.root, dataRoot: f.dataRoot, warn: () => {} }));
    const destination = join(f.dataRoot, 'projects', `${f.projectId}.db`);
    const emptySha = sha(destination);
    mkdirSync(join(f.dataRoot, 'discarded'), { recursive: true, mode: 0o700 });
    const taken = join(f.dataRoot, 'discarded', `${f.projectId}-empty-fixed.db`);
    writeFileSync(taken, 'set aside earlier');
    assert.throws(() => applyIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot, replaceEmptyDestination: true, stamp: () => 'fixed' }),
      /MIGRATION_CONFLICT: .*already exists, and .* is never moved over an existing file/);
    assert.equal(readFileSync(taken, 'utf8'), 'set aside earlier');
    assert.equal(sha(destination), emptySha, 'the empty store changed');
    assert.deepEqual(filesIn(join(f.dataRoot, 'projects')), [`${f.projectId}.db`], 'a staging file was left');
    assert.equal(readLedger(f.dataRoot).entries.some((entry) => entry.status === 'complete'), false);
  } finally {
    f.ws.cleanup();
  }
});

test('a destination that is a link, has a second name, or is damaged is refused even with the flag, and left untouched', async () => {
  const makers: Array<[string, (destination: string, dir: string) => void, RegExp]> = [
    ['damaged', (destination) => writeFileSync(destination, 'not a memory store'), /is damaged or not a memory store/],
    ['hard link', (destination, dir) => {
      const other = join(dir, 'other.db');
      new MemoryStore(other).close();
      linkSync(other, destination);
    }, /is not a plain file with a single name/],
  ];
  if (process.platform !== 'win32') {
    makers.push(['symbolic link', (destination, dir) => {
      const other = join(dir, 'other.db');
      new MemoryStore(other).close();
      symlinkSync(other, destination);
    }, /is not a plain file with a single name/]);
  }
  for (const [name, make, expected] of makers) {
    const f = await fixture('amk-mig-bad-dest-');
    try {
      const destination = join(f.dataRoot, 'projects', `${f.projectId}.db`);
      // Bound on this machine first (a store with no binding is refused earlier, by identity resolution), then the
      // store the binding made is replaced by the bad destination.
      closeOpened(openProjectMemory({ cwd: f.root, dataRoot: f.dataRoot, warn: () => {} }));
      rmSync(destination);
      make(destination, f.ws.dir);
      const before = { data: tree(f.dataRoot), elsewhere: tree(f.ws.dir) };
      const dry = run(['migrate-identity', '--replace-empty-destination'], f.root, f.home);
      assert.equal(dry.status, 0, `${name}: ${dry.stderr}`);
      const plan = JSON.parse(dry.stdout) as { apply: { ready: boolean; problems: string[] } };
      assert.equal(plan.apply.ready, false, `${name}: the dry run did not report the destination`);
      assert.match(plan.apply.problems.join('; '), expected, name);

      assert.throws(() => applyIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot, replaceEmptyDestination: true }),
        (error: Error) => /^MIGRATION_CONFLICT: /.test(error.message) && expected.test(error.message), name);
      assert.deepEqual(tree(f.ws.dir), before.elsewhere, `${name}: something changed`);
      assert.equal(existsSync(join(f.dataRoot, 'discarded')), false, `${name}: something was set aside`);
    } finally {
      f.ws.cleanup();
    }
  }
});

test('the backup restores the migration: rollback, then re-apply from the backup, gives the same store contents', async () => {
  const f = await fixture('amk-mig-recover-');
  try {
    const legacyBefore = { sha: sha(f.legacy), stat: statSync(f.legacy) };
    const first = applyIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot });
    const firstRows = observationRows(first.destination.path);
    rollbackIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot, apply: true });

    const restored = run(['migrate-identity', '--apply', '--legacy-db', first.backup.path], f.root, f.home);
    assert.equal(restored.status, 0, restored.stderr);
    const second = JSON.parse(restored.stdout) as MigrationResult;
    assert.equal(second.status, 'migrated');
    assert.deepEqual(second.moved, first.moved);
    assert.deepEqual(observationRows(second.destination.path), firstRows);
    assert.equal(second.legacySha256, first.legacySha256, 'the backup is not a copy of the legacy database');

    // The original legacy database was only read, throughout: same bytes, same file, same times.
    const after = statSync(f.legacy);
    assert.equal(sha(f.legacy), legacyBefore.sha);
    assert.equal(after.ino, legacyBefore.stat.ino);
    assert.equal(after.mtimeMs, legacyBefore.stat.mtimeMs);
    assert.equal(after.size, legacyBefore.stat.size);
  } finally {
    f.ws.cleanup();
  }
});

/** Each observation's project, tool, title and narrative, in id order, read without writing. */
function observationRows(path: string): unknown[] {
  const url = pathToFileURL(path);
  url.searchParams.set('immutable', '1');
  const db = new DatabaseSync(url, { readOnly: true });
  try {
    return db.prepare('SELECT project_id, session_id, tool_name, title, narrative, facts FROM observations ORDER BY id').all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

test('rollback sets the migrated store aside and keeps the legacy file; it is refused once memory was recorded', async () => {
  const f = await fixture('amk-mig-rollback-');
  try {
    const legacyBefore = sha(f.legacy);
    const migrated = applyIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot });
    const destination = migrated.destination.path;

    const before = tree(f.dataRoot);
    const dry = run(['migrate-identity', '--rollback'], f.root, f.home);
    assert.equal(dry.status, 0, dry.stderr);
    const plan = JSON.parse(dry.stdout) as { dryRun: boolean; sourceIntact: boolean; backupIntact: boolean };
    assert.equal(plan.dryRun, true);
    assert.equal(plan.sourceIntact, true);
    assert.equal(plan.backupIntact, true);
    assert.deepEqual(tree(f.dataRoot), before, 'a rollback dry run changed the data root');

    const done = rollbackIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot, apply: true });
    assert.equal(existsSync(destination), false);
    assert.equal(sha(done.discardedTo), migrated.destination.sha256, 'the set-aside store is not the migrated store');
    assert.equal(sha(f.legacy), legacyBefore);

    // The migration can run again after a rollback.
    const again = applyIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot });
    assert.equal(again.status, 'migrated');

    // Memory recorded after the migration blocks the rollback.
    const opened = openProjectMemory({ cwd: f.root, dataRoot: f.dataRoot, warn: () => {} });
    opened.memory.startSession({ sessionId: 'after-migration', projectId: f.projectId, prompt: 'new work' });
    closeOpened(opened);
    const storeBefore = sha(destination);
    assert.throws(() => rollbackIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot, apply: true }), /has changed since the migration/);
    assert.equal(sha(destination), storeBefore);
  } finally {
    f.ws.cleanup();
  }
});

test('a store that changes right after it is linked: the error says it was linked, the store is kept, and the next run refuses to continue', async () => {
  const f = await fixture('amk-mig-post-link-');
  try {
    const legacyBefore = sha(f.legacy);
    const destination = join(f.dataRoot, 'projects', `${f.projectId}.db`);
    let error: Error | undefined;
    try {
      applyIdentityMigration({
        cwd: f.root, dataRoot: f.dataRoot,
        fault: (at) => {
          if (at !== 'linked') return;
          // Something writes to the store between the link and the final check.
          const db = new DatabaseSync(destination);
          db.exec(`INSERT INTO sessions(id, project_id, started_at, prompt) VALUES ('late', '${f.projectId}', '2026-12-14T00:00:00.000Z', 'late write')`);
          db.close();
        },
      });
    } catch (caught) {
      error = caught as Error;
    }
    assert.ok(error, 'the run did not fail');
    assert.match(error.message, /^MIGRATION_CONFLICT: /);
    assert.doesNotMatch(error.message, /no store was linked/, 'the error says nothing was linked, but the store was linked');
    assert.match(error.message, /was linked/);
    assert.match(error.message, /nothing was deleted/i);
    assert.ok(existsSync(destination), 'the linked store was removed');
    assert.deepEqual(filesIn(join(f.dataRoot, 'projects')), [`${f.projectId}.db`], 'a staging file was left');
    const entries = readLedger(f.dataRoot).entries;
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.status, 'pending', 'the run must stay recorded as unfinished, so the next run inspects the store');
    assert.equal(sha(f.legacy), legacyBefore, 'the legacy file changed');
    assert.ok(existsSync(entries[0]?.backup ?? ''), 'the backup was removed');
    assert.equal(lockIsFree(f), true, 'the failed run kept the lock');

    const storeBefore = sha(destination);
    assert.throws(() => applyIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot }), /MIGRATION_CONFLICT: .*has changed since/);
    assert.equal(sha(destination), storeBefore, 'the next run changed the store');
    assert.equal(readLedger(f.dataRoot).entries[0]?.status, 'pending');
  } finally {
    f.ws.cleanup();
  }
});
