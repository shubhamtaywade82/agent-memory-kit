# Production Readiness Criteria

Status: proposed (2026-12-17). Tracks the remaining work before shared memory is production-ready.

## Required before production

- Database migration guarantees (forward + rollback, tested).
- Project identity resolution (stable project key across hosts).
- Backup and export (portable, documented restore).
- Retention and deletion (TTL, explicit delete, GDPR-style erasure).
- Retrieval scaling (benchmarked at expected corpus sizes).
- Live-host conformance (Claude Code, Codex, Cursor, Gemini, OpenCode, Aider).

## Ownership

- `agent-memory-kit` owns storage, retrieval, and adapter implementation.
- `agentic-sdlc-kit` owns when memory is read, written, and trusted (via `MemoryPort`).
- See ADR-ECO-009 in agentic-sdlc-kit for the ownership decision.

## Current status

The implementation is a v0.1 foundation. Host support is not yet fully verified end-to-end.
Do not describe it as production-ready until every item above is checked off and evidenced.
