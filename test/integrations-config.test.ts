import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOSTS } from '../src/integrations/registry.js';
import { planClaudeCodeHooks } from '../src/integrations/shared/claude-hooks.js';
import { serverSpec } from '../src/integrations/shared/server-spec.js';
import {
  GITIGNORE_BLOCK_END,
  GITIGNORE_BLOCK_START,
  mergeMcpServers,
  mergeOpencode,
  planGitignoreEntries,
  readConfigObject,
  writeConfigIfChanged,
  writeTextIfChanged,
} from '../src/integrations/shared/json-config.js';

const entry = { command: 'node', args: ['server.js'], env: { AGENT_MEMORY_PROJECT_ID: '/p' } };

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'agent-memory-config-'));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('readConfigObject treats a missing or blank file as empty and refuses non-object JSON', () => {
  withTempDir((dir) => {
    assert.deepEqual(readConfigObject(join(dir, 'missing.json')), {});
    writeFileSync(join(dir, 'blank.json'), ' \n');
    assert.deepEqual(readConfigObject(join(dir, 'blank.json')), {});
    writeFileSync(join(dir, 'array.json'), '[1]');
    assert.throws(() => readConfigObject(join(dir, 'array.json')), /array\.json must contain a JSON object/);
  });
});

test('mergeMcpServers keeps sibling servers and replaces only its own entry', () => {
  const doc = { theme: 'dark', mcpServers: { github: { command: 'gh-mcp' }, 'agent-memory': { command: 'stale' } } };
  assert.deepEqual(
    mergeMcpServers(doc, 'agent-memory', entry, 'cfg.json'),
    { theme: 'dark', mcpServers: { github: { command: 'gh-mcp' }, 'agent-memory': entry } },
  );
});

test('mergeMcpServers refuses a non-object mcpServers value and names the file', () => {
  assert.throws(
    () => mergeMcpServers({ mcpServers: [] }, 'agent-memory', entry, 'cfg.json'),
    /cfg\.json: "mcpServers" must be a JSON object/,
  );
});

test('mergeOpencode sets the schema, keeps other keys and siblings, and refuses a non-object mcp', () => {
  const merged = mergeOpencode({ model: 'x', mcp: { servers: { other: { type: 'local' } } } }, 'agent-memory', entry, 'opencode.json');
  assert.equal(merged.$schema, 'https://opencode.ai/config.json');
  assert.equal(merged.model, 'x');
  assert.deepEqual(merged.mcp, { servers: { other: { type: 'local' }, 'agent-memory': entry } });
  assert.throws(() => mergeOpencode({ mcp: 'nope' }, 'agent-memory', entry, 'opencode.json'), /"mcp" must be a JSON object/);
});

test('the OpenCode entry follows the current schema: type local, command array, environment, no enabled key', () => {
  const shaped = HOSTS.opencode.entry(entry);
  assert.deepEqual(shaped, { type: 'local', command: ['node', 'server.js'], environment: entry.env });
  assert.equal('enabled' in shaped, false);
});

test('OpenCode preflight refuses when opencode.jsonc already exists', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'opencode.jsonc'), '{}');
    assert.throws(() => HOSTS.opencode.preflight?.(dir), /opencode\.jsonc exists/);
  });
});

test('writeConfigIfChanged reports created, unchanged and updated, and leaves no temp file', () => {
  withTempDir((dir) => {
    const path = join(dir, 'nested', 'mcp.json');
    assert.equal(writeConfigIfChanged(path, { a: 1 }), 'created');
    assert.equal(writeConfigIfChanged(path, { a: 1 }), 'unchanged');
    assert.equal(writeConfigIfChanged(path, { a: 2 }), 'updated');
    assert.equal(existsSync(`${path}.${process.pid}.tmp`), false);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { a: 2 });
  });
});

test('planGitignoreEntries keeps user lines, accumulates block entries and is idempotent on re-run', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
    const first = planGitignoreEntries(dir, ['.mcp.json']);
    writeTextIfChanged(first.path, first.content);
    const second = planGitignoreEntries(dir, ['.cursor/mcp.json']);
    writeTextIfChanged(second.path, second.content);
    const again = planGitignoreEntries(dir, ['.mcp.json']);
    assert.equal(again.content, second.content);
    const content = readFileSync(join(dir, '.gitignore'), 'utf8');
    assert.match(content, /^node_modules\/$/m);
    assert.deepEqual(content.split('\n').filter((line) => line === '.mcp.json'), ['.mcp.json']);
    assert.ok(content.includes(GITIGNORE_BLOCK_START) && content.includes(GITIGNORE_BLOCK_END));
  });
});

test('planGitignoreEntries preserves CRLF line endings and refuses an unterminated block', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, '.gitignore'), 'dist\r\n');
    const plan = planGitignoreEntries(dir, ['.mcp.json']);
    assert.ok(plan.content.startsWith('dist\r\n'));
    assert.equal(/[^\r]\n/.test(plan.content), false, 'no bare LF may appear in a CRLF file');
    writeFileSync(join(dir, '.gitignore'), `${GITIGNORE_BLOCK_START}\n.mcp.json\n`);
    assert.throws(() => planGitignoreEntries(dir, ['.mcp.json']), /unterminated agent-memory block/);
  });
});

test('planClaudeCodeHooks refuses a non-object hooks value before anything is written', () => {
  withTempDir((dir) => {
    writeTextIfChanged(join(dir, '.claude', 'settings.local.json'), JSON.stringify({ hooks: [] }));
    assert.throws(() => planClaudeCodeHooks(dir), /"hooks" must be a JSON object/);
  });
});

test('serverSpec pins the project, the absolute database path and the current Node binary', () => {
  withTempDir((dir) => {
    const spec = serverSpec(dir);
    assert.equal(spec.command, process.execPath);
    assert.equal(spec.env.AGENT_MEMORY_PROJECT_ID, dir);
    assert.equal(spec.env.AGENT_MEMORY_DB, join(dir, '.agent-memory', 'memory.db'));
    assert.match(spec.args[0] ?? '', /mcp[\\/]server\.js$/);
    assert.ok(existsSync(spec.args[0] ?? ''), 'the MCP entry point must exist in the build output');
  });
});
