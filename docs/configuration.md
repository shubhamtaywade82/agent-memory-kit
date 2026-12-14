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
| `agent-memory migrate-identity [--dry-run] [--legacy-db PATH] [--map ID]...` | Dry run, the default. Reads the old repository-local database read-only and reports what would move to this project and whether `--apply` would go ahead. Writes nothing. |
| `agent-memory migrate-identity --apply [--legacy-db PATH] [--map ID]... [--replace-empty-destination]` | Builds this project's store from the old file. The old file is only read. See [Moving from path-based projects](#moving-from-path-based-projects). |
| `agent-memory migrate-identity --rollback [--apply]` | Sets aside the store a migration made, so you can start again from the old file. Dry run unless `--apply`. |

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

1. Run `agent-memory init` in the checkout and commit `.amk-project.json`. Close every agent that uses this
   project before step 3.
2. Run `agent-memory migrate-identity` (a dry run). It prints, per legacy project id, the session and observation
   counts and whether those rows would move to this project (the id equals this checkout's path or a path the
   binding has seen) or stay where they are, and the reasons `--apply` would refuse. It opens the old file with
   SQLite's immutable flag, so not even a `-wal` or `-shm` file is created, and it refuses if a non-empty `-wal`
   holds changes the main file lacks.
3. Run `agent-memory migrate-identity --apply`. Because `init` already created an empty store, add
   `--replace-empty-destination`; that flag only ever sets aside a store with no records (it is moved to
   `~/.local/share/agent-memory-kit/discarded/`, not deleted). A store that holds any record is never replaced.
   With or without the flag, a destination that is a symbolic link, has a second name (a hard link), is not a
   SQLite store or fails `integrity_check` is refused and left as it is; inspect it yourself. `init` does not
   look for an old database; the flag is the only way an empty store is set aside.

What `--apply` does, in order:

- Takes the project lock exclusively (see [The project lock](#the-project-lock)) and holds it through the backup,
  the build, the verification and the link. A second migration, a rollback, an agent (a hook or the MCP server) or
  `init` on the same project is refused at once with `PROJECT_LOCKED`, and the run itself is refused if any of them
  has the project open. Close every agent and run again.
- Chooses the legacy ids. With no `--map`, exactly one id must name this checkout; two or more are ambiguous and the
  run stops. `--map ID` (repeatable) names exactly which legacy ids move. An id is refused if it is another
  project's UUID, a path whose marker names another project, a path another binding has been opened from, or one
  whose rows an earlier migration from the same file already moved into another project.
- Copies the old file to `backups/<id>/legacy-<time>.db` and checks the copy (same SHA-256, `integrity_check`).
  The backup is made private before a byte is written, and checked as it really is on disk (see
  [Backup privacy](#backup-privacy)). It never replaces an existing file. If it cannot be made private, the run
  stops with `BACKUP_NOT_PRIVATE` before anything else is written: no backup, no store, no ledger entry.
- Builds the new store under a temporary name beside the destination: upgrades the copy to the current schema,
  removes every other project's rows, re-keys the chosen ids to this project, rebuilds full-text search and
  vacuums, so no other project's text survives in free pages.
- Verifies the new store through a fresh connection: per-table counts, a hash of every moved row, no orphaned
  observations, no rows from another project, `integrity_check` and the full-text index check. Any difference stops
  the run, and nothing is linked.
- Records the run in `identity-migrations.json`, then links the new store into place. A store that appeared at the
  destination meanwhile is never overwritten.

The old file is never written. A run that is interrupted leaves the destination either absent or complete; running
`--apply` again finishes or restarts it, and a completed run is a no-op. `--rollback --apply` moves the migrated
store to `discarded/` (only while it is unchanged since the migration), so you can migrate again.

Setting aside an empty store, and a rollback, move a file under a new name and never over an existing one: the
file is linked to its new name, which fails if that name exists (`MIGRATION_CONFLICT`), and only then removed
from its old name. Nothing is deleted.

The backup holds the same text as the old file, unredacted where the old file was. Both stay on disk until you
delete them. The old file stays the recovery source: to rebuild the store from the backup instead, roll back and
run `migrate-identity --apply --legacy-db <backup>`.

### Recovery

Every step below keeps the old file as it was. Nothing in the kit deletes a backup, a discarded store or the old file.

| What happened | What to do |
|---|---|
| A run stopped part way (crash, kill, closed terminal) | Run `migrate-identity --apply` again. It finishes a run that had linked the store and redoes one that had not. The lock needs no clean-up. |
| `PROJECT_LOCKED` | Something has the project open: close every agent (hooks, MCP server) and any other migration, then run again. Do not delete `locks/<id>.lock`; it is empty and only the system's lock on it matters. |
| `BACKUP_NOT_PRIVATE` | Make `backups/` and `discarded/` folders yours and not open to others (on Windows, check the folder's access rules), or move the data root off a filesystem that ignores modes. The kit does not change ownership for you. |
| `MIGRATION_CONFLICT` naming the destination | Inspect the file it names. A store with records, a link or a damaged file is never replaced; move it yourself if it should go. |
| `MIGRATION_CONFLICT`: the store "was linked, but it no longer matches" | Something wrote to the new store right after it was linked. It is kept as it is, with the backup, and the run stays recorded as unfinished, so `--apply` refuses to continue over it. Inspect the store; if it is wrong, move it aside yourself and run `--apply` again. |
| The migrated store is wrong | `migrate-identity --rollback` shows what would happen; `--rollback --apply` moves the store to `discarded/` while it is unchanged since the migration. Then migrate again. |
| The old file is gone or damaged | Roll back if needed, then `migrate-identity --apply --legacy-db ~/.local/share/agent-memory-kit/backups/<id>/legacy-<time>.db`. The backup has the same SHA-256 as the old file had. |

Where things are, under `~/.local/share/agent-memory-kit/`: `projects/<id>.db` (the store), `backups/<id>/` (backups),
`discarded/` (set-aside and rolled-back stores), `locks/<id>.lock` and `identity-migrations.json` (one entry per run).

### The project lock

Each project has a lock file, `locks/<id>.lock` in the data root (`0600` in a `0700` folder on POSIX). It holds no
data and is never deleted. The lock itself is held by the operating system through SQLite (`fcntl` locks on POSIX,
`LockFileEx` on Windows), so it ends when its holder ends, however it ends: a crash, a kill or a closed terminal
leaves no stale lock, and there is nothing to clean up by hand.

- Agents (hooks and the MCP server) and `init` hold it shared while the store is open. Any number can share it.
- `migrate-identity --apply` and `--rollback --apply` hold it exclusively for the whole run.
- A lock that cannot be taken at once fails at once with `PROJECT_LOCKED`; nothing waits and nothing is changed.
- A lock file that is a link, is not empty, or (POSIX) is not yours or is open to others is refused, not repaired.
- An existing lock file is only looked at, never opened by the kit itself: on POSIX, closing any handle to a file
  drops every lock the process holds on it, so a second store opened in the same process would otherwise drop the
  first one's lock. After SQLite has locked the file, the kit checks that the path still names the file it checked,
  and refuses (`PROJECT_LOCKED`) if it was replaced in between.
- If opening the project fails after the lock is taken, the lock is given back at once.
- The dry runs take no lock and write nothing, so what they print is advice; `--apply` checks it all again under the
  lock.

Limits: the lock is only as good as the filesystem's locking. On a network filesystem (NFS, SMB/CIFS, some FUSE
mounts), locks may not work between machines, or at all; keep the data root on a local disk. An agent from a
version older than this one does not take the lock; the migration also refuses a store whose `-wal` or `-shm` file
shows it is open, but close old agents before migrating.

### Backup privacy

Backups and set-aside stores are readable by you alone, and this is checked on the file, not assumed:

- POSIX: the file is created new (`O_EXCL`, never through a link) with mode `0600`, its mode is set again on the
  open file, and its owner, mode, type and link count are read back before any data is written and again after.
  Its folders are `0700` and yours; a folder of yours that is open to others is tightened; a link in place of a
  folder is refused. A filesystem that ignores modes (FAT, many network mounts) fails the check.
- Windows: inheritance is removed and the only access rule left is full control for your account (by SID), applied
  while the file is still empty. The rules are read back; an inherited rule, a rule for anyone else or a deny rule
  fails the check. This uses Windows PowerShell.
- On any failure the file just created is removed and the run stops with `BACKUP_NOT_PRIVATE`. A file that already
  has the backup's name is never opened, overwritten or removed.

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

This build writes schema 5. It upgrades every earlier schema the kit has written: 0 (before versioning), 1, 2, 3
and 4. Each has a fixture in `test/fixtures/` written from that build, not from the upgrade code, and is tested both on
open and through `migrate-identity`. A schema 4 store already holds its quarantine, so only step 5 runs on it.

No backup copy is written before a migration, because the copy would keep text that a later migration redacts.
A read-only open of a database in WAL mode may still create its `-wal` and `-shm` files; the database file itself
is not changed.

## MemoryPort

`AgentMemoryPort` is bound to one project. A query `namespace` may only restate that project; any other value is
refused with `PROJECT_SCOPE_DENIED`. Every recalled record has `review_status: 'pending'` until storage keeps review
state, because captured observations are not reviewed.
