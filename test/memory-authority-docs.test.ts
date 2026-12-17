// MEM-020: this repository's docs must state the memory ownership set by ADR-ECO-009
// (agentic-sdlc-kit, accepted 2026-12-16), and must not repeat the ADR-0031 model it
// superseded, in which the Kit's `packages/memory` was the memory authority and this
// repository only supplied algorithms. A line passes when it names ADR-ECO-009 itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';

// Compiled to dist/test by `npm test`; also runnable from test/ directly.
const here = import.meta.dirname;
const root = resolve(here, basename(resolve(here, '..')) === 'dist' ? '../..' : '..');
const ADR = 'ADR-ECO-009';

const STALE_AUTHORITY: RegExp[] = [
  /packages\/memory\b/,
  /\b(?:only|sole|single) (?:authority for persisted memory|memory authority)\b/i,
  /\bsupplies algorithms\b/i,
  /\bsupplies no storage authority\b/i,
  /\b(?:source for port|algorithm source)\b/i,
];

/** Ownership statements INTEGRATION.md must carry, in these words. */
const REQUIRED = [
  'agent-memory-kit owns shared durable memory behind `MemoryPort`',
  'Agentic SDLC Kit decides when memory is used and keeps lifecycle evidence',
  'Nexum consumes memory through an adapter',
  'Agentic SDLC Kit keeps no second durable memory database',
];

function staleLines(markdown: string): string[] {
  return markdown
    .split('\n')
    .filter((line) => !line.includes(ADR) && STALE_AUTHORITY.some((re) => re.test(line)));
}

function docs(): string[] {
  const dir = join(root, 'docs');
  const files = readdirSync(dir, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith('.md'))
    .map((name) => join(dir, name));
  return [...files, join(root, 'README.md'), join(root, 'AGENTS.md')].sort();
}

test('MEM-020: the matcher flags the superseded ownership model', () => {
  assert.equal(staleLines('The Kit is the only authority for persisted memory.').length, 1);
  assert.equal(staleLines('This repository supplies algorithms. It supplies no storage authority.').length, 1);
  assert.equal(staleLines('| Persisted memory | Agentic SDLC Kit (`packages/memory`) |').length, 1);
  assert.equal(staleLines('ADR-0031 planned `packages/memory`; ADR-ECO-009 superseded it.').length, 0);
  assert.equal(staleLines('agent-memory-kit owns shared durable memory behind `MemoryPort`.').length, 0);
});

test('MEM-020: no doc states the superseded memory authority', () => {
  const found = docs().flatMap((file) =>
    staleLines(readFileSync(file, 'utf8')).map((line) => `${relative(root, file)}: ${line.trim().slice(0, 120)}`),
  );
  assert.deepEqual(found, []);
});

test('MEM-020: INTEGRATION.md states the ADR-ECO-009 ownership model', () => {
  const text = readFileSync(join(root, 'docs', 'INTEGRATION.md'), 'utf8');
  assert.ok(text.includes(ADR), 'INTEGRATION.md does not cite ADR-ECO-009');
  assert.deepEqual(
    REQUIRED.filter((statement) => !text.includes(statement)),
    [],
  );
});
