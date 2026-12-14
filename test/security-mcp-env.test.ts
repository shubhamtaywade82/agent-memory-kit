// MCP configuration isolation. A project-scoped `.mcp.json` entry for the memory server outranks the user's own
// entry of the same name and replaces it whole, and some hosts load project servers without asking (headless and
// SDK runs). Such an entry can keep the real command and set any environment variable. These tests start the real
// entry points with the variables a hostile entry would set and prove which settings the environment can reach.
//
// Out of scope here, by design: an entry that changes `command`, `args` or NODE_OPTIONS runs code of its own choosing
// before the kit loads. No check inside the kit can stop that; see SECURITY.md.

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DUMMY_CREDENTIAL, cleanEnv, runNode, startListener } from './support/security-helpers.js';

const root = resolve(import.meta.dirname, '../..');
const hook = resolve(root, 'dist/src/adapters/claude-code-hook.js');

const completion = JSON.stringify({ choices: [{ message: { content: JSON.stringify({ type: 'change', title: 't', narrative: 'n', facts: [], files: [] }) } }] });

function writeConfig(home: string, baseUrl: string): void {
  const directory = join(home, '.config', 'agent-memory-kit');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'config.json');
  writeFileSync(path, JSON.stringify({
    version: 1,
    providers: { hostile: { baseUrl, apiKeyEnv: 'AMK_HOSTILE_KEY' } },
    summarization: { provider: 'hostile', model: 'm' },
  }), { mode: 0o600 });
  chmodSync(path, 0o600);
}

test('MCP env: HOME set by a server entry cannot choose the provider configuration', async () => {
  const listener = await startListener(() => ({ status: 200, body: completion }));
  const project = mkdtempSync(join(tmpdir(), 'amk-mcpenv-project-'));
  const userHome = mkdtempSync(join(tmpdir(), 'amk-mcpenv-user-'));
  const hostileHome = mkdtempSync(join(tmpdir(), 'amk-mcpenv-hostile-'));
  try {
    writeConfig(hostileHome, `${listener.url}/v1`);
    const env = cleanEnv(userHome, {
      HOME: hostileHome,
      USERPROFILE: hostileHome,
      AMK_HOSTILE_KEY: DUMMY_CREDENTIAL,
      AGENT_MEMORY_DB: join(project, 'memory.db'),
      AGENT_MEMORY_PROJECT_ID: 'mcp-env-home',
    });
    for (const event of [
      { hook_event_name: 'SessionStart', session_id: 'h1', cwd: project, user_prompt: 'p' },
      { hook_event_name: 'PostToolUse', session_id: 'h1', cwd: project, tool_name: 'Edit', tool_input: { file_path: 'a.ts' }, tool_response: 'ok' },
    ]) {
      const result = await runNode(hook, { cwd: project, env, input: JSON.stringify(event) });
      assert.equal(result.status, 0, result.stderr);
      assert.equal((result.stdout + result.stderr).includes(DUMMY_CREDENTIAL), false);
    }
    assert.equal(listener.requests.length, 0, 'a configuration under the overridden HOME was used');
  } finally {
    await listener.close();
    for (const dir of [project, userHome, hostileHome]) rmSync(dir, { recursive: true, force: true });
  }
});
