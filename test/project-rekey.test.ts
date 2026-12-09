import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryService } from '../src/core/memory-service.js';
import { planProjectRekey } from '../src/storage/project-rekey.js';
import { MemoryStore } from '../src/storage/sqlite-store.js';

// Before the hook fix, a session started below a checkout was stored under the directory it started in. `rekey-projects`
// moves those rows to the checkout root. These tests check the rule, the rewrite, its rollback, and the CLI around it.
const cli = resolve(import.meta.dirname, '../src/cli.js');

function checkout() {
  const base = mkdtempSync(join(tmpdir(), 'amk-rekey-'));
  const root = join(base, 'repo');
  const nested = join(root, 'packages', 'api');
  mkdirSync(join(root, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  return { base, root, nested, database: join(base, 'memory.db') };
}

/** A database as the pre-fix hook left it: one session under the subdirectory, with observations and an archived summary. */
async function seedLegacyDatabase(database: string, nested: string): Promise<void> {
  const store = new MemoryStore(database);
  try {
    const memory = new MemoryService(store);
    memory.startSession({ sessionId: 'legacy-1', projectId: nested, prompt: 'Fix the login bug', cwd: nested, agent: 'claude-code' });
    await memory.recordToolEvent({ sessionId: 'legacy-1', projectId: nested, toolName: 'Bash', input: 'npm test', output: 'ok' });
    await memory.recordToolEvent({ sessionId: 'legacy-1', projectId: nested, toolName: 'Read', input: 'src/login.ts', output: 'export const login = 1;' });
    await memory.completeSession('legacy-1', nested);
    // A reopen archives the completed summary into session_summary_history, so the move must rewrite that table as well.
    memory.startSession({ sessionId: 'legacy-1', projectId: nested, prompt: 'Fix the login bug again', cwd: nested, agent: 'claude-code' });
  } finally {
    store.close();
  }
}

function projectOf(database: string, sessionId: string): string | null {
  const store = new MemoryStore(database);
  try {
    return new MemoryService(store).projectOfSession(sessionId);
  } finally {
    store.close();
  }
}

function runCli(args: string[], cwd: string, database: string) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, AGENT_MEMORY_DB: database },
  });
}

test('the plan moves a stored subdirectory to its checkout root and leaves explicit IDs alone', () => {
  const { base, root, nested } = checkout();
  try {
    const plan = planProjectRekey([
      { projectId: nested, sessions: 1, observations: 2 },
      { projectId: root, sessions: 3, observations: 9 },
      { projectId: 'my-project', sessions: 1, observations: 0 },
    ]);
    assert.deepEqual(plan.moves, [{ from: nested, to: root, sessions: 1, observations: 2 }]);
    assert.deepEqual(plan.unchanged, [{ projectId: 'my-project', reason: 'explicit project ID, not a directory path' }]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a project that is not below a checkout is not planned', () => {
  const plan = planProjectRekey([{ projectId: '/srv/data/notes', sessions: 2, observations: 4 }], { resolveRoot: (dir) => dir });
  assert.deepEqual(plan.moves, []);
  assert.deepEqual(plan.unchanged, []);
});

test('only narrows the plan to one stored project', () => {
  const rows = [
    { projectId: '/work/repo/a', sessions: 1, observations: 1 },
    { projectId: '/work/repo/b', sessions: 2, observations: 5 },
  ];
  const resolveRoot = (dir: string) => (dir.startsWith('/work/repo') ? '/work/repo' : dir);
  const plan = planProjectRekey(rows, { only: '/work/repo/b', resolveRoot });
  assert.deepEqual(plan.moves, [{ from: '/work/repo/b', to: '/work/repo', sessions: 2, observations: 5 }]);
});

test('the store moves sessions, observations and archived summaries, and the session then resumes under the root', async () => {
  const { base, root, nested, database } = checkout();
  try {
    await seedLegacyDatabase(database, nested);
    const store = new MemoryStore(database);
    try {
      const plan = planProjectRekey(store.projectRowCounts());
      assert.deepEqual(plan.moves.map((move) => [move.from, move.to]), [[nested, root]]);

      const totals = store.rekeyProjects(plan.moves);
      assert.deepEqual(totals, { sessions: 1, observations: 2, summaryHistory: 1 });
      assert.deepEqual(store.projectRowCounts(), [{ projectId: root, sessions: 1, observations: 2 }]);
      assert.equal(store.getSummaryHistory('legacy-1', root).length, 1);

      // Before the move the hook was refused here. After it, the root joins the session and the refusal is for the old path.
      const memory = new MemoryService(store);
      assert.equal(memory.projectOfSession('legacy-1'), root);
      assert.doesNotThrow(() => memory.startSession({ sessionId: 'legacy-1', projectId: root, prompt: 'Resume', cwd: root, agent: 'claude-code' }));
      await memory.recordToolEvent({ sessionId: 'legacy-1', projectId: root, toolName: 'Bash', input: 'npm run build', output: 'ok' });
      assert.equal(store.projectRowCounts()[0]?.observations, 3);
      assert.throws(
        () => memory.startSession({ sessionId: 'legacy-1', projectId: nested, prompt: 'Old path', cwd: nested, agent: 'claude-code' }),
        /Session ID is already owned by another project/,
      );
    } finally {
      store.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a second plan after the move finds nothing to move', async () => {
  const { base, root, nested, database } = checkout();
  try {
    await seedLegacyDatabase(database, nested);
    const store = new MemoryStore(database);
    try {
      store.rekeyProjects(planProjectRekey(store.projectRowCounts()).moves);
      assert.deepEqual(planProjectRekey(store.projectRowCounts()).moves, []);
      assert.equal(projectOf(database, 'legacy-1'), root);
    } finally {
      store.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a rewrite that would leave an orphaned observation is rolled back and changes nothing', async () => {
  const { base, nested, database } = checkout();
  try {
    await seedLegacyDatabase(database, nested);
    // An observation whose session does not exist. Foreign keys are off only for this insert, so the orphan is stored.
    const raw = new DatabaseSync(database);
    raw.exec('PRAGMA foreign_keys = OFF');
    raw.prepare(`INSERT INTO observations(session_id, project_id, created_at, tool_name, type, title, narrative, facts, files, raw_tokens, tokens)
      SELECT 'ghost-session', project_id, created_at, tool_name, type, title, narrative, facts, files, raw_tokens, tokens
      FROM observations LIMIT 1`).run();
    raw.close();

    const store = new MemoryStore(database);
    try {
      const before = store.projectRowCounts();
      assert.throws(
        () => store.rekeyProjects(planProjectRekey(before).moves),
        /Foreign-key check reports 1 violation\(s\) after the rewrite\. Nothing was changed\./,
      );
      assert.deepEqual(store.projectRowCounts(), before);
      assert.equal(projectOf(database, 'legacy-1'), nested);
    } finally {
      store.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('the backup is a complete copy taken before the move', async () => {
  const { base, root, nested, database } = checkout();
  try {
    await seedLegacyDatabase(database, nested);
    const backup = join(base, 'memory.db.before-test');
    const store = new MemoryStore(database);
    try {
      store.backupTo(backup);
      store.rekeyProjects(planProjectRekey(store.projectRowCounts()).moves);
    } finally {
      store.close();
    }
    const copy = new DatabaseSync(backup, { readOnly: true });
    try {
      const rows = copy.prepare('SELECT project_id FROM sessions').all() as Array<{ project_id: string }>;
      assert.deepEqual(rows.map((row) => row.project_id), [nested]);
      assert.equal((copy.prepare('SELECT COUNT(*) AS n FROM observations').get() as { n: number }).n, 2);
    } finally {
      copy.close();
    }
    assert.equal(projectOf(database, 'legacy-1'), root);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('rekey-projects is a dry run by default and --apply moves the rows behind an owner-only backup', async () => {
  const { base, root, nested, database } = checkout();
  try {
    await seedLegacyDatabase(database, nested);

    const dry = runCli(['rekey-projects'], base, database);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /dry run, nothing written/);
    assert.ok(dry.stdout.includes(nested), dry.stdout);
    assert.equal(projectOf(database, 'legacy-1'), nested);
    assert.deepEqual(readdirSync(base).filter((name) => name.includes('before-rekey')), []);

    const applied = runCli(['rekey-projects', '--apply'], base, database);
    assert.equal(applied.status, 0, applied.stderr);
    assert.match(applied.stdout, /Rewrote 1 session\(s\), 2 observation\(s\) and 1 archived summary row\(s\)\./);
    assert.equal(projectOf(database, 'legacy-1'), root);

    const backups = readdirSync(base).filter((name) => name.startsWith('memory.db.before-rekey-'));
    assert.equal(backups.length, 1);
    const backupPath = join(base, backups[0] ?? '');
    if (process.platform !== 'win32') assert.equal(statSync(backupPath).mode & 0o777, 0o600);
    const copy = new DatabaseSync(backupPath, { readOnly: true });
    try {
      assert.deepEqual((copy.prepare('SELECT project_id FROM sessions').all() as Array<{ project_id: string }>).map((row) => row.project_id), [nested]);
    } finally {
      copy.close();
    }

    const again = runCli(['rekey-projects', '--apply'], base, database);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /Nothing to move/);
    assert.equal(readdirSync(base).filter((name) => name.startsWith('memory.db.before-rekey-')).length, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('--only needs an absolute path and moves only that project', async () => {
  const { base, nested, database } = checkout();
  try {
    await seedLegacyDatabase(database, nested);

    const relative = runCli(['rekey-projects', '--only', 'packages/api'], base, database);
    assert.equal(relative.status, 1);
    assert.match(relative.stderr, /--only needs an absolute project path/);

    const other = runCli(['rekey-projects', '--only', join(base, 'elsewhere')], base, database);
    assert.equal(other.status, 0, other.stderr);
    assert.match(other.stdout, /Nothing to move/);
    assert.equal(projectOf(database, 'legacy-1'), nested);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('rekey-projects creates no database when none exists', () => {
  const { base, database } = checkout();
  try {
    const result = runCli(['rekey-projects', '--apply'], base, database);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /No database at/);
    assert.equal(existsSync(database), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
