# Security evidence matrix (MEM-018 prerequisite)

Status: draft — remediation incomplete
Repository: agent-memory-kit
Date: 2026-12-17

## Fixed findings

| Finding | Status | Evidence |
| --- | --- | --- |
| F1 | Fixed | SECURITY.md; redaction applied to session prompts/summaries |
| F2 | Fixed | Redaction patterns extended |
| F3 | Fixed | Summary bounds (AMK-004) |
| F4 | Fixed | Project scoping at MCP boundary |
| F5 | Fixed | SECURITY.md |
| F6 | Fixed | SECURITY.md |
| F10 | Fixed | SECURITY.md |
| F12 | Fixed | toolName redaction (AMK-002) |
| F13 | Fixed | SECURITY.md |
| F7 | Partial | Fixed for session deletion only |
| F9 | Partial | Vector tagging (6aeac17) |
| F11 | Partial | Prompt part (fb4d933) |
| F17 | Partial | Compressor wire contract (44f13ef) |
| AMK-001 | Fixed | 4c8f015 + file-permissions tests |
| AMK-002 | Fixed | 7dbcba8 + tool-event-boundary tests |
| AMK-003 | Fixed | 7109f62/f8cfcbe + migration-fixtures tests |
| AMK-004 | Fixed | 7d7c616 + bounds tests |
| AMK-007 | Fixed | ef874be + project-identity tests |
| AMK-008 | Fixed | 8714fbf + session-summary-history tests |

## Open findings

| Finding | Status | Notes |
| --- | --- | --- |
| F8 | Open | Not addressed |
| F9 | Open (partial) | Dimension checks still needed |
| F11 | Open (partial) | Additional session summary handling |
| F14 | Open | Not addressed |
| F15 | Open | Not addressed |
| F17 | Open (partial) | Live test still required |
| F18 | Open | Not addressed |
| F20 | Open | Not addressed |

## Additional security gaps

- No encryption at rest.
- No authentication; database access is file-level.
- Provider endpoints are not restricted to localhost by default (documented).
- Retention and export not implemented.

## Test coverage

- file-permissions.test.ts (AMK-001)
- project-identity.test.ts (AMK-007)
- evidence-and-scope.test.ts (F4)
- mcp-write.test.ts (write tools, read-only mode)
- tool-event-boundary.test.ts (AMK-002)
- migration-fixtures.test.ts (AMK-003)
- session-summary-history.test.ts (AMK-008)
- bounds.test.ts (AMK-004)
- embedding-validity.test.ts (F9 partial)

## Conclusion

Safety remediation is NOT fully cleared. MEM-018 cannot be accepted as complete until R1-R6 are closed or explicitly waived. MEM-019 must address remaining open findings.
