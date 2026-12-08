#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMemoryFromEnv } from './factory.js';
import { safeStringify } from './core/redaction.js';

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
  process.stdout.write(`Agent Memory Kit\n\nCommands:\n  init\n  session-start --session-id ID --prompt TEXT [--project ID]\n  record --session-id ID --tool TOOL --input TEXT --output TEXT [--project ID]\n  session-end --session-id ID\n  index [--project ID]\n  search --query TEXT [--project ID] [--limit 5]\n  get --ids 1,2,3\n  stats [--project ID]\n  mcp\n  install claude-code [--project PATH]\n\nEnvironment:\n  AGENT_MEMORY_DB=.agent-memory/memory.db\n  AGENT_MEMORY_PROJECT_ID=<project scope, defaults to cwd>\n  MEMORY_LLM_ENABLED=true (explicit opt-in to observation compression via OpenAI-compatible endpoint)\n  MEMORY_LLM_BASE_URL=http://127.0.0.1:11434/v1\n  MEMORY_LLM_MODEL=qwen3.5:9b\n  MEMORY_EMBEDDINGS_ENABLED=true (explicit opt-in to Ollama semantic search)\n  MEMORY_EMBEDDING_MODEL=nomic-embed-text\n`);
}

function installClaudeCode(projectPath: string): void {
  const root = resolve(projectPath);
  const settingsPath = join(root, '.claude', 'settings.local.json');
  mkdirSync(join(root, '.claude'), { recursive: true });
  let settings: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    const parsed: unknown = JSON.parse(readFileSync(settingsPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${settingsPath} must contain a JSON object`);
    settings = parsed as Record<string, unknown>;
  }
  const existingHooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks as Record<string, unknown> : {};
  const cliPath = fileURLToPath(import.meta.url);
  const hookPath = join(resolve(cliPath, '..'), 'adapters', 'claude-code-hook.js');
  const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(hookPath)}`;
  const hooks = ['SessionStart', 'PostToolUse', 'Stop', 'SessionEnd'];
  for (const hookName of hooks) {
    const current = Array.isArray(existingHooks[hookName]) ? existingHooks[hookName] as unknown[] : [];
    const alreadyInstalled = current.some((entry) => JSON.stringify(entry).includes(hookPath));
    if (!alreadyInstalled) {
      // SessionEnd has a 1.5s default budget. Raise this hook's budget so the
      // optional local compressor (30s request timeout) can finish its final summary.
      const hook = hookName === 'SessionEnd'
        ? { type: 'command', command, timeout: 40 }
        : { type: 'command', command };
      current.push({ hooks: [hook] });
      existingHooks[hookName] = current;
    }
  }
  settings.hooks = existingHooks;
  writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  const ignorePath = join(root, '.agent-memory', '.gitignore');
  mkdirSync(join(root, '.agent-memory'), { recursive: true });
  writeFileSync(ignorePath, '*\n!.gitignore\n', 'utf8');
  process.stdout.write(`Installed Claude Code memory hooks in ${settingsPath}\n`);
  process.stdout.write('Restart Claude Code or start a new session. Existing hooks were preserved.\n');
}

async function main(): Promise<void> {
  const { positional, options } = parseArgs(process.argv.slice(2));
  const command = positional[0] ?? 'help';
  if (command === 'help' || command === '--help' || command === '-h') return help();
  if (command === 'install' && positional[1] === 'claude-code') return installClaudeCode(options.project ?? process.cwd());
  if (command === 'mcp') {
    await import('./mcp/server.js');
    return;
  }
  const memory = createMemoryFromEnv();
  const projectId = options.project ?? process.env.AGENT_MEMORY_PROJECT_ID ?? process.cwd();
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
      case 'stats':
        process.stdout.write(`${JSON.stringify(memory.tokenTotals(projectId), null, 2)}\n`);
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
