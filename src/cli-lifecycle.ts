import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolveProjectRoot } from './core/project-identity.js';
import { ensureOwnerOnlyFile } from './storage/file-modes.js';

// AMK-009 lifecycle commands. They are CLI-only on purpose: deletion, retention and restore are destructive, and an MCP
// client is driven by model output, so a poisoned observation must not be able to ask for them.
// Every command that removes rows writes an owner-only backup first, and nothing is ever deleted outright.

type Options = Record<string, string>;

const LIFECYCLE_COMMANDS = new Set(['export', 'import', 'backup', 'restore', 'retain', 'delete-session', 'delete-observation']);

export function isLifecycleCommand(command: string): boolean {
  return LIFECYCLE_COMMANDS.has(command);
}

function write(text: string): void {
  process.stdout.write(text);
}

function requireValue(options: Options, name: string): string {
  const value = options[name];
  if (value === undefined || value === 'true') throw new Error(`--${name} needs a value.`);
  return value;
}

function projectOf(options: Options): string {
  const project = options.project === 'true' ? undefined : options.project;
  return project ?? process.env.AGENT_MEMORY_PROJECT_ID ?? resolveProjectRoot(process.cwd());
}

function refuseExisting(path: string): void {
  if (existsSync(path)) throw new Error(`Refusing to overwrite ${path}. Choose another path.`);
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/** Commands that read or remove rows never create a database. A missing one is reported, not created empty. */
async function openExisting(databasePath: string, purpose: string) {
  if (!existsSync(databasePath)) throw new Error(`No database at ${databasePath}. Nothing to ${purpose}.`);
  const { MemoryStore } = await import('./storage/sqlite-store.js');
  return new MemoryStore(databasePath);
}

async function runExport(databasePath: string, options: Options): Promise<void> {
  const out = requireValue(options, 'out');
  const project = projectOf(options);
  refuseExisting(out);
  const store = await openExisting(databasePath, 'export');
  try {
    const document = store.exportProject(project);
    // Created owner-only before the write, because the export holds the project's memory in plain text.
    ensureOwnerOnlyFile(out);
    writeFileSync(out, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
    write(`Exported ${document.sessions.length} session(s), ${document.observations.length} observation(s) and `
      + `${document.summaryHistory.length} archived summary row(s) for project ${project} to ${out}.\n`);
  } finally {
    store.close();
  }
}

async function runImport(databasePath: string, options: Options): Promise<void> {
  const input = requireValue(options, 'in');
  const target = options.project === undefined || options.project === 'true' ? undefined : options.project;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(input, 'utf8')) as unknown;
  } catch (error) {
    throw new Error(`${input} is not readable JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Validated before the store opens: a refused file must not leave an empty database behind.
  const { parseExportDocument } = await import('./storage/export-format.js');
  const document = parseExportDocument(parsed);
  const { MemoryStore } = await import('./storage/sqlite-store.js');
  const store = new MemoryStore(databasePath);
  try {
    const totals = store.importProject(document, target);
    write(`Imported ${totals.sessions} session(s), ${totals.observations} observation(s) and `
      + `${totals.summaryHistory} archived summary row(s) into ${databasePath}.\n`);
  } finally {
    store.close();
  }
}

async function runBackup(databasePath: string, options: Options): Promise<void> {
  const out = requireValue(options, 'out');
  refuseExisting(out);
  const store = await openExisting(databasePath, 'back up');
  try {
    ensureOwnerOnlyFile(out);
    store.backupTo(out);
  } finally {
    store.close();
  }
  const { verifyDatabaseFile } = await import('./storage/backup.js');
  const summary = verifyDatabaseFile(out);
  write(`Verified backup ${out}: ${summary.sessions} session(s), ${summary.observations} observation(s), integrity ${summary.integrity}.\n`);
}

async function runRestore(databasePath: string, options: Options): Promise<void> {
  const from = requireValue(options, 'from');
  const { restoreDatabaseFile, verifyDatabaseFile } = await import('./storage/backup.js');
  const { movedAside } = restoreDatabaseFile(from, databasePath, { replace: options.replace === 'true' });
  const summary = verifyDatabaseFile(databasePath);
  write(`Restored ${databasePath} from ${from}: ${summary.sessions} session(s), ${summary.observations} observation(s).\n`);
  if (movedAside.length > 0) write(`Moved the previous database aside: ${movedAside.join(', ')}\n`);
}

async function runRetain(databasePath: string, options: Options): Promise<void> {
  const days = Number(requireValue(options, 'older-than-days'));
  if (!Number.isSafeInteger(days) || days < 1) throw new Error('--older-than-days needs a whole number of days, at least 1.');
  const project = projectOf(options);
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const store = await openExisting(databasePath, 'retain');
  try {
    const candidates = store.retentionCandidates(project, cutoff);
    if (candidates.length === 0) {
      write(`No session in project ${project} ended before ${cutoff}. Nothing to delete.\n`);
      return;
    }
    const lines = candidates.map((candidate) => `  ${candidate.id}  ended ${candidate.endedAt}  ${candidate.observations} observation(s)\n`).join('');
    if (options.apply !== 'true') {
      write(`Sessions that ended before ${cutoff} in project ${project} (dry run, nothing deleted):\n${lines}`);
      write('Active sessions are never deleted by retention. Re-run with --apply to delete these. A backup is written first.\n');
      return;
    }
    const backupPath = `${databasePath}.before-retain-${stamp()}`;
    ensureOwnerOnlyFile(backupPath);
    store.backupTo(backupPath);
    const removed = store.applyRetention(project, cutoff);
    const observations = removed.reduce((sum, candidate) => sum + candidate.observations, 0);
    write(`Deleted ${removed.length} session(s) and ${observations} observation(s) from project ${project}:\n`);
    write(removed.map((candidate) => `  ${candidate.id}\n`).join(''));
    write(`Backup: ${backupPath}\n`);
  } finally {
    store.close();
  }
}

async function runDeleteSession(databasePath: string, options: Options): Promise<void> {
  const sessionId = requireValue(options, 'session-id');
  const project = projectOf(options);
  const store = await openExisting(databasePath, 'delete');
  try {
    if (!store.deleteSession(sessionId, project)) throw new Error(`No session ${sessionId} in project ${project}. Nothing was deleted.`);
    write(`Deleted session ${sessionId} and its observations, summaries and quarantined copies from project ${project}.\n`);
  } finally {
    store.close();
  }
}

async function runDeleteObservation(databasePath: string, options: Options): Promise<void> {
  const id = Number(requireValue(options, 'id'));
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('--id needs an observation ID, a positive whole number.');
  const project = projectOf(options);
  const store = await openExisting(databasePath, 'delete');
  try {
    if (!store.deleteObservation(id, project)) throw new Error(`No observation ${id} in project ${project}. Nothing was deleted.`);
    write(`Deleted observation ${id} from project ${project}. Its session and that session's summary were kept.\n`);
  } finally {
    store.close();
  }
}

export async function runLifecycleCommand(command: string, options: Options): Promise<void> {
  const { databasePathFromEnv } = await import('./factory.js');
  const databasePath = databasePathFromEnv();
  switch (command) {
    case 'export': return runExport(databasePath, options);
    case 'import': return runImport(databasePath, options);
    case 'backup': return runBackup(databasePath, options);
    case 'restore': return runRestore(databasePath, options);
    case 'retain': return runRetain(databasePath, options);
    case 'delete-session': return runDeleteSession(databasePath, options);
    case 'delete-observation': return runDeleteObservation(databasePath, options);
    default: throw new Error(`Unknown lifecycle command: ${command}`);
  }
}
