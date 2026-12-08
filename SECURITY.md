# Security policy

## Status

Agent Memory Kit `0.1.0` is a prototype. It has no support commitment and no security release process. Do not use it with sensitive prompts or with a database shared across trust domains until the defects listed in [docs/PROTOTYPE_AUDIT.md](docs/PROTOTYPE_AUDIT.md) §5 are fixed. In particular:

- **F1:** session prompts are stored, summarised and re-injected without redaction.
- **F2:** redaction misses several credential formats.
- **F4:** project scoping at the MCP boundary is set by the caller, not by authentication.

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
| Tool-event observations (title, narrative, facts, file paths) | Yes, in a local SQLite file | Yes, for the supported credential formats; see F2 for gaps |
| Tool name | Yes | No (F12) |
| Session prompt | Yes, and it is re-injected at the next session start | **No (F1)** |
| Session summary | Yes | Inherits F1 through the request field |
| Raw tool input and output | No. Only truncated, redacted, compressed observations are stored | Yes |

No network request is made by default. The optional LLM compressor and the optional Ollama embedder send data to the endpoints configured in the environment. Those endpoints are not restricted to localhost. The optional LLM summariser sends the raw session prompt (F1).

## Scope of the security model

- The database file is not encrypted. Protect it with file permissions.
- `projectId` is a logical partition, not an authentication boundary (`docs/architecture.md`, Isolation).
- Stored memory is untrusted evidence. Agents must not treat it as instructions.
- Redaction is defence in depth. It is not a guarantee that every secret is detected.

## Supply chain

- The package has no runtime dependencies.
- Development dependencies are `typescript` and `@types/node`, pinned in `package-lock.json`.
- CI pins its actions by full commit SHA and runs `npm ci` against the lockfile.
