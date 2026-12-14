# Integration contract

This repository is the standalone Agent Memory Kit. It is developed independently and can be installed by any TypeScript project. Agentic SDLC Kit consumes selected parts of it through an explicit boundary. This document defines both modes, the boundary, and the versioning rules. Read `PROTOTYPE_AUDIT.md` first. F1–F4 are fixed in this source for the scope each finding describes. Authentication is not implemented, so a shared database still needs an access boundary outside this package.

## 1. Standalone mode

Use this mode when a TypeScript project wants local agent memory without Agentic SDLC Kit.

- **Install.** The package is not published to the npm registry. Build a tarball and install it:

  ```bash
  npm ci && npm run build && npm pack
  npm install /absolute/path/to/shubhamtaywade82-agent-memory-kit-0.1.0.tgz
  ```

- **Entry points.**
  - Library: the exports in `src/index.ts` (`MemoryService`, `MemoryStore`, compressors, embedding provider, `AgentLifecycleAdapter`, redaction helpers, `estimateTokens`).
  - CLI: `agent-memory` (`init`, `reinit`, `rebind`, `migrate-identity --dry-run`, `session-start`, `record`, `session-end`, `index`, `search`, `get`, `stats`, `mcp`, `install <claude-code|cursor|antigravity|opencode>`, `integrations list|status|doctor|install|uninstall`).
  - MCP: `agent-memory mcp` (stdio JSON-RPC; retrieval tools `mem_index`, `mem_search`, `mem_get`, `mem_stats`; write tools `mem_session_start`, `mem_record`, `mem_session_end`, disabled by `AGENT_MEMORY_MCP_READ_ONLY=true`).
  - Host registration: `agent-memory install <host> --project <path>`. Claude Code also installs lifecycle hooks. Per-host file formats, verification status and limits are in the README section "Other hosts".
- **Storage.** One SQLite file per project, at `~/.local/share/agent-memory-kit/projects/<project id>.db`. `AGENT_MEMORY_DB` is ignored by the hooks, the MCP server and the CLI.
- **Project identity.** The UUID in the committed `.amk-project.json`, bound per machine to the repository fingerprint. The MCP server resolves it from its working directory and the hooks from the payload's `cwd` (OpenCode: `directory`), so a host must start the server in the project. Installers write no project or database variables. `agent-memory init|reinit|rebind` manage it.
- **Configuration.** Model providers only from the user configuration file `~/.config/agent-memory-kit/config.json`. A `.env` file is never loaded. LLM compression and embeddings are off by default. See `docs/configuration.md`.
- **Limits in standalone use.**
  - Session prompts are redacted before storage (F1). Rows written before that fix are not, so delete such a database before you use it with sensitive prompts.
  - Do not share one database across trust domains. Project scope is not authentication. The MCP server pins its project scope to its configuration (F4).
  - Back up the database file directly. `MemoryService.deleteSession` removes one session within a project. There is no CLI, MCP, retention or export command (F7 is partly fixed).
- **Versioning.** Version `0.x`. Breaking changes to exported types may land in any minor release. Pin the tarball version in consuming projects.

## 2. Agentic SDLC Kit integration mode

Agentic SDLC Kit consumes reusable parts of this project through its own package boundary, `packages/memory`, as set by ADR-0031. The Kit is the only authority for persisted memory. This repository supplies algorithms. It supplies no storage authority.

### 2.1 Ownership

| Concern | Owner |
| --- | --- |
| Persisted memory, schema, migrations, state root | Agentic SDLC Kit (`packages/memory`, under `kitStateRoot`, DR-3) |
| Canonical engineering knowledge (`EngineeringMemoryEntry`) | Agentic SDLC Kit (`packages/core`, CLSE) |
| Stable project identity | Agentic SDLC Kit (DR-4); not the working-directory path (F15) |
| Redaction, token estimation, query normalisation, RRF, deterministic compression, cosine distance | This repository, ported into `packages/memory` |
| Standalone MCP server, CLI, host installer, SQLite file, user configuration loader | This repository only. Not ported |

### 2.2 Boundary

Ported modules keep a provenance header naming this repository and the upstream commit SHA. Their tests move with them.

| Module | Disposition |
| --- | --- |
| `src/core/redaction.ts` | Port, with its F2 and linear-time test cases |
| `src/core/token-estimator.ts` | Port |
| `toFtsQuery` in `src/core/memory-service.ts` | Port |
| `rrf` in `src/core/memory-service.ts` | Port |
| `RuleBasedCompressor.compress` in `src/providers/compressor.ts` | Port |
| `cosineDistance` in `src/providers/embeddings.ts` | Port, with dimension validation |
| `OllamaEmbeddingProvider`, `OpenAICompatibleCompressor` | Port as optional adapters, after live tests |
| `MemoryRepository` interface | Re-express as a port in `packages/contracts` |

Nothing else is consumed. In particular, the SQLite schema and the MCP server are reimplemented inside the Kit, not imported.

### 2.3 Contracts

The Kit's `packages/memory` imports only `packages/contracts` (ADR-0031 §4). Memory ports are defined in contracts. Implementations live in `packages/memory`. Retrieved memory is evidence, never policy. Graduation of a memory into engineering knowledge goes through CLSE, per ADR-0030.

## 3. Dependency mechanism

The Kit must choose one mechanism. The options were evaluated against ADR-0031 §4 and the directive that forbids submodules and automatic runtime dependencies.

| Option | Assessment | Status |
| --- | --- | --- |
| **A. Port with provenance** (recommended) | Keeps `packages/memory` importing only contracts, so no ADR-0031 amendment or checker change is needed. Single runtime authority. Cost: two copies of the algorithms can drift. Mitigation: record the upstream SHA in each port, and run the shared fixture corpus in both repositories on every change. | Recommended. Needs maintainer approval. |
| **B. Versioned npm dependency** | Removes drift. Requires amending ADR-0031 §4 and the architecture checker, a dependency approval, and publication of this package, which does not yet exist on npm. | Not chosen unless the maintainer prefers it. |
| **C. Git submodule** | Rejected by the directive. | Rejected. |
| **D. Workspace package** | Not possible. The two repositories are separate. | Not applicable. |

## 4. Duplication controls

- The Kit never opens the standalone `.agent-memory/memory.db` file, except through a one-time import tool. Whether that tool exists is undecided. Any import needs the DR-3 and D4 decisions first.
- The Kit exposes one MCP server, owned by the Kit. This repository's MCP server is never deployed inside the Kit.
- Shared algorithms have one fixture corpus for redaction, query normalisation, and RRF. Both repositories run it.

## 5. Versioning contract

- This repository follows semantic versioning, `0.x` until the Kit boundary is decided.
- Each Kit port records the upstream version and commit SHA in its provenance header.
- A change to redaction behaviour in either repository requires new fixture cases in both.
- A change to an exported type in this repository is a breaking change until the boundary is settled, and must be announced in the changelog.

## 6. Open decisions

1. Dependency mechanism: option A or option B (section 3). Needs maintainer approval. Option B also needs an ADR-0031 amendment.
2. Whether the standalone database is migrated into the Kit store, and how. Depends on DR-3 and D4.
