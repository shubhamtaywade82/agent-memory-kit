#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { resolveProjectRoot } from './core/project-identity.js';
import { safeStringify } from './core/redaction.js';
import { HOST_IDS, HOSTS, isHostId } from './integrations/registry.js';
import {
  doctor, hostStatus, installDetectedHosts, listHosts, type UninstallReport, uninstallHost,
} from './integrations/manager.js';
import { type InstallReport, installHost } from './integrations/shared/install.js';
import { isLifecycleCommand, runLifecycleCommand } from './cli-lifecycle.js';

function parseArgs(args: string[]): { positional: string[]; options: Record<string, string> } {
  const positional: string[] = [];
  const options: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (!item) continue;
    if (item.startsWith('--')) {
      const key = item.slice(2);
      const value = args[index + 1];
      if (value && !value.startsWith('--')) { options[key] = value; index += 1; }
      else options[key] = 'true';
    } else positional.push(item);
  }
  return { positional, options };
}

function help(): void {
  process.stdout.write(`Agent Memory Kit\n\nCommands:\n  init\n  session-start --session-id ID --prompt TEXT [--project ID]\n  record --session-id ID --tool TOOL --input TEXT --output TEXT [--project ID]\n  session-end --session-id ID\n  index [--project ID]\n  search --query TEXT [--project ID] [--limit 5]\n  get --ids 1,2,3\n  stats [--project ID]\n  mcp\n  rekey-projects [--only PATH] [--apply]   (moves rows stored under a checkout subdirectory to the checkout root; dry run unless --apply)\n  delete-session --session-id ID [--project ID]\n  delete-observation --id N [--project ID]\n  retain --older-than-days N [--project ID] [--apply]   (dry run unless --apply; active sessions are never deleted)\n  export --out PATH [--project ID]\n  import --in PATH [--project ID]\n  backup --out PATH\n  restore --from PATH [--replace]   (an existing database is moved aside, never deleted)\n  install <${HOST_IDS.join('|')}> [--project PATH]\n  integrations list\n  integrations status [host] [--project PATH]\n  integrations doctor [--project PATH]\n  integrations install <${HOST_IDS.join('|')}|--all-detected> [--project PATH]\n  integrations uninstall <${HOST_IDS.join('|')}> [--project PATH]\n\nEnvironment:\n  AGENT_MEMORY_DB=.agent-memory/memory.db\n  AGENT_MEMORY_PROJECT_ID=<project scope, defaults to cwd>\n  MEMORY_LLM_ENABLED=true (explicit opt-in to observation compression via OpenAI-compatible endpoint)\n  MEMORY_LLM_BASE_URL=http://127.0.0.1:11434/v1\n  MEMORY_LLM_MODEL=qwen3.5:9b\n  MEMORY_EMBEDDINGS_ENABLED=true (explicit opt-in to Ollama semantic search)\n  MEMORY_EMBEDDING_MODEL=nomic-embed-text\n`);
}

function printInstallReport(report: InstallReport): void {
  for (const write of report.writes) process.stdout.write(`${write.outcome.padEnd(9)} ${write.path}\n`);
  process.stdout.write(`${report.gitignore.padEnd(9)} ${report.gitignorePath}\n`);
  for (const warning of report.warnings) process.stdout.write(`warning: ${warning}\n`);
  process.stdout.write(`Installed ${HOSTS[report.hostId].label} memory integration for ${report.root}.\n`);
  process.stdout.write('Existing settings and other MCP servers were preserved. Restart the host or start a new session.\n');
  process.stdout.write('The generated MCP config contains absolute paths for this machine. It is listed in .gitignore.\n');
}

function printUninstallReport(report: UninstallReport): void {
  const label = HOSTS[report.hostId].label;
  if (report.writes.length === 0) {
    process.stdout.write(`${label} is not configured in ${report.root}. Nothing to remove.\n`);
    return;
  }
  for (const write of report.writes) process.stdout.write(`${write.outcome.padEnd(9)} ${write.path}\n`);
  process.stdout.write(`Removed the ${label} memory integration from ${report.root}.\n`);
  process.stdout.write('Other settings, MCP servers and hooks were kept. The memory database in .agent-memory was not touched.\n');
}

/** `install <host>` and `integrations install`. `--all-detected` installs only the hosts whose project signals exist. */
function runInstall(target: string, options: Record<string, string>): void {
  const root = options.project ?? process.cwd();
  if (options['all-detected'] === 'true') {
    if (target) throw new Error('Pass either a host or --all-detected, not both.');
    const reports = installDetectedHosts(root);
    if (reports.length === 0) {
      const signals = HOST_IDS.map((id) => `${HOSTS[id].label} (${HOSTS[id].detectionSignals.join(', ')})`).join('; ');
      process.stdout.write(`No supported host was detected in ${root}. Looked for: ${signals}.\n`);
      return;
    }
    for (const report of reports) printInstallReport(report);
    return;
  }
  if (!isHostId(target)) throw new Error(`Unknown install target: ${target || '(none)'}. Supported: ${HOST_IDS.join(', ')}`);
  printInstallReport(installHost(target, root));
}

function runIntegrations(subcommand: string, target: string, options: Record<string, string>): void {
  const root = options.project ?? process.cwd();
  switch (subcommand) {
    case 'list':
      process.stdout.write(`${JSON.stringify(listHosts(), null, 2)}\n`);
      return;
    case 'status': {
      if (target !== '' && !isHostId(target)) throw new Error(`Unknown host: ${target}. Supported: ${HOST_IDS.join(', ')}`);
      const hosts = isHostId(target) ? [target] : HOST_IDS;
      process.stdout.write(`${JSON.stringify(hosts.map((id) => hostStatus(id, root)), null, 2)}\n`);
      return;
    }
    case 'doctor': {
      const checks = doctor(root);
      for (const item of checks) process.stdout.write(`${item.status.padEnd(5)} ${item.name.padEnd(22)} ${item.detail}\n`);
      const failures = checks.filter((item) => item.status === 'fail').length;
      process.stdout.write(failures === 0 ? 'doctor: no failures\n' : `doctor: ${failures} failure(s)\n`);
      if (failures > 0) process.exitCode = 1;
      return;
    }
    case 'install':
      return runInstall(target, options);
    case 'uninstall':
      if (!isHostId(target)) throw new Error(`Unknown uninstall target: ${target || '(none)'}. Supported: ${HOST_IDS.join(', ')}`);
      return printUninstallReport(uninstallHost(target, root));
    default:
      throw new Error(`Unknown integrations command: ${subcommand || '(none)'}. Supported: list, status, doctor, install, uninstall`);
  }
}

/**
 * `rekey-projects [--only PATH] [--apply]` (AMK-007 follow-up). Before the hook fix, a hook stored sessions under the
 * directory the host reported. This moves those rows to their checkout root. It is a dry run unless `--apply` is given.
 * `--apply` writes an owner-only backup next to the database, then rewrites the rows in one transaction.
 */
async function runRekeyProjects(options: Record<string, string>): Promise<void> {
  if (options.only === 'true') throw new Error('--only needs a project path, as a dry run prints it.');
  const only = options.only;
  if (only !== undefined && !isAbsolute(only)) throw new Error(`--only needs an absolute project path. Got: ${only}`);
  const apply = options.apply === 'true';
  const { databasePathFromEnv } = await import('./factory.js');
  const databasePath = databasePathFromEnv();
  // Checked before the store opens, so a dry run never creates an empty database.
  if (!existsSync(databasePath)) {
    process.stdout.write(`No database at ${databasePath}. Nothing to move.\n`);
    return;
  }
  const { MemoryStore } = await import('./storage/sqlite-store.js');
  const { planProjectRekey } = await import('./storage/project-rekey.js');
  const store = new MemoryStore(databasePath);
  try {
    const plan = planProjectRekey(store.projectRowCounts(), only === undefined ? {} : { only });
    for (const item of plan.unchanged) process.stdout.write(`Left unchanged: ${item.projectId} (${item.reason})\n`);
    if (plan.moves.length === 0) {
      process.stdout.write(`No stored project sits below a checkout root in ${databasePath}. Nothing to move.\n`);
      return;
    }
    const lines = plan.moves.map((move) => `  ${move.from}\n    -> ${move.to}  sessions ${move.sessions}, observations ${move.observations}\n`).join('');
    if (!apply) {
      process.stdout.write(`Rows that would move to their checkout root (dry run, nothing written):\n${lines}`);
      process.stdout.write('Re-run with --apply to move them. A backup is written first. Use --only PATH to move one project.\n');
      return;
    }
    const { ensureOwnerOnlyFile } = await import('./storage/file-modes.js');
    const backupPath = `${databasePath}.before-rekey-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    // The backup is created owner-only before SQLite writes into it, so there is no window where a copy is world-readable.
    ensureOwnerOnlyFile(backupPath);
    store.backupTo(backupPath);
    const totals = store.rekeyProjects(plan.moves);
    process.stdout.write(`Moved rows to their checkout root:\n${lines}`);
    process.stdout.write(`Rewrote ${totals.sessions} session(s), ${totals.observations} observation(s) and ${totals.summaryHistory} archived summary row(s).\n`);
    process.stdout.write(`Backup: ${backupPath}\n`);
  } finally {
    store.close();
  }
}

async function main(): Promise<void> {
  const { positional, options } = parseArgs(process.argv.slice(2));
  const command = positional[0] ?? 'help';
  if (command === 'help' || command === '--help' || command === '-h') return help();
  if (command === 'install') return runInstall(positional[1] ?? '', options);
  if (command === 'integrations') return runIntegrations(positional[1] ?? '', positional[2] ?? '', options);
  if (command === 'rekey-projects') return runRekeyProjects(options);
  if (isLifecycleCommand(command)) return runLifecycleCommand(command, options);
  if (command === 'mcp') {
    await import('./mcp/server.js');
    return;
  }
  // Loaded lazily: importing the factory opens node:sqlite, which install and help never need.
  const { createMemoryFromEnv } = await import('./factory.js');
  const memory = createMemoryFromEnv();
  const projectId = options.project ?? process.env.AGENT_MEMORY_PROJECT_ID ?? resolveProjectRoot(process.cwd());
  try {
    switch (command) {
      case 'init':
        process.stdout.write(`Initialized memory at ${process.env.AGENT_MEMORY_DB ?? '.agent-memory/memory.db'}\n`);
        break;
      case 'session-start': {
        const sessionId = options['session-id'] ?? crypto.randomUUID();
        memory.startSession({ sessionId, projectId, prompt: options.prompt ?? 'Session started', cwd: process.cwd(), agent: options.agent ?? 'manual' });
        process.stdout.write(`${sessionId}\n`);
        break;
      }
      case 'record': {
        if (!options['session-id'] || !options.tool) throw new Error('record requires --session-id and --tool');
        const observation = await memory.recordToolEvent({
          sessionId: options['session-id'], projectId, toolName: options.tool,
          input: options.input ?? '', output: options.output ?? '',
        });
        process.stdout.write(`${JSON.stringify(observation, null, 2)}\n`);
        break;
      }
      case 'session-end': {
        if (!options['session-id']) throw new Error('session-end requires --session-id');
        process.stdout.write(`${JSON.stringify(await memory.completeSession(options['session-id']), null, 2)}\n`);
        break;
      }
      case 'index':
        process.stdout.write(`${JSON.stringify(memory.getIndex(projectId), null, 2)}\n`);
        break;
      case 'search':
        if (!options.query) throw new Error('search requires --query');
        process.stdout.write(`${JSON.stringify(await memory.search({ projectId, query: options.query, limit: Number(options.limit ?? 5) }), null, 2)}\n`);
        break;
      case 'get': {
        const ids = (options.ids ?? '').split(',').map(Number).filter(Number.isInteger).filter((id) => id > 0);
        process.stdout.write(`${JSON.stringify(memory.getObservations(ids, projectId), null, 2)}\n`);
        break;
      }
      case 'stats': {
        // --probe makes one call to the configured embedding provider. Without it, stats read only the database.
        const probe = options.probe === 'true' ? await memory.probeEmbeddings() : undefined;
        const semantic = memory.semanticHealth(projectId);
        process.stdout.write(`${JSON.stringify({
          ...memory.tokenTotals(projectId),
          quarantined: memory.quarantineSummary(),
          semantic: probe === undefined ? semantic : { ...semantic, probe },
        }, null, 2)}\n`);
        break;
      }
      default:
        help();
        throw new Error(`Unknown command: ${command}`);
    }
  } finally {
    memory.store.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${safeStringify(error instanceof Error ? error.message : error)}\n`);
  process.exitCode = 1;
});
