# Configuration

agent-memory-kit reads its settings from three places. Each place decides only what it is trusted to decide.

| Setting | Where it comes from | Never from |
|---|---|---|
| Project | The `.amk-project.json` marker in the checkout, bound on this machine to the repository's fingerprint (see Project identity) | The environment, a repository `.env`, a host's MCP entry |
| Database path | Derived: `~/.local/share/agent-memory-kit/projects/<project id>.db` | `AGENT_MEMORY_DB` (ignored), a repository `.env` |
| Model providers, models and which variable holds each key | Your user configuration file, `~/.config/agent-memory-kit/config.json` | The environment, a repository `.env` |
| A provider key | The environment variable that the user configuration names with `apiKeyEnv` | Any file |

`~` is the home directory of the operating-system account the process runs as, read from the account database. The
`HOME` variable is not used for it, so an MCP server entry that sets `HOME` cannot point the kit at another
configuration or data directory.

A `.env` file in the working directory is never loaded. When one sets a memory-kit variable, the kit names the
variable on stderr and ignores it; the value is never printed.

## Outbound calls are off by default

With no user configuration file, nothing leaves the machine: observations are compressed by the deterministic
`RuleBasedCompressor` and search uses SQLite FTS5. `MEMORY_LLM_ENABLED`, `MEMORY_LLM_BASE_URL`, `MEMORY_LLM_MODEL`,
`MEMORY_LLM_API_KEY`, `MEMORY_EMBEDDINGS_ENABLED`, `OLLAMA_BASE_URL` and `MEMORY_EMBEDDING_MODEL` are ignored; the kit
names any that are set on stderr.

## The user configuration file

```json
{
  "version": 1,
  "providers": {
    "local-ollama": { "baseUrl": "http://127.0.0.1:11434" },
    "openrouter": { "baseUrl": "https://openrouter.ai/api/v1", "apiKeyEnv": "AGENT_MEMORY_OPENROUTER_KEY" }
  },
  "summarization": { "provider": "local-ollama", "model": "qwen3.5:9b" },
  "embeddings": { "provider": "local-ollama", "model": "nomic-embed-text" }
}
```

- For a local Ollama, the summarisation provider's `baseUrl` is the `/v1` path: `http://127.0.0.1:11434/v1`. The
  embeddings provider uses the root, `http://127.0.0.1:11434`. Give them two provider entries if you use both.
- `summarization` and `embeddings` are each optional. Leave one out to keep it off.
- Unknown keys are refused, so a typo cannot silently turn something on.

The file must be owned by you and must not be writable by group or others, and the same holds for its directory:

```bash
mkdir -p ~/.config/agent-memory-kit && chmod 700 ~/.config/agent-memory-kit
chmod 600 ~/.config/agent-memory-kit/config.json
```

An invalid or unsafe file turns outbound calls off and prints the reason on stderr.

### Provider URLs

- `https://` for any provider. Plain `http://` only for a loopback host (`127.0.0.0/8`, `::1`, `localhost`).
- No user name, password, query string or fragment in the URL.
- Each address a remote host resolves to is checked when the connection opens. Loopback, private networks
  (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7), link-local, cloud metadata addresses and other special ranges
  are refused. One refused address refuses the whole answer.
- `"allowPrivateNetwork": true` on a provider admits loopback and private-network addresses for a trusted local
  deployment (for example an Ollama on your LAN behind https). It never admits link-local or metadata addresses.
- Redirects are never followed.

### Keys

A provider's key is read from the environment variable its `apiKeyEnv` names, and is sent only to that provider's
origin. The file never holds a key. Errors carry the HTTP status only, never the response body or the key.

## Migrating from environment or `.env` settings

Earlier versions read provider settings from the environment and from a repository `.env`. To keep the same
behaviour:

1. Remove `MEMORY_LLM_*`, `MEMORY_EMBEDDINGS_ENABLED`, `OLLAMA_BASE_URL` and `MEMORY_EMBEDDING_MODEL` from every
   repository `.env`, shell profile, service unit and MCP server entry. They are ignored now.
2. Write `~/.config/agent-memory-kit/config.json` as above, with the same URL and model you used before. A remote
   provider must use https.
3. If you used `MEMORY_LLM_API_KEY`, move the key into a new variable that only your shell or service sets, for
   example `AGENT_MEMORY_OPENROUTER_KEY`, and name it with `apiKeyEnv`. Do not keep keys in a repository `.env`.
4. Remove `AGENT_MEMORY_DB` and `AGENT_MEMORY_PROJECT_ID` from repository `.env` files and MCP server entries. The
   database location now follows the project identity (below), and the project id can only be confirmed, not chosen.

Existing databases are unchanged by this release. No data migration runs; see "Moving from path-based projects".

## Project identity

A project is a random UUID in `.amk-project.json` at the checkout root. Commit that file. On each machine the kit
binds the UUID to the repository's fingerprint in `~/.local/share/agent-memory-kit/bindings.json`:

- a git checkout: its root commit and its normalised `origin` URL (scheme, credentials and a trailing `.git` dropped,
  host lowercased, so the https and ssh forms of one URL match);
- a git repository with no commits, or a directory outside git: its real path.

| Command | What it does |
|---|---|
| `agent-memory init` | Writes a new marker, binds it, creates an empty store. Refuses if a marker exists. |
| `agent-memory reinit` | For a fork or copy: writes a new id into the marker, binds it, creates an empty store. The old id, its binding and its database are not touched, and no record is copied. |
| `agent-memory rebind` | Binds this checkout to the existing id in its marker, for a moved or re-cloned repository whose fingerprint changed. Asks you to type `rebind` in an interactive terminal; refuses without one, so an agent's shell tool cannot answer for you. |
| `agent-memory migrate-identity --dry-run [--legacy-db PATH]` | Reads the old repository-local database read-only and reports what would move to this project. Writes nothing. |

The first time a hook, the MCP server or the CLI meets a committed marker that is not bound on this machine (a fresh
clone), it binds it. After that:

- the same repository at another path, or a git worktree, opens the same project;
- a fork (same root commit, different `origin`), a copy whose `origin` was removed, or a non-git copy of the
  directory fails with `IDENTITY_FORK_SUSPECTED` or `IDENTITY_MISMATCH`, and nothing is opened. Run `reinit` in a
  fork, or `rebind` if it really is the same project;
- a checkout with no marker is `IDENTITY_UNBOUND`: hooks stay silent (they say so once at session start) and the
  host's work continues.

`AGENT_MEMORY_PROJECT_ID` and the CLI `--project` flag may only repeat the resolved project: its UUID, or the checkout
path that earlier installers wrote. Any other value fails with `IDENTITY_MISMATCH`. `AGENT_MEMORY_DB` is ignored by the
hooks, the MCP server and the CLI, and named once on stderr. `createMemoryFromEnv()` still reads it for library callers.

`bindings.json` and its directory must be owned by you and not writable by group or others. A file that is unsafe or
does not parse stops every project with `IDENTITY_BINDING_CORRUPT`; it is never rewritten to recover.

## Moving from path-based projects

Earlier versions kept each project's memory in `<checkout>/.agent-memory/memory.db`, with the checkout path (or the
value of `AGENT_MEMORY_PROJECT_ID`) as the project id. This version does not read that file. It is left in place,
unchanged, and its memory is not visible under the new id until it is migrated.

1. Run `agent-memory init` in the checkout and commit `.amk-project.json`.
2. Run `agent-memory migrate-identity --dry-run`. It prints, per legacy project id, the session and observation
   counts and whether those rows would move to this project (the id equals this checkout's path or a path the
   binding has seen) or stay where they are. It opens the old file with SQLite's immutable flag, so not even a
   `-wal` or `-shm` file is created, and it refuses if a non-empty `-wal` holds changes the main file lacks.
3. The step that copies the rows is not in this version. Keep the old file until it is.

## Database states

Opening a database checks it before SQLite touches it. Every failure leaves the file unchanged:

| State | Result |
|---|---|
| Missing (read-only open) | `STORE_NOT_FOUND` |
| Missing (writable open) | A new database is built under a temporary name, with every migration in one transaction, then linked into place |
| Empty file (0 bytes) | `STORE_CORRUPT`: an empty file is not treated as a new store |
| Not SQLite, truncated, or shorter than its header records | `STORE_CORRUPT` |
| SQLite, but without the kit's tables, or with tables missing for its schema version | `STORE_CORRUPT` |
| Older schema, read-only open (`AGENT_MEMORY_MCP_READ_ONLY=true`) | `MIGRATION_REQUIRED`; no migration runs |
| Older schema, writable open | Every pending step runs in one transaction; a failure rolls all of them back (`MIGRATION_FAILED`) |
| Newer schema than this build | Refused |

No backup copy is written before a migration, because the copy would keep text that a later migration redacts.
A read-only open of a database in WAL mode may still create its `-wal` and `-shm` files; the database file itself
is not changed.

## MemoryPort

`AgentMemoryPort` is bound to one project. A query `namespace` may only restate that project; any other value is
refused with `PROJECT_SCOPE_DENIED`. Every recalled record has `review_status: 'pending'` until storage keeps review
state, because captured observations are not reviewed.
