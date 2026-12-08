# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/) while below 1.0.0.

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

- The schema is at version 2, recorded in `PRAGMA user_version`. A database written by a newer build is refused.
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
- **F13:** malformed MCP input gets a JSON-RPC error instead of silence.
- Redaction stays linear on large input. A URL-scheme pattern had been quadratic.

### Known issues

These are open in this release. Full details and reproduction steps are in [docs/PROTOTYPE_AUDIT.md](docs/PROTOTYPE_AUDIT.md).

- **Authentication:** not implemented. Any process that can open the database file has full access.
- **F8, F9, F11, F14, F15, F17, F18, F20:** open. See the audit for search scale, embedding checks, resume prompts, protocol negotiation, project identity, live provider paths, next steps and lint configuration.

### Not yet published

This version has not been published to a package registry. Its package name is `@shubhamtaywade82/agent-memory-kit`. The unscoped name `agent-memory-kit` belongs to another project on npm.
