import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { initTestProject } from './support/project-fixture.js';
import { cleanEnv, nodeArgs } from './support/security-helpers.js';

// The reference client comes from the same SDK the server runs on. Connecting succeeds only if the SDK accepts the protocol version the server negotiated.
const server = resolve(import.meta.dirname, '../src/mcp/server.js');

type ToolResult = { isError?: boolean; content: Array<{ type: string; text?: string }> };

async function withClient(run: (client: Client) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'agent-memory-conformance-'));
  const home = join(directory, 'home');
  const project = initTestProject(join(directory, 'repo'), home);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: nodeArgs(server),
    cwd: project.root,
    env: cleanEnv(home) as Record<string, string>,
  });
  const client = new Client({ name: 'conformance-reference-client', version: '1.0.0' });
  try {
    await client.connect(transport);
    await run(client);
  } finally {
    await client.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test('the reference client connects, accepts the negotiated protocol version and identifies the server', async () => {
  await withClient(async (client) => {
    assert.equal(client.getServerVersion()?.name, 'agent-memory-kit');
  });
});

test('the reference client parses every tool definition with an object input schema', async () => {
  await withClient(async (client) => {
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      ['mem_get', 'mem_index', 'mem_record', 'mem_search', 'mem_session_end', 'mem_session_start', 'mem_stats'],
    );
    for (const tool of tools) assert.equal(tool.inputSchema.type, 'object', `${tool.name} must declare an object input schema`);
  });
});

test('a tool call that the server rejects returns a tool error result, not a JSON-RPC error', async () => {
  await withClient(async (client) => {
    const result = await client.callTool({ name: 'mem_search', arguments: { query: '   ' } }) as ToolResult;
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? '', /query is required/);
  });
});

test('an unknown tool is reported as a tool error', async () => {
  await withClient(async (client) => {
    const result = await client.callTool({ name: 'mem_delete_everything', arguments: {} }) as ToolResult;
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? '', /Unknown tool/);
  });
});

test('a foreign projectId is refused at the protocol boundary', async () => {
  await withClient(async (client) => {
    const result = await client.callTool({ name: 'mem_stats', arguments: { projectId: 'someone-else' } }) as ToolResult;
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? '', /does not match this server's project scope/);
  });
});

test('a successful read returns text content the reference client can decode', async () => {
  await withClient(async (client) => {
    const result = await client.callTool({ name: 'mem_stats', arguments: {} }) as ToolResult;
    assert.notEqual(result.isError, true);
    assert.equal(result.content[0]?.type, 'text');
    assert.doesNotThrow(() => JSON.parse(result.content[0]?.text ?? ''));
  });
});

test('ping is answered', async () => {
  await withClient(async (client) => {
    await assert.doesNotReject(client.ping());
  });
});
