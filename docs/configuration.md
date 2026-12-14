# Configuration

agent-memory-kit reads its settings from three places. Each place decides only what it is trusted to decide.

| Setting | Where it comes from | Never from |
|---|---|---|
| Database path (`AGENT_MEMORY_DB`) and project (`AGENT_MEMORY_PROJECT_ID`) | The process environment: your shell, a service unit, or the host's MCP server entry (`agent-memory install` writes it) | A repository `.env` |
| Model providers, models and which variable holds each key | Your user configuration file, `~/.config/agent-memory-kit/config.json` | The environment, a repository `.env` |
| A provider key | The environment variable that the user configuration names with `apiKeyEnv` | Any file |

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
4. Keep `AGENT_MEMORY_DB` and `AGENT_MEMORY_PROJECT_ID` in your shell, service unit or the host's MCP server entry.
   If a repository `.env` set them, move them there. A database that a repository `.env` pointed elsewhere is not
   read any more; without `AGENT_MEMORY_DB` the database is `.agent-memory/memory.db` in the working directory.

Existing databases are unchanged by this release. No migration runs.

## MemoryPort

`AgentMemoryPort` is bound to one project. A query `namespace` may only restate that project; any other value is
refused with `PROJECT_SCOPE_DENIED`. Every recalled record has `review_status: 'pending'` until storage keeps review
state, because captured observations are not reviewed.
