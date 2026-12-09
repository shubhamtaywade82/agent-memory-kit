import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configurationFor } from '../src/integrations/configurations.js';
import { antigravityHookScriptPath } from '../src/integrations/shared/antigravity-hooks.js';
import { serverSpec } from '../src/integrations/shared/server-spec.js';
import { installHost } from '../src/integrations/shared/install.js';
import { doctor, hostStatus, uninstallHost } from '../src/integrations/manager.js';

// HOST-006: Antigravity's MCP entry is `.agents/mcp_config.json`. Its hooks live in `.agents/hooks.json` under one key
// the kit owns. Both files hold absolute paths, so both are gitignored.

type Doc = Record<string, unknown>;

function project(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'amk-antigravity-install-'));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function readJson(path: string): Doc {
  return JSON.parse(readFileSync(path, 'utf8')) as Doc;
}

function expectedCommand(): string {
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(antigravityHookScriptPath())}`;
}

test('install antigravity writes the MCP entry and one command hook per registered event, and gitignores both files', () => {
  const p = project();
  try {
    installHost('antigravity', p.root);
    const kit = readJson(join(p.root, '.agents', 'hooks.json'))['agent-memory'] as Doc;
    const handler = { type: 'command', command: expectedCommand() };
    assert.deepEqual(kit, {
      SessionStart: [handler],
      PostToolUse: [{ matcher: '*', hooks: [handler] }],
      Stop: [handler],
    });
    assert.ok(existsSync(join(p.root, '.agents', 'mcp_config.json')));
    const gitignore = readFileSync(join(p.root, '.gitignore'), 'utf8');
    assert.match(gitignore, /^\.agents\/mcp_config\.json$/m);
    assert.match(gitignore, /^\.agents\/hooks\.json$/m);
  } finally {
    p.cleanup();
  }
});

test('a user hook under another key survives a re-install and an uninstall, and a re-install changes nothing', () => {
  const p = project();
  try {
    const hooksPath = join(p.root, '.agents', 'hooks.json');
    installHost('antigravity', p.root);
    const user = { 'my-linter': { PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: './lint.sh' }] }] } };
    // Written in the installer's own format, so a re-install has nothing to normalise.
    writeFileSync(hooksPath, `${JSON.stringify({ ...user, ...readJson(hooksPath) }, null, 2)}\n`);
    const before = readFileSync(hooksPath, 'utf8');

    installHost('antigravity', p.root);
    assert.equal(readFileSync(hooksPath, 'utf8'), before, 'a re-install with the user key present changes nothing');

    uninstallHost('antigravity', p.root);
    assert.deepEqual(readJson(hooksPath), user);
  } finally {
    p.cleanup();
  }
});

test('status reads installed, then stale after the checkout moves, then invalid for an unreadable hooks file', () => {
  const p = project();
  try {
    installHost('antigravity', p.root);
    assert.equal(hostStatus('antigravity', p.root).state, 'installed');
    assert.equal(hostStatus('antigravity', p.root).hooks, 'installed');

    const hooksPath = join(p.root, '.agents', 'hooks.json');
    const doc = readJson(hooksPath);
    doc['agent-memory'] = { SessionStart: [{ type: 'command', command: '"/old/node" "/old/dist/src/adapters/antigravity-hook.js"' }] };
    writeFileSync(hooksPath, JSON.stringify(doc, null, 2));
    const stale = hostStatus('antigravity', p.root);
    assert.equal(stale.hooks, 'stale');
    assert.equal(stale.state, 'stale');
    assert.equal(stale.config, 'installed');

    writeFileSync(hooksPath, '{');
    const invalid = hostStatus('antigravity', p.root);
    assert.equal(invalid.hooks, 'invalid');
    assert.equal(invalid.state, 'invalid');
  } finally {
    p.cleanup();
  }
});

test('a hooks file that is missing while the MCP entry is installed reads as partial', () => {
  const p = project();
  try {
    installHost('antigravity', p.root);
    rmSync(join(p.root, '.agents', 'hooks.json'));
    const status = hostStatus('antigravity', p.root);
    assert.equal(status.state, 'partial');
    assert.equal(status.hooks, 'absent');
    assert.equal(status.config, 'installed');
  } finally {
    p.cleanup();
  }
});

test('a malformed hooks file refuses the install, and the MCP config is not written', () => {
  const p = project();
  try {
    mkdirSync(join(p.root, '.agents'), { recursive: true });
    writeFileSync(join(p.root, '.agents', 'hooks.json'), '{');
    assert.throws(() => installHost('antigravity', p.root), /not valid JSON/);
    assert.equal(existsSync(join(p.root, '.agents', 'mcp_config.json')), false);
    assert.equal(readFileSync(join(p.root, '.agents', 'hooks.json'), 'utf8'), '{');
  } finally {
    p.cleanup();
  }
});

test('uninstall removes the kit key, deletes files it leaves empty, and never touches the state directory', () => {
  const p = project();
  try {
    installHost('antigravity', p.root);
    uninstallHost('antigravity', p.root);
    assert.equal(existsSync(join(p.root, '.agents', 'hooks.json')), false);
    assert.equal(existsSync(join(p.root, '.agents', 'mcp_config.json')), false);
    assert.equal(existsSync(join(p.root, '.agent-memory')), true);
    assert.equal(hostStatus('antigravity', p.root).state, 'missing');
  } finally {
    p.cleanup();
  }
});

test('doctor warns when the Antigravity hooks point at another checkout', () => {
  const p = project();
  try {
    installHost('antigravity', p.root);
    const hooksPath = join(p.root, '.agents', 'hooks.json');
    const doc = readJson(hooksPath);
    doc['agent-memory'] = { Stop: [{ type: 'command', command: '"/old/node" "/old/antigravity-hook.js"' }] };
    writeFileSync(hooksPath, JSON.stringify(doc, null, 2));
    const check = doctor(p.root).find((entry) => entry.name === 'antigravity hooks');
    assert.equal(check?.status, 'warn');
  } finally {
    p.cleanup();
  }
});

test('the antigravity configuration declares both files, and a plan after install equals the files on disk', () => {
  const p = project();
  try {
    const adapter = configurationFor('antigravity');
    assert.deepEqual(adapter.relativeConfigPaths, ['.agents/mcp_config.json', '.agents/hooks.json']);
    assert.deepEqual(adapter.gitignoreEntries, ['.agents/mcp_config.json', '.agents/hooks.json']);
    installHost('antigravity', p.root);
    for (const write of adapter.plan(p.root, serverSpec(p.root))) {
      assert.deepEqual(write.doc, readJson(write.path), write.path);
    }
  } finally {
    p.cleanup();
  }
});
