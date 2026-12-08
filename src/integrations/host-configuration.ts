import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ConfigWrite, HostConfigurationAdapter, HostInstallation, HostInstallState, ServerSpec,
} from '../contracts/adapter.js';
import type { HostDefinition, HostId } from './registry.js';
import { type JsonObject, readConfigObject } from './shared/json-config.js';
import { serverSpec } from './shared/server-spec.js';

/** What one owned file says about the kit's entry in it. `absent` means the kit has no entry there. */
export type ConfigState = 'installed' | 'stale' | 'absent' | 'invalid';

/** Compares the kit's MCP entry with what this checkout would write. Malformed JSON or a malformed shape is `invalid`. */
export function mcpEntryState(definition: HostDefinition, root: string): ConfigState {
  const path = join(root, definition.relativeConfigPath);
  if (!existsSync(path)) return 'absent';
  try {
    const current = definition.own(readConfigObject(path), path);
    if (current === undefined) return 'absent';
    return JSON.stringify(current) === JSON.stringify(definition.entry(serverSpec(root))) ? 'installed' : 'stale';
  } catch {
    return 'invalid';
  }
}

/**
 * The host state from its component states. `invalid` wins, then `stale`: either needs repair before the host can be
 * trusted. Otherwise `installed` needs every component installed, `missing` needs none, and anything between is `partial`.
 */
export function aggregateState(states: readonly ConfigState[]): HostInstallState {
  if (states.includes('invalid')) return 'invalid';
  if (states.includes('stale')) return 'stale';
  const installed = states.filter((state) => state === 'installed').length;
  if (installed === 0) return 'missing';
  return installed === states.length ? 'installed' : 'partial';
}

/** A config is empty when it has no keys. OpenCode's `$schema`, which the installer adds, does not count as content. */
export function isEmptyConfig(doc: JsonObject, hostId: HostId): boolean {
  return Object.keys(doc).filter((key) => !(hostId === 'opencode' && key === '$schema')).length === 0;
}

/** The HostInstallation for one host, from its component states and the config files it declares. */
export function installation(hostId: HostId, root: string, relativePaths: readonly string[], states: readonly ConfigState[]): HostInstallation {
  return {
    hostId,
    root,
    state: aggregateState(states),
    configPaths: relativePaths.map((path) => join(root, path)).filter((path) => existsSync(path)),
  };
}

/**
 * Plans the kit's MCP entry in one config. Runs the host's preflight first, so a refusal throws before any write.
 * Sibling servers and unknown keys are kept by the host's `merge`.
 */
export function planMcpEntry(definition: HostDefinition, root: string, server: ServerSpec): ConfigWrite {
  definition.preflight?.(root);
  const path = join(root, definition.relativeConfigPath);
  const doc = readConfigObject(path);
  return { path, doc: definition.merge(doc, definition.entry(server), path) };
}

/**
 * Plans the removal of the kit's MCP entry. Returns nothing when the entry is absent or the file is missing. A file the
 * removal leaves empty is marked for deletion with `doc: null`. A malformed file throws before anything is returned.
 */
export function uninstallMcpEntry(definition: HostDefinition, root: string): ConfigWrite[] {
  const path = join(root, definition.relativeConfigPath);
  if (!existsSync(path)) return [];
  const doc = readConfigObject(path);
  const next = definition.unmerge(doc, path);
  if (JSON.stringify(next) === JSON.stringify(doc)) return [];
  return [{ path, doc: isEmptyConfig(next, definition.id) ? null : next }];
}

/** The configuration contract for a host whose only owned file is its MCP config. */
export function registryConfiguration(definition: HostDefinition): HostConfigurationAdapter {
  const declared = [definition.relativeConfigPath];
  return {
    relativeConfigPaths: declared,
    gitignoreEntries: declared,
    inspect: (root) => installation(definition.id, root, declared, [mcpEntryState(definition, root)]),
    plan: (root, server) => [planMcpEntry(definition, root, server)],
    uninstall: (root) => uninstallMcpEntry(definition, root),
  };
}
