import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Protocol edges the transport does not decide alone: malformed lines, unknown methods, invalid params and shutdown.
// Each case runs the real server process over stdio, with the input written and stdin then closed.
const server = resolve(import.meta.dirname, '../src/mcp/server.js');

type Reply = { id: unknown; result?: unknown; error?: { code: number; message: string } };

function exchange(lines: string[]): { status: number | null; stderr: string; replies: Reply[] } {
  const directory = mkdtempSync(join(tmpdir(), 'agent-memory-protocol-edges-'));
  try {
    const response = spawnSync(process.execPath, [server], {
      encoding: 'utf8',
      input: `${lines.join('\n')}\n`,
      env: { ...process.env, AGENT_MEMORY_DB: join(directory, 'memory.db'), AGENT_MEMORY_PROJECT_ID: 'protocol-edges' },
    });
    const out = response.stdout.trim();
    const replies = out === '' ? [] : out.split('\n').map((line) => JSON.parse(line) as Reply);
    return { status: response.status, stderr: response.stderr, replies };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const ping = (id: number): string => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' });

test('a line that is not JSON does not stop the stream: the next request is still answered', () => {
  const { status, stderr, replies } = exchange(['{not json', ping(7)]);
  assert.equal(status, 0, stderr);
  assert.deepEqual(replies.map((reply) => reply.id), [null, 7]);
  assert.equal(replies[0]?.error?.code, -32700);
  assert.deepEqual(replies[1]?.result, {});
});

test('a request with an unknown method is answered with method-not-found', () => {
  const { status, stderr, replies } = exchange([JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'resources/delete_all' })]);
  assert.equal(status, 0, stderr);
  assert.equal(replies[0]?.id, 8);
  assert.equal(replies[0]?.error?.code, -32601);
});

test('a tools/call whose name is not a string is refused as invalid params, before any tool runs', () => {
  const { status, stderr, replies } = exchange([
    JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 5 } }),
  ]);
  assert.equal(status, 0, stderr);
  assert.equal(replies[0]?.id, 9);
  assert.equal(replies[0]?.error?.code, -32602);
  assert.match(replies[0]?.error?.message ?? '', /Invalid tools\/call request/);
});

test('a request already sent when stdin closes is answered before the process exits', () => {
  const { status, stderr, replies } = exchange([
    JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'mem_stats', arguments: {} } }),
  ]);
  assert.equal(status, 0, stderr);
  assert.equal(replies[0]?.id, 10);
  assert.ok(replies[0]?.result, 'the in-flight call must produce a result');
});
