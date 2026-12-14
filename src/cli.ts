#!/usr/bin/env node
import { safeStringify } from './core/redaction.js';
import { HOST_IDS, HOSTS, isHostId } from './integrations/registry.js';
import {
  doctor, hostStatus, installDetectedHosts, listHosts, type UninstallReport, uninstallHost,
} from './integrations/manager.js';
import { type InstallReport, installHost } from './integrations/shared/install.js';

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
  process.stdout.write(`Agent Memory Kit\n\nCommands:\n  init                 create .amk-project.json, bind it on this machine, create an empty store\n  reinit               give this checkout a new project id and an empty store (for a fork)\n  rebind               bind this checkout to its marker's existing project (asks in the terminal)\n  migrate-identity [--legacy-db PATH] [--map ID]...   dry run (default): show what moving legacy memory here would do; writes nothing\n  migrate-identity --apply [--legacy-db PATH] [--map ID]... [--replace-empty-destination]   move it (legacy file is only read)\n  migrate-identity --rollback [--apply]   set aside the store a migration made; the legacy file is kept\n  session-start --session-id ID --prompt TEXT [--project ID]\n  record --session-id ID --tool TOOL --input TEXT --output TEXT [--project ID]\n  session-end --session-id ID\n  index [--project ID]\n  search --query TEXT [--project ID] [--limit 5]\n  get --ids 1,2,3\n  stats [--project ID]\n  mcp\n  install <${HOST_IDS.join('|')}> [--project PATH]\n  integrations list\n  integrations status [host] [--project PATH]\n  integrations doctor [--project PATH]\n  integrations install <${HOST_IDS.join('|')}|--all-detected> [--project PATH]\n  integrations uninstall <${HOST_IDS.join('|')}> [--project PATH]\n\nProject and database:\n  The project is the id in .amk-project.json, bound to this repository on this machine.\n  Databases live under ~/.local/share/agent-memory-kit. AGENT_MEMORY_DB is ignored;\n  AGENT_MEMORY_PROJECT_ID and --project can only confirm the project, not choose it.\n\nModel providers (off by default):\n  ~/.config/agent-memory-kit/config.json (see docs/configuration.md). A repository .env and MEMORY_LLM_* variables are ignored.\n`);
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

/** Asks on the controlling terminal. Refuses without one, so an agent's shell tool cannot answer for the user. */
async function confirmInTerminal(prompt: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('rebind asks for confirmation in an interactive terminal, and none is attached. Run it yourself in a terminal.');
  }
  const { createInterface } = await import('node:readline/promises');
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await terminal.question(`${prompt}\nType "rebind" to confirm: `);
    return answer.trim() === 'rebind';
  } finally {
    terminal.close();
  }
}

/** init, reinit and rebind: the only ways to create or change a project's identity. None is reachable over MCP. */
async function runIdentityCommand(command: 'init' | 'reinit' | 'rebind'): Promise<void> {
  const { initProject, reinitProject, rebindProject } = await import('./identity/resolve.js');
  if (command === 'rebind') {
    const result = await rebindProject({ cwd: process.cwd(), confirm: confirmInTerminal });
    process.stdout.write(`${result.message}\n`);
    return;
  }
  const created = command === 'init' ? initProject({ cwd: process.cwd() }) : reinitProject({ cwd: process.cwd() });
  process.stdout.write(`${command === 'init' ? 'Initialised' : 'Reinitialised'} project ${created.projectId}.\n`);
  process.stdout.write(`Marker:   ${created.markerPath} (commit this file)\n`);
  process.stdout.write(`Database: ${created.databasePath} (new and empty)\n`);
  if (command === 'reinit') process.stdout.write('The previous project id, its binding and its database were not changed.\n');
}

/** Every value of a repeatable flag (`--map A --map B`). parseArgs keeps only the last one. */
function repeated(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index + 1];
    if (args[index] === flag && value !== undefined && !value.startsWith('--')) values.push(value);
  }
  return values;
}

/**
 * `migrate-identity`: moves pre-R6 path-based memory into this project's store. A dry run is the default and writes
 * nothing; `--apply` moves the rows (legacy file only read, verified backup first, new store verified before it is
 * linked, never over an existing store); `--rollback` moves the store a migration made into the discarded folder.
 */
async function runMigrateIdentity(options: Record<string, string>): Promise<void> {
  const apply = options.apply === 'true';
  if (apply && options['dry-run'] === 'true') throw new Error('Pass --dry-run or --apply, not both.');
  const map = repeated(process.argv.slice(2), '--map');
  const common = {
    cwd: process.cwd(),
    ...(options['legacy-db'] ? { legacyDatabase: options['legacy-db'] } : {}),
    ...(map.length > 0 ? { map } : {}),
    replaceEmptyDestination: options['replace-empty-destination'] === 'true',
  };
  let result: unknown;
  if (options.rollback === 'true') {
    const { rollbackIdentityMigration } = await import('./identity/migrate-apply.js');
    result = rollbackIdentityMigration({ cwd: process.cwd(), apply });
  } else if (apply) {
    const { applyIdentityMigration } = await import('./identity/migrate-apply.js');
    result = applyIdentityMigration(common);
  } else {
    const { planIdentityMigration } = await import('./identity/migrate.js');
    result = planIdentityMigration(common);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

async function main(): Promise<void> {
  const { positional, options } = parseArgs(process.argv.slice(2));
  const command = positional[0] ?? 'help';
  if (command === 'help' || command === '--help' || command === '-h') return help();
  if (command === 'install') return runInstall(positional[1] ?? '', options);
  if (command === 'integrations') return runIntegrations(positional[1] ?? '', positional[2] ?? '', options);
  if (command === 'mcp') {
    await import('./mcp/server.js');
    return;
  }
  if (command === 'init' || command === 'reinit' || command === 'rebind') return runIdentityCommand(command);
  if (command === 'migrate-identity') return runMigrateIdentity(options);
  // Loaded lazily: opening a project imports node:sqlite, which install and help never need.
  const { openProjectMemory } = await import('./runtime/open-project.js');
  const opened = openProjectMemory({
    cwd: process.cwd(),
    ...(options.project !== undefined ? { expectedProjectId: options.project } : {}),
  });
  const { memory } = opened;
  const projectId = opened.identity.projectId;
  try {
    switch (command) {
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
      case 'stats':
        process.stdout.write(`${JSON.stringify({ ...memory.tokenTotals(projectId), quarantined: memory.quarantineSummary() }, null, 2)}\n`);
        break;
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
