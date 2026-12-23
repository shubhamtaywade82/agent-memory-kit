// test/factory.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryFromEnv } from '../src/factory.js';

test('createMemoryFromEnv ignores AGENT_MEMORY_DB and warns', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'amk-factory-'));
  const db = join(dir, 'elsewhere.db');
  const originalDb = process.env.AGENT_MEMORY_DB;
  t.after(() => {
    if (originalDb === undefined) delete process.env.AGENT_MEMORY_DB;
    else process.env.AGENT_MEMORY_DB = originalDb;
  });
  process.env.AGENT_MEMORY_DB = db;

  const warnings: string[] = [];
  const memory = createMemoryFromEnv({ warn: (line) => warnings.push(line) });
  assert.ok(memory);
  assert.ok(warnings.some((w) => w.includes('ignored AGENT_MEMORY_DB')));
  memory.store.close();
});

test('createMemoryFromEnv builds a usable store when AGENT_MEMORY_DB is unset', () => {
  const originalDb = process.env.AGENT_MEMORY_DB;
  delete process.env.AGENT_MEMORY_DB;
  try {
    const memory = createMemoryFromEnv();
    assert.ok(memory);
    memory.store.close();
  } finally {
    if (originalDb !== undefined) process.env.AGENT_MEMORY_DB = originalDb;
  }
});
