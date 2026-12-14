// Test-only preload, loaded with `node --import`. It points the kit's user scope (configuration file and data root)
// at a fixture home, so spawned servers and hooks never read the real user's files.
//
// The kit itself never takes this location from the environment: a host's MCP entry or a project .mcp.json can set
// any environment variable. Only code already running in the process can set the symbol below, and code running in
// the process can do anything the kit can.
const home = process.env.AMK_TEST_USER_HOME;
if (home) (globalThis as Record<symbol, unknown>)[Symbol.for('agent-memory-kit.user-home')] = home;
export {};
