import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MemoryService } from '../src/core/memory-service.js';
import { hookProjectId, resolveProjectRoot } from '../src/core/project-identity.js';
import { MemoryStore } from '../src/storage/sqlite-store.js';

// Every hook must resolve the project the way the CLI and the MCP server do (AMK-007): an explicit
// AGENT_MEMORY_PROJECT_ID first, otherwise the checkout root of the directory the host reported.
// The installed Claude Code and Antigravity hooks carry no AGENT_MEMORY_PROJECT_ID, so for them the
// reported directory decides the project. Before this check, a hook run from a subdirectory wrote to
// a different project from the MCP server.
const hooks = {
  claude: resolve(import.meta.dirname, '../src/adapters/claude-code-hook.js'),
  antigravity: resolve(import.meta.dirname, '../src/adapters/antigravity-hook.js'),
  opencode: resolve(import.meta.dirname, '../src/adapters/opencode-hook.js'),
  cursor: resolve(import.meta.dirname, '../src/adapters/cursor-hook.js'),
};

function checkoutWithSubdirectory() {
  const base = mkdtempSync(join(tmpdir(), 'amk-hook-project-'));
  const root = join(base, 'repo');
  const nested = join(root, 'packages', 'api');
  mkdirSync(join(root, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  return { base, root, nested, database: join(base, 'memory.db') };
}

function envWithoutProject(database: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, AGENT_MEMORY_DB: database, ...extra };
  if (extra.AGENT_MEMORY_PROJECT_ID === undefined) delete env.AGENT_MEMORY_PROJECT_ID;
  return env;
}

function runHook(script: string, cwd: string, env: NodeJS.ProcessEnv, payload: unknown) {
  return spawnSync(process.execPath, [script], { cwd, env, encoding: 'utf8', input: JSON.stringify(payload) });
}

function projectOf(database: string, sessionId: string): string | null {
  const store = new MemoryStore(database);
  try {
    return new MemoryService(store).projectOfSession(sessionId);
  } finally {
    store.close();
  }
}

test('hookProjectId prefers an explicit project over the reported directory', () => {
  const { base, nested } = checkoutWithSubdirectory();
  try {
    assert.equal(hookProjectId(nested, { AGENT_MEMORY_PROJECT_ID: '/explicit/project' }), '/explicit/project');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('hookProjectId resolves the checkout root of the reported directory', () => {
  const { base, root, nested } = checkoutWithSubdirectory();
  try {
    assert.equal(hookProjectId(nested, {}), root);
    assert.equal(hookProjectId(root, {}), root);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('hookProjectId falls back to the process directory when the host reports none or an empty one', () => {
  const expected = resolveProjectRoot(process.cwd());
  assert.equal(hookProjectId(undefined, {}), expected);
  assert.equal(hookProjectId('', {}), expected);
});

test('the Claude Code hook run from a subdirectory records the checkout root as the project', () => {
  const { base, root, nested, database } = checkoutWithSubdirectory();
  try {
    const result = runHook(hooks.claude, nested, envWithoutProject(database), {
      hook_event_name: 'SessionStart', session_id: 'claude-1', cwd: nested, source: 'startup', prompt: 'Fix the login bug',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(projectOf(database, 'claude-1'), root);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('the Claude Code hook keeps an explicit project over the checkout root', () => {
  const { base, nested, database } = checkoutWithSubdirectory();
  try {
    const result = runHook(hooks.claude, nested, envWithoutProject(database, { AGENT_MEMORY_PROJECT_ID: base }), {
      hook_event_name: 'SessionStart', session_id: 'claude-2', cwd: nested, source: 'startup', prompt: 'Fix the login bug',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(projectOf(database, 'claude-2'), base);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('the Antigravity hook run from a subdirectory records the checkout root as the project', () => {
  const { base, root, nested, database } = checkoutWithSubdirectory();
  try {
    const result = runHook(hooks.antigravity, nested, envWithoutProject(database), {
      conversationId: 'conv-1', cwd: nested, lastUserInput: 'Fix the login bug', hookEventName: 'SessionStart',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(projectOf(database, 'conv-1'), root);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('the OpenCode hook run from a subdirectory records the checkout root as the project', () => {
  const { base, root, nested, database } = checkoutWithSubdirectory();
  try {
    const result = runHook(hooks.opencode, nested, envWithoutProject(database), {
      kind: 'chat.message', directory: nested, sessionID: 'ses-1',
      parts: [{ type: 'text', text: 'Fix the login bug', synthetic: false, ignored: false }],
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(projectOf(database, 'ses-1'), root);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('the Cursor hook run from a subdirectory records the checkout root (regression)', () => {
  const { base, root, nested, database } = checkoutWithSubdirectory();
  try {
    const result = runHook(hooks.cursor, nested, envWithoutProject(database), {
      hook_event_name: 'beforeSubmitPrompt', conversation_id: 'cur-1', workspace_roots: [nested], prompt: 'Fix the login bug',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(projectOf(database, 'cur-1'), root);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
