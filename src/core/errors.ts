// Named failures. Every refusal that protects stored memory carries one of these codes, so a host, a hook or a
// MemoryPort caller can tell "refused" from "nothing stored". None of them is ever turned into an empty result.
// Messages name files, states and settings, never stored content or secret values.

export const MEMORY_ERROR_CODES = [
  'IDENTITY_UNBOUND',
  'IDENTITY_MISMATCH',
  'IDENTITY_FORK_SUSPECTED',
  'IDENTITY_BINDING_CORRUPT',
  'PROJECT_SCOPE_DENIED',
  'STORE_CORRUPT',
  'STORE_NOT_FOUND',
  'MIGRATION_REQUIRED',
  'MIGRATION_FAILED',
  'MIGRATION_CONFLICT',
  'PROJECT_LOCKED',
  'BACKUP_NOT_PRIVATE',
  'READ_ONLY',
  'PROJECT_ID_MISMATCH',
] as const;

export type MemoryErrorCode = typeof MEMORY_ERROR_CODES[number];

export class MemoryError extends Error {
  readonly code: MemoryErrorCode;

  constructor(code: MemoryErrorCode, message: string, options?: { cause?: unknown }) {
    super(`${code}: ${message}`, options);
    this.name = 'MemoryError';
    this.code = code;
  }
}

export function isMemoryError(error: unknown, code?: MemoryErrorCode): error is MemoryError {
  return error instanceof MemoryError && (code === undefined || error.code === code);
}
