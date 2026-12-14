import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryService } from '../src/core/memory-service.js';
import type { SessionSummary, ToolEventInput } from '../src/core/types.js';
import { RuleBasedCompressor } from '../src/providers/compressor.js';
import { MemoryStore } from '../src/storage/sqlite-store.js';

// AMK-011 finding: a 1.5B chat model returned a summary with every list empty for all four corpus sessions. The output parses,
// so no error path ran, and the service stored the empty summary. A summary that keeps none of its session's evidence is a
// failed summary. The service falls back to the deterministic summary, as it does when the model errors.

const EMPTY_LISTS = { investigated: [], learned: [], completed: [], nextSteps: [] };

class EmptySummaryCompressor extends RuleBasedCompressor {
  override summarize(input: { prompt: string }): SessionSummary {
    return { request: input.prompt, ...EMPTY_LISTS };
  }
}

class KeptSummaryCompressor extends RuleBasedCompressor {
  override summarize(input: { prompt: string }): SessionSummary {
    return { request: input.prompt, investigated: [], learned: ['The model kept this fact'], completed: [], nextSteps: [] };
  }
}

function toolEvent(sessionId: string, input: string, output: string, toolName = 'Edit'): ToolEventInput {
  return { sessionId, projectId: 'p', toolName, input, output, occurredAt: '2026-01-01T00:00:00.000Z' };
}

async function sessionWithEvidence(memory: MemoryService, sessionId: string): Promise<void> {
  memory.startSession({ sessionId, projectId: 'p', prompt: 'Fix the tax rounding', agent: 'test' });
  await memory.recordToolEvent(toolEvent(sessionId, 'invoice.ts: remove the second round', 'edit applied'));
  await memory.recordToolEvent(toolEvent(sessionId, 'npm test -- invoice', '12 passed', 'Bash'));
}

test('a summary that keeps none of its session evidence falls back to the deterministic summary', async () => {
  const store = new MemoryStore(':memory:');
  try {
    const memory = new MemoryService(store, new EmptySummaryCompressor());
    await sessionWithEvidence(memory, 's1');
    const summary = await memory.completeSession('s1', 'p');
    assert.equal(summary.request, 'Fix the tax rounding');
    assert.ok(summary.completed.length > 0, 'the fallback should report the completed edit');
    assert.deepEqual(store.getSession('s1')?.summary, summary, 'the stored summary is the one that was returned');
  } finally {
    store.close();
  }
});

test('a summary that keeps evidence is used as the model returned it', async () => {
  const store = new MemoryStore(':memory:');
  try {
    const memory = new MemoryService(store, new KeptSummaryCompressor());
    await sessionWithEvidence(memory, 's1');
    const summary = await memory.completeSession('s1', 'p');
    assert.deepEqual(summary.learned, ['The model kept this fact']);
    assert.deepEqual(summary.completed, []);
  } finally {
    store.close();
  }
});

test('an empty summary is accepted when the session has no observations', async () => {
  const store = new MemoryStore(':memory:');
  try {
    const memory = new MemoryService(store, new EmptySummaryCompressor());
    memory.startSession({ sessionId: 's2', projectId: 'p', prompt: 'Nothing recorded yet', agent: 'test' });
    const summary = await memory.completeSession('s2', 'p');
    assert.deepEqual(summary, { request: 'Nothing recorded yet', ...EMPTY_LISTS });
  } finally {
    store.close();
  }
});
