// openProjectMemory takes the project's shared lock before it builds the memory service. If anything after that
// fails, the lock must be given back at once, not held until the process exits: a migration or rollback of the
// project cannot start while any process holds it. Runs in a child process whose user scope is a scratch home, so the
// real user's configuration is never read.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scratchProject } from './support/project-fixture.js';
import { nodeArgs } from './support/security-helpers.js';

const openModule = pathToFileURL(resolve(import.meta.dirname, '../src/runtime/open-project.js')).href;
const lockModule = pathToFileURL(resolve(import.meta.dirname, '../src/identity/project-lock.js')).href;

test('when opening fails after the lock is taken (a warn handler that throws), the lock is released and the error is kept', () => {
  const p = scratchProject('amk-open-fail-');
  try {
    // An unreadable user configuration is reported through the caller's warn handler after the store is open. A
    // handler that throws (a library caller that treats warnings as errors) makes the open fail at that point.
    const configDir = join(p.home, '.config', 'agent-memory-kit');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(configDir, 'config.json'), '{ not json', { mode: 0o600 });

    const script = join(p.home, 'open.mjs');
    writeFileSync(script, `
      import { openProjectMemory } from ${JSON.stringify(openModule)};
      import { acquireProjectLock } from ${JSON.stringify(lockModule)};
      let failure = 'opened';
      try { openProjectMemory({ cwd: ${JSON.stringify(p.root)}, warn: (line) => { if (/Outbound model calls are off/.test(line)) throw new Error('strict warn handler: ' + line); } }); }
      catch (error) { failure = error.name + ': ' + error.message; }
      let lock;
      try { acquireProjectLock(${JSON.stringify(p.databasePath)}, 'exclusive').release(); lock = 'free'; }
      catch (error) { lock = error.code === 'PROJECT_LOCKED' ? 'held' : 'error ' + error.message; }
      process.stdout.write(JSON.stringify({ failure, lock }));
    `);
    const result = spawnSync(process.execPath, nodeArgs(script), { cwd: p.root, env: p.env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout) as { failure: string; lock: string };
    assert.match(out.failure, /strict warn handler: .*not valid JSON/, 'the open did not fail where expected');
    assert.equal(out.lock, 'free', 'the failed open kept the project lock');
  } finally {
    p.cleanup();
  }
});
