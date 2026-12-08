/**
 * What a host actually supports. A capability is `verified` only with an evidence
 * reference (a test or a recorded manual run). Anything else is `unverified` or `unsupported`.
 */
export const CAPABILITY_KEYS = [
  'mcp',
  'sessionStart',
  'sessionResume',
  'promptSubmitted',
  'toolStarted',
  'toolCompleted',
  'toolFailed',
  'turnCompleted',
  'sessionCompacted',
  'sessionEnded',
  'contextInjection',
  'nativePlugin',
  'workspaceInstall',
  'globalInstall',
] as const;

export type CapabilityKey = (typeof CAPABILITY_KEYS)[number];
export type CapabilityState = 'verified' | 'unverified' | 'unsupported';
export type HostCapabilities = Readonly<Record<CapabilityKey, CapabilityState>>;

export interface CapabilityEvidence {
  readonly capability: CapabilityKey;
  /** Test identifier or a recorded manual run. Required for `verified`. */
  readonly reference: string;
}

/** Returns one problem per capability that claims `verified` without an evidence reference. */
export function validateCapabilities(capabilities: HostCapabilities, evidence: readonly CapabilityEvidence[]): string[] {
  const problems: string[] = [];
  for (const key of CAPABILITY_KEYS) {
    if (capabilities[key] !== 'verified') continue;
    const proven = evidence.some((entry) => entry.capability === key && entry.reference.trim() !== '');
    if (!proven) problems.push(`${key} is verified but has no evidence reference`);
  }
  return problems;
}
