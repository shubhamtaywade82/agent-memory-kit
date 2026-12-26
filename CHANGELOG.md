# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/) while below 1.0.0.

## [Unreleased]

### Security

- A `.env` file in the working directory is no longer loaded. It could choose the database, the project, a provider and an API key for every hook and MCP server started in that repository. Memory-kit variables found there are named on stderr and ignored; values are never printed.
- Model providers come only from the user configuration file `~/.config/agent-memory-kit/config.json`, which must be owned by the user and not writable by others. `MEMORY_LLM_ENABLED`, `MEMORY_LLM_BASE_URL`, `MEMORY_LLM_MODEL`, `MEMORY_LLM_API_KEY`, `MEMORY_EMBEDDINGS_ENABLED`, `OLLAMA_BASE_URL` and `MEMORY_EMBEDDING_MODEL` are ignored. Migration: docs/configuration.md. **Breaking** for setups that enabled providers through the environment.
- Provider requests go through a guarded client: https (plain http for loopback only), no credentials or query in the URL, every resolved address checked at connect time against loopback, private, link-local and metadata ranges, redirects refused, a 4 MiB response cap. A key is read from the variable the configuration names with `apiKeyEnv` and sent only to that provider's origin. Errors carry the status code only, never the response body.
- `AgentMemoryPort` is bound to one project. A `namespace` naming another project is refused with `PROJECT_SCOPE_DENIED` instead of returning that project's records. **Breaking** for callers that used `namespace` to read another project.
- Providers may again be any `https` host named in the user configuration, and `allowPrivateNetwork` (off by default) is accepted again. A change on `main` had refused every host except loopback. Link-local and metadata addresses stay refused in every case.
- `MemoryStore.addObservation` refuses an observation whose session does not exist or belongs to another project.
- **Project identity (R6).** The project is the UUID in a committed `.amk-project.json`, bound on each machine to the repository's root commit and normalised `origin` in `~/.local/share/agent-memory-kit/bindings.json`. Its database is `~/.local/share/agent-memory-kit/projects/<id>.db`. A fork, a copy or any checkout whose fingerprint does not match is refused with `IDENTITY_FORK_SUSPECTED` or `IDENTITY_MISMATCH` before a database is opened. New commands: `init`, `reinit` (new id, empty store, parent untouched) and `rebind` (interactive terminal only). Git runs with every `GIT_*` variable removed. **Breaking:** memory is off in a project until it has a marker; existing data stays in the old file (see below).
- `AGENT_MEMORY_DB` is ignored by the hooks, the MCP server and the CLI. `AGENT_MEMORY_PROJECT_ID` and `--project` only confirm the project: any other value stops with `IDENTITY_MISMATCH`. A project-scoped `.mcp.json` entry can set any environment variable, and could use these two to read or write another project's memory. **Breaking** for setups that set them to choose a database or project.
- Installers no longer write `AGENT_MEMORY_PROJECT_ID` or `AGENT_MEMORY_DB` into host MCP entries or the OpenCode plugin. Existing entries show as `stale` until reinstalled.
- The user configuration and data directories come from the operating-system account's home directory, not `HOME`, so an MCP entry that sets `HOME` cannot substitute a provider configuration.
- **Database states (R5).** An empty file, a file that is not SQLite, a truncated file, and a SQLite file without the kit's tables fail with `STORE_CORRUPT` and are left unchanged; an empty file is no longer initialised over. A new database is built under a temporary name and linked into place. A read-only open (`AGENT_MEMORY_MCP_READ_ONLY=true`) never migrates and reports `MIGRATION_REQUIRED`. All pending migration steps run in one transaction, so a failed upgrade leaves the previous version and every row as they were (`MIGRATION_FAILED`). Errors carry stable codes (`MemoryError.code`).
- `AgentMemoryPort.recall` returns `review_status: 'pending'` for every record. It used to return `accepted` for captured tool events that nobody reviewed. **Breaking** for callers that filter on `accepted`.
- `AgentMemoryPort` takes a required `reviewer`: the host's identity for the decisions it commits. `commit` used to attribute every decision to the constant `'memory-port'`, which is not a reviewer. The port refuses an empty reviewer when it is built, and a caller cannot set one per record. **Breaking** for callers that construct the port without one.

### Added

- `agent-memory migrate-identity [--dry-run] [--legacy-db PATH] [--map ID]...` reports, per legacy project id in the old `<checkout>/.agent-memory/memory.db`, the session and observation counts, whether they would move to this project and whether `--apply` would go ahead. It writes nothing, not even `-wal` or `-shm` files. A dry run is the default.
- `agent-memory migrate-identity --apply` builds this project's store from the old file, which is only read: a verified backup first, a staged build that keeps only the chosen ids, verification of counts, row hashes, relationships and integrity through a fresh connection, then a link that never overwrites. Ambiguous legacy ids need `--map`; ids that belong to another project are refused (`MIGRATION_CONFLICT`). A destination holding records is never replaced; an empty one is set aside only with `--replace-empty-destination`. Runs are recorded in `identity-migrations.json`; an interrupted run finishes or restarts, a completed one is a no-op. `--rollback [--apply]` sets aside a migrated store that is unchanged since the migration.
- A per-project lock (`locks/<id>.lock`), held by the operating system through SQLite: agents and `init` hold it shared, `migrate-identity --apply` and `--rollback --apply` hold it exclusively for the whole run. A conflict fails at once with `PROJECT_LOCKED`. A crashed or killed holder leaves no stale lock, and the lock file is never deleted. Replaces the pid-file migration lock. Locking on network filesystems is not reliable; see docs/configuration.md.
- Migration backups and set-aside stores are private to the current user and checked on disk: `0600` files in `0700` folders on POSIX, an access list with one rule for the current user on Windows. A backup that cannot be made private stops the run before anything else is written (`BACKUP_NOT_PRIVATE`). An existing backup is never overwritten.
- `--replace-empty-destination` refuses a destination that is a link, has a second name, or is damaged, and setting aside or rolling back never moves a file over an existing one.

- `agent-memory install <claude-code|cursor|antigravity|opencode>` registers the MCP server in each host's project config: `.mcp.json`, `.cursor/mcp.json`, `.agents/mcp_config.json` and `opencode.json`. The OpenCode entry follows the current schema at `https://opencode.ai/config.json`.
- Installs plan every write before touching any file. They keep other MCP servers, settings and unknown keys, replace only the `agent-memory` entry, and are idempotent. A malformed or non-object config file is refused, and nothing is written. An `opencode.jsonc` file makes the OpenCode install refuse, because two OpenCode configs would conflict.
- Generated host configs are listed in a marked block in the project's `.gitignore`. Each write goes through a temp file and rename.
- MCP write tools `mem_session_start`, `mem_record` and `mem_session_end`, with the same redaction and project scope as the CLI. They are refused for sessions owned by another project, with the same error as an unknown session. Bounds: session IDs 200 characters, prompts 8,000, tool input and output 64,000 each, file lists 100 entries of 500 characters. Oversized input is refused, not truncated.
- `AGENT_MEMORY_MCP_READ_ONLY=true` hides and refuses the write tools.
- `MemoryService.projectOfSession()` and an optional project argument on `completeSession(sessionId, projectId?)`. With a project, a session from another project is refused.
- `agent-memory integrations` (HOST-002): `list` and `status` report each host's state read-only. `doctor` checks the Node version, the server build, file modes, the gitignore block, each config and git tracking, and exits 1 on a failure. `install --all-detected` installs only the hosts whose project signal exists. `uninstall <host>` removes only the kit's own entries, and never the memory database. `install <host>` keeps working as an alias.
- An MCP conformance suite runs the reference `@modelcontextprotocol/sdk` client against the server, and a protocol-edges suite (`test/mcp-protocol-edges.test.ts`) runs the server process over stdio for malformed lines, unknown methods, invalid params and in-flight calls at shutdown.
- Antigravity (`agy`) capture (HOST-006). `install antigravity` also writes `.agents/hooks.json`, under the kit's own top-level key `agent-memory`. It registers `SessionStart`, `PostToolUse` (all tools) and `Stop` hooks. The hook records the session, each completed tool call (stored without output) and each failed call with its error. `Stop` records no turn. Antigravity has no session-end event, so its sessions get no summary. The hook always writes a JSON answer on stdout and exits 0, so a memory failure cannot block the agent. The hooks file is gitignored with the MCP config. Nothing has been run inside Antigravity yet, so the capture capability is reported as `unverified`.
- OpenCode capture (HOST-005). `install opencode` also writes `.opencode/plugins/agent-memory.js`, a plugin module that OpenCode loads from the project. It forwards each user prompt (`chat.message`) and each completed tool call (`tool.execute.after`) to the kit's hook, which writes the session, the prompt and the tool observation. Tool output is cut to 8,000 characters. Failed tool calls are not captured, because the typed hook has no error field. OpenCode has no session-end hook, so its sessions get no summary. The plugin is typed against the V1 hook declarations of `@opencode-ai/plugin` 1.19.6. Nothing has run inside OpenCode yet, so the capabilities stay `unverified`. An install refuses to overwrite a plugin file the kit did not write.

### Changed

- The MCP server runs on the official `@modelcontextprotocol/sdk`, pinned to 1.32.2. It is the package's first runtime dependency and brings 95 packages into a runtime install, including Express and Hono, which the server does not import. The package no longer has zero runtime dependencies. The server uses the SDK's low-level `Server` and `StdioServerTransport`, not `McpServer`. `McpServer` requires zod-typed tool schemas, which would replace the JSON Schemas and validation messages that clients and tests depend on.
- Tool names, input schemas, bounds, error texts and the evidence envelope are unchanged. Version negotiation is unchanged: `2025-06-18` and `2025-03-26` are echoed, and a missing or unsupported version gets `2025-06-18`. The SDK's own list, which includes `2025-11-25`, is not used, because this server has tested only the two versions above.
- Malformed protocol input is answered by JSON-RPC rules. A `tools/call` whose name is not a string, or whose arguments are not an object, now gets a `-32602` invalid-params error, where it used to get a tool result with `isError`. A line that is valid JSON but not a JSON-RPC message gets `-32600` with a null id. An object with an id but no method used to be ignored, and now gets the same `-32600`. An unknown method gets `-32601`.
- On stdin closing, the server waits for tool calls still running, then closes the database.
- Reopening a completed session no longer discards its previous summary (AMK-008). The active summary is still cleared, because the resumed run is not complete. The replaced summary is archived first in `session_summary_history`, and `MemoryStore.getSummaryHistory(sessionId, projectId)` reads it. The database moves to schema 5. The migration only adds a table, and it runs when the database is opened.
- The default project is the git checkout root, not the working directory (AMK-007). A session started from a subdirectory of a checkout now joins the project of the root. Outside a checkout the project is still the directory. Users who ran from a subdirectory will see new session IDs under a different project. To keep the old project, set `AGENT_MEMORY_PROJECT_ID` to the subdirectory path that was used before.
- MCP results for `mem_index`, `mem_search`, `mem_get` and `mem_session_end`, and the observation from `mem_record`, are now wrapped in a `<memory-evidence trust="untrusted">` block. The JSON sits between the label and the closing tag. Clients that parsed these results as bare JSON must update.
- The Claude Code SessionStart context uses the same evidence helper, `src/core/evidence.ts`. Its output is unchanged.
- `install` takes a host argument. `install` with no target or an unknown target exits 1 and lists the supported hosts. `install claude-code` keeps its behaviour and now also writes `.mcp.json`.
- `install` no longer loads `node:sqlite`, so it no longer prints the experimental-API warning.
- Install, uninstall, `status` and `doctor` reach every host through one configuration contract (`HostConfigurationAdapter`, HOST-003). Claude Code's state is the aggregate of its MCP entry and its hooks: `installed`, `missing`, `partial`, `stale` or `invalid`. `integrations status` JSON gains a `state` field; its other fields are unchanged.
- The Claude Code hooks file, `.claude/settings.local.json`, is now listed in the project's `.gitignore` block with `.mcp.json`, because it holds absolute paths for this machine. An existing install gets the line on its next `install claude-code`. Until then `integrations status` reports `gitignore: absent`. `install` and `doctor` also warn when that file is tracked by git.

### Fixed

- Reinstalling after a checkout moved appended a second Claude Code hook for each event, because the kit matched only the current absolute path. A kit entry is now recognised by its script name and replaced in place.
- A failed install no longer leaves the files it had already written. Every write in one install is rolled back, and a rollback failure is named in the error instead of being hidden.
- An embedding with a non-finite component is no longer stored. The observation is still recorded for keyword search. Before, the vector was stored as `null`, and semantic search could then fail on it.
- Migration 2 no longer replaces unreadable `facts` or `files` with `[]`, or clears an unreadable summary. It leaves them for migration 4 to quarantine, so no data is discarded silently (AMK-003).
- `toolName` is redacted and bounded to 200 characters before any compressor sees it. Previously a compressor, including a configured LLM provider, received the raw tool name, which can carry credentials (AMK-002). Redaction runs before truncation, so a credential cannot leak as a prefix.
- On POSIX, the `.agent-memory/` directory is created `0700`, and the database and its `-wal` and `-shm` files are `0600`, whatever the umask. Existing files are tightened on open. `install` creates the directory the same way. Windows does not enforce mode bits (AMK-001). See `SECURITY.md`.
- Schema version 4 (AMK-003). The migration creates a `quarantine` table. Malformed rows and values are copied into it, redacted, with their reason, and removed from the active tables. A one-line notice goes to stderr when rows are moved. Stored JSON that is malformed now throws `StoredRecordError` naming the table, row and column, where the store used to return an empty default. `agent-memory stats` lists the counts by table and reason. There is no restore command yet.
- Bounds on stored and provider-bound text (AMK-004). Session prompts are redacted, then truncated to 8,000 characters. The MCP boundary still rejects longer prompts. Summary strings are truncated to 2,000 characters and lists to 50 items. The summariser receives at most 200 observations and the newest 64,000 characters of their text. Dropped observations stay in storage, but are left out of that session's summary.

## [0.1.0] - Unreleased

Initial prototype import from the Agent Memory Kit v0.1.0 archive. Changes made after the import are listed under Changed and Fixed.

### Added

- Session lifecycle: start, record tool events, summarise, and resume across processes.
- Deterministic rule-based compressor, and an optional OpenAI-compatible chat-completions compressor (opt-in).
- SQLite storage through `node:sqlite`, with FTS5 keyword search (BM25) and JSON-encoded embeddings.
- Optional Ollama embeddings (opt-in) fused with keyword results by reciprocal-rank fusion (k = 60).
- Progressive retrieval tools: `mem_index`, `mem_search`, `mem_get`, `mem_stats`, over an MCP stdio server.
- Claude Code hook adapter (`SessionStart`, `PostToolUse`, `Stop`, `SessionEnd`) and installer that merges hooks without removing existing ones.
- `agent-memory` CLI and a host-neutral `AgentLifecycleAdapter` for SDK consumers.
- Redaction of common credential formats and `<private>...</private>` blocks, applied to tool events and to compressor output.
- Documentation: architecture, prototype audit, integration contract, security policy, contribution guide.

### Changed

- The schema is at version 3, recorded in `PRAGMA user_version`. A database written by a newer build is refused.
- `MemoryStore.updateEmbedding` is removed. It wrote vectors with no model tag. Vectors are now stored with their model and dimension.
- `EmbeddingProvider` has a `model` property. Implementers outside this repository must add it.
- `MemoryRepository` gains `sessionObservations` and `deleteSession`. Implementers outside this repository must add both.
- The MCP server rejects a tool-call `projectId` that differs from its configured project scope. Clients that sent a different project now receive a tool error.
- The Claude Code `Stop` hook no longer writes a session summary. The summary is written at `SessionEnd`.

### Fixed

Each fix was written as a failing test first, then the code change.

- **F1:** session prompts and compressor summaries are redacted before they are persisted. Opening a database from before this fix redacts its existing prompts, summaries and observations in place. Rows are kept.
- **F2:** redaction covers AWS access key IDs, Google API keys, JWTs and URL-embedded credentials. The replacer no longer writes match offsets into redacted output.
- **F3:** a session summary is built from that session's own observations, not from a project-wide window. A session with more than 200 observations is summarized from its newest 200.
- **F4:** the MCP server's project scope comes from its configuration (`AGENT_MEMORY_PROJECT_ID`, or the working directory). A tool call can repeat that scope but cannot select another project. Scope is not authentication.
- **F5:** recalled memory is injected inside an evidence block marked untrusted. Stored text cannot close that block.
- **F6:** the schema is versioned. Migrations run in transactions, and each step is recorded in the database.
- **F7 (in part):** `MemoryService.deleteSession` deletes a session and its observations within one project. Retention and export are not implemented.
- **F10:** the `Stop` hook no longer regenerates the summary on every turn.
- **F12:** tool names are redacted. `occurredAt` must be an ISO-8601 timestamp. Recent-observation reads have an index that matches their query.
- **F9 (partial):** each vector is stored with its embedding model and dimension. Semantic search compares only vectors that match the query's model and dimension. Vectors written before this release have no model tag and are not used until they are re-embedded. Embedder failures during search still fall back to keyword search silently.
- **F11 (partial):** reopening a session records the prompt of the new run. The summary is still cleared on reopen.
- **F13:** malformed MCP input gets a JSON-RPC error instead of silence.
- **F14:** the server echoes a supported requested protocol version (`2025-06-18` or `2025-03-26`). Otherwise it answers with `2025-06-18`.
- **F18:** the rule-based summary takes next steps only from explicit `TODO:`, `FIXME:`, `NEXT:` and `follow-up:` markers in recorded evidence.
- **F17 (partial):** two tests check the OpenAI-compatible request and response handling against a local stand-in. No live model endpoint has been tested.
- Redaction stays linear on large input. A URL-scheme pattern had been quadratic.

### Known issues

These are open in this release. Full details and reproduction steps are in [docs/PROTOTYPE_AUDIT.md](docs/PROTOTYPE_AUDIT.md).

- **Authentication:** not implemented. Any process that can open the database file has full access.
- **F8:** semantic search still loads and scores every vector in the project on each query. A vector index is needed.
- **F11 (summary):** reopening a session still clears its previous summary. Whether it should keep it until the session completes is undecided.
- **F15:** project identity still defaults to the working directory. The Agentic SDLC Kit decides stable identity (DR-4).
- **F17 (live):** no live Ollama or OpenAI-compatible endpoint has been run.
- **F20:** there is still no lint or format configuration. Adding one means adding dev dependencies.
- **F7 (retention and export):** not implemented. Only session deletion exists.
- **Pre-fix data:** opening a database from before the F1 and F2 fixes redacts it in place. Vectors from before the F9 change need re-embedding.

### Not yet published

This version has not been published to a package registry. Its package name is `@shubhamtaywade82/agent-memory-kit`. The unscoped name `agent-memory-kit` belongs to another project on npm.
