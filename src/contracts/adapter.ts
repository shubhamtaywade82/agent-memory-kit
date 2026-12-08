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

/** A JSON object config. Host config files are objects at the top level. */
export type ConfigDocument = Readonly<Record<string, unknown>>;

/**
 * A file the adapter wants written. The adapter plans writes; the installer applies them. The content is either a JSON
 * object (`doc`) or, for a generated module such as an OpenCode plugin, complete text (`text`). Exactly one is set.
 * A `null` value removes the file, which only `uninstall` produces.
 */
export type ConfigWrite =
  | { readonly path: string; readonly doc: ConfigDocument | null; readonly text?: undefined }
  | { readonly path: string; readonly text: string | null; readonly doc?: undefined };

/**
 * The aggregate state of one host:
 * - `installed`: every component the adapter owns is registered for this checkout.
 * - `missing`: no component is registered.
 * - `partial`: some components are registered and others are absent. Install repairs it.
 * - `stale`: a registered component points at another checkout. Install repairs it.
 * - `invalid`: an owned file cannot be read. Nothing is written until the file is fixed or removed.
 */
export type HostInstallState = 'installed' | 'missing' | 'partial' | 'stale' | 'invalid';

export interface HostInstallation {
  readonly hostId: string;
  readonly root: string;
  readonly state: HostInstallState;
  /** Absolute paths of the declared config files that exist on disk. */
  readonly configPaths: readonly string[];
}

export type DiagnosticStatus = 'ok' | 'warn' | 'error' | 'unverified';

export interface HostDiagnostic {
  readonly check: string;
  readonly status: DiagnosticStatus;
  readonly message: string;
}

/**
 * Reads and plans host configuration. No method writes, so a planned install can be refused before anything changes.
 * Malformed input throws from `plan` and `uninstall`, never from a partial result.
 */
export interface HostConfigurationAdapter {
  /** Every project-relative file the adapter may read or write. */
  readonly relativeConfigPaths: readonly string[];
  /** The declared files whose content holds machine-specific paths, which the project gitignore should list. A subset of `relativeConfigPaths`. */
  readonly gitignoreEntries: readonly string[];
  inspect(root: string): HostInstallation;
  /** Every file an install writes, in write order. Each `doc` is complete and never null. */
  plan(root: string, server: ServerSpec): ConfigWrite[];
  /** Only the files the removal changes. A file the removal leaves empty has `doc: null`. */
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
