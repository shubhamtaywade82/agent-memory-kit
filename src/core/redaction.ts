const SECRET_PATTERNS: RegExp[] = [
  /(\b[A-Z0-9_]*(?:api[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret|token)\b\s*[:=]\s*)([^\s,;]+)/gi,
  /(\bAuthorization\s*:\s*Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

export function removePrivateBlocks(text: string): string {
  return text.replace(/<private>[\s\S]*?<\/private>/gi, '').replace(/<private>[\s\S]*$/gi, '');
}

export function redactSensitiveText(text: string): string {
  let redacted = removePrivateBlocks(text);
  for (const pattern of SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, (match, prefix?: string) => prefix ? `${prefix}[REDACTED]` : '[REDACTED]');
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
