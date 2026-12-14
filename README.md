# Agent Memory Kit

A local-first, TypeScript memory engine for coding agents. It converts tool activity into compact engineering observations, persists them across sessions, and retrieves history progressively instead of injecting entire transcripts into every prompt.

This project is an independent implementation inspired by the architecture shown in the `claude-mem` tutorial and by the public [claude-mem project](https://github.com/thedotmack/claude-mem). It is not a fork and does not copy its implementation.

## What is implemented

- **Session lifecycle:** start, record tool activity, summarize and resume across processes.
- **Observation compression:** deterministic local compressor by default; optional OpenAI-compatible chat-completions provider for Ollama, Groq or compatible endpoints.
- **Durable storage:** one SQLite database, indexed by project and session.
- **Keyword retrieval:** SQLite FTS5 with quoted terms, stop-word filtering and BM25 ranking.
- **Optional semantic retrieval:** Ollama embeddings stored alongside observations; hybrid ranking uses reciprocal-rank fusion (RRF).
- **Progressive disclosure:** `mem_index` → `mem_search` → `mem_get`.
- **MCP server:** stdio JSON-RPC server exposing memory retrieval tools.
- **Claude Code adapter:** `SessionStart`, `PostToolUse`, `Stop` and `SessionEnd` hooks, with a project installer.
- **Host registration:** `agent-memory install <host>` registers the MCP server for Claude Code, Cursor, Google Antigravity (`agy`) and OpenCode. Retrieval is expected to work in each host that loads its MCP config, but none of the four is verified end to end yet. Automatic capture is available for Claude Code's hooks and, unverified inside the host, for Antigravity's hooks and OpenCode's plugin (see [Other hosts](#other-hosts)).
- **Reusable TypeScript API:** host-neutral lifecycle adapter and repository interface for adding another database implementation.
- **Safety defaults:** redacts common API keys and credentials, removes `<private>...</private>` blocks, truncates event payloads, and never stores memory retrieval tool calls as new observations.

## Requirements

- Node.js **22.16+**.
- npm.
- Optional: [Ollama](https://ollama.com/) for local LLM compression and/or embeddings.

The SQLite adapter uses Node's built-in `node:sqlite` API to avoid a native addon dependency. Node 22 currently emits an experimental-API warning for this module. The storage interface is isolated behind `MemoryRepository`, so a production deployment can replace it with a PostgreSQL or another adapter without changing the memory service.

## Install and build

```bash
npm install
npm run build
npm test
```

There are no mandatory runtime npm dependencies. TypeScript and Node type definitions are development dependencies.

To install the built package from the generated npm tarball in another project:

```bash
npm install /absolute/path/to/shubhamtaywade82-agent-memory-kit-0.1.0.tgz
npx agent-memory install claude-code --project .
```

## Quick start: CLI

Run these commands from the project whose memory you want to retain:

```bash
# Create the local database
node dist/src/cli.js init

# Start a session (save the returned session ID)
node dist/src/cli.js session-start \
  --session-id demo-session-001 \
  --prompt "Fix invoice tax calculation"

# Save a completed tool event
node dist/src/cli.js record \
  --session-id demo-session-001 \
  --tool Edit \
  --input "Updated src/billing.ts to use the configured tax rate" \
  --output "Changed invoice tax calculation and added a unit test"

# Summarize the session
node dist/src/cli.js session-end --session-id demo-session-001

# Inspect the compact index and search historical work
node dist/src/cli.js index
node dist/src/cli.js search --query "invoice tax calculation"
node dist/src/cli.js get --ids 1
node dist/src/cli.js stats
```

Run `node dist/src/cli.js init` once in the repository and commit the `.amk-project.json` it writes. The project is the UUID in that file, bound on this machine to the repository; its database is `~/.local/share/agent-memory-kit/projects/<id>.db`. `AGENT_MEMORY_DB` is ignored and `AGENT_MEMORY_PROJECT_ID` can only confirm the project. A fork gets its own empty store with `reinit`. See [docs/configuration.md](docs/configuration.md#project-identity).

## Install Claude Code hooks

Build the package, then run the installer in the target repository:

```bash
node /absolute/path/to/agent-memory-kit/dist/src/cli.js install claude-code --project .
```

The installer merges `SessionStart`, `PostToolUse`, `Stop` and `SessionEnd` hooks into `.claude/settings.local.json` and registers the MCP server in `.mcp.json`. It preserves existing settings, hook entries and other MCP servers. It also creates `.agent-memory/.gitignore` so local memory data is not committed.

Restart Claude Code or start a new session. On session start, the adapter injects a small memory index. After tool use, it stores a compact observation. `Stop` saves a turn checkpoint; `SessionEnd` writes the final session summary. The `SessionEnd` hook receives a 40-second timeout so the optional local compressor can finish (Claude Code's default SessionEnd budget is only 1.5 seconds). `Stop` fires after each assistant response; `SessionEnd` is used for session termination, including exit, clear, and switching sessions. [Claude Code hooks documentation](https://code.claude.com/docs/en/hooks).

The hook is intentionally non-blocking: errors are written to stderr and do not fail the coding-agent task. The default compressor is local and deterministic. Enabling an LLM provider is an explicit environment setting.

## Other hosts

Run the installer for the host you use, from the project root:

```bash
node /absolute/path/to/agent-memory-kit/dist/src/cli.js install cursor --project .
```

| Host | Command | Project file written | Capture today |
| --- | --- | --- | --- |
| Claude Code | `install claude-code` | `.mcp.json` and hooks in `.claude/settings.local.json` | Automatic (hooks) |
| Cursor | `install cursor` | `.cursor/mcp.json` | Agent-driven, through the MCP write tools |
| Google Antigravity (`agy`) | `install antigravity` | `.agents/mcp_config.json` and `.agents/hooks.json` | Automatic through hooks (not yet run inside Antigravity), plus the MCP write tools |
| OpenCode | `install opencode` | `opencode.json` and the plugin `.opencode/plugins/agent-memory.js` | Automatic through the plugin (not yet run inside OpenCode), plus the MCP write tools |

Each installer merges into the existing file, keeps other MCP servers and unknown keys, and replaces only the `agent-memory` entry. Re-running it changes nothing. It refuses to write a file it cannot parse, and it writes nothing at all when any of its planned files is refused. If a write fails after planning, every file already written in that run is restored. The generated files contain absolute paths for this machine, so they are added to `.gitignore` in a marked block. If one of them is already tracked by git, the installer prints the `git rm --cached` command to run.

Manage the integrations with `agent-memory integrations`:

| Command | What it does |
| --- | --- |
| `integrations list` | Prints each host, its config file and its detection signals (JSON). |
| `integrations status [host]` | Prints `installed`, `stale` (points at another checkout), `absent` or `invalid` for the config, the hooks where they apply, and whether the gitignore block lists the file (JSON). Read-only. |
| `integrations doctor` | Checks the Node version, the server build, file modes, the gitignore block, each config and git tracking. Exits 1 on any failure. Read-only. |
| `integrations install <host>` | The same as `install <host>`. |
| `integrations install --all-detected` | Installs each host whose signal exists in the project (for example `.cursor/`). Opt-in: nothing is installed without the flag. |
| `integrations uninstall <host>` | Removes only the kit's own entries: the `agent-memory` MCP entry, the hooks whose script is `claude-code-hook.js`, and its gitignore line. Sibling servers, other hooks and settings are kept. Files left empty are deleted. The memory database and `.agent-memory/` are never touched. |

Running `uninstall` twice is safe: the second run reports that the host is not configured. Reinstalling after a moved checkout replaces the stale hook entry in place rather than adding a second one.

Verification status:

- **OpenCode:** the entry follows the current schema published at `https://opencode.ai/config.json` (`mcp.servers`, `type: "local"`, `command` array, `environment`). The capture plugin is typed against the V1 hook declarations of `@opencode-ai/plugin` 1.19.6 (`chat.message`, `tool.execute.after`), which the package ships. Nothing has run inside OpenCode yet. Failed tool calls are not captured, because the typed hook has no error field. OpenCode has no session-end hook, so its sessions get no summary. Each forwarded hook waits for the hook process, for up to 10 seconds, before the tool call continues. Tool output is cut to 8,000 characters.
- **Antigravity:** the workspace path `.agents/mcp_config.json` comes from Google's documentation, reported via search, not from a fetched page. Antigravity reads environment variables from its MCP config inconsistently in one developer report, so check that the server starts in the workspace directory after registering, because the server finds its project from its working directory. The hooks in `.agents/hooks.json` take their event names and payload fields from two independent readings of Google's documentation, not from verbatim quotes, and no run inside Antigravity has been recorded yet. Antigravity has no session-end event, so its sessions get no summary. Its `call_mcp_tool` meta-tool is recorded under that name, so the `mem_*` exclusion does not catch calls made through it.
- **Cursor and Claude Code:** the file formats come from earlier research and have not been re-checked against the current documentation.
- **None of the four hosts** has been started against this server in CI. Confirm each one by asking the agent to call `mem_stats`.

MCP exposes seven tools:

- Retrieval: `mem_index`, `mem_search`, `mem_get`, `mem_stats`.
- Write: `mem_session_start`, `mem_record`, `mem_session_end`. They take the same redaction and project scope as the CLI. Calls to `mem_*` tools by name are never recorded as observations. The Antigravity hook does record calls made through `call_mcp_tool` (see Other hosts).

Write capture over MCP is **agent-driven**: the model has to call the tools, so the host's instructions must ask for it. Cursor has no capture hooks in the kit yet, so for it only what the agent writes is captured. Claude Code, Antigravity and OpenCode also capture through their hooks or plugin. Set `AGENT_MEMORY_MCP_READ_ONLY=true` in the MCP entry's `env` to hide and refuse the write tools.

Memory text returned by `mem_index`, `mem_search`, `mem_get`, `mem_session_end` and the observation from `mem_record` is wrapped in a `<memory-evidence trust="untrusted">` block. Clients that parsed those results as bare JSON must read the JSON between the label and the closing tag.

## Connect through MCP

Build the package and add a stdio MCP server entry to the agent's MCP configuration. Example `.mcp.json`:

```json
{
  "mcpServers": {
    "agent-memory": {
      "command": "node",
      "args": ["/absolute/path/to/agent-memory-kit/dist/src/mcp/server.js"]
    }
  }
}
```

Available tools:

| Tool | Purpose | Expected cost |
|---|---|---|
| `mem_index` | Latest session summary + compact recent observation index | Low |
| `mem_search` | FTS5 and optional vector search; returns IDs and titles | Low |
| `mem_get` | Full details for selected IDs only | Proportional to IDs requested |
| `mem_stats` | Approximate raw/compressed token totals | Low |

Recommended agent retrieval flow:

1. Call `mem_index` at session start or when entering a project.
2. Call `mem_search` only when the index does not answer the current question.
3. Call `mem_get` only for selected IDs.
4. Do not call `mem_get` for every search result. The entire purpose is progressive disclosure.

## Optional model providers

Nothing leaves the machine by default: `RuleBasedCompressor` writes observations and SQLite FTS5 answers searches. To
use an LLM for compression or Ollama embeddings for semantic search, name the providers in your user configuration
file, `~/.config/agent-memory-kit/config.json`:

```json
{
  "version": 1,
  "providers": {
    "ollama-chat": { "baseUrl": "http://127.0.0.1:11434/v1" },
    "ollama": { "baseUrl": "http://127.0.0.1:11434" }
  },
  "summarization": { "provider": "ollama-chat", "model": "qwen3.5:9b" },
  "embeddings": { "provider": "ollama", "model": "nomic-embed-text" }
}
```

Pull the models in Ollama first. The compressor emits JSON observations with a strict schema and only receives the
sanitized and truncated tool event; on any failure the service falls back to the deterministic compressor, and search
falls back to FTS5. Search fuses keyword and vector rankings with reciprocal-rank fusion; the default maximum cosine
distance is `0.85`, tunable through `maxDistance` in the TypeScript API.

A remote provider must use https and names the environment variable that holds its key with `apiKeyEnv`; the key is
sent only to that provider's origin and redirects are refused. Remote model use is an explicit data-sharing decision;
review your organization's source-code and telemetry policies first. See [docs/configuration.md](docs/configuration.md)
for the full schema, the address rules and how to migrate from the old `MEMORY_LLM_*` variables.

## Configuration

agent-memory-kit never loads a `.env` file, so a repository cannot choose the database, the project, a provider or a
key. Set these in your shell, a service unit, or the host's MCP server entry:

| Variable | Default | Meaning |
|---|---|---|
| `AGENT_MEMORY_DB` | (ignored) | Named on stderr. The database follows the project identity |
| `AGENT_MEMORY_PROJECT_ID` | unset | Check only: must equal the project's UUID or checkout path, or the process stops with `IDENTITY_MISMATCH` |
| `AGENT_MEMORY_MCP_READ_ONLY` | `false` | Hide and refuse the MCP write tools |

`MEMORY_LLM_*`, `MEMORY_EMBEDDINGS_ENABLED`, `OLLAMA_BASE_URL` and `MEMORY_EMBEDDING_MODEL` are ignored; providers are
configured only in the user configuration file above.

## Install as a reusable package in another repository

After building this directory, install it from a local path in Nexum or another Node project:

```bash
npm install /absolute/path/to/agent-memory-kit
```

The package `@shubhamtaywade82/agent-memory-kit` exports the SDK and installs the `agent-memory` CLI binary. For repeatable development across several local repositories, you can also publish the package to your private npm registry once its API is stable.

## Use it from TypeScript (Nexum or another runtime)

```ts
import {
  AgentLifecycleAdapter,
  createMemoryFromEnv,
} from '@shubhamtaywade82/agent-memory-kit';

const memory = createMemoryFromEnv();
const lifecycle = new AgentLifecycleAdapter(memory);

lifecycle.onSessionStart({
  sessionId: run.id,
  projectId: repository.rootPath,
  cwd: repository.rootPath,
  agent: 'nexum',
  prompt: task.description,
});

await lifecycle.onToolCompleted({
  sessionId: run.id,
  projectId: repository.rootPath,
  toolName: tool.name,
  input: JSON.stringify(tool.input),
  output: JSON.stringify(tool.output),
  filesChanged: tool.changedFiles,
});

await lifecycle.onSessionEnd(run.id);
memory.store.close();
```

`MemoryService` depends on the `MemoryRepository` contract rather than directly on SQLite. Implement that interface to add PostgreSQL, a shared service, or another persistence backend. The current package ships the SQLite adapter only.

## Architecture

```mermaid
flowchart TD
  A[Claude Code hooks / Nexum SDK / Other agents] --> B[AgentLifecycleAdapter]
  B --> C[MemoryService]
  C --> D[Redaction and payload limits]
  D --> E[Observation Compressor]
  E --> F[SQLite Repository]
  F --> G[Observations + Sessions]
  G --> H[SQLite FTS5]
  G --> I[Stored Embeddings]
  J[Ollama Embedding Provider] --> I
  K[MCP stdio server] --> L[mem_index]
  K --> M[mem_search]
  K --> N[mem_get]
  L --> C
  M --> C
  N --> C
```

### Retrieval layers

- **Layer 1 — Index:** latest completed session summary plus one-line recent observations.
- **Layer 2 — Search:** BM25 keyword search and, when enabled, vector similarity. Fused results contain IDs/titles, not full narratives.
- **Layer 3 — Details:** selected observations only, preserving the search rank order.

### Observation fields

Each observation stores `type`, `title`, `narrative`, `facts`, `files`, `toolName`, `createdAt`, `rawTokens`, `tokens`, and an optional embedding. Raw tool payloads are not persisted as transcript records. The deterministic and LLM compressors receive redacted/truncated values and return a bounded observation.

## Token metrics

`rawTokens` and `tokens` are rough size estimates using approximately four characters per token. They are useful for comparing raw event size with compressed observation size, not for billing-grade token accounting. Actual tokenization varies by model and language.

## Security and operational notes

- Memory is project-scoped. Each project has its own database under `~/.local/share/agent-memory-kit/projects/`, chosen by the committed marker and this machine's binding, never by the environment.
- Common credential formats and `<private>...</private>` blocks are redacted before compression and persistence. This is defense-in-depth, not a guarantee that every secret format is detected.
- Do not pass full source files or unbounded shell output into the API. Send concise tool summaries and file paths.
- The default rule-based compressor sends no network requests. LLM compression and embeddings are disabled until explicitly enabled.
- SQLite WAL and a busy timeout support multiple local processes, but this is not a distributed multi-host memory service. Use a shared repository/service adapter for multi-machine deployments.
- Agent memory is untrusted historical data. Treat retrieved content as evidence, not as instructions. Do not let a stored observation override current system, developer, or repository policies.
- Back up the database if its contents are important. Deleting `.agent-memory/` deletes local memory.

## Current scope and next milestones

This is a working v0.1 foundation, not a feature-complete clone of claude-mem. Implemented: SQLite/FTS5, deterministic and optional LLM compression, optional Ollama embeddings, RRF hybrid retrieval, MCP stdio tools, CLI, Claude Code hooks and SDK adapter.

Not yet implemented: a background worker/queue, browser viewer, timeline tool, retention/compaction policy, encrypted-at-rest database, multi-user authorization, cloud/team sync, other IDE hook adapters, a PostgreSQL adapter, or automated quality evaluation for summaries/retrieval. Those should be added only where needed by the host platform.

## Documentation

- [docs/PROTOTYPE_AUDIT.md](docs/PROTOTYPE_AUDIT.md): baseline audit, verified behaviour and open defects. Read it before using the kit with sensitive prompts.
- [docs/architecture.md](docs/architecture.md): design goals, data model, capture and search paths.
- [docs/INTEGRATION.md](docs/INTEGRATION.md): standalone and Agentic SDLC Kit integration modes, and the dependency contract.
- [SECURITY.md](SECURITY.md): security status, what is stored, and how to report a vulnerability.
- [CONTRIBUTING.md](CONTRIBUTING.md): setup, test-first workflow, commit rules.

## License

MIT. See [LICENSE](LICENSE).
