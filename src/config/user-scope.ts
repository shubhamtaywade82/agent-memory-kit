// The user scope: where the kit keeps the user's configuration file and data root.
//
// It comes from the operating system's record of the account running the process (os.userInfo().homedir), never
// from HOME, USERPROFILE, XDG_* or any other environment variable. A host's MCP server entry, and a project-scoped
// `.mcp.json` entry that replaces it, can set any environment variable; they must not be able to point the kit at a
// configuration or a data root of their choosing.
//
// Tests run the real entry points against a fixture home through a preload module (test/support). Only code already
// running in the process can set that override.

import { userInfo } from 'node:os';
import { join } from 'node:path';

const OVERRIDE = Symbol.for('agent-memory-kit.user-home');

/** The account's home directory as the operating system records it. */
export function accountHome(): string {
  const override = (globalThis as Record<symbol, unknown>)[OVERRIDE];
  if (typeof override === 'string' && override !== '') return override;
  return userInfo().homedir;
}

/** ~/.config/agent-memory-kit/config.json under the account's home. */
export function userConfigPath(): string {
  return join(accountHome(), '.config', 'agent-memory-kit', 'config.json');
}

/** ~/.local/share/agent-memory-kit under the account's home: bindings and per-project databases. */
export function userDataRoot(): string {
  return join(accountHome(), '.local', 'share', 'agent-memory-kit');
}
