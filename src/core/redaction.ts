const SECRET_PATTERNS: RegExp[] = [
  /(\b[A-Z0-9_]*(?:api[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret|token)\b\s*[:=]\s*)([^\s,;]+)/gi,
  /(\bAuthorization\s*:\s*Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  // AWS access key IDs: long-term (AKIA) and temporary STS (ASIA).
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  // Google API keys.
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  // JWTs (header and payload are base64url JSON objects, so they start with "eyJ").
  /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g,
  // URL userinfo (user, password or embedded token). The lookahead keeps "@host" intact.
  // The scheme is length-bounded: an unbounded class backtracks quadratically on dotted input.
  /(\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^\s\/@]+(?=@)/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

export function removePrivateBlocks(text: string): string {
  return text.replace(/<private>[\s\S]*?<\/private>/gi, '').replace(/<private>[\s\S]*$/gi, '');
}

export function redactSensitiveText(text: string): string {
  let redacted = removePrivateBlocks(text);
  for (const pattern of SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, (_match: string, ...groups: unknown[]) => {
      // Only a string first argument is a capture group. For patterns without captures the
      // first extra argument is the match offset, which must never reach the redacted output.
      const prefix = typeof groups[0] === 'string' ? groups[0] : '';
      return `${prefix}[REDACTED]`;
    });
  }
  return redacted;
}

export function safeStringify(value: unknown, maxChars = 8_000): string {
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    text = String(value);
  }
  return redactSensitiveText(text).slice(0, maxChars);
}
