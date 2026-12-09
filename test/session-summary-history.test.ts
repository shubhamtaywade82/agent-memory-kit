// AMK-008: reopening a completed session still clears its active summary, because the new run is not complete.
// The previous summary is no longer discarded: each completed run is archived in session_summary_history first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { MemoryService } from '../src/core/memory-service.js';

async function completedRun(memory: MemoryService, sessionId: string, projectId: string, prompt: string, output: string) {
  memory.startSession({ sessionId, projectId, prompt });
  await memory.recordToolEvent({ sessionId, projectId, toolName: 'Edit', input: 'edit', output });
  return memory.completeSession(sessionId, projectId);
}

test('AMK-008: reopening a completed session archives its previous summary before clearing it', async () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store);
  const first = await completedRun(memory, 'hist-1', 'hist-project', 'First task', 'first change completed');
  memory.startSession({ sessionId: 'hist-1', projectId: 'hist-project', prompt: 'Resume task' });

  assert.equal(store.getSession('hist-1')?.summary, null);
  const history = store.getSummaryHistory('hist-1', 'hist-project');
  assert.equal(history.length, 1);
  assert.deepEqual(history[0]?.summary, first);
  assert.equal(history[0]?.prompt, 'First task');
  assert.ok(history[0]?.endedAt);
  store.close();
});

test('AMK-008: every completed run is kept in order across repeated reopen cycles', async () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store);
  const first = await completedRun(memory, 'hist-2', 'hist-project', 'Run one', 'one done');
  memory.startSession({ sessionId: 'hist-2', projectId: 'hist-project', prompt: 'Run two' });
  const second = await completedRun(memory, 'hist-2', 'hist-project', 'Run two', 'two done');
  memory.startSession({ sessionId: 'hist-2', projectId: 'hist-project', prompt: 'Run three' });

  const history = store.getSummaryHistory('hist-2', 'hist-project');
  assert.deepEqual(history.map((entry) => entry.summary), [first, second]);
  assert.deepEqual(history.map((entry) => entry.prompt), ['Run one', 'Run two']);
  store.close();
});

test('AMK-008: a reopen refused for another project archives nothing and keeps the active summary', async () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store);
  await completedRun(memory, 'hist-3', 'owner-project', 'Owned task', 'owned change completed');
  assert.throws(
    () => memory.startSession({ sessionId: 'hist-3', projectId: 'other-project', prompt: 'Intruder' }),
    /another project/,
  );
  assert.equal(store.getSummaryHistory('hist-3', 'owner-project').length, 0);
  assert.ok(store.getSession('hist-3')?.summary);
  store.close();
});

test('AMK-008: an active session without a summary archives nothing on reopen', () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store);
  memory.startSession({ sessionId: 'hist-4', projectId: 'hist-project', prompt: 'Still running' });
  memory.startSession({ sessionId: 'hist-4', projectId: 'hist-project', prompt: 'Second start' });
  assert.equal(store.getSummaryHistory('hist-4', 'hist-project').length, 0);
  store.close();
});
