import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { MemoryService } from '../src/core/memory-service.js';
import type { ObservationDraft, SessionSummary, ToolEventInput } from '../src/core/types.js';

// AMK-002: the compressor (an external provider when configured) must never receive a raw toolName.
// Credentials are assembled at runtime so no literal secret lives in the source tree.
const AWS_KEY = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');
const API_SECRET = ['sk', 'test', '12345678901234567890'].join('-');

function capturingCompressor(seen: ToolEventInput[]) {
  return {
    compress(event: ToolEventInput): ObservationDraft {
      seen.push(structuredClone(event));
      return { type: 'other', title: 'Result', narrative: 'Recorded.', facts: [], files: [] };
    },
    summarize(): SessionSummary {
      return { request: 'test', investigated: [], learned: [], completed: [], nextSteps: [] };
    },
  };
}

test('AMK-002: the compressor receives a redacted and bounded toolName', async () => {
  const store = new MemoryStore(':memory:');
  const seen: ToolEventInput[] = [];
  const memory = new MemoryService(store, capturingCompressor(seen));
  memory.startSession({ sessionId: 's-tool-1', projectId: 'tool-boundary', prompt: 'check tool names' });

  const toolName = `Bash api_key=${API_SECRET} ${AWS_KEY} ${'y'.repeat(500)}`;
  const saved = await memory.recordToolEvent({ sessionId: 's-tool-1', projectId: 'tool-boundary', toolName, input: 'i', output: 'o' });

  assert.equal(seen.length, 1, 'compressor must be called exactly once');
  const event = seen[0];
  assert.ok(event);
  assert.doesNotMatch(JSON.stringify(event), new RegExp(API_SECRET.replace(/-/g, '\\-')));
  assert.doesNotMatch(JSON.stringify(event), new RegExp(AWS_KEY));
  assert.ok(event.toolName.length <= 200, `compressor toolName must be bounded, got ${event.toolName.length}`);

  assert.ok(saved);
  assert.doesNotMatch(saved.toolName, new RegExp(AWS_KEY));
  assert.ok(saved.toolName.length <= 200);
  store.close();
});

test('AMK-002: redaction runs before truncation, so a secret straddling the bound does not leak a prefix', async () => {
  const store = new MemoryStore(':memory:');
  const seen: ToolEventInput[] = [];
  const memory = new MemoryService(store, capturingCompressor(seen));
  memory.startSession({ sessionId: 's-tool-2', projectId: 'tool-boundary', prompt: 'check truncation order' });

  // The secret starts at index 185, so a naive slice(0, 200) before redaction would keep the prefix "sk-tes".
  const toolName = `${'a'.repeat(185)} api_key=${API_SECRET}`;
  const saved = await memory.recordToolEvent({ sessionId: 's-tool-2', projectId: 'tool-boundary', toolName, input: 'i', output: 'o' });

  assert.equal(seen.length, 1);
  const event = seen[0];
  assert.ok(event);
  assert.doesNotMatch(event.toolName, /sk-tes/);
  assert.ok(saved);
  assert.doesNotMatch(saved.toolName, /sk-tes/);
  store.close();
});
