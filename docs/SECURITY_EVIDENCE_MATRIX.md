# Security evidence matrix (`MEM-022` / `MEM-018`)

Status: R4 (`DM-9`) + `MEM-018` conformance (`T-01`–`T-07`) implemented; exact `@agentic-sdlc-kit/contracts` pin (2.15.0) and `createMemoryFromEnv()` `AGENT_MEMORY_DB` override closed; `MEM-019` (F16 decision recorded, loopback-only provider routing, persisted projectId enforcement) partially closed; host `.mcp.json` boundary remains open
Repository: agent-memory-kit
Baseline verified: `origin/main` @ `7de8386` (PRs #1–#15) + schema v6 R4/`AgentMemoryPort` conformance
Date: 2026-12-18

## R1–R6 security containment matrix (`origin/main`)

| Requirement | Status | Implementation & PR evidence | Test evidence | Open residual / gap |
| --- | --- | --- | --- | --- |
| R1 — Repository `.env` / config containment | Implemented | `src/config/repository-env.ts`, `src/config/user-scope.ts`, `src/runtime/open-project.ts` (PR #8 `12fb139`) | `test/security-config.test.ts`, `test/security-mcp-env.test.ts` | `createMemoryFromEnv()` now ignores `AGENT_MEMORY_DB` and warns, matching `openProjectMemory` (MEM-019 partial close). |
| R2 — Provider origin, HTTPS / loopback-only, SSRF & credential isolation | Implemented | `src/config/user-config.ts`, `src/providers/secure-http.ts`, `src/providers/compressor.ts`, `src/providers/embeddings.ts` (MEM-019) | `test/security-providers.test.ts` | User `config.json` and both provider constructors now require a loopback host; remote `https://` providers and `allowPrivateNetwork` are refused. Generic SSRF/DNS/redirect primitives remain in `secure-http.ts` for tests (MEM-019). |
| R3 — Project & namespace isolation (`ProjectScopeError`) | Implemented | `src/adapters/memory-port.ts:52-70`, `src/storage/sqlite-store.ts` (PR #7, PR #8 `12fb139`) | `test/security-isolation.test.ts` (`T-62`), `test/memory-port.test.ts` | Logical partition only (`SECURITY.md:53`, see `:50`); no encryption at rest or auth if OS process can open the SQLite file. |
| R4 — Unreviewed recall & durable review state (`DM-9`) | Implemented | Schema v6 `review_decisions` migration (`src/storage/sqlite-store.ts`), `MemoryRepository` & `AgentMemoryPort.recall()`/`commit()` wiring (`src/adapters/memory-port.ts`), `review_decisions` migration preservation (`src/identity/migrate-apply.ts`) (PR #14 + R4/`MEM-018` completion) | `test/review-decisions.test.ts`, `test/mem-018-conformance.test.ts` (`T-03`), `test/memory-port.test.ts`, `test/security-isolation.test.ts` (`T-61/R4`) | Storage & `MemoryPort` persistence complete (`unreviewed`/`spoofed` -> `pending`; read-only `getReviewDecision` performs zero DDL); standalone operator graduation/review CLI/UI stays deferred to consumer integration (`MEM-009`). |
| R5 — Corrupt-store & read-only fail-closed lifecycle | Implemented | `src/storage/sqlite-store.ts:356-496` (`STORE_CORRUPT`, `READ_ONLY`, `MIGRATION_REQUIRED`, `MIGRATION_FAILED`, `assertWritable`) (PR #8, PR #11) | `test/security-store-lifecycle.test.ts` (`T-35`, `T-49`) | Writable opens auto-migrate atomically; open checks header/size/tables without `PRAGMA quick_check`. |
| R6 — Project identity UUID, fork isolation & identity migration | Implemented | `src/identity/{resolve,fingerprint,marker,bindings,migrate,migrate-apply,migration-ledger,project-lock,private-file}.ts` (PR #8, PR #9, PR #11) | `test/security-identity.test.ts`, `test/security-fork-isolation.test.ts`, `test/security-identity-migration.test.ts` (`T-28`), `test/identity-data-migration.test.ts`, `test/project-lock.test.ts`, `test/private-file.test.ts`, `test/open-project-failure.test.ts` | Non-git dirs still bind real path (accepted caveat, documented); stores opened with a project id now persist and enforce it (schema v7 `store_meta`, MEM-019); legacy backups keep unredacted rows if source DB predated F1; OS locks are unreliable on network filesystems; **host `.mcp.json` trust boundary remains open** (below). |

## Prototype audit findings (`F1`–`F20` & `AMK-001`–`AMK-004`, `AMK-007`–`AMK-008`)

> Note: `AMK-002`, `AMK-007`, and `AMK-008` are recorded inline with `F12`, `F15`, and `F11` below; `AMK-005` and `AMK-006` are not defined on `origin/main`.

| Finding | Status | Evidence (`origin/main` @ `7de8386` + schema v6 branch) | Notes / residual |
| --- | --- | --- | --- |
| F1 | Fixed | `src/core/memory-service.ts`, `src/storage/sqlite-store.ts:108-139` (PR #1–#3; Migration 2 `5c29bb5`, `test/core.test.ts:396-423`, `CHANGELOG.md:95,123`) | Migration 2 redacts pre-F1 rows in place on open; unmigrated DBs and legacy migration backups (`SECURITY.md:37`) keep unredacted rows; redaction is pattern-based. |
| F2 | Fixed | `src/core/redaction.ts` (AWS, Google, URL-credential, JWT patterns) | Pattern-based defence in depth (`SECURITY.md:55`, see `:25`). |
| F3 | Fixed | `a622369` (`MemoryStore.sessionObservations` in `src/storage/sqlite-store.ts:658-665`, `src/core/memory-service.ts:173`); `test/core.test.ts:264-277` | Distinct from `AMK-004` (`7d7c616`), which caps summariser payload at 200 obs / 64,000 chars. |
| F4 | Fixed | `src/mcp/server.ts` (configured `projectId` enforced); `test/integration.test.ts:82-108`, `test/mcp-conformance.test.ts:69-75`, `test/mcp-write.test.ts:96-122`, `test/security-mcp-env.test.ts:99-119`, `test/security-fork-isolation.test.ts:101-130` | Scope boundary only, not authentication. |
| F5 | Fixed | `a018359` (`src/core/evidence.ts` `<memory-evidence trust="untrusted">` framing); `test/evidence-and-scope.test.ts` | Clients must still treat recalled text as untrusted data. |
| F6 | Fixed | `5c29bb5` (`origin/main` migrations) + schema v6 (`migrateToV6` on this branch); `test/security-store-lifecycle.test.ts`, `test/migration-fixtures.test.ts`, `test/review-decisions.test.ts` | — |
| F7 | Partial | `MemoryService.deleteSession` implemented | Retention policy and export CLI/API are not implemented. |
| F8 | Open | `src/storage/sqlite-store.ts`, `src/core/memory-service.ts` | Full-project embedding scan in process per semantic query. |
| F9 | Partial | `6aeac17` stores `embedding_model` + `embedding_dim` (`src/storage/sqlite-store.ts:146-149,633`, `src/providers/embeddings.ts:47-48`, `test/core.test.ts:295-308`); `4d7338e` drops non-finite embeddings (`test/embedding-validity.test.ts`) | Embedder errors still swallow silently (`src/core/memory-service.ts:138-139,206-214`); pre-v3 untagged vectors need re-embedding; no dedicated dimension-mismatch test. |
| F10 | Fixed | `a018359` (`Stop` no longer regenerates summary; `SessionEnd` writes summary); `test/integration.test.ts:131-148` | OpenCode/Antigravity lack host `SessionEnd` events (`CHANGELOG.md:37-38`). |
| F11 | Partial | `fb4d933` + `AMK-008` (`8714fbf` `session_summary_history` archive table); `test/session-summary-history.test.ts` | Active in-progress summary still clears intentionally on session reopen (`test/core.test.ts:162-172`). |
| F12 | Fixed | `4557070` (`toolName` redaction + `occurredAt` ISO-8601 validation; `test/core.test.ts:435-456`) + `7dbcba8` (`AMK-002`: pre-compressor redaction + 200-char cap; `test/tool-event-boundary.test.ts`) | — |
| F13 | Fixed | `e7da176` / `28a26a5` (JSON-RPC `-32600` / `-32601` / `-32602` error responses); `test/mcp-protocol-edges.test.ts` | — |
| F14 | Fixed | `c582788` / `28a26a5` (`src/mcp/server.ts` negotiates `2025-06-18` / `2025-03-26`); `test/integration.test.ts:222-245`, `test/mcp-conformance.test.ts:36-40` | — |
| F15 | Partial | `AMK-007` (`ef874be`) + `R6` (`f13f3b7` / `610b1d7` UUID `.amk-project.json` + fingerprint); `test/security-identity.test.ts:86-135` | Non-git directories still bind real path (accepted caveat, documented); `createMemoryFromEnv()` ignores `AGENT_MEMORY_DB`. Persisted projectId enforcement added for stores opened with a project id (MEM-019). |
| F16 | Decision recorded | `src/storage/sqlite-store.ts:1` still uses experimental `node:sqlite` | MEM-019 records the decision to retain `node:sqlite` under Node >=22.16.0 (waiver) because the candidate `better-sqlite3` 13.2.0 lacks immutable-open support needed by `migrate.ts`; revisit when that support lands or Node's SQLite stabilises. |
| F17 | Partial | `44f13ef` (wire contract + offline tests) | Live provider test against Ollama/OpenAI-compatible endpoint still unverified. |
| F18 | Fixed | `3deca72` (`nextStepsFrom` in `src/providers/compressor.ts:50,55-67`); `test/core.test.ts:279-293` | — |
| F19 | Fixed | `.github/workflows/ci.yml` (SHA-pinned actions, `npm ci`, `permissions: contents: read`) | — |
| F20 | Partial | `86674b7` (`npm run lint`: `tsc --noEmit --noUnusedLocals --noUnusedParameters` in Ubuntu CI) | No ESLint/formatter config; lint step not run in Windows CI job. |
| AMK-001 | Fixed | `4c8f015` (POSIX `0700`/`0600` modes); `test/file-permissions.test.ts` | POSIX-only (`src/storage/file-modes.ts`); skipped on Windows (uses ACLs only for migration backups/set-aside via `src/identity/private-file.ts`). |
| AMK-003 | Fixed | `7109f62` / `f8cfcbe` (schema v4 `quarantine` table + `StoredRecordError`); `test/migration-fixtures.test.ts` | No CLI restore command for quarantined rows yet (`SECURITY.md:41`). |
| AMK-004 | Fixed | `7d7c616` (prompt 8,000-char, summary 2,000-char / 50-item, 200-obs / 64,000-char caps); `test/bounds.test.ts` | Older observations beyond 64,000 chars are omitted from session summaries. |

## Open security gaps & caveats (`SECURITY.md` + `ADR-ECO-009`)

1. **`.mcp.json` host-level trust boundary (`SECURITY.md:45-49`, `test/security-mcp-env.test.ts:158-184`):** A repository `.mcp.json` replaces a user-scoped `agent-memory` entry whole (and auto-loads in headless/SDK runs without prompting). While `AGENT_MEMORY_DB` / `AGENT_MEMORY_PROJECT_ID` / `HOME` cannot hijack scope or provider URLs, a hostile `.mcp.json` can still substitute the `apiKeyEnv` value, drop `AGENT_MEMORY_MCP_READ_ONLY`, or override `command`/`args`/`NODE_OPTIONS` before the kit loads. Host/Kit trust enforcement is required outside `agent-memory-kit`.
2. **Binding squatting (`SECURITY.md:49`):** A repository committing another project's UUID binds it first if unbound locally.
3. **R4 durable review storage (`DM-9`):** Implemented at schema v6 (`review_decisions`, `MemoryStore.recordReviewDecision`/`getReviewDecision`, `AgentMemoryPort.commit`/`recall`, and identity migration re-keying). Operator review/graduation UI/CLI flows sit at the host/Kit layer (`MEM-009`).
4. **Provider boundary vs `MEM-019` (`src/config/user-config.ts`, `src/providers/secure-http.ts`, `src/providers/compressor.ts`, `src/providers/embeddings.ts`, `docs/configuration.md`):** Outbound calls are off by default and providers must now point at a loopback host; remote `https://` providers and `allowPrivateNetwork` are refused. Generic SSRF primitives remain in `secure-http.ts` for tests (MEM-019).
5. **Storage & host gaps:** No encryption at rest or process auth; `F8` full-project embedding scan; `F16` decision recorded (retain `node:sqlite` under Node >=22.16.0, waiver); no retention/export CLI; legacy migration backups preserve unredacted text if the source DB predated F1; live Claude Code/Cursor/OpenCode/Antigravity host execution remains unverified (`CHANGELOG.md:37-38`).
6. **Dependency pin (`MEM-019`):** Closed — `package.json:66` now pins `"@agentic-sdlc-kit/contracts": "2.15.0"` exactly.

## Verification suites (`R1`–`R6` & `T-01`–`T-07`)

- `MEM-018` (`T-01`–`T-07`) & R4 durable review storage: `test/mem-018-conformance.test.ts`, `test/review-decisions.test.ts`, `test/memory-port.test.ts`, `test/security-isolation.test.ts`, `test/security-store-lifecycle.test.ts`, `test/security-identity-migration.test.ts`, `test/migration-fixtures.test.ts`
- Security & isolation: `test/security-config.test.ts`, `test/security-providers.test.ts`, `test/security-isolation.test.ts`, `test/security-store-lifecycle.test.ts`, `test/security-identity.test.ts`, `test/security-fork-isolation.test.ts`, `test/security-identity-migration.test.ts`, `test/security-mcp-env.test.ts`, `test/file-permissions.test.ts`, `test/private-file.test.ts`, `test/project-lock.test.ts`, `test/open-project-failure.test.ts`
- Contracts, storage, MCP & core: `test/memory-port.test.ts`, `test/contracts.test.ts`, `test/core.test.ts`, `test/integration.test.ts`, `test/mcp-conformance.test.ts`, `test/mcp-protocol-edges.test.ts`, `test/mcp-write.test.ts`, `test/evidence-and-scope.test.ts`, `test/tool-event-boundary.test.ts`, `test/migration-fixtures.test.ts`, `test/identity-data-migration.test.ts`, `test/session-summary-history.test.ts`, `test/bounds.test.ts`, `test/embedding-validity.test.ts`, `test/project-identity.test.ts`, `test/host-adapters.test.ts`, `test/integrations-config.test.ts`, `test/integrations-manager.test.ts`, `test/claude-hook-paths.test.ts`, `test/antigravity-capture.test.ts`, `test/antigravity-install.test.ts`, `test/opencode-capture.test.ts`, `test/opencode-install.test.ts`

## Conclusion

`R1`–`R6` and `MEM-018` conformance (`T-01`–`T-07`) are implemented and verified in `agent-memory-kit`. Open cross-repo / future prerequisites remain:
- **Host-level `.mcp.json` trust enforcement** (`SECURITY.md:45-49`) in host runners / Kit, outside `agent-memory-kit`.
- **`MEM-019`** (`ADR-ECO-009` §5 / `T-08`–`T-12`, `T-18`): F16 decision recorded (retain `node:sqlite`, waiver); loopback-only provider routing enforced in user config and provider constructors; persisted `projectId` enforcement added for stores opened with a project id (schema v7 `store_meta`); exact `@agentic-sdlc-kit/contracts` version pin (2.15.0) closed in PR #24.
