import type { HostCapabilities } from './capabilities.js';
import type { HostLifecycleEvent } from './lifecycle.js';

export interface AgentHost {
  readonly id: string;
  readonly label: string;
  /** Lowest host version the adapter has been verified against, when known. */
  readonly minimumVersion?: string;
}

export interface ServerSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/** A file the adapter wants written. The adapter plans writes. The installer applies them. */
export interface ConfigWrite {
  readonly path: string;
  readonly doc: unknown;
}

export type HostInstallState = 'installed' | 'missing' | 'partial';

export interface HostInstallation {
  readonly hostId: string;
  readonly root: string;
  readonly state: HostInstallState;
  readonly configPaths: readonly string[];
}

export type DiagnosticStatus = 'ok' | 'warn' | 'error' | 'unverified';

export interface HostDiagnostic {
  readonly check: string;
  readonly status: DiagnosticStatus;
  readonly message: string;
}

/** Reads and plans host configuration. It never writes, so a planned install can be refused before anything changes. */
export interface HostConfigurationAdapter {
  readonly relativeConfigPaths: readonly string[];
  inspect(root: string): HostInstallation;
  plan(root: string, server: ServerSpec): ConfigWrite[];
  uninstall(root: string): ConfigWrite[];
}

/** Supplies compact memory context at session start, when the host supports context injection. */
export interface HostContextProvider {
  contextFor(event: HostLifecycleEvent): Promise<string | null>;
}

export interface AgentAdapter {
  readonly host: AgentHost;
  readonly capabilities: HostCapabilities;
  readonly configuration: HostConfigurationAdapter;
  readonly context?: HostContextProvider;
  /**
   * Translates one raw host payload into normalized events. Returns nothing for payloads the
   * host does not map. It must never synthesize an event the host did not send.
   */
  translate(raw: unknown): HostLifecycleEvent[];
  diagnose(root: string): HostDiagnostic[];
}
