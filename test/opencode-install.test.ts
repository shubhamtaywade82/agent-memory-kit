import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { configurationFor } from '../src/integrations/configurations.js';
import { installHost, writeContent } from '../src/integrations/shared/install.js';
import {
  OPENCODE_PLUGIN_MARKER, OPENCODE_PLUGIN_RELATIVE_PATH, opencodeHookScriptPath, renderOpencodePlugin,
} from '../src/integrations/shared/opencode-plugin.js';
import { serverSpec } from '../src/integrations/shared/server-spec.js';
import { doctor, hostStatus, uninstallHost } from '../src/integrations/manager.js';

// HOST-005: OpenCode's MCP entry is `opencode.json`. Its capture is the plugin module `.opencode/plugins/agent-memory.js`.
// Both files hold absolute paths, so both are gitignored. A file the kit did not write is never overwritten or removed.

type Doc = Record<string, unknown>;

function project(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'amk-opencode-install-'));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function readJson(path: string): Doc {
  return JSON.parse(readFileSync(path, 'utf8')) as Doc;
}

function pluginPath(root: string): string {
  return join(root, OPENCODE_PLUGIN_RELATIVE_PATH);
}

test('install opencode writes the plugin and the MCP entry, and gitignores both files', () => {
  const p = project();
  try {
    installHost('opencode', p.root);
    assert.equal(readFileSync(pluginPath(p.root), 'utf8'), renderOpencodePlugin(p.root));
    const entry = (readJson(join(p.root, 'opencode.json')).mcp as Doc).servers as Doc;
    assert.deepEqual(entry['agent-memory'], {
      type: 'local',
      command: [process.execPath, serverSpec(p.root).args[0]],
      environment: serverSpec(p.root).env,
    });
    const gitignore = readFileSync(join(p.root, '.gitignore'), 'utf8');
    assert.match(gitignore, /^opencode\.json$/m);
    assert.match(gitignore, /^\.opencode\/plugins\/agent-memory\.js$/m);
  } finally {
    p.cleanup();
  }
});

test('the plugin names the compiled hook, carries the kit marker, and pins no project or database', () => {
  const p = project();
  try {
    installHost('opencode', p.root);
    const text = readFileSync(pluginPath(p.root), 'utf8');
    assert.ok(text.startsWith(`// ${OPENCODE_PLUGIN_MARKER}.`));
    assert.ok(text.includes(JSON.stringify(opencodeHookScriptPath())));
    assert.ok(text.includes(JSON.stringify(process.execPath)));
    // The hook resolves the project from the directory OpenCode reports, so the plugin pins neither a project nor a database.
    assert.ok(!text.includes(JSON.stringify(p.root)));
    assert.doesNotMatch(text, /AGENT_MEMORY_/);
  } finally {
    p.cleanup();
  }
});

test('the generated plugin is valid JavaScript and exports the module shape OpenCode loads', async () => {
  const p = project();
  try {
    installHost('opencode', p.root);
    const check = spawnSync(process.execPath, ['--check', pluginPath(p.root)], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    const mod = (await import(pathToFileURL(pluginPath(p.root)).href)) as { default: { id: string; server: unknown } };
    assert.equal(mod.default.id, 'agent-memory');
    assert.equal(typeof mod.default.server, 'function');
  } finally {
    p.cleanup();
  }
});

test('re-running install is byte-identical, and the status is installed', () => {
  const p = project();
  try {
    installHost('opencode', p.root);
    const before = [readFileSync(pluginPath(p.root), 'utf8'), readFileSync(join(p.root, 'opencode.json'), 'utf8')];
    const again = installHost('opencode', p.root);
    assert.deepEqual(again.writes.map((write) => write.outcome), ['unchanged', 'unchanged']);
    assert.deepEqual([readFileSync(pluginPath(p.root), 'utf8'), readFileSync(join(p.root, 'opencode.json'), 'utf8')], before);
    assert.equal(hostStatus('opencode', p.root).state, 'installed');
    assert.equal(hostStatus('opencode', p.root).hooks, 'installed');
  } finally {
    p.cleanup();
  }
});

test('a plugin that points at another checkout is stale, and install repairs it', () => {
  const p = project();
  try {
    installHost('opencode', p.root);
    writeFileSync(pluginPath(p.root), `// ${OPENCODE_PLUGIN_MARKER}.\nexport default {};\n`);
    assert.equal(hostStatus('opencode', p.root).hooks, 'stale');
    assert.equal(hostStatus('opencode', p.root).state, 'stale');
    installHost('opencode', p.root);
    assert.equal(hostStatus('opencode', p.root).state, 'installed');
  } finally {
    p.cleanup();
  }
});

test('a plugin the kit did not write blocks install: nothing is written, and the status is invalid', () => {
  const p = project();
  try {
    mkdirSync(join(p.root, '.opencode', 'plugins'), { recursive: true });
    const foreign = 'export default { id: "someone-else" };\n';
    writeFileSync(pluginPath(p.root), foreign);
    assert.equal(hostStatus('opencode', p.root).hooks, 'invalid');
    assert.equal(hostStatus('opencode', p.root).state, 'invalid');
    assert.throws(() => installHost('opencode', p.root), /was not written by agent-memory/);
    assert.equal(readFileSync(pluginPath(p.root), 'utf8'), foreign);
    assert.equal(existsSync(join(p.root, 'opencode.json')), false);
  } finally {
    p.cleanup();
  }
});

test('a missing plugin makes the host partial, and install restores it', () => {
  const p = project();
  try {
    installHost('opencode', p.root);
    rmSync(pluginPath(p.root));
    assert.equal(hostStatus('opencode', p.root).state, 'partial');
    installHost('opencode', p.root);
    assert.equal(hostStatus('opencode', p.root).state, 'installed');
  } finally {
    p.cleanup();
  }
});

test('a malformed opencode.json refuses install before the plugin is written', () => {
  const p = project();
  try {
    writeFileSync(join(p.root, 'opencode.json'), '{');
    assert.throws(() => installHost('opencode', p.root));
    assert.equal(existsSync(pluginPath(p.root)), false);
  } finally {
    p.cleanup();
  }
});

test('opencode.jsonc refuses install, and the plugin is not written', () => {
  const p = project();
  try {
    writeFileSync(join(p.root, 'opencode.jsonc'), '{}');
    assert.throws(() => installHost('opencode', p.root), /opencode\.jsonc/);
    assert.equal(existsSync(pluginPath(p.root)), false);
  } finally {
    p.cleanup();
  }
});

test('install keeps the user settings and other MCP servers in opencode.json', () => {
  const p = project();
  try {
    writeFileSync(join(p.root, 'opencode.json'), `${JSON.stringify({
      theme: 'dark',
      mcp: { servers: { other: { type: 'local', command: ['other'] } } },
    }, null, 2)}\n`);
    installHost('opencode', p.root);
    const doc = readJson(join(p.root, 'opencode.json'));
    assert.equal(doc.theme, 'dark');
    const servers = (doc.mcp as Doc).servers as Doc;
    assert.deepEqual(Object.keys(servers).sort(), ['agent-memory', 'other']);
  } finally {
    p.cleanup();
  }
});

test('uninstall removes the plugin and the kit entry, keeps the user keys, and keeps the memory database', () => {
  const p = project();
  try {
    writeFileSync(join(p.root, 'opencode.json'), `${JSON.stringify({ theme: 'dark' }, null, 2)}\n`);
    installHost('opencode', p.root);
    mkdirSync(join(p.root, '.agent-memory'), { recursive: true });
    writeFileSync(join(p.root, '.agent-memory', 'memory.db'), 'data');
    uninstallHost('opencode', p.root);
    assert.equal(existsSync(pluginPath(p.root)), false);
    // The `$schema` key is kept: install adds it, and the kit cannot tell that default from one the user wrote.
    assert.deepEqual(readJson(join(p.root, 'opencode.json')), { $schema: 'https://opencode.ai/config.json', theme: 'dark' });
    assert.equal(readFileSync(join(p.root, '.agent-memory', 'memory.db'), 'utf8'), 'data');
  } finally {
    p.cleanup();
  }
});

test('uninstall deletes an opencode.json the kit left empty, and leaves a plugin it did not write', () => {
  const p = project();
  try {
    installHost('opencode', p.root);
    const foreign = 'export default { id: "someone-else" };\n';
    writeFileSync(pluginPath(p.root), foreign);
    uninstallHost('opencode', p.root);
    assert.equal(existsSync(join(p.root, 'opencode.json')), false);
    assert.equal(readFileSync(pluginPath(p.root), 'utf8'), foreign);
  } finally {
    p.cleanup();
  }
});

test('doctor reports the plugin as ok when installed, and as a warning when stale', () => {
  const p = project();
  try {
    installHost('opencode', p.root);
    assert.equal(doctor(p.root).find((check) => check.name === 'opencode hooks')?.status, 'ok');
    writeFileSync(pluginPath(p.root), `// ${OPENCODE_PLUGIN_MARKER}.\n`);
    assert.equal(doctor(p.root).find((check) => check.name === 'opencode hooks')?.status, 'warn');
  } finally {
    p.cleanup();
  }
});

test('the configuration declares both files, and every planned write equals the file on disk', () => {
  const p = project();
  try {
    const configuration = configurationFor('opencode');
    assert.deepEqual(configuration.relativeConfigPaths, ['opencode.json', '.opencode/plugins/agent-memory.js']);
    assert.deepEqual(configuration.gitignoreEntries, ['opencode.json', '.opencode/plugins/agent-memory.js']);
    installHost('opencode', p.root);
    for (const write of configuration.plan(p.root, serverSpec(p.root))) {
      assert.equal(readFileSync(write.path, 'utf8'), writeContent(write));
    }
  } finally {
    p.cleanup();
  }
});
