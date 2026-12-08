# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/) while below 1.0.0.

## [0.1.0] - Unreleased

Initial prototype import. The source is the Agent Memory Kit v0.1.0 archive, unchanged in behaviour.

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

### Known issues

These are open in this release. Full details and reproduction steps are in [docs/PROTOTYPE_AUDIT.md](docs/PROTOTYPE_AUDIT.md).

- **F1:** session prompts are stored, summarised and re-injected without redaction. Do not use with sensitive prompts.
- **F2:** redaction does not cover AWS key IDs, Google API keys, URL-embedded credentials or JWTs.
- **F3:** a session summary can omit that session's observations when its project has more than 200 newer observations.
- **F4:** MCP project scoping is set by the caller, not by authentication.
- **F5–F20:** see the audit for recalled-memory labelling, schema versioning, deletion and retention, search scale, and other items.

### Not yet published

This version has not been published to a package registry. Its package name is `@shubhamtaywade82/agent-memory-kit`. The unscoped name `agent-memory-kit` belongs to another project on npm.
