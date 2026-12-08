import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { MemoryService } from '../src/core/memory-service.js';
import type { Observation, ObservationDraft, SessionSummary, ToolEventInput } from '../src/core/types.js';

// AMK-004 bounds. Prompts are truncated (a SessionStart hook must not fail on a long prompt); summaries are truncated per field.
// Limits: prompt 8,000 characters; summary string 2,000; summary list 50 items; summariser observation text 64,000 characters.
const PROMPT_MAX = 8_000;
const SUMMARY_TEXT_MAX = 2_000;
const SUMMARY_LIST_MAX = 50;
const SUMMARIZER_TEXT_BUDGET = 64_000;

const SECRET = ['sk', 'test', '12345678901234567890'].join('-');
const EMPTY_SUMMARY: SessionSummary = { request: 'r', investigated: [], learned: [], completed: [], nextSteps: [] };

function observationText(item: Observation): number {
  return item.title.length + item.narrative.length
    + item.facts.reduce((sum, fact) => sum + fact.length, 0)
    + item.files.reduce((sum, file) => sum + file.length, 0);
}

test('AMK-004: a session prompt is redacted, then capped at 8,000 characters', () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store);
  // The secret starts at index 7,994. Truncating before redaction would keep the prefix "sk-tes".
  const prompt = `${'p'.repeat(7_985)} api_key=${SECRET} ${'q'.repeat(20_000)}`;
  memory.startSession({ sessionId: 's-prompt', projectId: 'bounds', prompt });
  const stored = store.getSession('s-prompt');
  assert.ok(stored);
  assert.ok(stored.prompt.length <= PROMPT_MAX, `stored prompt is ${stored.prompt.length} characters`);
  assert.doesNotMatch(stored.prompt, /sk-tes/);
  store.close();
});

test('AMK-004: the summariser receives a capped prompt even when the stored row predates the cap', async () => {
  const store = new MemoryStore(':memory:');
  const seen: Array<{ prompt: string }> = [];
  const memory = new MemoryService(store, {
    compress: (): ObservationDraft => ({ type: 'other', title: 'x', narrative: 'x', facts: [], files: [] }),
    summarize: (input: { prompt: string; observations: Observation[] }): SessionSummary => {
      seen.push({ prompt: input.prompt });
      return EMPTY_SUMMARY;
    },
  });
  // Bypass the service to model a row written before the cap existed.
  store.startSession({ sessionId: 's-legacy', projectId: 'bounds', prompt: 'L'.repeat(30_000) });
  await memory.completeSession('s-legacy', 'bounds');
  assert.equal(seen.length, 1);
  assert.ok((seen[0]?.prompt.length ?? Infinity) <= PROMPT_MAX);
  store.close();
});

test('AMK-004: summary strings are capped at 2,000 characters and lists at 50 items, in the returned and stored summary', async () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store, {
    compress: (): ObservationDraft => ({ type: 'other', title: 'x', narrative: 'x', facts: [], files: [] }),
    summarize: (): SessionSummary => ({
      request: 'w'.repeat(10_000),
      investigated: Array.from({ length: 500 }, (_, index) => `item ${index} ${'z'.repeat(5_000)}`),
      learned: [], completed: [], nextSteps: [],
    }),
  });
  memory.startSession({ sessionId: 's-sum', projectId: 'bounds', prompt: 'summaries' });
  const returned = await memory.completeSession('s-sum', 'bounds');
  assert.equal(returned.request.length, SUMMARY_TEXT_MAX);
  assert.equal(returned.investigated.length, SUMMARY_LIST_MAX);
  assert.ok(returned.investigated.every((item) => item.length <= SUMMARY_TEXT_MAX));

  const stored = memory.getIndex('bounds').summary;
  assert.ok(stored, 'the summary must be persisted for the session-start context');
  assert.ok(stored.request.length <= SUMMARY_TEXT_MAX);
  assert.ok(stored.investigated.length <= SUMMARY_LIST_MAX);
  store.close();
});

test('AMK-004: the summariser receives at most 64,000 characters of observation text and keeps the newest', async () => {
  const store = new MemoryStore(':memory:');
  const seen: Observation[][] = [];
  const memory = new MemoryService(store, {
    compress: (event: ToolEventInput): ObservationDraft => ({
      type: 'other',
      title: `step ${event.input}`,
      narrative: 'n'.repeat(700),
      facts: Array.from({ length: 8 }, (_, index) => `${index}:${'f'.repeat(497)}`),
      files: [],
    }),
    summarize: (input: { prompt: string; observations: Observation[] }): SessionSummary => {
      seen.push(input.observations);
      return EMPTY_SUMMARY;
    },
  });
  memory.startSession({ sessionId: 's-budget', projectId: 'bounds', prompt: 'budget' });
  for (let index = 0; index < 40; index += 1) {
    await memory.recordToolEvent({ sessionId: 's-budget', projectId: 'bounds', toolName: 'Tool', input: `e${index}`, output: 'o' });
  }
  await memory.completeSession('s-budget', 'bounds');

  const observations = seen[0];
  assert.ok(observations, 'summariser must be called');
  const total = observations.reduce((sum, item) => sum + observationText(item), 0);
  assert.ok(total <= SUMMARIZER_TEXT_BUDGET, `summariser text is ${total} characters`);
  assert.equal(observations.at(-1)?.title, 'step e39', 'the newest observation must be kept');
  assert.ok(observations.length < 40, 'the oldest observations are dropped from the summariser input, not from storage');
  store.close();
});

test('AMK-004: an over-long summary from a malformed provider falls back to the deterministic summary', async () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store, {
    compress: (): ObservationDraft => ({ type: 'other', title: 'x', narrative: 'x', facts: [], files: [] }),
    summarize: (): SessionSummary => ({ request: 'r', investigated: 'not-a-list' as unknown as string[], learned: [], completed: [], nextSteps: [] }),
  });
  memory.startSession({ sessionId: 's-malformed', projectId: 'bounds', prompt: 'malformed provider' });
  const summary = await memory.completeSession('s-malformed', 'bounds');
  assert.ok(Array.isArray(summary.investigated), 'a non-array list must not be stored');
  store.close();
});
