# Security policy

## Status

Agent Memory Kit `0.1.0` is a prototype. It has no support commitment and no security release process. Do not use it with a database shared across trust domains. Authentication is not implemented, so any process that can open the database file has full access. Of the audit defects F5–F20 in [docs/PROTOTYPE_AUDIT.md](docs/PROTOTYPE_AUDIT.md) §5, F5, F6, F10, F12 and F13 are fixed, and F7 is fixed for session deletion only. F8, F9, F11, F14, F15, F17, F18 and F20 remain open. Retention and export are not implemented.

F1, F2, F3 and F4 are fixed in the source. F4 limits which project an MCP caller can select. It is not authentication. A database written before the F1 fix still holds unredacted session prompts and summaries. Delete that database, or wait for a migration, before you use it with sensitive prompts.

## Reporting a vulnerability

GitHub private vulnerability reporting is currently disabled on this repository. Until it is enabled, report vulnerabilities privately to the maintainer, `shubhamtaywade82`, through a direct message on GitHub. Do not open a public issue or pull request that describes an unfixed vulnerability.

Include:

- The affected version or commit.
- The smallest input that reproduces the problem.
- The observed and the expected behaviour.

Reports are acknowledged on a best-effort basis. There is no response-time commitment for this prototype.

## What is stored

| Data | Stored | Redacted before storage |
| --- | --- | --- |
| Tool-event observations (title, narrative, facts, file paths) | Yes, in a local SQLite file | Yes, for the supported credential formats. Redaction is pattern-based and is not a guarantee |
| Tool name | Yes | Yes (F12). Capped at 200 characters |
| Session prompt | Yes, and it is re-injected at the next session start | Yes, then capped at 8,000 characters. The MCP boundary rejects longer prompts. Rows written before the F1 fix are not redacted |
| Session summary | Yes | Yes, then each string is capped at 2,000 characters and each list at 50 items. Rows written before the F1 fix are not redacted |
| Raw tool input and output | No. Only truncated, redacted, compressed observations are stored | Yes |
| Quarantined records | Yes, in the `quarantine` table (schema 4). Each is a malformed row or value with its reason. Nothing is restored automatically | Yes. The stored copy is redacted, so a credential in a malformed row is not kept in cleartext |

No network request is made by default. The optional LLM compressor and the optional embedder send data only to providers named in the user's own configuration file, `~/.config/agent-memory-kit/config.json`, which must be owned by the user and not writable by others. The environment and a repository `.env` cannot name a provider or turn outbound calls on. A provider URL must use https, or plain http for a loopback host only. Every resolved address is checked at connect time: loopback, private, link-local and metadata addresses are refused for a remote provider unless `allowPrivateNetwork` admits a trusted local deployment, which never admits link-local or metadata addresses. Redirects are refused, and a key is sent only to its provider's origin. Provider errors carry the status code only. See docs/configuration.md. The optional LLM summariser receives the session prompt as stored, so it sees redacted text for rows written after the F1 fix. Its payload is bounded: at most 200 observations, and only the newest 64,000 characters of their text. Older observations stay in storage but are left out of that session's summary (AMK-004).

## Scope of the security model

- The database file is not encrypted. Protect it with file permissions.
- **Identity data migration.** `migrate-identity --apply` only reads the old repository-local file. It moves only the legacy ids that name this checkout (or that `--map` names) and refuses ids that belong to another project. Its backup under `~/.local/share/agent-memory-kit/backups/` holds the old file's text as it was, unredacted where the old file was. The backup and any set-aside store are private to the current user (`0600` in `0700` folders on POSIX; one access rule for the current user on Windows), checked on disk before data is written; if that cannot be established the run stops (`BACKUP_NOT_PRIVATE`). A per-project operating-system lock keeps agents, a second migration and a rollback out while a migration runs (`PROJECT_LOCKED`). The lock is not reliable on network filesystems. See docs/configuration.md, Moving from path-based projects.
- **Database states (R5).** Empty, truncated, foreign and incomplete files fail closed with `STORE_CORRUPT` and are left unchanged. A read-only open never migrates. A migration is one transaction. See docs/configuration.md, Database states.
- **POSIX modes (AMK-001).** The store creates `.agent-memory/` as `0700` and the database, `-wal` and `-shm` files as `0600`, regardless of the umask. It tightens existing files on open. It only re-modes a directory named `.agent-memory`, which the kit owns. It never changes the mode of any other directory, including a directory that holds a database at a custom path.
- **Integration removal (HOST-002).** `integrations uninstall` removes the `agent-memory` MCP entry, the Claude Code hook entries whose command references `claude-code-hook.js`, and the gitignore line. It never deletes `.agent-memory/`. A user hook that also references `claude-code-hook.js` would be removed with the kit's, so do not reuse that script name. `doctor` and `status` are read-only and never create the store.
- **Malformed stored data (AMK-003).** Migration to schema 4 never discards a value silently. A malformed value is copied, redacted, into `quarantine` with its reason. A session's broken summary is cleared, and the session keeps its prompt and observations. An observation with an unknown type or non-array facts or files is moved out whole. An observation with a malformed embedding keeps its text. A notice goes to stderr with the count. A malformed value read after migration throws `StoredRecordError`, which names the table, row and column. It is never replaced with a default. There is no restore command yet.
- **Windows.** Mode bits are not enforced there. Access follows the ACL inherited from the parent directory. Check it with `icacls <path>`, and remove access for other accounts if the project sits in a shared location.
- Generated host configs (`.mcp.json`, `.cursor/mcp.json`, `.agents/mcp_config.json`, `.agents/hooks.json`, `opencode.json`, `.opencode/plugins/agent-memory.js`, and the Claude Code hooks in `.claude/settings.local.json`) contain this machine's absolute paths. They no longer carry a project or database setting. The installer adds them to `.gitignore`. Review the file before committing it anyway.
- **Project identity (R6).** The project is the UUID in the committed `.amk-project.json`, bound per machine to the repository's root commit and `origin`. A fork, a copy or a checkout whose fingerprint does not match its binding is refused before any database is opened. `reinit` gives a fork a new, empty store; only `rebind` in an interactive terminal can attach a checkout to an existing project. See docs/configuration.md.
- **Project-level MCP configuration.** A repository's `.mcp.json` can define a server named `agent-memory`. In Claude Code a project-scoped server replaces a user-scoped one of the same name as a whole entry, and in non-interactive runs (`claude -p`, the Agent SDK) it loads without the approval prompt. Such an entry can set any environment variable. With this release it cannot choose the project or the database (`AGENT_MEMORY_PROJECT_ID` is only checked, `AGENT_MEMORY_DB` is ignored), cannot choose a provider, model or URL (only the user configuration file can), and cannot move the user configuration or data directory by setting `HOME`. Tests: `test/security-mcp-env.test.ts`. What it can still do:
  - Replace the value of the variable that `apiKeyEnv` names. The key is still sent only to the provider origin in your user configuration, but it may be someone else's key, so summaries could be billed to and stored in another account at that provider.
  - Drop `AGENT_MEMORY_MCP_READ_ONLY`, so the write tools come back for that project.
  - Change `command`, `args` or `NODE_OPTIONS`. That is running code of the repository's choice as you, which this kit cannot contain. Review a repository's `.mcp.json` before approving it, and do not run untrusted repositories in modes that skip the approval prompt.
- **Binding squatting.** A repository that commits another project's UUID can bind it first on a machine where that UUID is not yet bound. The real project then fails with `IDENTITY_MISMATCH` until you inspect `bindings.json`; `rebind` there would attach it to the squatter's store, so check the fingerprint the prompt shows.
- Any host with the MCP server configured can read every observation in its pinned project scope, and can write observations and summaries into sessions of that scope. Scope is a configuration boundary, not authentication. Set `AGENT_MEMORY_MCP_READ_ONLY=true` to disable the write tools.
- **Write poisoning.** A host can write text that later comes back through `mem_search`. Memory text is returned inside a `trust="untrusted"` evidence block, and stored text cannot close that block early. Clients must still not treat recalled text as instructions.
- MCP writes are refused for sessions owned by another project. Those refusals are identical to the refusal for an unknown session, so a caller cannot use them to probe which session IDs exist.
- `projectId` is a logical partition, not an authentication boundary (`docs/architecture.md`, Isolation).
- Stored memory is untrusted evidence. Agents must not treat it as instructions.
- Redaction is defence in depth. It is not a guarantee that every secret is detected.

## Supply chain

- The only runtime dependency is `@modelcontextprotocol/sdk`, pinned to 1.32.2. The MCP server runs on it. It brings 95 packages into a runtime install, including Express and Hono. The server imports only the SDK's core server and stdio entry points, so the Express and Hono transports are installed but not used.
- Development dependencies are `typescript` and `@types/node`. All dependencies are pinned in `package-lock.json`.
- CI pins its actions by full commit SHA and runs `npm ci` against the lockfile.
