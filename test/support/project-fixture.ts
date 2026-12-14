// A project initialised the way `agent-memory init` does it, under a scratch user home. Not a test file.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initProject, type CreatedProject } from '../../src/identity/resolve.js';
import { cleanEnv, testDataRoot } from './security-helpers.js';

/** Creates `root` if needed, writes its marker and binds it under `home`'s data root with an empty store. */
export function initTestProject(root: string, home: string): CreatedProject {
  mkdirSync(root, { recursive: true });
  return initProject({ cwd: root, dataRoot: testDataRoot(home) });
}

export interface TestProject extends CreatedProject {
  readonly home: string;
  /** A clean environment whose user scope is `home`. */
  readonly env: NodeJS.ProcessEnv;
  cleanup(): void;
}

/** A scratch user home and an initialised project next to it (the data root is never inside the project). */
export function scratchProject(prefix: string): TestProject {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const home = join(base, 'home');
  const created = initTestProject(join(base, 'project'), home);
  return { ...created, home, env: cleanEnv(home), cleanup: () => rmSync(base, { recursive: true, force: true }) };
}
