import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installHost } from '../src/integrations/shared/install.js';
import { doctor, hostStatus, installDetectedHosts, listHosts, uninstallHost } from '../src/integrations/manager.js';

// HOST-002: the integration manager. Every test runs against a real temporary project; nothing is mocked.
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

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

function project(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'amk-manager-'));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function readJson(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, 'utf8'));
}

test('list names every host with its config file and detection signal', () => {
  const hosts = listHosts();
  assert.deepEqual(hosts.map((host) => [host.id, host.configPath]), [
    ['claude-code', '.mcp.json'],
    ['cursor', '.cursor/mcp.json'],
    ['antigravity', '.agents/mcp_config.json'],
    ['opencode', 'opencode.json'],
  ]);
  for (const host of hosts) assert.ok(host.detectionSignals.length > 0, `${host.id} needs a detection signal`);
});

test('status is absent before install, installed after it, and stale when the entry points elsewhere', () => {
  const p = project();
  try {
    assert.equal(hostStatus('cursor', p.root).config, 'absent');
    installHost('cursor', p.root);
    assert.equal(hostStatus('cursor', p.root).config, 'installed');

    const file = join(p.root, '.cursor', 'mcp.json');
    const doc = readJson(file);
    doc.mcpServers['agent-memory'].args = ['/old/checkout/dist/src/mcp/server.js'];
    writeFileSync(file, JSON.stringify(doc, null, 2));
    assert.equal(hostStatus('cursor', p.root).config, 'stale');
  } finally {
    p.cleanup();
  }
});

test('status reports an unparseable config as invalid, not absent', () => {
  const p = project();
  try {
    mkdirSync(join(p.root, '.cursor'));
    writeFileSync(join(p.root, '.cursor', 'mcp.json'), '{');
    assert.equal(hostStatus('cursor', p.root).config, 'invalid');
  } finally {
    p.cleanup();
  }
});

test('uninstall removes only the kit entry, keeps sibling servers and user gitignore lines', () => {
  const p = project();
  try {
    mkdirSync(join(p.root, '.cursor'));
    writeFileSync(join(p.root, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'other-server' } } }, null, 2));
    writeFileSync(join(p.root, '.gitignore'), 'node_modules/\n');
    installHost('cursor', p.root);

    uninstallHost('cursor', p.root);

    assert.deepEqual(readJson(join(p.root, '.cursor', 'mcp.json')), { mcpServers: { other: { command: 'other-server' } } });
    assert.equal(readFileSync(join(p.root, '.gitignore'), 'utf8'), 'node_modules/\n');
    assert.equal(hostStatus('cursor', p.root).config, 'absent');
    assert.equal(hostStatus('cursor', p.root).gitignore, 'absent');
  } finally {
    p.cleanup();
  }
});

test('uninstall removes files it left empty, and never touches the memory directory or its data', () => {
  const p = project();
  try {
    installHost('cursor', p.root);
    uninstallHost('cursor', p.root);
    assert.equal(existsSync(join(p.root, '.cursor', 'mcp.json')), false);
    assert.equal(existsSync(join(p.root, '.gitignore')), false);
    assert.equal(existsSync(join(p.root, '.agent-memory')), true, 'memory data is never deleted by uninstall');
  } finally {
    p.cleanup();
  }
});

test('uninstall claude-code removes only the kit hooks and keeps the user settings', () => {
  const p = project();
  try {
    mkdirSync(join(p.root, '.claude'));
    const settings = {
      permissions: { allow: ['Bash(npm test)'] },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }] },
    };
    writeFileSync(join(p.root, '.claude', 'settings.local.json'), JSON.stringify(settings, null, 2));
    installHost('claude-code', p.root);

    uninstallHost('claude-code', p.root);

    assert.deepEqual(readJson(join(p.root, '.claude', 'settings.local.json')), settings);
    assert.equal(hostStatus('claude-code', p.root).hooks, 'absent');
    assert.equal(existsSync(join(p.root, '.mcp.json')), false, 'the MCP file held only the kit entry, so it is removed');
  } finally {
    p.cleanup();
  }
});

test('reinstalling replaces a stale hook entry in place instead of appending a second one', () => {
  const p = project();
  try {
    installHost('claude-code', p.root);
    const file = join(p.root, '.claude', 'settings.local.json');
    // Simulate a moved checkout: the hook path now points under an older directory.
    rewriteHookCommands(file, (command) => command.replace('adapters', 'old-checkout/adapters'));
    assert.equal(hostStatus('claude-code', p.root).hooks, 'stale');

    installHost('claude-code', p.root);

    const hooks = readJson(file).hooks;
    for (const event of ['SessionStart', 'PostToolUse', 'Stop', 'SessionEnd']) {
      assert.equal(hooks[event].length, 1, `${event} must hold one kit entry`);
    }
    assert.equal(hostStatus('claude-code', p.root).hooks, 'installed');
  } finally {
    p.cleanup();
  }
});

test('a failed install rolls back every file it had already written, and leaves no temp files', () => {
  const p = project();
  try {
    const original = '{"mcpServers":{"other":{"command":"x"}}}\n';
    writeFileSync(join(p.root, '.mcp.json'), original);
    // A directory where the memory store writes its .gitignore. The install fails after the MCP config and the hooks are written.
    mkdirSync(join(p.root, '.agent-memory', '.gitignore'), { recursive: true });

    assert.throws(() => installHost('claude-code', p.root));

    assert.equal(readFileSync(join(p.root, '.mcp.json'), 'utf8'), original, 'the pre-existing MCP config is restored');
    assert.equal(existsSync(join(p.root, '.claude', 'settings.local.json')), false, 'the hooks file created by the run is removed');
    assert.equal(existsSync(join(p.root, '.gitignore')), false, 'the project gitignore is not written after the failure');
    const temps = [p.root, join(p.root, '.claude')]
      .filter((dir) => existsSync(dir))
      .flatMap((dir) => readdirSync(dir).filter((name) => name.endsWith('.tmp')));
    assert.deepEqual(temps, []);
  } finally {
    p.cleanup();
  }
});

test('--all-detected installs only the hosts whose project signals are present', () => {
  const p = project();
  try {
    mkdirSync(join(p.root, '.cursor'));
    const reports = installDetectedHosts(p.root);
    assert.deepEqual(reports.map((report) => report.hostId), ['cursor']);
    assert.equal(hostStatus('antigravity', p.root).config, 'absent');
  } finally {
    p.cleanup();
  }
});

test('doctor passes a healthy install and fails an unparseable config, naming the host', () => {
  const p = project();
  try {
    installHost('cursor', p.root);
    const healthy = doctor(p.root);
    assert.ok(healthy.every((check) => check.status !== 'fail'), JSON.stringify(healthy));

    writeFileSync(join(p.root, '.cursor', 'mcp.json'), '{');
    const broken = doctor(p.root);
    assert.ok(broken.some((check) => check.status === 'fail' && check.host === 'cursor'), JSON.stringify(broken));
  } finally {
    p.cleanup();
  }
});

test('CLI: integrations list prints the host table as JSON and exits 0', () => {
  const result = spawnSync(process.execPath, [cli, 'integrations', 'list'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).map((host: { id: string }) => host.id), ['claude-code', 'cursor', 'antigravity', 'opencode']);
});

test('CLI: an unknown integrations subcommand exits 1 and names the supported ones', () => {
  const result = spawnSync(process.execPath, [cli, 'integrations', 'frobnicate'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Supported: list, status, doctor, install, uninstall/);
});

test('CLI: integrations uninstall of an unconfigured host is a no-op that exits 0', () => {
  const p = project();
  try {
    const result = spawnSync(process.execPath, [cli, 'integrations', 'uninstall', 'cursor', '--project', resolve(p.root)], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /not configured/);
  } finally {
    p.cleanup();
  }
});
