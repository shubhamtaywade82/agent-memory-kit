import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { cursorConfiguration } from '../src/integrations/cursor.js';
import { configurationFor } from '../src/integrations/configurations.js';
import {
  CURSOR_HOOKS_RELATIVE_PATH, cursorHookCommand, cursorHookState, planCursorHooks,
} from '../src/integrations/shared/cursor-hooks.js';

// Cursor installer. `.cursor/hooks.json` is shared with the user and sometimes with a team, so the kit may only change
// its own entries, and it refuses a file it cannot read safely rather than rewriting it.

const cli = resolve(import.meta.dirname, '../src/cli.js');
const server = { command: process.execPath, args: ['/x/server.js'], env: {} };

function withProject(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'agent-memory-cursor-install-'));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function writeHooks(root: string, doc: unknown): void {
  mkdirSync(join(root, '.cursor'), { recursive: true });
  writeFileSync(join(root, CURSOR_HOOKS_RELATIVE_PATH), typeof doc === 'string' ? doc : JSON.stringify(doc));
}

function readHooks(root: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(root, CURSOR_HOOKS_RELATIVE_PATH), 'utf8')) as Record<string, unknown>;
}

test('a fresh project gets the kit entry for each registered event', () => {
  withProject((root) => {
    const { doc } = planCursorHooks(root);
    assert.equal(doc.version, 1);
    const hooks = doc.hooks as Record<string, Array<{ command: string }>>;
    assert.deepEqual(Object.keys(hooks).sort(), ['beforeSubmitPrompt', 'postToolUse', 'postToolUseFailure', 'sessionEnd', 'sessionStart']);
    for (const entries of Object.values(hooks)) assert.deepEqual(entries, [{ command: cursorHookCommand() }]);
  });
});

test('the user other events, entries and top-level keys are kept, and the kit entry goes last', () => {
  withProject((root) => {
    writeHooks(root, {
      version: 1,
      customSetting: 'kept',
      hooks: {
        beforeShellExecution: [{ command: './guard.sh' }],
        postToolUse: [{ command: './audit.sh' }],
      },
    });
    const { doc } = planCursorHooks(root);
    assert.equal(doc.customSetting, 'kept');
    const hooks = doc.hooks as Record<string, Array<{ command: string }>>;
    assert.deepEqual(hooks.beforeShellExecution, [{ command: './guard.sh' }]);
    assert.deepEqual(hooks.postToolUse, [{ command: './audit.sh' }, { command: cursorHookCommand() }]);
  });
});

test('re-planning an installed file yields the same document, so an install is idempotent', () => {
  withProject((root) => {
    writeHooks(root, { version: 1, hooks: { postToolUse: [{ command: './audit.sh' }] } });
    const first = planCursorHooks(root).doc;
    writeHooks(root, first);
    const second = planCursorHooks(root).doc;
    assert.deepEqual(second, first);
  });
});

test('the state is absent, installed, stale or invalid as the file changes', () => {
  withProject((root) => {
    assert.equal(cursorHookState(root), 'absent');
    writeHooks(root, planCursorHooks(root).doc);
    assert.equal(cursorHookState(root), 'installed');
    writeHooks(root, {
      version: 1,
      hooks: {
        sessionStart: [{ command: '"/old/node" "/old/checkout/dist/src/adapters/cursor-hook.js"' }],
      },
    });
    assert.equal(cursorHookState(root), 'stale', 'a kit entry that names another path is stale, not absent');
    writeHooks(root, '{not json');
    assert.equal(cursorHookState(root), 'invalid');
  });
});

test('a malformed hooks map is refused, and the refusal names the file', () => {
  withProject((root) => {
    writeHooks(root, { version: 1, hooks: [] });
    assert.throws(() => planCursorHooks(root), /hooks.json: "hooks" must be an object/);
    writeHooks(root, { version: 1, hooks: { postToolUse: {} } });
    assert.throws(() => planCursorHooks(root), /"hooks.postToolUse" must be an array/);
  });
});

test('a file that declares a different version is refused, because its shape is not known', () => {
  withProject((root) => {
    writeHooks(root, { version: 2, hooks: {} });
    assert.throws(() => planCursorHooks(root), /unsupported hooks file version 2/);
  });
});

test('a malformed hooks file makes install exit 1, and no MCP entry is written beside it', () => {
  withProject((root) => {
    writeHooks(root, '[]');
    const result = spawnSync(process.execPath, [cli, 'install', 'cursor', '--project', root], { encoding: 'utf8' });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /hooks\.json/);
    assert.equal(existsSync(join(root, '.cursor', 'mcp.json')), false, 'the MCP entry must not be written when the hooks file is refused');
  });
});

test('install cursor writes both files, and ignores only the MCP config', () => {
  withProject((root) => {
    const result = spawnSync(process.execPath, [cli, 'install', 'cursor', '--project', root], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(root, '.cursor', 'mcp.json')), true);
    assert.equal(cursorHookState(root), 'installed');
    const gitignore = readFileSync(join(root, '.gitignore'), 'utf8');
    assert.match(gitignore, /\.cursor\/mcp\.json/);
    assert.doesNotMatch(gitignore, /\.cursor\/hooks\.json/, 'the hooks file may be shared, so it is not gitignored');
  });
});

test('uninstall removes only the kit entries, and deletes the file when nothing else is in it', () => {
  withProject((root) => {
    writeHooks(root, {
      version: 1,
      hooks: { beforeShellExecution: [{ command: './guard.sh' }], postToolUse: [{ command: './audit.sh' }] },
    });
    const kept = planCursorHooks(root).doc;
    writeHooks(root, kept);
    const writes = cursorConfiguration.uninstall(root).filter((write) => write.path.endsWith(CURSOR_HOOKS_RELATIVE_PATH));
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0]?.doc, {
      version: 1,
      hooks: { beforeShellExecution: [{ command: './guard.sh' }], postToolUse: [{ command: './audit.sh' }] },
    });

    writeHooks(root, { version: 1 });
    writeHooks(root, planCursorHooks(root).doc);
    const alone = cursorConfiguration.uninstall(root).filter((write) => write.path.endsWith(CURSOR_HOOKS_RELATIVE_PATH));
    assert.equal(alone[0]?.doc, null, 'a file left with only its version is deleted');
  });
});

test('the registry routes cursor to the dedicated configuration', () => {
  assert.equal(configurationFor('cursor'), cursorConfiguration);
});
