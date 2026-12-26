// Security containment R2 and DM-10 (TH-1, TH-2, TH-13): outbound calls only to providers named in the
// user's own configuration file; credentials only to their own origin; no redirects; private, link-local
// and metadata destinations refused unless a trusted local entry permits them.
//
// Offline: listeners bind 127.0.0.1, and remote names resolve through an injected stub resolver.

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MemoryStore } from '../src/storage/sqlite-store.js';
import { OpenAICompatibleCompressor } from '../src/providers/compressor.js';
import { OllamaEmbeddingProvider } from '../src/providers/embeddings.js';
import { classifyAddress, parseProviderUrl, postJson, type Resolver } from '../src/providers/secure-http.js';
import { loadUserConfig } from '../src/config/user-config.js';
import { DUMMY_CREDENTIAL, cleanEnv, runNode, startListener } from './support/security-helpers.js';
import { initTestProject } from './support/project-fixture.js';

const root = resolve(import.meta.dirname, '../..');
const hook = resolve(root, 'dist/src/adapters/claude-code-hook.js');
const KEY_ENV = 'AMK_TEST_PROVIDER_KEY';

function writeUserConfig(home: string, config: unknown, mode = 0o600): string {
  const directory = join(home, '.config', 'agent-memory-kit');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'config.json');
  writeFileSync(path, JSON.stringify(config, null, 2), { mode });
  chmodSync(path, mode);
  return path;
}

const completion = JSON.stringify({ choices: [{ message: { content: JSON.stringify({ type: 'change', title: 'Provider title', narrative: 'Provider narrative', facts: [], files: [] }) } }] });

function stubResolver(answer: string[]): Resolver & { calls: number } {
  const resolver = async () => {
    resolver.calls += 1;
    return answer.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
  resolver.calls = 0;
  return resolver;
}

async function connectionCounter(): Promise<{ port: number; connections: () => number; close: () => Promise<void> }> {
  let count = 0;
  const server = createServer((_request, response) => { response.writeHead(200); response.end('{}'); });
  server.on('connection', () => { count += 1; });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return { port: address.port, connections: () => count, close: () => new Promise<void>((done) => server.close(() => done())) };
}

test('R2: outbound stays off when only the process environment asks for it', async () => {
  const listener = await startListener();
  const project = mkdtempSync(join(tmpdir(), 'amk-env-outbound-'));
  const home = mkdtempSync(join(tmpdir(), 'amk-home-'));
  try {
    const env = cleanEnv(home, {
      AGENT_MEMORY_DB: join(project, 'memory.db'),
      AGENT_MEMORY_PROJECT_ID: 'env-outbound',
      MEMORY_LLM_ENABLED: 'true',
      MEMORY_LLM_BASE_URL: `${listener.url}/v1`,
      MEMORY_LLM_API_KEY: DUMMY_CREDENTIAL,
      MEMORY_EMBEDDINGS_ENABLED: 'true',
      OLLAMA_BASE_URL: listener.url,
    });
    for (const event of [
      { hook_event_name: 'SessionStart', session_id: 'env-s1', cwd: project, user_prompt: 'p' },
      { hook_event_name: 'PostToolUse', session_id: 'env-s1', cwd: project, tool_name: 'Edit', tool_input: { file_path: 'a.ts' }, tool_response: 'ok' },
      { hook_event_name: 'SessionEnd', session_id: 'env-s1', cwd: project },
    ]) {
      const result = await runNode(hook, { cwd: project, env, input: JSON.stringify(event) });
      assert.equal(result.status, 0, result.stderr);
      assert.equal((result.stdout + result.stderr).includes(DUMMY_CREDENTIAL), false);
    }
    assert.equal(listener.requests.length, 0);
  } finally {
    await listener.close();
    rmSync(project, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('R2: a loopback provider named in the user configuration is used, and its key goes only to it', async () => {
  const summarizer = await startListener(() => ({ status: 200, body: completion }));
  const embedder = await startListener(() => ({ status: 200, body: JSON.stringify({ embeddings: [[0.1, 0.2, 0.3]] }) }));
  const project = mkdtempSync(join(tmpdir(), 'amk-user-config-'));
  const home = mkdtempSync(join(tmpdir(), 'amk-home-'));
  try {
    writeUserConfig(home, {
      version: 1,
      providers: {
        'local-chat': { baseUrl: `${summarizer.url}/v1`, apiKeyEnv: KEY_ENV },
        'local-embed': { baseUrl: embedder.url },
      },
      summarization: { provider: 'local-chat', model: 'test-model' },
      embeddings: { provider: 'local-embed', model: 'test-embed' },
    });
    const identity = initTestProject(project, home);
    const database = identity.databasePath;
    const env = cleanEnv(home, { [KEY_ENV]: DUMMY_CREDENTIAL });
    for (const event of [
      { hook_event_name: 'SessionStart', session_id: 'cfg-s1', cwd: project, user_prompt: 'p' },
      { hook_event_name: 'PostToolUse', session_id: 'cfg-s1', cwd: project, tool_name: 'Edit', tool_input: { file_path: 'a.ts' }, tool_response: 'ok' },
    ]) {
      const result = await runNode(hook, { cwd: project, env, input: JSON.stringify(event) });
      assert.equal(result.status, 0, result.stderr);
      assert.equal((result.stdout + result.stderr).includes(DUMMY_CREDENTIAL), false);
    }
    assert.equal(summarizer.requests.length, 1);
    assert.equal(summarizer.requests[0]?.path, '/v1/chat/completions');
    assert.equal(summarizer.requests[0]?.authorization, `Bearer ${DUMMY_CREDENTIAL}`);
    assert.equal(embedder.requests.length, 1);
    assert.equal(embedder.requests[0]?.authorization, undefined, 'T-48: a key is never sent to another provider');
    const store = new MemoryStore(database);
    try {
      assert.equal(store.recentObservations(identity.projectId, 5)[0]?.title, 'Provider title');
    } finally {
      store.close();
    }
  } finally {
    await summarizer.close();
    await embedder.close();
    rmSync(project, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('T-47/T-48: a redirect is refused and never carries the key to the new location', async () => {
  const target = await startListener(() => ({ status: 200, body: completion }));
  const redirector = await startListener(() => ({ status: 302, headers: { location: `${target.url}/v1/chat/completions` } }));
  try {
    const compressor = new OpenAICompatibleCompressor({ baseUrl: `${redirector.url}/v1`, model: 'm', apiKey: DUMMY_CREDENTIAL });
    await assert.rejects(
      compressor.compress({ sessionId: 's', projectId: 'p', toolName: 'Edit', input: 'i', output: 'o' }),
      (error: Error) => /redirect/i.test(error.message) && !error.message.includes(DUMMY_CREDENTIAL),
    );
    assert.equal(redirector.requests.length, 1);
    assert.equal(target.requests.length, 0);
  } finally {
    await target.close();
    await redirector.close();
  }
});

test('R3: provider errors never echo the response body or the credential', async () => {
  const echo = await startListener(() => ({ status: 401, body: `invalid key ${DUMMY_CREDENTIAL}` }));
  try {
    const compressor = new OpenAICompatibleCompressor({ baseUrl: `${echo.url}/v1`, model: 'm', apiKey: DUMMY_CREDENTIAL });
    await assert.rejects(
      compressor.compress({ sessionId: 's', projectId: 'p', toolName: 'Edit', input: 'i', output: 'o' }),
      (error: Error) => /401/.test(error.message) && !error.message.includes(DUMMY_CREDENTIAL),
    );
    const embedder = new OllamaEmbeddingProvider({ baseUrl: echo.url, model: 'm' });
    await assert.rejects(embedder.embed('text'), (error: Error) => /401/.test(error.message) && !error.message.includes(DUMMY_CREDENTIAL));
  } finally {
    await echo.close();
  }
});

test('T-46/T-63: a remote provider name resolving to loopback, private, link-local or metadata addresses is refused before connecting', async () => {
  const counter = await connectionCounter();
  try {
    for (const answer of [['127.0.0.1'], ['10.1.2.3'], ['169.254.169.254'], ['172.16.0.9'], ['192.168.1.4'], ['100.64.0.1'], ['::1'], ['fd00:ec2::254'], ['fe80::1'], ['::ffff:127.0.0.1'], ['0.0.0.0']]) {
      const resolver = stubResolver(answer);
      const destination = parseProviderUrl(`https://provider.amk-test.invalid:${counter.port}/v1`);
      await assert.rejects(
        postJson(destination, '/chat/completions', { a: 1 }, { resolver, timeoutMs: 2_000 }),
        (error: Error & { code?: string }) => error.code === 'DESTINATION_BLOCKED',
        `answer ${answer.join(',')} must be refused`,
      );
      assert.ok(resolver.calls >= 1);
    }
    assert.equal(counter.connections(), 0);
  } finally {
    await counter.close();
  }
});

test('T-64: one blocked address in a DNS answer refuses the whole destination', async () => {
  const counter = await connectionCounter();
  try {
    const resolver = stubResolver(['93.184.216.34', '127.0.0.1']);
    const destination = parseProviderUrl(`https://provider.amk-test.invalid:${counter.port}/v1`);
    await assert.rejects(
      postJson(destination, '/chat/completions', {}, { resolver, timeoutMs: 2_000 }),
      (error: Error & { code?: string }) => error.code === 'DESTINATION_BLOCKED',
    );
    assert.equal(counter.connections(), 0);
  } finally {
    await counter.close();
  }
});

test('T-46: allowPrivateNetwork admits a trusted local deployment but never link-local or metadata addresses', async () => {
  const counter = await connectionCounter();
  try {
    const destination = parseProviderUrl(`https://ollama.amk-test.invalid:${counter.port}`, { allowPrivateNetwork: true });
    for (const address of ['169.254.169.254', 'fd00:ec2::254', '100.100.100.200', 'fe80::1']) {
      await assert.rejects(
        postJson(destination, '/api/embed', {}, { resolver: stubResolver([address]), timeoutMs: 2_000 }),
        (error: Error & { code?: string }) => error.code === 'DESTINATION_BLOCKED',
        `${address} must stay refused`,
      );
    }
    assert.equal(counter.connections(), 0);
    const loopback = stubResolver(['127.0.0.1']);
    // The listener speaks plain HTTP, so the TLS handshake fails; what matters is that the connection was allowed.
    await assert.rejects(postJson(destination, '/api/embed', {}, { resolver: loopback, timeoutMs: 2_000 }),
      (error: Error & { code?: string }) => error.code !== 'DESTINATION_BLOCKED');
    assert.equal(counter.connections(), 1);
  } finally {
    await counter.close();
  }
});

test('T-65: plain http is accepted only for a loopback host; credentials in URLs are refused', () => {
  assert.equal(parseProviderUrl('http://127.0.0.1:11434').loopback, true);
  assert.equal(parseProviderUrl('http://localhost:11434/v1').loopback, true);
  assert.equal(parseProviderUrl('http://[::1]:11434').loopback, true);
  assert.equal(parseProviderUrl('https://openrouter.ai/api/v1').loopback, false);
  assert.throws(() => parseProviderUrl('http://ollama.example.com:11434'), /https/);
  assert.throws(() => parseProviderUrl('http://10.0.0.5:11434'), /https/);
  assert.throws(() => parseProviderUrl('https://user:pass@provider.example.com/v1'), /credentials/);
  assert.throws(() => parseProviderUrl('ftp://provider.example.com'), /https/);
  assert.throws(() => parseProviderUrl('https://provider.example.com/v1?token=x'), /query/);
  assert.throws(() => parseProviderUrl('https://169.254.169.254/latest'), /not allowed/);
  assert.throws(() => parseProviderUrl('https://10.0.0.5/v1'), /not allowed/);
  assert.equal(parseProviderUrl('https://10.0.0.5/v1', { allowPrivateNetwork: true }).loopback, false);
});

test('T-63: address classification', () => {
  assert.equal(classifyAddress('8.8.8.8'), 'public');
  assert.equal(classifyAddress('2606:4700:4700::1111'), 'public');
  assert.equal(classifyAddress('127.0.0.1'), 'loopback');
  assert.equal(classifyAddress('::1'), 'loopback');
  assert.equal(classifyAddress('::ffff:127.0.0.1'), 'loopback');
  assert.equal(classifyAddress('::ffff:7f00:1'), 'loopback');
  assert.equal(classifyAddress('10.0.0.1'), 'private');
  assert.equal(classifyAddress('fd12:3456::1'), 'private');
  assert.equal(classifyAddress('::ffff:10.0.0.1'), 'private');
  assert.equal(classifyAddress('169.254.169.254'), 'blocked');
  assert.equal(classifyAddress('fe80::1'), 'blocked');
  assert.equal(classifyAddress('0.0.0.0'), 'blocked');
  assert.equal(classifyAddress('::'), 'blocked');
  assert.equal(classifyAddress('224.0.0.1'), 'blocked');
  assert.equal(classifyAddress('64:ff9b::a00:1'), 'blocked');
  assert.equal(classifyAddress('not-an-address'), 'blocked');
});

test('T-66: a user configuration file that others can write is refused', { skip: process.platform === 'win32' }, () => {
  const home = mkdtempSync(join(tmpdir(), 'amk-home-'));
  try {
    const path = writeUserConfig(home, { version: 1, providers: {} }, 0o666);
    assert.throws(() => loadUserConfig(path), /writable by other users/);
    chmodSync(path, 0o600);
    assert.doesNotThrow(() => loadUserConfig(path));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('R2: the user configuration is strict and never holds a key value', () => {
  const home = mkdtempSync(join(tmpdir(), 'amk-home-'));
  try {
    const bad = [
      [{ version: 1, providers: { p: { baseUrl: 'https://x.example.com', apiKey: 'value' } } }, /apiKeyEnv/],
      [{ version: 1, providers: {}, summarization: { provider: 'missing', model: 'm' } }, /unknown provider/],
      [{ version: 2, providers: {} }, /version/],
      [{ version: 1, providers: {}, surprise: true }, /surprise/],
      [{ version: 1, providers: { p: { baseUrl: 'http://evil.example.com' } } }, /https/],
      [{ version: 1, providers: { p: { baseUrl: 'http://127.0.0.1:11434', apiKeyEnv: 'lower case' } } }, /apiKeyEnv/],
    ] as const;
    for (const [config, pattern] of bad) {
      const path = writeUserConfig(home, config);
      assert.throws(() => loadUserConfig(path), pattern);
    }
    const missing = loadUserConfig(join(home, 'nothing', 'config.json'));
    assert.equal(missing.summarization, undefined);
    assert.equal(missing.embeddings, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('M19-01: the user configuration names https providers; a private-network host needs allowPrivateNetwork, off by default', () => {
  const home = mkdtempSync(join(tmpdir(), 'amk-home-'));
  const providerOf = (entry: Record<string, unknown>) => loadUserConfig(writeUserConfig(home, {
    version: 1, providers: { p: entry }, embeddings: { provider: 'p', model: 'm' },
  })).embeddings?.provider;
  try {
    const remote = providerOf({ baseUrl: 'https://openrouter.ai/api/v1', apiKeyEnv: KEY_ENV });
    assert.equal(remote?.baseUrl, 'https://openrouter.ai/api/v1');
    assert.equal(remote?.allowPrivateNetwork, false, 'off unless the user turns it on');
    assert.throws(() => providerOf({ baseUrl: 'https://10.0.0.5' }), /allowPrivateNetwork/);
    assert.throws(() => providerOf({ baseUrl: 'https://10.0.0.5', allowPrivateNetwork: 'yes' }), /true or false/);
    assert.equal(providerOf({ baseUrl: 'https://10.0.0.5', allowPrivateNetwork: true })?.allowPrivateNetwork, true);
    assert.throws(() => providerOf({ baseUrl: 'http://10.0.0.5:11434', allowPrivateNetwork: true }), /https/);
    for (const host of ['169.254.169.254', '100.100.100.200', '[fe80::1]']) {
      assert.throws(() => providerOf({ baseUrl: `https://${host}`, allowPrivateNetwork: true }), /not allowed/, host);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('M19-01: both providers accept a configured https host and refuse a private one without allowPrivateNetwork', () => {
  for (const build of [
    (baseUrl: string, allowPrivateNetwork?: boolean) => new OpenAICompatibleCompressor({ baseUrl, model: 'm', ...(allowPrivateNetwork === undefined ? {} : { allowPrivateNetwork }) }),
    (baseUrl: string, allowPrivateNetwork?: boolean) => new OllamaEmbeddingProvider({ baseUrl, model: 'm', ...(allowPrivateNetwork === undefined ? {} : { allowPrivateNetwork }) }),
  ]) {
    assert.doesNotThrow(() => build('https://provider.example.com/v1'));
    assert.throws(() => build('https://10.0.0.5/v1'), /allowPrivateNetwork/);
    assert.doesNotThrow(() => build('https://10.0.0.5/v1', true));
    assert.throws(() => build('https://169.254.169.254/v1', true), /not allowed/);
  }
});
