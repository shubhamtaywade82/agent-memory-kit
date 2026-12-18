// Shared helpers for the security regression tests. Not a test file: node --test runs only *.test.js.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** `node --import` argument that points the spawned kit's user scope at AMK_TEST_USER_HOME. */
export const USER_SCOPE_PRELOAD = pathToFileURL(fileURLToPath(new URL('./user-scope-preload.js', import.meta.url))).href;

/** Arguments for spawning a kit entry point with the test user scope. */
export function nodeArgs(script: string, ...rest: string[]): string[] {
  return ['--import', USER_SCOPE_PRELOAD, script, ...rest];
}

export const DUMMY_CREDENTIAL = 'amk-test-dummy-credential-7f3a9c';

export interface Listener { url: string; requests: Array<{ path: string; authorization: string | undefined }>; close(): Promise<void> }

/** A local HTTP listener that records every request it receives and answers 500. */
export async function startListener(respond?: (path: string) => { status: number; headers?: Record<string, string>; body?: string }): Promise<Listener> {
  const requests: Listener['requests'] = [];
  const server: Server = createServer((request, response) => {
    requests.push({ path: request.url ?? '', authorization: request.headers.authorization });
    request.resume();
    request.on('end', () => {
      const reply = respond?.(request.url ?? '') ?? { status: 500, body: 'no' };
      response.writeHead(reply.status, { 'content-type': 'application/json', ...(reply.headers ?? {}) });
      response.end(reply.body ?? '');
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener has no port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

export function runNode(script: string, options: { cwd: string; env: NodeJS.ProcessEnv; input: string }): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, nodeArgs(script), { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', fail);
    child.on('close', (status) => done({ status, stdout, stderr }));
    child.stdin.end(options.input);
  });
}

/**
 * An environment with no memory-kit settings and `home` as the user scope (through the preload), so no real user
 * configuration or data is read. HOME is set too; a test that sets a different HOME proves the kit ignores it.
 */
export function cleanEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, AMK_TEST_USER_HOME: home };
  for (const key of Object.keys(env)) {
    if (/^(AGENT_MEMORY_|MEMORY_|OLLAMA_)/.test(key)) delete env[key];
  }
  return { ...env, ...extra };
}


/** The data root the kit uses when the test preload points the user scope at `home`. */
export function testDataRoot(home: string): string {
  return `${home}/.local/share/agent-memory-kit`;
}

/** SHA-256 hex digest of a file on disk for read-only / fail-closed assertions. */
export function fileSha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
