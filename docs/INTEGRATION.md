# Integration contract

This repository is the standalone Agent Memory Kit. It is developed independently and can be installed by any TypeScript project. It is also the owner of shared durable memory for the Agentic SDLC ecosystem, under ADR-ECO-009 in agentic-sdlc-kit (accepted 2026-12-16). This document defines both modes, the boundary, and the versioning rules. Read `PROTOTYPE_AUDIT.md` first. F1–F4 are fixed in this source for the scope each finding describes. Authentication is not implemented, so a shared database still needs an access boundary outside this package.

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

## 2. Ecosystem integration mode

ADR-ECO-009 in agentic-sdlc-kit sets memory ownership for the ecosystem. It supersedes ADR-0031 sections 1, 2 and 4, which had made the Kit the memory authority and this repository a source of ported algorithms. Versions of this document before 2026-12-18 described that superseded model; it is kept in git history only.

### 2.1 Ownership

- agent-memory-kit owns shared durable memory behind `MemoryPort`: persistent observations, learnings, retrieval, storage and the adapters for it.
- Agentic SDLC Kit decides when memory is used and keeps lifecycle evidence: lifecycle state, task journals, evidence and governance records.
- Nexum consumes memory through an adapter. Its own runtime state, execution checkpoints and recovery stay in Nexum.
- Agentic SDLC Kit keeps no second durable memory database. It reaches shared memory only through `MemoryPort`.

| Concern | Owner |
| --- | --- |
| Shared, cross-session and cross-agent memory: schema, migrations, storage, retrieval | agent-memory-kit |
| Lifecycle state, task journals, evidence and governance records | Agentic SDLC Kit |
| When memory is read or written during a lifecycle | Agentic SDLC Kit |
| Runtime state, execution checkpoints, runtime recovery | Nexum |
| The versioned memory contract (`AgentMemoryPort` here, `MemoryPort` in the Kit's contracts) | Shared: agent-memory-kit implements it, the Kit and Nexum consume it |

### 2.2 Boundary

- Consumers call this repository only through the versioned `AgentMemoryPort`/`MemoryPort` boundary. Its rules are in `docs/configuration.md`, section "MemoryPort".
- Consumers never open the SQLite file directly, whether the per-project database or a legacy `.agent-memory/memory.db`.
- Retrieved memory is evidence, never policy. Every recalled record is `review_status: 'pending'` until storage keeps review state.
- Graduation of a memory into the Kit's engineering knowledge goes through the Kit's own process (ADR-0030). This repository does not write Kit records.

## 3. Integration status

The integration is not built. ADR-ECO-009 requires MEM-018 and MEM-019 to pass before shared-memory integration is considered ready. The open prerequisites are listed in `docs/SECURITY_EVIDENCE_MATRIX.md`.

Until then, the Kit's legacy memory plane stays readable for one release under the ADR-0025 and ADR-0031 fallback rules, and no existing memory data is deleted.

## 4. Duplication controls

- One shared durable memory implementation: this repository. No consumer reimplements its schema or storage.
- The Kit exposes one MCP server, owned by the Kit. This repository's MCP server is never deployed inside the Kit.
- Moving data from the Kit's legacy memory plane into this repository needs its own migration plan, with no data deleted.

## 5. Versioning contract

- This repository follows semantic versioning, `0.x` until the boundary in section 2.2 is released for integration.
- A change to an exported type in this repository is a breaking change and must be announced in the changelog.
- A change to redaction behaviour requires new fixture cases.
- Consumers pin an exact version of this package.

## 6. Open decisions

1. The MEM-018 and MEM-019 prerequisites in `docs/SECURITY_EVIDENCE_MATRIX.md`.
2. How the Kit's legacy memory plane is migrated into this repository.
