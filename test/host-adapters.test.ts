import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configurationFor } from '../src/integrations/configurations.js';
import { registryConfiguration } from '../src/integrations/host-configuration.js';
import { HOSTS, HOST_IDS } from '../src/integrations/registry.js';
import { GITIGNORE_BLOCK_END, GITIGNORE_BLOCK_START } from '../src/integrations/shared/json-config.js';
import { serverSpec } from '../src/integrations/shared/server-spec.js';
import { installHost } from '../src/integrations/shared/install.js';
import { doctor, hostStatus, uninstallHost } from '../src/integrations/manager.js';

// HOST-003: every host is reached through one configuration contract. Claude Code owns two files (MCP entry and hooks).

function project(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'amk-adapter-'));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/**
 * Rewrites every hook command in a settings file. The commands are edited after parsing, because the raw file holds
 * escaped Windows paths, and a text search for a forward-slash path never matches there.
 */
function rewriteHookCommands(file: string, rewrite: (command: string) => string): void {
  const doc = JSON.parse(readFileSync(file, 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
  for (const entries of Object.values(doc.hooks)) {
    for (const entry of entries) for (const hook of entry.hooks) hook.command = rewrite(hook.command);
  }
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
}

/** Every regular file under the root, keyed by its path relative to the root. */
function snapshot(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const full = join(directory, name);
      if (statSync(full).isDirectory()) walk(full);
      else files[full.slice(root.length)] = readFileSync(full, 'utf8');
    }
  };
  walk(root);
  return files;
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

test('every host declares its config files, and every gitignore entry is one of them', () => {
  for (const id of HOST_IDS) {
    const adapter = configurationFor(id);
    assert.ok(adapter.relativeConfigPaths.length > 0, `${id} declares no config files`);
    assert.ok(adapter.gitignoreEntries.length > 0, `${id} lists no gitignore entry`);
    for (const entry of adapter.gitignoreEntries) {
      assert.ok(adapter.relativeConfigPaths.includes(entry), `${id}: gitignore entry ${entry} is not a declared config file`);
    }
  }
});

test('claude-code gitignores both of its files, because both hold absolute paths for this machine', () => {
  const adapter = configurationFor('claude-code');
  assert.deepEqual(adapter.relativeConfigPaths, ['.mcp.json', '.claude/settings.local.json']);
  assert.deepEqual(adapter.gitignoreEntries, ['.mcp.json', '.claude/settings.local.json']);
});

test('plan returns the writes, hooks first, and touches nothing in the project', () => {
  const p = project();
  try {
    const writes = configurationFor('claude-code').plan(p.root, serverSpec(p.root));
    assert.deepEqual(writes.map((write) => write.path), [
      join(p.root, '.claude', 'settings.local.json'),
      join(p.root, '.mcp.json'),
    ]);
    assert.deepEqual(readdirSync(p.root), []);
  } finally {
    p.cleanup();
  }
});

test('a plan after install equals the files on disk, so a dry run shows the real result', () => {
  const p = project();
  try {
    installHost('claude-code', p.root);
    for (const write of configurationFor('claude-code').plan(p.root, serverSpec(p.root))) {
      assert.deepEqual(write.doc, readJson(write.path), write.path);
    }
  } finally {
    p.cleanup();
  }
});

test('a malformed config makes planning throw, and the file is left exactly as it was', () => {
  const p = project();
  try {
    writeFileSync(join(p.root, '.mcp.json'), '{');
    assert.throws(() => configurationFor('claude-code').plan(p.root, serverSpec(p.root)), /not valid JSON/);
    assert.equal(readFileSync(join(p.root, '.mcp.json'), 'utf8'), '{');
    assert.equal(existsSync(join(p.root, '.claude')), false);
  } finally {
    p.cleanup();
  }
});

test('inspect reports missing, then installed, then partial when the hooks are gone', () => {
  const p = project();
  try {
    const adapter = configurationFor('claude-code');
    assert.deepEqual(adapter.inspect(p.root), { hostId: 'claude-code', root: p.root, state: 'missing', configPaths: [] });

    installHost('claude-code', p.root);
    const installed = adapter.inspect(p.root);
    assert.equal(installed.state, 'installed');
    assert.deepEqual(installed.configPaths, [join(p.root, '.mcp.json'), join(p.root, '.claude', 'settings.local.json')]);

    rmSync(join(p.root, '.claude'), { recursive: true });
    const partial = adapter.inspect(p.root);
    assert.equal(partial.state, 'partial');
    assert.deepEqual(partial.configPaths, [join(p.root, '.mcp.json')]);
  } finally {
    p.cleanup();
  }
});

test('a stale hook makes the host stale even when its MCP entry is current', () => {
  const p = project();
  try {
    installHost('claude-code', p.root);
    const file = join(p.root, '.claude', 'settings.local.json');
    rewriteHookCommands(file, (command) => command.replace('adapters', 'old-checkout/adapters'));
    const status = hostStatus('claude-code', p.root);
    assert.equal(status.state, 'stale');
    assert.equal(status.config, 'installed');
    assert.equal(status.hooks, 'stale');
  } finally {
    p.cleanup();
  }
});

test('an MCP entry that points at another checkout makes the host stale', () => {
  const p = project();
  try {
    installHost('claude-code', p.root);
    const file = join(p.root, '.mcp.json');
    const doc = readJson(file) as { mcpServers: Record<string, { args: string[] }> };
    const entry = doc.mcpServers['agent-memory'];
    assert.ok(entry);
    entry.args = ['/elsewhere/server.js'];
    writeFileSync(file, JSON.stringify(doc, null, 2));
    const status = hostStatus('claude-code', p.root);
    assert.equal(status.config, 'stale');
    assert.equal(status.hooks, 'installed');
    assert.equal(status.state, 'stale');
  } finally {
    p.cleanup();
  }
});

test('an unreadable hooks file makes the whole host invalid, and status still reads the MCP entry', () => {
  const p = project();
  try {
    installHost('claude-code', p.root);
    writeFileSync(join(p.root, '.claude', 'settings.local.json'), '{');
    const status = hostStatus('claude-code', p.root);
    assert.equal(status.hooks, 'invalid');
    assert.equal(status.config, 'installed');
    assert.equal(status.state, 'invalid');
  } finally {
    p.cleanup();
  }
});

test('uninstall returns a removal (doc null) for each file the kit empties, and writes nothing itself', () => {
  const p = project();
  try {
    installHost('claude-code', p.root);
    const writes = configurationFor('claude-code').uninstall(p.root);
    assert.deepEqual(writes.map((write) => write.path).sort(), [
      join(p.root, '.claude', 'settings.local.json'),
      join(p.root, '.mcp.json'),
    ].sort());
    assert.ok(writes.every((write) => write.doc === null));
    assert.equal(hostStatus('claude-code', p.root).state, 'installed', 'planning an uninstall must not remove anything');
  } finally {
    p.cleanup();
  }
});

test('uninstall keeps the user hooks and the user MCP servers, and rewrites only the kit entries out', () => {
  const p = project();
  try {
    writeFileSync(join(p.root, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'other' } } }));
    installHost('claude-code', p.root);
    const settingsPath = join(p.root, '.claude', 'settings.local.json');
    const settings = readJson(settingsPath) as { hooks: Record<string, unknown[]> };
    settings.hooks.Stop = [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }, ...(settings.hooks.Stop ?? [])];
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2));

    const writes = configurationFor('claude-code').uninstall(p.root);
    const byPath = Object.fromEntries(writes.map((write) => [write.path, write.doc]));
    assert.deepEqual(byPath[join(p.root, '.mcp.json')], { mcpServers: { other: { command: 'other' } } });
    assert.deepEqual(byPath[settingsPath], { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }] } });
  } finally {
    p.cleanup();
  }
});

test('uninstall of a host that was never installed plans nothing, for every host', () => {
  const p = project();
  try {
    for (const id of HOST_IDS) assert.deepEqual(configurationFor(id).uninstall(p.root), [], id);
    assert.deepEqual(readdirSync(p.root), []);
  } finally {
    p.cleanup();
  }
});

test('a registry-backed host removes a config its uninstall empties as a null document', () => {
  const p = project();
  try {
    installHost('cursor', p.root);
    // Cursor now has a dedicated configuration that also owns .cursor/hooks.json (see cursor-install.test.ts). This test
    // checks the generic registry path, so it calls that path directly.
    assert.deepEqual(registryConfiguration(HOSTS.cursor).uninstall(p.root), [{ path: join(p.root, '.cursor', 'mcp.json'), doc: null }]);
  } finally {
    p.cleanup();
  }
});

test('uninstallHost removes the claude-code files it emptied and keeps the directory', () => {
  const p = project();
  try {
    installHost('claude-code', p.root);
    uninstallHost('claude-code', p.root);
    assert.equal(existsSync(join(p.root, '.mcp.json')), false);
    assert.equal(existsSync(join(p.root, '.claude', 'settings.local.json')), false);
    assert.equal(hostStatus('claude-code', p.root).state, 'missing');
  } finally {
    p.cleanup();
  }
});

test('opencode planning refuses when opencode.jsonc exists, and writes nothing', () => {
  const p = project();
  try {
    writeFileSync(join(p.root, 'opencode.jsonc'), '{}');
    assert.throws(() => configurationFor('opencode').plan(p.root, serverSpec(p.root)), /opencode\.jsonc exists/);
    assert.equal(existsSync(join(p.root, 'opencode.json')), false);
  } finally {
    p.cleanup();
  }
});

test('install lists both claude-code files in the gitignore block, keeps user lines, and a re-install changes nothing', () => {
  const p = project();
  try {
    writeFileSync(join(p.root, '.gitignore'), 'node_modules/\n');
    installHost('claude-code', p.root);
    const first = readFileSync(join(p.root, '.gitignore'), 'utf8');
    assert.match(first, /^node_modules\/$/m);
    assert.match(first, /^\.mcp\.json$/m);
    assert.match(first, /^\.claude\/settings\.local\.json$/m);
    installHost('claude-code', p.root);
    assert.equal(readFileSync(join(p.root, '.gitignore'), 'utf8'), first);
  } finally {
    p.cleanup();
  }
});

test('an install from before the hooks file was listed reports gitignore absent, and the next install lists it', () => {
  const p = project();
  try {
    installHost('claude-code', p.root);
    // The block written by the previous release listed only the MCP config.
    writeFileSync(join(p.root, '.gitignore'), `${GITIGNORE_BLOCK_START}\n.mcp.json\n${GITIGNORE_BLOCK_END}\n`);
    assert.equal(hostStatus('claude-code', p.root).gitignore, 'absent');
    installHost('claude-code', p.root);
    assert.equal(hostStatus('claude-code', p.root).gitignore, 'listed');
  } finally {
    p.cleanup();
  }
});

test('uninstall removes both claude-code lines and the block they sat in, and keeps the user lines', () => {
  const p = project();
  try {
    writeFileSync(join(p.root, '.gitignore'), 'node_modules/\n');
    installHost('claude-code', p.root);
    uninstallHost('claude-code', p.root);
    assert.equal(readFileSync(join(p.root, '.gitignore'), 'utf8'), 'node_modules/\n');
  } finally {
    p.cleanup();
  }
});

test('a claude-code file that the gitignore block lists and git tracks is reported by install and doctor', () => {
  const p = project();
  try {
    execFileSync('git', ['init', '-q'], { cwd: p.root });
    installHost('claude-code', p.root);
    execFileSync('git', ['add', '-f', '.claude/settings.local.json'], { cwd: p.root });
    const report = installHost('claude-code', p.root);
    assert.ok(report.warnings.some((warning) => warning.startsWith('.claude/settings.local.json is tracked by git')), report.warnings.join('\n'));
    assert.ok(doctor(p.root).some((check) => check.name === 'claude-code tracked' && check.detail.startsWith('.claude/settings.local.json is tracked by git')));
  } finally {
    p.cleanup();
  }
});

test('status and doctor never change a file in the project', () => {
  const p = project();
  try {
    installHost('claude-code', p.root);
    writeFileSync(join(p.root, '.mcp.json'), '{');
    const before = snapshot(p.root);
    for (const id of HOST_IDS) hostStatus(id, p.root);
    for (const id of HOST_IDS) configurationFor(id).inspect(p.root);
    doctor(p.root);
    assert.deepEqual(snapshot(p.root), before);
  } finally {
    p.cleanup();
  }
});
