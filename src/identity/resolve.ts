// Project identity resolution (R6, DM-2; §8e of the shared-memory design).
//
// Invariants:
// - One identity per process. It comes from the committed marker plus this machine's binding, never from a path, an
//   agent name, a namespace, a caller-supplied id or any environment variable.
// - A mismatch, a suspected fork, a database without a binding, and an unreadable marker or registry all fail closed
//   before a database is opened. None of them is replaced by an empty store.
// - Only the user's terminal commands create (init), reinit or rebind. The MCP server, hooks and MemoryPort only
//   resolve; on first use of a committed marker they record the binding for this machine.
//
// | State          | Condition                                                 | Result                   |
// | Bound          | binding exists and the fingerprint matches                | open the database        |
// | First use      | marker present, no binding and no database                | bind, create empty store |
// | Unbound        | no marker                                                 | IDENTITY_UNBOUND         |
// | Fork suspected | same root commit, origin differs, appears or disappears   | IDENTITY_FORK_SUSPECTED  |
// | Copied marker  | root commit (or real path) differs                        | IDENTITY_MISMATCH        |
// | Inconsistent   | database without binding, or registry/marker unreadable   | IDENTITY_BINDING_CORRUPT |

import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { MemoryError } from '../core/errors.js';
import { resolveProjectRoot } from '../core/project-identity.js';
import { userDataRoot } from '../config/user-scope.js';
import { acquireProjectLock } from './project-lock.js';
import { MemoryStore } from '../storage/sqlite-store.js';
import { createMarker, MARKER_FILE, readMarker, replaceMarker } from './marker.js';
import { computeFingerprint, describeFingerprint, type Fingerprint } from './fingerprint.js';
import { readRegistry, withBinding, writeRegistry, type Binding } from './bindings.js';

export interface IdentityOptions {
  readonly cwd: string;
  /** Defaults to the user data root (~/.local/share/agent-memory-kit under the account's home). */
  readonly dataRoot?: string;
  /**
   * A project id the caller expects, such as AGENT_MEMORY_PROJECT_ID from an older server entry. It is checked, never
   * used: it must equal the resolved id, or the checkout root that older installers wrote. Anything else is refused.
   */
  readonly expectedProjectId?: string;
  /** When false, a first use is reported but not recorded (read-only opens). Defaults to true. */
  readonly recordFirstUse?: boolean;
}

export interface ResolvedIdentity {
  readonly projectId: string;
  readonly root: string;
  readonly dataRoot: string;
  readonly databasePath: string;
  readonly state: 'bound' | 'first-use';
  readonly fingerprint: Fingerprint;
}

interface Location { readonly root: string; readonly isGit: boolean }

/** The project root: the nearest git checkout; outside git, the nearest directory holding a marker, else the cwd. */
function locate(cwd: string): Location {
  const start = realpathSync(resolve(cwd));
  const checkout = resolveProjectRoot(start);
  if (existsSync(join(checkout, '.git'))) return { root: checkout, isGit: true };
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, MARKER_FILE))) return { root: dir, isGit: false };
    if (dirname(dir) === dir) return { root: start, isGit: false };
  }
}

function databasePathFor(dataRoot: string, projectId: string): string {
  return join(dataRoot, 'projects', `${projectId}.db`);
}

/** Throws when `current` does not match the bound fingerprint. */
function compare(projectId: string, root: string, bound: Fingerprint, current: Fingerprint): void {
  const hint = 'If this checkout should share that memory, run `agent-memory rebind` in a terminal; to start a separate store, run `agent-memory reinit`.';
  if (bound.kind !== current.kind || (bound.kind === 'path' && current.kind === 'path' && bound.path !== current.path)
    || (bound.kind === 'git' && current.kind === 'git' && bound.rootCommit !== current.rootCommit)) {
    throw new MemoryError('IDENTITY_MISMATCH', `the marker in ${root} names project ${projectId}, which this machine binds to ${describeFingerprint(bound)}; this checkout is ${describeFingerprint(current)}. Nothing was read. ${hint}`);
  }
  if (bound.kind === 'git' && current.kind === 'git' && bound.remote !== current.remote) {
    throw new MemoryError('IDENTITY_FORK_SUSPECTED', `${root} has the history of project ${projectId} but origin ${current.remote ?? '(none)'}, not ${bound.remote ?? '(none)'}. It may be a fork, so its parent's memory was not opened. ${hint}`);
  }
}

export function resolveIdentity(options: IdentityOptions): ResolvedIdentity {
  const { root, isGit } = locate(options.cwd);
  const marker = readMarker(root);
  if (!marker) {
    throw new MemoryError('IDENTITY_UNBOUND', `${root} has no ${MARKER_FILE}. Memory is off for it until you run \`agent-memory init\` there in a terminal.`);
  }
  const projectId = marker.projectId;
  if (options.expectedProjectId !== undefined && options.expectedProjectId !== projectId && options.expectedProjectId !== root) {
    throw new MemoryError('IDENTITY_MISMATCH', `AGENT_MEMORY_PROJECT_ID does not match the project resolved for ${root}. The variable can only confirm the project, not choose it. Nothing was read.`);
  }
  const fingerprint = computeFingerprint(root, isGit);
  const dataRoot = options.dataRoot ?? userDataRoot();
  const databasePath = databasePathFor(dataRoot, projectId);
  let registry = readRegistry(dataRoot);
  let binding = registry.bindings[projectId];
  if (!binding && existsSync(databasePath)) {
    // A concurrent first use may have created the database just after its binding: read once more.
    registry = readRegistry(dataRoot);
    binding = registry.bindings[projectId];
    if (!binding) {
      throw new MemoryError('IDENTITY_BINDING_CORRUPT', `${databasePath} exists but ${join(dataRoot, 'bindings.json')} has no binding for project ${projectId}. Nothing was opened.`);
    }
  }
  if (binding) {
    compare(projectId, root, binding.fingerprint, fingerprint);
    if (!binding.pathsSeen.includes(root) && options.recordFirstUse !== false) {
      try {
        writeRegistry(dataRoot, withBinding(readRegistry(dataRoot), projectId, { ...binding, pathsSeen: [...binding.pathsSeen, root] }));
      } catch {
        // pathsSeen is informational; failing to record it must not block access to a matching project.
      }
    }
    return { projectId, root, dataRoot, databasePath, state: 'bound', fingerprint };
  }
  if (options.recordFirstUse !== false) {
    writeRegistry(dataRoot, withBinding(registry, projectId, newBinding(projectId, fingerprint, root)));
  }
  return { projectId, root, dataRoot, databasePath, state: 'first-use', fingerprint };
}

function newBinding(projectId: string, fingerprint: Fingerprint, root: string): Binding {
  return { fingerprint, database: `${projectId}.db`, boundAt: new Date().toISOString(), pathsSeen: [root] };
}

export interface CreatedProject {
  readonly projectId: string;
  readonly root: string;
  readonly markerPath: string;
  readonly databasePath: string;
}

function bindAndCreate(projectId: string, root: string, isGit: boolean, dataRoot: string): CreatedProject {
  const fingerprint = computeFingerprint(root, isGit);
  const registry = readRegistry(dataRoot);
  const databasePath = databasePathFor(dataRoot, projectId);
  if (registry.bindings[projectId] || existsSync(databasePath)) {
    throw new MemoryError('IDENTITY_BINDING_CORRUPT', `project ${projectId} already has a binding or database in ${dataRoot}.`);
  }
  writeRegistry(dataRoot, withBinding(registry, projectId, newBinding(projectId, fingerprint, root)));
  new MemoryStore(databasePath, { heldLock: acquireProjectLock(databasePath, 'shared'), projectId }).close();
  return { projectId, root, markerPath: join(root, MARKER_FILE), databasePath };
}

/** `agent-memory init`: a new marker, its binding and an empty store. Refuses when the project already has a marker. */
export function initProject(options: { cwd: string; dataRoot?: string }): CreatedProject {
  const { root, isGit } = locate(options.cwd);
  if (readMarker(root)) {
    throw new Error(`${join(root, MARKER_FILE)} already exists, so this project is already initialised. Use \`agent-memory reinit\` to give it a new, empty store.`);
  }
  const dataRoot = options.dataRoot ?? userDataRoot();
  readRegistry(dataRoot);
  const marker = createMarker(root);
  return bindAndCreate(marker.projectId, root, isGit, dataRoot);
}

/**
 * `agent-memory reinit`: a new project id for this checkout, with a new, empty store. Nothing is copied from the
 * previous id, and the previous id's binding and database are left exactly as they were.
 */
export function reinitProject(options: { cwd: string; dataRoot?: string }): CreatedProject {
  const { root, isGit } = locate(options.cwd);
  if (!readMarkerLenient(root)) {
    throw new Error(`${root} has no ${MARKER_FILE}. Use \`agent-memory init\` instead.`);
  }
  const dataRoot = options.dataRoot ?? userDataRoot();
  readRegistry(dataRoot);
  const marker = replaceMarker(root);
  return bindAndCreate(marker.projectId, root, isGit, dataRoot);
}

/** reinit also repairs an invalid marker, so it only needs the file to exist. */
function readMarkerLenient(root: string): boolean {
  return existsSync(join(root, MARKER_FILE));
}

export interface RebindResult { readonly changed: boolean; readonly projectId: string; readonly message: string }

/**
 * `agent-memory rebind`: binds this checkout's fingerprint to its marker's existing project, so it shares that
 * project's memory. It changes nothing unless `confirm` returns true; the CLI asks in an interactive terminal only.
 * There is no MCP tool, hook or MemoryPort path to it.
 */
export async function rebindProject(options: {
  cwd: string; dataRoot?: string; confirm: (prompt: string) => Promise<boolean>;
}): Promise<RebindResult> {
  const { root, isGit } = locate(options.cwd);
  const marker = readMarker(root);
  if (!marker) throw new Error(`${root} has no ${MARKER_FILE}. Use \`agent-memory init\` instead.`);
  const dataRoot = options.dataRoot ?? userDataRoot();
  const registry = readRegistry(dataRoot);
  const binding = registry.bindings[marker.projectId];
  if (!binding) throw new Error(`project ${marker.projectId} has no binding on this machine, so there is nothing to rebind. Opening it binds it.`);
  const fingerprint = computeFingerprint(root, isGit);
  if (JSON.stringify(binding.fingerprint) === JSON.stringify(fingerprint)) {
    return { changed: false, projectId: marker.projectId, message: `${root} already matches project ${marker.projectId}.` };
  }
  const prompt = `Project ${marker.projectId} is bound to ${describeFingerprint(binding.fingerprint)}.\n`
    + `Rebind it to ${describeFingerprint(fingerprint)} (${root})?\n`
    + 'This checkout will then read and write that project\'s stored memory. The previous checkout will be refused until it is rebound.';
  if (!await options.confirm(prompt)) {
    return { changed: false, projectId: marker.projectId, message: 'Rebind cancelled. Nothing was changed.' };
  }
  writeRegistry(dataRoot, withBinding(readRegistry(dataRoot), marker.projectId, {
    ...binding, fingerprint, pathsSeen: [...new Set([...binding.pathsSeen, root])],
  }));
  return { changed: true, projectId: marker.projectId, message: `${root} is now bound to project ${marker.projectId}.` };
}
