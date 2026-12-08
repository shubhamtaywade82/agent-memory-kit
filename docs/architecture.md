# Architecture and design decisions

This document describes the v0.1 design as built. Known defects against these goals are listed in [PROTOTYPE_AUDIT.md](PROTOTYPE_AUDIT.md). The boundary with Agentic SDLC Kit is in [INTEGRATION.md](INTEGRATION.md).

## Design goals

1. Keep the memory engine independent of any one agent host.
2. Store small observations rather than full tool transcripts.
3. Make the cheap path the default: index first, search second, details last.
4. Keep local usage fully functional without a hosted LLM or embedding service.
5. Treat historical memory as untrusted evidence, not executable instructions.
6. Keep persistence behind a repository contract so the SQLite adapter can be replaced.

## Data model

### Session

A session belongs to one `projectId` and stores the initial request, start/end timestamps, agent identity, working directory, and a compact structured summary.

### Observation

An observation belongs to one session and one project. It records the originating tool name, observation type, short title, narrative, facts, touched file paths, timestamp, approximate raw/compressed token counts, and optional embedding vector.

Raw tool input/output is not copied to the database as a transcript. It is redacted, truncated, passed to the configured compressor, and only the bounded observation is stored.

## Capture path

```mermaid
sequenceDiagram
  participant Host as Agent host
  participant Adapter as Host adapter
  participant Service as MemoryService
  participant Redact as Redaction
  participant Compressor as Compressor
  participant Embed as Optional embedder
  participant DB as SQLite repository
  Host->>Adapter: SessionStart / PostToolUse / Stop / SessionEnd
  Adapter->>Service: Lifecycle event
  Service->>DB: Start or load session
  Service->>Redact: Sanitize and truncate tool event
  Redact-->>Service: Sanitized event
  Service->>Compressor: Compress event into observation
  Compressor-->>Service: Typed observation
  opt Embeddings enabled
    Service->>Embed: Embed compact observation
    Embed-->>Service: Vector
  end
  Service->>DB: Persist observation and FTS index
  Host->>Adapter: Stop (turn checkpoint)
  Adapter->>Service: Complete checkpoint
  Service->>DB: Persist structured summary
  Host->>Adapter: SessionEnd (final lifecycle boundary)
  Adapter->>Service: Finalize session
  Service->>DB: Persist final structured summary
```

## Search path

- FTS5 builds a safe MATCH query from normalized, quoted words and uses BM25 rank.
- The optional vector path embeds the query and calculates cosine distance against vectors for the selected project.
- Candidate lists are fused with reciprocal-rank fusion (`1 / (k + rank)`).
- Search returns IDs, titles, types and scores. The caller fetches selected full observations in a separate `mem_get` call.

The current vector adapter is intentionally simple: vectors are persisted as JSON in SQLite and compared in process. This is appropriate for a local prototype/small project history, but it is O(N) per semantic query. For larger corpora, implement a vector-index adapter (for example, Chroma or pgvector) and preserve the `EmbeddingProvider`/`MemoryRepository` boundaries.

## Module boundaries

- `core/types.ts`: public domain contracts.
- `core/memory-service.ts`: lifecycle, capture orchestration and retrieval policy.
- `storage/memory-repository.ts`: storage abstraction.
- `storage/sqlite-store.ts`: SQLite + FTS5 implementation.
- `providers/compressor.ts`: deterministic and OpenAI-compatible compressors.
- `providers/embeddings.ts`: Ollama embeddings and vector distance calculation.
- `adapters/agent-lifecycle.ts`: host-neutral adapter for SDK consumers.
- `adapters/claude-code-hook.ts`: Claude Code hook protocol adapter.
- `mcp/server.ts`: MCP stdio server exposing retrieval operations.

## Isolation

Search and detail reads are constrained by `projectId`. A session ID cannot be reassigned to another project. For deployments where multiple trust domains share one process or database, use distinct DBs or add authenticated tenant identity to the repository boundary; `projectId` is a logical partition, not authentication.

## Deliberate non-goals for v0.1

No transcript viewer, background queue, team sync, remote worker, encryption layer, lifecycle integration for every coding agent, or automatic memory deletion policy. These add operational scope and should follow concrete requirements from the host platform.
