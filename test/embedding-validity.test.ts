import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { MemoryService } from '../src/core/memory-service.js';
import type { EmbeddingProvider } from '../src/core/types.js';

test('a non-finite embedding is not stored, so semantic search cannot later meet a null vector', async () => {
  const store = new MemoryStore(':memory:');
  const provider: EmbeddingProvider = { model: 'bad-model', embed: async () => [0.1, Number.NaN, 0.3] };
  const memory = new MemoryService(store, undefined, provider);
  memory.startSession({ sessionId: 's-nan', projectId: 'vectors', prompt: 'non-finite vectors' });

  const saved = await memory.recordToolEvent({ sessionId: 's-nan', projectId: 'vectors', toolName: 'Edit', input: 'change rate', output: 'done' });
  assert.ok(saved, 'the observation is still recorded for keyword search');
  assert.equal(saved.embedding, undefined);
  assert.doesNotThrow(() => store.vectorRows('vectors', 'bad-model', 3));
  assert.deepEqual(store.vectorRows('vectors', 'bad-model', 3), []);
  store.close();
});

test('a finite embedding from the same provider is still stored and returned', async () => {
  const store = new MemoryStore(':memory:');
  const provider: EmbeddingProvider = { model: 'good-model', embed: async () => [0.1, 0.2, 0.3] };
  const memory = new MemoryService(store, undefined, provider);
  memory.startSession({ sessionId: 's-ok', projectId: 'vectors', prompt: 'finite vectors' });

  const saved = await memory.recordToolEvent({ sessionId: 's-ok', projectId: 'vectors', toolName: 'Edit', input: 'change rate', output: 'done' });
  assert.deepEqual(saved?.embedding, [0.1, 0.2, 0.3]);
  assert.equal(store.vectorRows('vectors', 'good-model', 3).length, 1);
  store.close();
});
