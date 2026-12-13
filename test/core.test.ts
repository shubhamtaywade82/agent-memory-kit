import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { estimateTokens } from '../src/core/token-estimator.js';
import { redactSensitiveText, removePrivateBlocks } from '../src/core/redaction.js';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { MemoryService } from '../src/core/memory-service.js';
import { OpenAICompatibleCompressor, RuleBasedCompressor } from '../src/providers/compressor.js';
import { createServer } from 'node:http';

test('token estimator returns a conservative positive estimate', () => {
  assert.equal(estimateTokens(''), 0);
  assert.ok(estimateTokens('This is a short sentence.') >= 1);
  assert.ok(estimateTokens('a'.repeat(400)) >= 100);
});

test('redaction removes common credentials and private blocks', () => {
  const input = 'Authorization: Bearer abc.def.ghi and api_key=sk-test-123';
  const redacted = redactSensitiveText(input);
  assert.doesNotMatch(redacted, /abc\.def\.ghi|sk-test-123/);
  assert.doesNotMatch(redactSensitiveText('OPENAI_API_KEY=plain-secret-value'), /plain-secret-value/);
  assert.equal(removePrivateBlocks('before <private>secret</private> after'), 'before  after');
});

test('redaction covers AWS, Google, JWT and URL-embedded credentials', () => {
  const awsAccessKeyId = 'AKIAIOSFODNN7EXAMPLE';
  const awsStsKeyId = 'ASIA1234567890ABCDEF';
  const googleApiKey = `AIza${'B'.repeat(35)}`;
  // Built at runtime so the source holds no JWT-shaped literal for secret scanners to flag.
  const jwt = [
    Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
    Buffer.from(JSON.stringify({ sub: 'fixture-user' })).toString('base64url'),
    's'.repeat(43),
  ].join('.');
  const input = [
    `aws ${awsAccessKeyId}`,
    `sts ${awsStsKeyId}`,
    `maps ${googleApiKey}`,
    `session ${jwt}`,
    'clone https://deploy:s3cr3t-pass@git.example.com/org/repo.git',
    'db postgres://app_user:hunter2@db.internal:5432/nexum',
  ].join('\n');
  const redacted = redactSensitiveText(input);
  for (const secret of [awsAccessKeyId, awsStsKeyId, googleApiKey, jwt, 's3cr3t-pass', 'hunter2', 'app_user', 'deploy:']) {
    assert.ok(!redacted.includes(secret), `leaked: ${secret}`);
  }
  assert.match(redacted, /https:\/\/\[REDACTED\]@git\.example\.com\/org\/repo\.git/);
  assert.match(redacted, /postgres:\/\/\[REDACTED\]@db\.internal:5432\/nexum/);
});

test('redaction leaves ordinary text and credential-free URLs unchanged', () => {
  const benign = 'The deployment finished in 42 seconds. See https://example.com/docs/index.html for details.';
  assert.equal(redactSensitiveText(benign), benign);
});

test('redaction replaces token-shaped values without leaking match offsets', () => {
  const token = `ghp_${'a'.repeat(36)}`;
  assert.equal(redactSensitiveText(`commit message mentions ${token} today`), 'commit message mentions [REDACTED] today');
});

test('redaction stays linear on long punctuation-heavy input', () => {
  // Tool output is redacted on every hook call; a quadratic scan here blocks the event loop.
  const hostileInput = 'a.'.repeat(100_000);
  const started = performance.now();
  redactSensitiveText(hostileInput);
  assert.ok(performance.now() - started < 1_000, 'redaction exceeded its 1s budget on 200 KB of input');
});

test('memory persists observations and retrieves them through FTS5', async () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store, new RuleBasedCompressor());
  memory.startSession({ sessionId: 'session-1', projectId: 'demo', prompt: 'Fix billing tax calculation' });
  const saved = await memory.recordToolEvent({
    sessionId: 'session-1', projectId: 'demo', toolName: 'Edit',
    input: 'Updated src/billing.ts to use the configured tax rate',
    output: 'Changed invoice tax calculation and added a unit test',
    filesRead: ['src/billing.ts'], filesChanged: ['src/billing.ts', 'test/billing.test.ts']
  });
  assert.ok(saved);
  assert.ok(saved.id > 0);
  const hits = await memory.search({ projectId: 'demo', query: 'invoice tax calculation', limit: 5 });
  assert.ok(hits.some((hit) => hit.id === saved.id));
  const details = memory.getObservations([saved.id], 'demo');
  assert.equal(details[0]?.title, saved.title);
  assert.equal(memory.getObservations([saved.id], 'another-project').length, 0);
  store.close();
});

test('memory does not create observations from its own retrieval tools', async () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store, new RuleBasedCompressor());
  memory.startSession({ sessionId: 's2', projectId: 'demo', prompt: 'Investigate memory' });
  const saved = await memory.recordToolEvent({ sessionId: 's2', projectId: 'demo', toolName: 'mem_search', input: 'query', output: 'results' });
  assert.equal(saved, null);
  store.close();
});

test('session completion stores a summary for the next session index', async () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store, new RuleBasedCompressor());
  memory.startSession({ sessionId: 's3', projectId: 'summary-demo', prompt: 'Fix auth callback timeout' });
  await memory.recordToolEvent({ sessionId: 's3', projectId: 'summary-demo', toolName: 'Edit', input: 'Changed auth callback timeout handling', output: 'Updated timeout to 15 seconds' });
  const summary = await memory.completeSession('s3');
  assert.match(summary.request, /auth callback/);
  assert.ok(summary.completed.length > 0);
  assert.equal(memory.getIndex('summary-demo').summary?.request, 'Fix auth callback timeout');
  store.close();
});

test('stored observations contain redacted credentials, not original secrets', async () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store, new RuleBasedCompressor());
  memory.startSession({ sessionId: 's4', projectId: 'privacy-demo', prompt: 'Review environment config' });
  const saved = await memory.recordToolEvent({
    sessionId: 's4', projectId: 'privacy-demo', toolName: 'Read',
    input: 'OPENAI_API_KEY=sk-test-12345678901234567890',
    output: 'Loaded <private>customer token</private> config',
  });
  assert.ok(saved);
  const detail = memory.getObservations([saved.id], 'privacy-demo')[0];
  const serialized = JSON.stringify(detail);
  assert.doesNotMatch(serialized, /sk-test-12345678901234567890|customer token/);
  assert.match(serialized, /REDACTED/);
  store.close();
});

test('semantic candidates can be retrieved without a keyword match', async () => {
  const store = new MemoryStore(':memory:');
  const embeddings = { model: 'stub-model', embed: async (_text: string) => [1, 0, 0] };
  const memory = new MemoryService(store, new RuleBasedCompressor(), embeddings);
  memory.startSession({ sessionId: 's5', projectId: 'vector-demo', prompt: 'Explore authentication' });
  const saved = await memory.recordToolEvent({
    sessionId: 's5', projectId: 'vector-demo', toolName: 'Read',
    input: 'Read source', output: 'Inspected OAuth refresh token rotation implementation',
  });
  assert.ok(saved);
  const hits = await memory.search({ projectId: 'vector-demo', query: 'credential lifecycle semantics', limit: 5 });
  assert.equal(hits[0]?.id, saved.id);
  assert.ok(hits[0]?.sources.includes('vector'));
  store.close();
});

test('FTS query builder quotes terms and removes common stop words', async () => {
  const { toFtsQuery } = await import('../src/core/memory-service.js');
  assert.equal(toFtsQuery('the GST rate: 5%'), '"gst" OR "rate" OR "5"');
});

test('session identifiers cannot be reassigned across project scopes', () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store);
  memory.startSession({ sessionId: 'shared-id', projectId: 'project-a', prompt: 'Work in A' });
  assert.throws(
    () => memory.startSession({ sessionId: 'shared-id', projectId: 'project-b', prompt: 'Work in B' }),
    /already owned by another project/,
  );
  store.close();
});

test('reopening the same session clears its previous completed summary', async () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store);
  memory.startSession({ sessionId: 'resume-session', projectId: 'resume-project', prompt: 'First task' });
  await memory.recordToolEvent({ sessionId: 'resume-session', projectId: 'resume-project', toolName: 'Edit', input: 'edit', output: 'change completed' });
  await memory.completeSession('resume-session');
  assert.ok(store.getSession('resume-session')?.summary);
  memory.startSession({ sessionId: 'resume-session', projectId: 'resume-project', prompt: 'Resume task' });
  assert.equal(store.getSession('resume-session')?.summary, null);
  store.close();
});

test('reopening a session records the prompt of the new run', () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store);
  memory.startSession({ sessionId: 'prompt-resume', projectId: 'resume-prompt', prompt: 'First task' });
  memory.startSession({ sessionId: 'prompt-resume', projectId: 'resume-prompt', prompt: 'Second task' });
  assert.equal(store.getSession('prompt-resume')?.prompt, 'Second task');
  store.close();
});

test('compressor output is sanitized again before persistence', async () => {
  const store = new MemoryStore(':memory:');
  const unsafeCompressor = {
    compress: () => ({ type: 'other' as const, title: 'Result', narrative: 'token=plain-secret-value <private>hidden</private>', facts: ['AWS_SECRET_ACCESS_KEY=plain-secret-value'], files: [] }),
    summarize: () => ({ request: 'test', investigated: [], learned: [], completed: [], nextSteps: [] }),
  };
  const memory = new MemoryService(store, unsafeCompressor);
  memory.startSession({ sessionId: 's6', projectId: 'sanitize-output', prompt: 'test sanitizing compressor output' });
  const saved = await memory.recordToolEvent({ sessionId: 's6', projectId: 'sanitize-output', toolName: 'Tool', input: 'input', output: 'output' });
  assert.ok(saved);
  const serialized = JSON.stringify(memory.getObservations([saved.id], 'sanitize-output'));
  assert.doesNotMatch(serialized, /plain-secret-value|hidden/);
  store.close();
});

test('session prompts are redacted before they are persisted', () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store);
  memory.startSession({
    sessionId: 'prompt-secret', projectId: 'prompt-demo',
    prompt: 'Rotate OPENAI_API_KEY=sk-test-12345678901234567890 for the billing job',
  });
  const stored = store.getSession('prompt-secret');
  assert.ok(stored);
  assert.doesNotMatch(stored.prompt, /sk-test-12345678901234567890/);
  assert.match(stored.prompt, /OPENAI_API_KEY=\[REDACTED\] for the billing job/);
  store.close();
});

test('session summaries are redacted before they are returned or persisted', async () => {
  const store = new MemoryStore(':memory:');
  const leakySummaryCompressor = {
    compress: () => ({ type: 'other' as const, title: 'Result', narrative: 'Done', facts: [], files: [] }),
    summarize: () => ({
      request: 'Fix token=plain-secret-value handling',
      investigated: ['https://deploy:hunter2@git.example.com/org/repo.git'],
      learned: ['AWS key AKIAIOSFODNN7EXAMPLE was in the config'],
      completed: ['Rotated sk-test-12345678901234567890'],
      nextSteps: [],
    }),
  };
  const memory = new MemoryService(store, leakySummaryCompressor);
  memory.startSession({ sessionId: 's7', projectId: 'summary-redaction', prompt: 'Fix token handling' });
  await memory.recordToolEvent({ sessionId: 's7', projectId: 'summary-redaction', toolName: 'Edit', input: 'edit', output: 'changed' });
  const returned = await memory.completeSession('s7');
  const persisted = store.getSession('s7')?.summary;
  const forbidden = /plain-secret-value|hunter2|AKIAIOSFODNN7EXAMPLE|sk-test-12345678901234567890/;
  assert.doesNotMatch(JSON.stringify(returned), forbidden);
  assert.doesNotMatch(JSON.stringify(persisted), forbidden);
  assert.doesNotMatch(JSON.stringify(memory.getIndex('summary-redaction').summary), forbidden);
  assert.match(JSON.stringify(persisted), /REDACTED/);
  store.close();
});

test('malformed summarizer output falls back to the deterministic summary', async () => {
  const store = new MemoryStore(':memory:');
  const malformedCompressor = {
    compress: () => ({ type: 'other' as const, title: 'Result', narrative: 'Done', facts: [], files: [] }),
    // Missing the array fields that SessionSummary requires.
    summarize: () => ({ request: 'token=plain-secret-value' }) as never,
  };
  const memory = new MemoryService(store, malformedCompressor);
  memory.startSession({ sessionId: 's8', projectId: 'malformed-summary', prompt: 'Fix token handling' });
  await memory.recordToolEvent({ sessionId: 's8', projectId: 'malformed-summary', toolName: 'Edit', input: 'edit', output: 'changed' });
  const summary = await memory.completeSession('s8');
  assert.ok(Array.isArray(summary.investigated));
  assert.ok(Array.isArray(summary.nextSteps));
  assert.doesNotMatch(JSON.stringify(summary), /plain-secret-value/);
  assert.deepEqual(store.getSession('s8')?.summary, summary);
  store.close();
});

class ObservationRecordingCompressor extends RuleBasedCompressor {
  readonly summarizedSessionIds: string[][] = [];

  override summarize(input: Parameters<RuleBasedCompressor['summarize']>[0]) {
    this.summarizedSessionIds.push(input.observations.map((observation) => observation.sessionId));
    return super.summarize(input);
  }
}

test('session summary is built from its own observations even after 200 newer project observations', async () => {
  const store = new MemoryStore(':memory:');
  const compressor = new ObservationRecordingCompressor();
  const memory = new MemoryService(store, compressor);
  memory.startSession({ sessionId: 'early', projectId: 'window-demo', prompt: 'Fix billing rounding' });
  await memory.recordToolEvent({ sessionId: 'early', projectId: 'window-demo', toolName: 'Edit', input: 'Rounded invoice totals', output: 'Changed billing rounding to half-even' });
  memory.startSession({ sessionId: 'busy', projectId: 'window-demo', prompt: 'Unrelated batch work' });
  for (let i = 0; i < 201; i++) {
    await memory.recordToolEvent({ sessionId: 'busy', projectId: 'window-demo', toolName: 'Edit', input: `batch ${i}`, output: `processed batch ${i}` });
  }
  await memory.completeSession('early');
  assert.deepEqual(compressor.summarizedSessionIds, [['early']]);
  store.close();
});

test('rule-based summary takes next steps only from explicit markers in evidence', () => {
  const observation = (id: number, facts: string[]) => ({
    id, sessionId: 's-next', projectId: 'next-demo', createdAt: '2026-01-01T00:00:00.000Z', toolName: 'Edit',
    type: 'change' as const, title: `Change ${id}`, narrative: 'Changed billing rounding', facts, files: [],
    rawTokens: 10, tokens: 5,
  });
  const summary = new RuleBasedCompressor().summarize({
    prompt: 'Fix billing rounding',
    observations: [
      observation(1, ['TODO: rotate the billing key after deploy', 'Rounding uses half-even']),
      observation(2, ['Next, the cache warms up on the first request']),
    ],
  });
  assert.deepEqual(summary.nextSteps, ['rotate the billing key after deploy']);
});

test('vectors written by one embedding model are not used by another', async () => {
  const store = new MemoryStore(':memory:');
  const writer = new MemoryService(store, new RuleBasedCompressor(), { model: 'model-a', embed: async () => [1, 0, 0] });
  writer.startSession({ sessionId: 's9', projectId: 'model-demo', prompt: 'Explore authentication' });
  const saved = await writer.recordToolEvent({
    sessionId: 's9', projectId: 'model-demo', toolName: 'Read',
    input: 'Read source', output: 'Inspected OAuth refresh token rotation implementation',
  });
  assert.ok(saved);
  const reader = new MemoryService(store, new RuleBasedCompressor(), { model: 'model-b', embed: async () => [1, 0, 0] });
  const hits = await reader.search({ projectId: 'model-demo', query: 'credential lifecycle semantics', limit: 5 });
  assert.equal(hits.some((hit) => hit.sources.includes('vector')), false, 'a vector from another model was compared');
  store.close();
});

/** Starts a local chat-completions stand-in. No live endpoint is needed to check the wire contract. */
async function withChatServer(
  respond: (body: { model?: string; response_format?: unknown }) => { status: number; payload: unknown },
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8'); });
    request.on('end', () => {
      const reply = respond(JSON.parse(raw) as { model?: string; response_format?: unknown });
      response.writeHead(reply.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(reply.payload));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server has no port');
    await run(`http://127.0.0.1:${address.port}/v1`);
  } finally {
    server.close();
  }
}

// MOCK PROVIDER (AMK-011): these tests prove request and response handling against a local stand-in server. They do not
// show that any real model behaves correctly. Live verification is in test/live and is reported separately.
test('mock provider: OpenAI-compatible compressor sends a chat-completions request and parses the observation', async () => {
  let path = '';
  let sent: { model?: string; response_format?: unknown } = {};
  await withChatServer(
    (body) => {
      sent = body;
      return {
        status: 200,
        payload: { choices: [{ message: { content: JSON.stringify({ type: 'change', title: 'Changed tax rate', narrative: 'Changed the tax rate to 5 percent', facts: ['Rate is 5 percent'], files: ['src/tax.ts'] }) } }] },
      };
    },
    async (baseUrl) => {
      const compressor = new OpenAICompatibleCompressor({ baseUrl, model: 'test-model', timeoutMs: 5_000 });
      path = new URL(`${baseUrl}/chat/completions`).pathname;
      const draft = await compressor.compress({ sessionId: 's-llm', projectId: 'p-llm', toolName: 'Edit', input: 'edit tax', output: 'changed rate' });
      assert.equal(draft.title, 'Changed tax rate');
      assert.deepEqual(draft.files, ['src/tax.ts']);
    },
  );
  assert.equal(path, '/v1/chat/completions');
  assert.equal(sent.model, 'test-model');
  assert.deepEqual(sent.response_format, { type: 'json_object' });
});

// MOCK PROVIDER (AMK-011): a stand-in server returns the error. No real model is involved.
test('mock provider: OpenAI-compatible compressor rejects a non-200 response so the caller can fall back', async () => {
  await withChatServer(
    () => ({ status: 500, payload: { error: 'upstream unavailable' } }),
    async (baseUrl) => {
      const compressor = new OpenAICompatibleCompressor({ baseUrl, model: 'test-model', timeoutMs: 5_000 });
      await assert.rejects(
        compressor.compress({ sessionId: 's-llm', projectId: 'p-llm', toolName: 'Edit', input: 'edit', output: 'changed' }),
        /failed \(500\)/,
      );
    },
  );
});

function withDatabase(run: (database: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), 'agent-memory-schema-'));
  try {
    run(join(directory, 'memory.db'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function schemaVersion(database: string): number {
  const raw = new DatabaseSync(database);
  try {
    return (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  } finally {
    raw.close();
  }
}

test('a new database records its schema version', () => {
  withDatabase((database) => {
    new MemoryStore(database).close();
    assert.equal(schemaVersion(database), 6);
  });
});

test('opening a pre-fix database redacts stored prompts, summaries and observations in place', () => {
  withDatabase((database) => {
    new MemoryStore(database).close();
    const raw = new DatabaseSync(database);
    // A real pre-fix database has neither the v3 columns nor the v6 columns, nor their versions, so the simulation removes them all.
    raw.exec(`ALTER TABLE observations DROP COLUMN embedding_model; ALTER TABLE observations DROP COLUMN embedding_dim;
      ALTER TABLE observations DROP COLUMN embedding_error; ALTER TABLE observations DROP COLUMN embedding_error_model;
      ALTER TABLE observations DROP COLUMN embedding_error_at;`);
    raw.exec('PRAGMA user_version = 1');
    raw.prepare(`INSERT INTO sessions(id, project_id, cwd, agent, started_at, prompt, summary_json)
      VALUES ('old', 'legacy', NULL, NULL, '2026-01-01T00:00:00Z', 'Rotate AKIAIOSFODNN7EXAMPLE today', ?)`)
      .run(JSON.stringify({ request: 'Rotate AKIAIOSFODNN7EXAMPLE', investigated: [], learned: [], completed: [], nextSteps: [] }));
    raw.prepare(`INSERT INTO observations(session_id, project_id, created_at, tool_name, type, title, narrative, facts, files, raw_tokens, tokens)
      VALUES ('old', 'legacy', '2026-01-01T00:00:00Z', 'Edit', 'other', 'Key AKIAIOSFODNN7EXAMPLE used', 'Updated config', ?, '[]', 1, 1)`)
      .run(JSON.stringify(['AKIAIOSFODNN7EXAMPLE in facts']));
    raw.close();

    const store = new MemoryStore(database);
    const session = store.getSession('old');
    const observation = store.recentObservations('legacy', 1)[0];
    const hits = store.keywordSearch('legacy', '"used"', 5);
    store.close();

    const serialized = JSON.stringify([session, observation]);
    assert.doesNotMatch(serialized, /AKIAIOSFODNN7EXAMPLE/);
    assert.match(serialized, /REDACTED/);
    assert.equal(hits.length, 1, 'FTS must stay in sync after in-place redaction');
    assert.equal(schemaVersion(database), 6);
  });
});

test('opening a database written by a newer build is refused', () => {
  withDatabase((database) => {
    new MemoryStore(database).close();
    const raw = new DatabaseSync(database);
    raw.exec('PRAGMA user_version = 99');
    raw.close();
    assert.throws(() => new MemoryStore(database), /newer than this build supports/);
  });
});

test('a store that refuses a newer database closes its handle before it throws', () => {
  // Windows refuses to delete a file that an open handle holds, so a leaked handle fails the cleanup of this test there.
  // POSIX does not show the leak, so this test counts the close calls on the connection class.
  withDatabase((database) => {
    new MemoryStore(database).close();
    const raw = new DatabaseSync(database);
    raw.exec('PRAGMA user_version = 99');
    raw.close();
    const original = DatabaseSync.prototype.close;
    let closes = 0;
    DatabaseSync.prototype.close = function countedClose(this: DatabaseSync) {
      closes += 1;
      return original.call(this);
    };
    try {
      assert.throws(() => new MemoryStore(database), /newer than this build supports/);
    } finally {
      DatabaseSync.prototype.close = original;
    }
    assert.equal(closes, 1);
  });
});

test('tool names are redacted before they are stored', async () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store);
  memory.startSession({ sessionId: 'tool-name', projectId: 'tool-name-demo', prompt: 'Run tool' });
  const saved = await memory.recordToolEvent({
    sessionId: 'tool-name', projectId: 'tool-name-demo', toolName: 'Shell token=plain-secret-value', input: 'run', output: 'ok',
  });
  assert.ok(saved);
  assert.doesNotMatch(saved.toolName, /plain-secret-value/);
  store.close();
});

test('recordToolEvent rejects an occurredAt that is not an ISO-8601 timestamp', async () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store);
  memory.startSession({ sessionId: 'bad-time', projectId: 'time-demo', prompt: 'Run' });
  await assert.rejects(
    memory.recordToolEvent({ sessionId: 'bad-time', projectId: 'time-demo', toolName: 'Edit', input: 'x', output: 'y', occurredAt: 'yesterday' }),
    /ISO-8601/,
  );
  store.close();
});

test('a session and its observations can be deleted, and their full-text entries go with them', async () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store);
  memory.startSession({ sessionId: 'doomed', projectId: 'delete-demo', prompt: 'Temporary work' });
  await memory.recordToolEvent({ sessionId: 'doomed', projectId: 'delete-demo', toolName: 'Edit', input: 'edit', output: 'unique-marker-zebra changed' });
  assert.equal((await memory.search({ projectId: 'delete-demo', query: 'zebra', limit: 5 })).length, 1);

  assert.equal(memory.deleteSession('doomed', 'delete-demo'), true);
  assert.equal(store.getSession('doomed'), null);
  assert.equal((await memory.search({ projectId: 'delete-demo', query: 'zebra', limit: 5 })).length, 0);
  assert.equal(memory.deleteSession('doomed', 'delete-demo'), false, 'a second delete finds nothing');
  store.close();
});

test('deleteSession cannot delete a session that belongs to another project', () => {
  const store = new MemoryStore(':memory:');
  const memory = new MemoryService(store);
  memory.startSession({ sessionId: 'owned', projectId: 'project-a', prompt: 'Work in A' });
  assert.equal(memory.deleteSession('owned', 'project-b'), false);
  assert.ok(store.getSession('owned'));
  store.close();
});
