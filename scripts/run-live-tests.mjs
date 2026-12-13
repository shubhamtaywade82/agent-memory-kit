// Runs the opt-in live provider checks (AMK-011). Sets AGENT_MEMORY_LIVE=1 in a cross-platform way, then runs the compiled
// live suite. `npm test` never reaches this file, so ordinary CI does not need Ollama or any model.
import { spawnSync } from 'node:child_process';

const result = spawnSync(
  process.execPath,
  ['--test', '--test-concurrency=1', 'dist/test/live/live-providers.test.js'],
  { stdio: 'inherit', env: { ...process.env, AGENT_MEMORY_LIVE: '1' } },
);
process.exitCode = result.status ?? 1;
