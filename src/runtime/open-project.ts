// Opens the memory of the project a process is working in. The MCP server, every hook and the CLI go through here.
//
// The project is resolved from the working directory's marker and this machine's binding (R6). The process
// environment cannot choose it: AGENT_MEMORY_PROJECT_ID is only compared with the resolved id, and AGENT_MEMORY_DB is
// ignored, because a host's MCP entry (or a project .mcp.json entry that replaces it) can set any variable. The
// database is always <user data root>/projects/<project id>.db.

import { createMemory, type CreateMemoryOptions } from '../factory.js';
import type { MemoryService } from '../core/memory-service.js';
import { resolveIdentity, type ResolvedIdentity } from '../identity/resolve.js';
import { MemoryError } from '../core/errors.js';
import { acquireProjectLock } from '../identity/project-lock.js';

export interface OpenProjectOptions {
  readonly cwd: string;
  readonly readOnly?: boolean;
  /** A project id the caller was told to expect (a CLI --project flag). Checked like AGENT_MEMORY_PROJECT_ID. */
  readonly expectedProjectId?: string;
  readonly warn?: (line: string) => void;
  readonly dataRoot?: string;
}

export interface OpenedProject {
  readonly identity: ResolvedIdentity;
  readonly memory: MemoryService;
}

const warned = new Set<string>();

export function openProjectMemory(options: OpenProjectOptions): OpenedProject {
  const warn = options.warn ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  if (process.env.AGENT_MEMORY_DB !== undefined && !warned.has('db')) {
    warned.add('db');
    warn('agent-memory: ignored AGENT_MEMORY_DB. The database location comes from the project identity and the user data root (see docs/configuration.md).');
  }
  const fromEnv = process.env.AGENT_MEMORY_PROJECT_ID;
  const identity = resolveIdentity({
    cwd: options.cwd,
    recordFirstUse: options.readOnly !== true,
    ...(fromEnv !== undefined ? { expectedProjectId: fromEnv } : {}),
    ...(options.dataRoot ? { dataRoot: options.dataRoot } : {}),
  });
  const flag = options.expectedProjectId;
  if (flag !== undefined && flag !== identity.projectId && flag !== identity.root) {
    throw new MemoryError('IDENTITY_MISMATCH', `--project does not match the project resolved for ${identity.root}. It can only confirm the project, not choose it. Nothing was read.`);
  }
  // A shared lock for as long as the store is open: a migration or rollback of this project's memory cannot start
  // while it is held, and this open fails (PROJECT_LOCKED) while one is running. Released when the store closes or the
  // process exits.
  const heldLock = acquireProjectLock(identity.databasePath, 'shared');
  const factoryOptions: CreateMemoryOptions & { databasePath: string; heldLock: { release(): void }; projectId?: string } = {
    databasePath: identity.databasePath,
    readOnly: options.readOnly === true,
    warn,
    heldLock,
    projectId: identity.projectId,
  };
  try {
    return { identity, memory: createMemory(factoryOptions) };
  } catch (error) {
    // The store releases the lock when it fails or closes; this covers a failure before or after it opens.
    heldLock.release();
    throw error;
  }
}
