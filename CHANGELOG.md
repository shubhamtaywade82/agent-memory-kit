# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/) while below 1.0.0.

## [Unreleased]

### Added

- Live provider verification (AMK-011). `npm run test:live` runs opt-in checks against a real local Ollama: compatibility, embedding shape and semantic ordering, fallback when a model is missing, redaction through the real service, and semantic retrieval with no shared keyword. `npm test` never runs it, so ordinary CI needs no model. The run recorded in `docs/evidence/live-provider-report-2026-12-13.json` passed all six verification checks, and recorded two quality checks, against Ollama 0.40.22, `nomic-embed-text` and `qwen2.5:1.5b`. The quality checks found that the 1.5B chat model returned empty summaries for all four corpus sessions, and the service accepted them without falling back. The service now treats such a summary as failed and falls back (see Changed). See `docs/provider-verification.md`. The two mock-provider tests in `test/core.test.ts` are now labelled as mock, because they prove request and response handling only.
- `agent-memory rekey-projects [--only PATH] [--apply]` moves rows stored under a checkout subdirectory to the checkout root. Before the hook project fix, a hook stored sessions under the directory it ran in, so those sessions are refused on resume. A dry run is the default and prints each move with its session and observation counts. `--apply` first writes an owner-only backup beside the database (`memory.db.before-rekey-<timestamp>`), then rewrites sessions, observations and archived summaries in one transaction. The transaction is rolled back if the foreign-key check fails. Only absolute project IDs are candidates. An explicit absolute ID that names a subdirectory cannot be told apart from a pre-fix one, so review the dry run, and use `--only` to move one project. Explicit IDs such as `my-project` are never moved. The quarantine table keeps its project IDs as the audit record. Running it again finds nothing to move. `MemoryStore.projectRowCounts()`, `rekeyProjects()` and `backupTo()` back the command, and `planProjectRekey()` is the pure rule.
- Semantic retrieval status (AMK-010). `stats` reports a `semantic` block: the configured model, `status` (`disabled`, `untested`, `ok` or `degraded`, from the newest attempt with the configured model), stored and failed counts, vectors by model and dimension, the last failure, warnings about vectors search cannot use, and this process's query-time failures. `stats --probe` makes one call to the configured provider with a fixed string, and reports the result without writing a row. The MCP `mem_stats` tool reports the same status, without the probe.
- A failed embedding is stored on the observation it belonged to (`embedding_error`, `embedding_error_model`, `embedding_error_at`). The observation is still stored, and keyword search is unaffected. The error is redacted, cut to 200 characters, and keeps the underlying cause that `fetch` reports. Export does not carry these records.
- Lifecycle commands (AMK-009). They are CLI-only, and the MCP server does not expose them. `delete-session --session-id ID` and `delete-observation --id N` delete one session or observation. `retain --older-than-days N` deletes sessions that ended before the cutoff, dry run by default, and never active sessions. `export --out FILE` writes a versioned JSON document (`agent-memory-export`, format version 1). `import --in FILE` restores one, keeping every row ID, and writes nothing when the file is refused. `backup --out FILE` writes a consistent `VACUUM INTO` copy and verifies it with `integrity_check`. `restore --from FILE [--replace]` restores a verified backup. It refuses to replace a database unless `--replace` is given, and then moves the old file and its `-wal` and `-shm` files aside. Every command that removes rows writes an owner-only backup first, except `delete-session` and `delete-observation`, which the user runs deliberately. Export, backup and restore files are owner-only. This entry adds no schema change.
- Retention is a deterministic function of the database and the cutoff. It is not automatic, because persisted memory must not be discarded silently. Compaction and a diagnostics command are not implemented yet.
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

- Cursor capture (HOST-004). `install cursor` also writes `.cursor/hooks.json`, with the kit's entries under `sessionStart`, `beforeSubmitPrompt`, `postToolUse`, `postToolUseFailure` and `sessionEnd`. Each entry runs `cursor-hook.js`. The first prompt creates the session and names it, and later prompts are not stored. Each completed tool call is recorded, and each failed call is recorded with its error. `sessionEnd` writes the summary. A tool call that arrives before any prompt creates the session with the fallback name `Cursor session`. The hook always exits 0 and answers on stdout, so a memory failure cannot block the agent. The hook contract comes from a Grok Build page, not from Cursor's documentation, so every Cursor field is unverified, and nothing has run inside Cursor yet. `.cursor/hooks.json` is not gitignored, because a team may share hooks through it.

- A shared host conformance suite (`test/host-conformance.test.ts`, HOST-008). Every capture host is checked against the same rules: complete capability flags, no `verified` without an evidence reference, and no event the host declares unsupported. Its sample payloads cover Cursor, Antigravity and OpenCode. Claude Code is not in the table yet, because its hook does not use the lifecycle contract.
- `docs/adding-a-host.md` (HOST-007): the steps to add a host, the generic MCP configuration template, and the verification rule.
- Continuous integration runs the suite on Ubuntu, macOS and Windows, on Node 22.16 and 24 (HOST-010). Windows and macOS have not been run in this repository before this change, so their first results are the first evidence for them.

### Changed

- A summary that keeps none of its session's evidence falls back to the deterministic summary (AMK-011). A session with observations used to store a parsed but empty summary as a success. A session with no observations still keeps an empty summary.
- The database moves to schema 6 (AMK-010). The migration adds three nullable columns to `observations`, and no existing row changes. A committed schema 5 database built by the previous build (`test/fixtures/schema-v5.db`) is migrated by a test. A build older than this one refuses a schema 6 database, as it does for any newer schema.
- A failed or unusable embedding attempt is recorded as a failure. Before, an empty or non-finite vector was dropped without a record, and a failed provider call was swallowed. An observation holds a vector or a failed attempt, never both, and `MemoryStore.addObservation` enforces that.
- The `stats` JSON and the MCP `mem_stats` result gain a `semantic` key. Existing keys are unchanged.
- Deleting a session now also deletes its archived summaries (`session_summary_history`) and its quarantined copies (`quarantine`), in one transaction. Before this change, both survived the deletion, so a deleted session's summaries stayed in the database. The session-deletion method `MemoryStore.deleteSession()` and `MemoryService.deleteSession()` behave this way, and the `MemoryRepository` contract documents it.
- `integrations status` reports a Claude Code hook as installed only when its command matches this checkout's command exactly. A hook that runs another Node executable is now `stale`, and `install claude-code` repairs it. The check used to search the serialised entry for the script path, which cannot match a Windows path, so every Claude Code hook there was reported `stale`.
- A store that refuses a database written by a newer build closes its handle before it throws. The open handle used to stay alive, and Windows reports the file as locked.
- `integrations uninstall cursor` removes the kit's hook entries from `.cursor/hooks.json` as well as the MCP entry. The file is deleted when only its `version` remains. Other hooks in the file are kept.
- The MCP server runs on the official `@modelcontextprotocol/sdk`, pinned to 1.32.2. It is the package's first runtime dependency and brings 95 packages into a runtime install, including Express and Hono, which the server does not import. The package no longer has zero runtime dependencies. The server uses the SDK's low-level `Server` and `StdioServerTransport`, not `McpServer`. `McpServer` requires zod-typed tool schemas, which would replace the JSON Schemas and validation messages that clients and tests depend on.
- Tool names, input schemas, bounds, error texts and the evidence envelope are unchanged. Version negotiation is unchanged: `2025-06-18` and `2025-03-26` are echoed, and a missing or unsupported version gets `2025-06-18`. The SDK's own list, which includes `2025-11-25`, is not used, because this server has tested only the two versions above.
- Malformed protocol input is answered by JSON-RPC rules. A `tools/call` whose name is not a string, or whose arguments are not an object, now gets a `-32602` invalid-params error, where it used to get a tool result with `isError`. A line that is valid JSON but not a JSON-RPC message gets `-32600` with a null id. An object with an id but no method used to be ignored, and now gets the same `-32600`. An unknown method gets `-32601`.
- On stdin closing, the server waits for tool calls still running, then closes the database.
- Reopening a completed session no longer discards its previous summary (AMK-008). The active summary is still cleared, because the resumed run is not complete. The replaced summary is archived first in `session_summary_history`, and `MemoryStore.getSummaryHistory(sessionId, projectId)` reads it. The database moves to schema 5. The migration only adds a table, and it runs when the database is opened.
- The default project is the git checkout root, not the working directory (AMK-007). A session started from a subdirectory of a checkout now joins the project of the root. Outside a checkout the project is still the directory. Users who ran from a subdirectory will see new session IDs under a different project. To keep the old project, set `AGENT_MEMORY_PROJECT_ID` to the subdirectory path that was used before.
- Every hook resolves the project the way the CLI and the MCP server do. The Claude Code and Antigravity hooks used the directory the host reported, so a session started from a subdirectory of a checkout was written to a project of its own, while the MCP server used the checkout root. The hooks now use an explicit `AGENT_MEMORY_PROJECT_ID` first, and otherwise the checkout root. A session started before this change is not moved by the hook. If it resumes, the hook refuses it, reports `Session ID is already owned by another project` on stderr, and drops its tool observations. To keep its history, run `agent-memory rekey-projects` (dry run) and then `agent-memory rekey-projects --apply`; see the entry under Added. Otherwise start a new session to write to the checkout root.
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
