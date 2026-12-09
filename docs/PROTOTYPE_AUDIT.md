# Prototype audit: Agent Memory Kit v0.1.0

Baseline audit of the uploaded source archive, performed before any change to behaviour. Every defect below is open in this baseline. Fixes belong to the integration work, each as a test-first change, not to this import.

## 1. Provenance and method

- **Source:** `agent-memory-kit.zip` (94 entries). The archive was extracted to a scratch directory and left unmodified. SHA-256: `b92ce516b556d16936de8e2732b1d82f932afbc5a526113d98dd95d359095b33`.
- **Tarball cross-check:** the uploaded `agent-memory-kit-0.1.0.tgz` contains `dist/src` identical to the archive's build output. The archive's `dist/` also holds `dist/test`, which the tarball's `files` rule excludes.
- **Method:** read all 14 source modules and both test files. Ran the test suite on Node 22.23.5 and 24.22.3. Ran four probes against the built package (section 9). Checked each README claim against the code (section 3).
- **Scope limit:** no live Ollama or OpenAI-compatible endpoint was available. Those paths are reviewed by reading only.

## 2. Inventory

| Path | Lines | Role | Baseline status |
| --- | ---: | --- | --- |
| `src/core/types.ts` | 109 | Domain contracts | Complete (shape only) |
| `src/core/memory-service.ts` | 183 | Capture, summary, index, search, RRF orchestration | Partial: F1, F3, F9, F10 |
| `src/core/redaction.ts` | 30 | Regex redaction and `<private>` stripping | Partial: F2 |
| `src/core/token-estimator.ts` | 5 | Four-characters-per-token estimate | Complete, approximate by design |
| `src/storage/memory-repository.ts` | 27 | Repository port | Complete; no delete method (F7) |
| `src/storage/sqlite-store.ts` | 220 | `node:sqlite`, FTS5, JSON-encoded embeddings | Partial: F1, F6, F7, F8, F11 |
| `src/providers/compressor.ts` | 136 | Rule-based and OpenAI-compatible compressors | Rule-based complete; LLM path unverified live (F17) |
| `src/providers/embeddings.ts` | 47 | Ollama `/api/embed` client, cosine distance | Unverified live; F9 |
| `src/adapters/agent-lifecycle.ts` | 19 | Host-neutral lifecycle adapter | Complete, thin |
| `src/adapters/claude-code-hook.ts` | 97 | Claude Code hook entry point | Partial: F5, F10, F15 |
| `src/mcp/server.ts` | 116 | stdio JSON-RPC server, four tools | Partial: F4, F13, F14 |
| `src/cli.ts` | 128 | CLI and Claude Code installer | Partial: F1 (prompt), F15 |
| `src/factory.ts` | 46 | Environment-driven composition root, `.env` loader | Complete for v0.1 |
| `src/index.ts` | 10 | Public exports | Complete |
| `test/core.test.ts` | 138 | 11 unit tests | Passing |
| `test/integration.test.ts` | 92 | 3 integration tests (installer, MCP tool list, hooks across processes) | Passing |
| `examples/nexum-adapter.ts` | 36 | Example host adapter; imports the package by name | Not type-checked (outside `tsconfig` include) |
| `examples/mcp-config.json` | 12 | Example MCP client configuration | Not executed |
| `docs/architecture.md` | 82 | Design goals, data model, paths, isolation statement | Accurate except where noted |
| `.github/workflows/ci.yml` | 19 | CI from the archive | Replaced in the CI commit (F19) |

Source totals: 1,173 lines across 14 files. Test totals: 230 lines, 14 tests.

## 3. README claims against the code

| Claim | Status | Evidence |
| --- | --- | --- |
| Session lifecycle survives process restarts | Verified | Integration test: hooks persist an event across fresh processes |
| Deterministic compressor is the default | Verified | `factory.ts:31-38`; LLM only when `MEMORY_LLM_ENABLED=true` |
| One SQLite database indexed by project and session | Verified | `sqlite-store.ts:70-122` |
| Keyword retrieval: quoted terms, stop words, BM25 | Verified | `toFtsQuery` test; `sqlite-store.ts:171` |
| Optional Ollama embeddings fused with RRF (k = 60) | RRF verified with a stub embedder; live Ollama unverified | `memory-service.ts:27,143-168`; semantic test |
| Progressive disclosure: `mem_index` → `mem_search` → `mem_get` | Tool list verified; tool calls verified by probe P3 only | `mcp/server.ts:14-57` |
| Claude Code hooks and installer merge without deleting hooks | Verified | Installer integration test |
| `<private>...</private>` blocks removed | Verified | Core test; `redaction.ts:10-12` |
| Common credentials redacted before persistence | Partial | Observations: yes. Session prompts: no (F1). Some formats missed (F2) |
| Event payloads truncated | Code verified, untested | `memory-service.ts:57-58` (8,000 characters) |
| Retrieval tool calls never stored as observations | Verified | Core test; `MEMORY_TOOLS` at `memory-service.ts:19` |
| "Memory is project-scoped" | Logically true, not enforced at the MCP boundary | F4 |
| Retention, encryption, multi-user authorization are not implemented | Verified absent | F7; no encryption code path |

## 4. Verified behaviour

- **Tests:** 14 of 14 pass on Node 22.23.5 and 24.22.3 (`npm test`, which builds first).
- **Typecheck:** `npm run typecheck` passes on both.
- **Dependency audit:** `npm audit`: 0 vulnerabilities.
- **Package contents:** `npm pack --dry-run` includes `dist/src/**`, `README.md`, `LICENSE`, `.env.example`, `examples/*`, `package.json`. It excludes `test/`, `src/`, `tsconfig.json`, and `.gitignore`d paths.
- **Standalone install:** `npm install <tarball>` in a fresh project, then `npx agent-memory install claude-code --project .`. The installer registers `SessionStart`, `PostToolUse`, `Stop`, and `SessionEnd`.
- **Runtime warning:** `node:sqlite` emits `ExperimentalWarning` on both Node versions. The README discloses this.

## 5. Findings

Severity: **High** means a privacy, isolation, or data-integrity failure that must be fixed before the memory is used with real prompts or shared storage. **Medium** means a correctness, scale, or operational gap. **Low** means a robustness or contract issue. **Info** means a constraint to track.

| ID | Severity | Finding | Location |
| --- | --- | --- | --- |
| F1 | High | Session prompts are persisted, summarised and re-injected without redaction | `memory-service.ts:45-47`, `sqlite-store.ts:127-136`, `memory-service.ts:97-107`, `compressor.ts:45,114-118`, `claude-code-hook.ts:24-35,53`, `cli.ts:81-84` |
| F2 | High | Redaction misses AWS access key IDs, Google API keys, URL-embedded credentials and JWTs | `redaction.ts:1-8` |
| F3 | High | Session summary silently omits the session's observations when the project has more than 200 newer observations | `memory-service.ts:100-101` |
| F4 | High | Project isolation depends on a caller-supplied `projectId` at the MCP boundary | `mcp/server.ts:40,43-53`; `architecture.md:78` |
| F5 | Medium | Recalled memory is injected as plain context with no untrusted-evidence label | `claude-code-hook.ts:24-35` |
| F6 | Medium | No schema version and no migration mechanism | `sqlite-store.ts:70-122` |
| F7 | Medium | No delete, retention, export or backup API | `memory-repository.ts:15-27`; the only deletion is the FK cascade (`sqlite-store.ts:98`), which no code path invokes |
| F8 | Medium | Semantic search loads every embedding in the project and scores in process, per query | `sqlite-store.ts:184-188`, `memory-service.ts:131-141`; acknowledged in `architecture.md:62` |
| F9 | Medium | Embedding model and dimension are not stored; a dimension mismatch silently excludes the vector; embedder failures are swallowed | `sqlite-store.ts:84-99`, `embeddings.ts:33`, `memory-service.ts:82-84,139-140` |
| F10 | Medium | The `Stop` hook regenerates the full summary every turn, and with the LLM enabled, calls the LLM every turn | `claude-code-hook.ts:77-81`, `memory-service.ts:97-107` |
| F11 | Low | Restarting a session clears its summary and never updates its prompt. A test codifies the clearing | `sqlite-store.ts:127-136`; `core.test.ts:113-123` |
| F12 | Low | Tool name is stored unredacted. Caller-supplied `occurredAt` is not validated. Recent-observation reads order by `id`, while the index is on `created_at` | `memory-service.ts:88,92`, `sqlite-store.ts:100,202` |
| F13 | Low | MCP failures outside `tools/call` are written to stderr only, so the client receives no JSON-RPC response | `mcp/server.ts:107-110` |
| F14 | Low | Protocol version is fixed at `2025-06-18` with no negotiation | `mcp/server.ts:70` |
| F15 | Medium | Project identity defaults to the working-directory path, which changes on move, rename or worktree | `claude-code-hook.ts:44`, `cli.ts:75`, `factory.ts` |
| F16 | Info | `node:sqlite` is experimental and emits a warning on both tested Node versions | Runtime |
| F17 | Info | OpenAI-compatible and Ollama paths were reviewed by reading only | `compressor.ts:62-130`, `embeddings.ts:10-30` |
| F18 | Info | The rule-based summariser never produces `nextSteps` | `compressor.ts:49` |
| F19 | Info | CI in the archive uses tag references (`@v4`), `npm install` without the lockfile, and no `permissions` block | `.github/workflows/ci.yml` (replaced in the CI commit) |
| F20 | Info | No lint or format configuration exists in the archive | Repository root |

### Test gaps

The 14 tests do not exercise F1–F4, F6–F11, the MCP tool-call paths, the CLI commands, the installer on a malformed `settings.local.json`, or concurrent writers from multiple processes. The two defects most likely to matter in use, F1 (session prompts stored unredacted) and F4 (project scoping at the MCP boundary), have no test.

## 6. Reuse disposition

| Component | Disposition | Reason | Blocked by |
| --- | --- | --- | --- |
| `redaction.ts` | Port, extend patterns, add fixtures | Pattern approach is sound; coverage is incomplete | F1, F2 |
| `token-estimator.ts` | Port unchanged | Approximate by design | None |
| `toFtsQuery` and `rrf` in `memory-service.ts` | Port | Reviewed. Query quoting is correct. RRF is standard 1-based `1/(k+rank)` with k = 60 | None |
| `RuleBasedCompressor.compress` | Port | Deterministic and tested indirectly | None |
| `RuleBasedCompressor.summarize` | Rewrite | Session-scoped input, `nextSteps` | F3, F18 |
| `OpenAICompatibleCompressor` | Port as optional adapter after a live test | Unverified live; sends the raw prompt | F1, F17 |
| `embeddings.ts` | Port as optional adapter; add model and dimension checks | No dimension validation or model tag | F8, F9, F17 |
| `sqlite-store.ts` | Reference only | Schema and FTS DDL inform the new schema. Driver, migrations, and state root are decided by SMP-004 and DR-3 | F1, F6, F7, F8, F11 |
| `memory-repository.ts` | Port the interface shape as a contract port | Clean seam; add delete and retention | F7 |
| `memory-service.ts` orchestration | Rewrite | Summary window, prompt handling, retry and degraded-mode behaviour | F1, F3, F9, F10, F11 |
| `agent-lifecycle.ts` | Rewrite as the host-neutral capture contract | Thin; fits the host-adapter boundary | None |
| `claude-code-hook.ts` | Rewrite the mapping as a host adapter | Event mapping and path extraction are reusable; injection framing is not | F5, F10, F15 |
| `mcp/server.ts` | Discard the server. Keep the tool semantics | No standalone MCP server may be ported. Tool names and the index → search → get ordering carry over, reimplemented on the Kit's server with runtime-derived scope | F4, F13, F14 |
| `cli.ts` and `installClaudeCode` | Discard | No independent host installer may be ported. Keep the merge-not-replace requirement and its test | F15 |
| `factory.ts` | Discard | Replaced by Kit configuration. `.agent-memory/memory.db` default is replaced by `kitStateRoot` (DR-3) | F15 |
| `examples/` | Discard | Imports the package by name and is not compiled | None |

## 7. Dependencies and supply chain

- **Runtime dependencies:** none at the time of this audit. The MCP SDK later became the first runtime dependency (see `CHANGELOG.md`, Unreleased).
- **Development dependencies:** `typescript` `^5.8.3` (locked 5.9.3); `@types/node` `^24.0.0` (locked 24.19.4); `undici-types` 7.24.6 (transitive, dev only).
- **Lockfile:** `package-lock.json` was generated in the baseline commit, because the archive had none.
- **Engines:** `node >=22.16.0`.
- **Secret scan:** a regex scan of the archive for AWS-style, GitHub, OpenAI-style, Slack and PEM key formats, and for inline credentials, returned no matches. Network URLs are limited to `http://127.0.0.1:11434`. `gitleaks` and `trufflehog` are not installed here, so this is a limited scan and does not replace a dedicated scanner.
- **Actions:** the archive's CI pins actions by tag. The CI commit pins them by full commit SHA, using the same SHAs as the Agentic SDLC Kit's CI.

## 8. Verification results

| Check | Command | Node 22.23.5 | Node 24.22.3 | Newly introduced failures |
| --- | --- | --- | --- | --- |
| Frozen install | `npm ci` | Pass | Pass | None |
| Typecheck | `npm run typecheck` | Pass | Pass | None |
| Tests | `npm test` | 14/14 | 14/14 | None |
| Build | `npm run build` (part of `npm test`) | Pass | Pass | None |
| Dependency audit | `npm audit` | 0 findings | n/a | None |
| Package contents | `npm pack --dry-run` | As listed in section 4 | n/a | None |
| Standalone install | Tarball install and `agent-memory install claude-code` | Pass | Not run | None |
| Lint and format | Not configured | Not run | Not run | n/a |
| Defect probes P1–P3 | Section 9 | Reproduce F1–F4 | Not run | Existing defects, not new |

The baseline introduces no new failures. The existing defects are real and reproducible, but no existing test covers them.

## 9. Reproduction

Run from a checkout after `npm ci && npm run build`. Probes write only to `/tmp` scratch paths.

- **P1 (F2):** `redactSensitiveText` on `AKIAIOSFODNN7EXAMPLE`, `AIzaSyA1234567890abcdefghijklmnopqrstu`, `https://deploy:s3cretValue@github.com/x/y.git`, and `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl` returns each input unchanged.
- **P2 (F1, F3):** start a session whose prompt contains `ghp_abcdefghijklmnopqrstuvwxyz0123`. The stored prompt, `completeSession().request`, and `getIndex().summary.request` all contain the token. Separately, complete a session that has one observation after 200 newer observations in another session in the same project: `summary.completed` is empty.
- **P3 (F4):** record an observation for project `p1` through the CLI. Then run `mem_search` over MCP with `projectId: "p1"`, with `AGENT_MEMORY_PROJECT_ID=other-project` in the server's environment. The `p1` observation is returned.

## 10. Open items

- **Maintainer decisions:** integration mechanism (see `INTEGRATION.md` §3), and whether the default branch should receive this baseline.
- **Fix plan:** F1–F4 are the first items for the integration backlog. Each gets a failing test before its fix.
- **Do not use with sensitive prompts** until F1 is fixed.
