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

- `MemoryRepository` gains `sessionObservations`. Implementers outside this repository must add it.
- The MCP server rejects a tool-call `projectId` that differs from its configured project scope. Clients that sent a different project now receive a tool error.

### Fixed

Each fix was written as a failing test first, then the code change.

- **F1:** session prompts and compressor summaries are redacted before they are persisted. Rows written before this fix still contain raw prompts and summaries. Delete those databases, or wait for a migration.
- **F2:** redaction covers AWS access key IDs, Google API keys, JWTs and URL-embedded credentials. The replacer no longer writes match offsets into redacted output.
- **F3:** a session summary is built from that session's own observations, not from a project-wide window. A session with more than 200 observations is summarized from its newest 200.
- **F4:** the MCP server's project scope comes from its configuration (`AGENT_MEMORY_PROJECT_ID`, or the working directory). A tool call can repeat that scope but cannot select another project. Scope is not authentication.
- Redaction stays linear on large input. A URL-scheme pattern had been quadratic.

### Known issues

These are open in this release. Full details and reproduction steps are in [docs/PROTOTYPE_AUDIT.md](docs/PROTOTYPE_AUDIT.md).

- **Authentication:** not implemented. Any process that can open the database file has full access.
- **F5–F20:** see the audit for recalled-memory labelling, schema versioning, deletion and retention, search scale, and other items.

### Not yet published

This version has not been published to a package registry. Its package name is `@shubhamtaywade82/agent-memory-kit`. The unscoped name `agent-memory-kit` belongs to another project on npm.
