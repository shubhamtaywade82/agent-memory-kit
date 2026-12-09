import test from 'node:test';
import assert from 'node:assert/strict';
import { claudeHookCommand, hookEntryRunsCommand } from '../src/integrations/shared/claude-hooks.js';

// The installer writes each hook command with JSON.stringify around the executable and the script path. On Windows those
// paths hold backslashes, which the command string escapes once. Serialising the whole settings entry escapes them again.
// The state check must compare the command string itself. Searching the serialised entry for the path never matches on
// Windows, and every Claude Code hook was then reported as stale there.
const windowsCommand = `${JSON.stringify('D:\\a\\node.exe')} ${JSON.stringify('D:\\a\\agent-memory-kit\\dist\\src\\adapters\\claude-code-hook.js')}`;

test("an entry that runs this checkout's command is recognised when its paths hold backslashes", () => {
  const entry = { hooks: [{ type: 'command', command: windowsCommand }] };
  assert.equal(hookEntryRunsCommand(entry, windowsCommand), true);
});

test('an entry that runs another command, or has no hook list, is not recognised', () => {
  const otherCheckout = `${JSON.stringify('D:\\old\\node.exe')} ${JSON.stringify('D:\\old\\agent-memory-kit\\dist\\src\\adapters\\claude-code-hook.js')}`;
  assert.equal(hookEntryRunsCommand({ hooks: [{ type: 'command', command: otherCheckout }] }, windowsCommand), false);
  assert.equal(hookEntryRunsCommand({ matcher: '' }, windowsCommand), false);
  assert.equal(hookEntryRunsCommand({ hooks: 'not a list' }, windowsCommand), false);
  assert.equal(hookEntryRunsCommand(null, windowsCommand), false);
});

test('the command this checkout writes is the one its own entries are recognised by', () => {
  const entry = { hooks: [{ type: 'command', command: claudeHookCommand() }] };
  assert.equal(hookEntryRunsCommand(entry, claudeHookCommand()), true);
});
