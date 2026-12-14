import test from 'node:test';
import assert from 'node:assert/strict';
import { claudeHookCommand, hookEntryRunsScript } from '../src/integrations/shared/claude-hooks.js';

// The hook state must not depend on the platform's path separator. These cases use literal Windows and POSIX paths,
// so the Windows behaviour is checked on every runner, not only on a Windows one.

const WINDOWS_SCRIPT = 'D:\\a\\agent-memory-kit\\dist\\src\\adapters\\claude-code-hook.js';
const WINDOWS_NODE = 'C:\\hostedtoolcache\\windows\\node\\24.0.0\\x64\\node.exe';
const POSIX_SCRIPT = '/home/u/agent-memory-kit/dist/src/adapters/claude-code-hook.js';
const POSIX_NODE = '/usr/local/bin/node';

function entry(command: string): unknown {
  return { hooks: [{ type: 'command', command }] };
}

/** The entry as it is after a round trip through the settings file. */
function fromDisk(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, null, 2));
}

for (const [platform, node, script] of [['Windows', WINDOWS_NODE, WINDOWS_SCRIPT], ['POSIX', POSIX_NODE, POSIX_SCRIPT]] as const) {
  test(`${platform}: the entry the kit writes is recognised as running this checkout's script`, () => {
    assert.equal(hookEntryRunsScript(fromDisk(entry(claudeHookCommand(node, script))), script), true);
  });

  test(`${platform}: an entry for another checkout is not recognised`, () => {
    const elsewhere = platform === 'Windows'
      ? 'D:\\old\\agent-memory-kit\\dist\\src\\adapters\\claude-code-hook.js'
      : '/old/agent-memory-kit/dist/src/adapters/claude-code-hook.js';
    assert.equal(hookEntryRunsScript(fromDisk(entry(claudeHookCommand(node, elsewhere))), script), false);
  });

  test(`${platform}: a checkout whose path only ends with this one's path is not recognised`, () => {
    const nested = platform === 'Windows' ? `E:\\copy\\${script.slice(3)}` : `/copy${script}`;
    assert.equal(hookEntryRunsScript(fromDisk(entry(claudeHookCommand(node, nested))), script), false);
  });

  test(`${platform}: a backup of the script next to it is not recognised`, () => {
    assert.equal(hookEntryRunsScript(fromDisk(entry(claudeHookCommand(node, `${script}.bak`))), script), false);
  });
}

test('an entry with no command, or a command that is not a string, is not recognised', () => {
  assert.equal(hookEntryRunsScript({ hooks: [{ type: 'command' }] }, POSIX_SCRIPT), false);
  assert.equal(hookEntryRunsScript({ hooks: [{ type: 'command', command: 42 }] }, POSIX_SCRIPT), false);
  assert.equal(hookEntryRunsScript({ hooks: 'x' }, POSIX_SCRIPT), false);
  assert.equal(hookEntryRunsScript(null, POSIX_SCRIPT), false);
});
