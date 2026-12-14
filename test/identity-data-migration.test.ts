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
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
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
import { git, makeRepo, scratch } from './support/git-fixtures.js';
import { cleanEnv, nodeArgs, testDataRoot } from './support/security-helpers.js';
import { initTestProject } from './support/project-fixture.js';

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

test('an old-schema legacy database is upgraded in the copy, with malformed rows kept in quarantine and verified', async () => {
  const ws = scratch('amk-mig-v1-');
  try {
    const home = join(ws.dir, 'home');
    const dataRoot = testDataRoot(home);
    const repo = firstUseRepo(join(ws.dir, 'repo'));
    const legacy = join(ws.dir, 'legacy-v1.db');
    const db = new DatabaseSync(legacy);
    db.exec(readFileSync(join(FIXTURES, 'seed-v1.sql'), 'utf8'));
    db.exec('PRAGMA user_version = 1');
    db.close();
    const before = sha(legacy);

    const report = applyIdentityMigration({ cwd: repo.root, dataRoot, legacyDatabase: legacy, map: ['fixture'] });
    assert.equal(report.status, 'migrated');
    // seed-v1 holds 2 sessions and 6 observations; the upgrade quarantines 3 observations whole, one embedding and one summary.
    assert.deepEqual(report.moved, { sessions: 2, observations: 3, quarantine: 5, summaryHistory: 0 });
    assert.equal(sha(legacy), before, 'the old-schema legacy file was upgraded in place');
    const version = new DatabaseSync(legacy, { readOnly: true });
    assert.equal((version.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 1);
    version.close();
  } finally {
    ws.cleanup();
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

test('a run killed after linking is finished by the next run; one killed before linking is cleaned up and redone', async () => {
  for (const [stage, expected] of [['linked', 'completed-after-interruption'], ['verified', 'migrated'], ['pending-recorded', 'migrated']] as const) {
    const f = await fixture(`amk-mig-kill-${stage}-`);
    try {
      const legacyBefore = sha(f.legacy);
      assert.equal(interruptedRun(f, stage), 9, `${stage}: the child did not stop where expected`);
      assert.ok(existsSync(join(f.dataRoot, 'projects', `${f.projectId}.db.migrate.lock`)), `${stage}: the killed run left no lock`);

      const result = run(['migrate-identity', '--apply'], f.root, f.home);
      assert.equal(result.status, 0, `${stage}: ${result.stderr}`);
      assert.equal((JSON.parse(result.stdout) as MigrationResult).status, expected);
      assert.deepEqual(filesIn(join(f.dataRoot, 'projects')), [`${f.projectId}.db`], `${stage}: leftovers after recovery`);
      assert.deepEqual(projectIdsIn(join(f.dataRoot, 'projects', `${f.projectId}.db`)), [f.projectId]);
      assert.deepEqual(readLedger(f.dataRoot).entries.filter((entry) => entry.status === 'complete').length, 1);
      assert.equal(sha(f.legacy), legacyBefore);
    } finally {
      f.ws.cleanup();
    }
  }
});

test('a second migration of the same project while one is running is refused', async () => {
  const f = await fixture('amk-mig-lock-');
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  try {
    mkdirSync(join(f.dataRoot, 'projects'), { recursive: true });
    writeFileSync(join(f.dataRoot, 'projects', `${f.projectId}.db.migrate.lock`), String(sleeper.pid));
    assert.throws(() => applyIdentityMigration({ cwd: f.root, dataRoot: f.dataRoot }), /another migration of this project is running/);
    assert.equal(existsSync(join(f.dataRoot, 'projects', `${f.projectId}.db`)), false);
  } finally {
    sleeper.kill();
    f.ws.cleanup();
  }
});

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
