#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { createMemoryFromEnv } from '../factory.js';
import { safeStringify } from '../core/redaction.js';

const memory = createMemoryFromEnv();
const defaultProjectId = process.env.AGENT_MEMORY_PROJECT_ID ?? process.cwd();
const serverInfo = { name: 'agent-memory-kit', version: '0.1.0' };
// Revisions this server implements. The tool semantics are identical across them.
const supportedProtocolVersions: readonly string[] = ['2025-06-18', '2025-03-26'];
const latestProtocolVersion: string = supportedProtocolVersions[0] ?? '2025-06-18';

function resultText(value: unknown) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function toolDefinitions() {
  return [
    {
      name: 'mem_index',
      description: 'Return a compact index of recent project memories and the latest session summary. This is the cheap first retrieval layer.',
      inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, additionalProperties: false },
    },
    {
      name: 'mem_search',
      description: 'Search stored engineering observations by keyword and optional semantic similarity. Returns IDs and compact titles; call mem_get for full details.',
      inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, query: { type: 'string', minLength: 1 }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, required: ['query'], additionalProperties: false },
    },
    {
      name: 'mem_get',
      description: 'Fetch full observation details for selected memory IDs. Use after mem_search.',
      inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 50 } }, required: ['ids'], additionalProperties: false },
    },
    {
      name: 'mem_stats',
      description: 'Show memory counts and approximate token savings for a project.',
      inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, additionalProperties: false },
    },
  ];
}

/**
 * The project scope is set by the server's runtime configuration, not by the caller. A caller may repeat
 * that scope, but it cannot select another project. Anything else is rejected, including non-string values.
 */
function resolveProjectId(args: Record<string, unknown>): string {
  if (args.projectId === undefined || args.projectId === '') return defaultProjectId;
  if (args.projectId === defaultProjectId) return defaultProjectId;
  throw new Error(`projectId does not match this server's project scope`);
}

async function callTool(name: string, args: Record<string, unknown>) {
  const projectId = resolveProjectId(args);
  switch (name) {
    case 'mem_index':
      return resultText(memory.getIndex(projectId, typeof args.limit === 'number' ? args.limit : 50));
    case 'mem_search': {
      if (typeof args.query !== 'string' || !args.query.trim()) throw new Error('query is required');
      return resultText(await memory.search({ projectId, query: args.query, limit: typeof args.limit === 'number' ? args.limit : 5 }));
    }
    case 'mem_get': {
      if (!Array.isArray(args.ids) || !args.ids.every((id) => Number.isInteger(id))) throw new Error('ids must be an array of integers');
      return resultText(memory.getObservations(args.ids as number[], projectId));
    }
    case 'mem_stats':
      return resultText(memory.tokenTotals(projectId));
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function write(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handle(message: Record<string, unknown>): Promise<void> {
  const id = message.id;
  const method = message.method;
  if (typeof method !== 'string') return;
  if (method === 'notifications/initialized' || method.startsWith('notifications/')) return;
  if (method === 'initialize') {
    // Echo the client's version when this server supports it. Otherwise answer with the latest version it speaks.
    const requested = (message.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
    const protocolVersion = typeof requested === 'string' && supportedProtocolVersions.includes(requested) ? requested : latestProtocolVersion;
    write({ jsonrpc: '2.0', id, result: {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo,
      instructions: 'Use mem_index first, mem_search for candidate IDs, and mem_get only for the details needed. Memory is project-scoped.',
    } });
    return;
  }
  if (method === 'ping') {
    write({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    write({ jsonrpc: '2.0', id, result: { tools: toolDefinitions() } });
    return;
  }
  if (method === 'tools/call') {
    const params = (message.params && typeof message.params === 'object' ? message.params : {}) as Record<string, unknown>;
    const name = params.name;
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments as Record<string, unknown> : {};
    try {
      if (typeof name !== 'string') throw new Error('Tool name is required');
      const result = await callTool(name, args);
      write({ jsonrpc: '2.0', id, result });
    } catch (error) {
      write({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : 'Tool call failed' }], isError: true } });
    }
    return;
  }
  if (id !== undefined) write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', (line) => {
  if (!line.trim()) return;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
    return;
  }
  const message = value as Record<string, unknown>;
  void handle(message).catch((error: unknown) => {
    // Keep stdout reserved for JSON-RPC. Diagnostics go to stderr. The client gets a generic message only.
    process.stderr.write(`${safeStringify(error instanceof Error ? error.message : error)}\n`);
    if (message.id !== undefined) write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Internal error' } });
  });
});
input.on('close', () => memory.store.close());
