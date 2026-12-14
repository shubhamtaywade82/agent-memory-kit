import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeHookScriptPath } from '../../src/integrations/shared/claude-hooks.js';

/**
 * Points every kit hook in a Claude settings file at the same script under an older checkout, as if the checkout had
 * moved. Works on the parsed commands, so it behaves the same with Windows and POSIX paths. Fails if nothing changed,
 * so a test that relies on it cannot pass without moving the hooks.
 */
export function pointHooksAtAnotherCheckout(settingsFile: string): string {
  const script = claudeHookScriptPath();
  const moved = join(dirname(dirname(script)), 'old-checkout', 'adapters', 'claude-code-hook.js');
  const doc = JSON.parse(readFileSync(settingsFile, 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
  let changed = 0;
  for (const list of Object.values(doc.hooks)) {
    for (const entry of list) {
      for (const hook of entry.hooks) {
        const next = hook.command.replace(JSON.stringify(script), JSON.stringify(moved));
        if (next !== hook.command) changed += 1;
        hook.command = next;
      }
    }
  }
  assert.ok(changed > 0, 'no kit hook was found to move');
  writeFileSync(settingsFile, JSON.stringify(doc, null, 2));
  return moved;
}
