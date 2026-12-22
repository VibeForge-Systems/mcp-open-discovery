import fs from 'node:fs';
import path from 'node:path';

import type {
  AuditEntry,
  CapabilityStateRecord,
  MarketplacePlugin,
  MarketplaceSearchResult,
  PluginSummaryRecord,
} from './types';

type UnknownRecord = Record<string, unknown>;

export type CapabilityKind = 'tool' | 'resource' | 'prompt';

export interface CapabilityGateResult {
  pluginId: string;
  kind: CapabilityKind;
  name: string;
  enabled: boolean;
  registrationsGated: number;
  gateFailures: Array<{ target: string; kind: CapabilityKind; name: string; error: string }>;
  disabled: { tools: string[]; resources: string[]; prompts: string[] };
}

type TypedPluginManager = {
  list(filter?: { state?: string }): PluginSummaryRecord[];
  listAvailableFromMarketplace(): Promise<MarketplacePlugin[]>;
  searchMarketplace(query: string, limit: number): Promise<MarketplaceSearchResult>;
  installFromMarketplace(
    name: string,
    version: string,
    options?: { actor?: string; autoActivate?: boolean },
  ): Promise<UnknownRecord>;
  install(source: string, options?: { actor?: string; autoActivate?: boolean }): Promise<UnknownRecord>;
  activate(pluginId: string, options?: { actor?: string }): Promise<UnknownRecord>;
  deactivate(pluginId: string, options?: { actor?: string }): Promise<UnknownRecord>;
  setCapabilityEnabled(
    pluginId: string,
    kind: CapabilityKind,
    name: string,
    isEnabled: boolean,
    options?: { actor?: string },
  ): Promise<CapabilityGateResult>;
  update(pluginName: string, source: string, options?: { actor?: string }): Promise<UnknownRecord>;
};

type TypedPluginDb = {
  getAuditLog(pluginId: string, limit?: number): AuditEntry[];
  getCapabilityStates(pluginIds: string[]): CapabilityStateRecord[];
  insertTrustedKey(keyData: UnknownRecord): void;
  revokeTrustedKey(keyId: string, reason: string, revokedBy?: string): boolean;
  getTrustedKeyRecord(keyId: string): UnknownRecord | undefined;
  listTrustedKeyRecords(): UnknownRecord[];
};

/**
 * Host services supplied by the loader, in preference to reaching into the host build.
 *
 * WHY THIS EXISTS. Both getPluginManager() and getPluginDb() below used to require() straight out
 * of <cwd>/dist-ts at TOOL-CALL time. That drags better-sqlite3, bindings, axios, the database and
 * schema.sql into this plugin's permission budget — which is the entire reason registry-tools
 * measured as needing --allow-addons plus read access to <REPO>/node_modules AND <REPO>/dist-ts,
 * a grant so broad that the sandbox boundary is decorative before the addon bypass even matters.
 *
 * The addon requirement was therefore INHERITED, not intrinsic: this plugin does not use a native
 * addon, it borrows one by reaching for the host's module. Injecting the already-loaded host
 * objects removes the require, and with it the reason for both grants.
 */
export interface HostServices {
  pluginManager: unknown;
  pluginDb: unknown;
}

let injectedServices: HostServices | null = null;

/** Called by createPlugin with what the loader passed. */
export function setHostServices(services: HostServices | undefined): void {
  injectedServices = services ?? null;
}

let warnedAboutFallback = false;

/**
 * The require() path is kept ONLY so a plugin loaded without injection (older host, a test
 * harness calling createPlugin(server) with one argument) still works rather than failing
 * mysteriously. It warns, once, because a silent fallback would quietly restore the wide
 * permission budget this change exists to remove — and a sandbox that is wide only sometimes,
 * for reasons nobody can see, is worse than one that is honestly wide.
 */
function resolveTypedModule<T>(injected: unknown, modulePath: string): T {
  // Injected wins. The projections below are applied either way, so injecting the RAW host module
  // (not an already-projected object) keeps exactly one place that knows the host's row shape.
  if (injected) {
    return injected as T;
  }
  if (!warnedAboutFallback) {
    warnedAboutFallback = true;
    console.warn(
      `[registry-tools] Host services were not injected; falling back to require(${modulePath}). ` +
        `This restores the need for --allow-addons and read access to the host build.`,
    );
  }
  if (!fs.existsSync(modulePath)) {
    throw new Error(
      `Unable to locate typed host module at ${modulePath}. Build the typed host before loading this plugin.`,
    );
  }

  return require(modulePath) as T;
}

function normalizeBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

function toUnknownRecord(value: unknown): UnknownRecord {
  return value as UnknownRecord;
}

export function getPluginManager(): TypedPluginManager {
  const typedPath = path.join(process.cwd(), 'dist-ts', 'src', 'plugins', 'plugin-manager.js');
  const module = resolveTypedModule<TypedPluginManager>(injectedServices?.pluginManager, typedPath);

  return {
    list(filter?: { state?: string }): PluginSummaryRecord[] {
      return module.list(filter).map((plugin) => ({
        id: String(toUnknownRecord(plugin).id ?? ''),
        name: String(toUnknownRecord(plugin).name ?? ''),
        version: String(toUnknownRecord(plugin).version ?? ''),
        lifecycle_state: String(toUnknownRecord(plugin).lifecycle_state ?? ''),
        is_builtin: normalizeBoolean(toUnknownRecord(plugin).is_builtin),
      }));
    },
    listAvailableFromMarketplace(): Promise<MarketplacePlugin[]> {
      return module.listAvailableFromMarketplace();
    },
    searchMarketplace(query: string, limit: number): Promise<MarketplaceSearchResult> {
      return module.searchMarketplace(query, limit);
    },
    installFromMarketplace(
      name: string,
      version: string,
      options?: { actor?: string; autoActivate?: boolean },
    ): Promise<UnknownRecord> {
      return module.installFromMarketplace(name, version, options);
    },
    install(source: string, options?: { actor?: string; autoActivate?: boolean }): Promise<UnknownRecord> {
      return module.install(source, options);
    },
    activate(pluginId: string, options?: { actor?: string }): Promise<UnknownRecord> {
      return module.activate(pluginId, options);
    },
    deactivate(pluginId: string, options?: { actor?: string }): Promise<UnknownRecord> {
      return module.deactivate(pluginId, options);
    },
    setCapabilityEnabled(
      pluginId: string,
      kind: CapabilityKind,
      name: string,
      isEnabled: boolean,
      options?: { actor?: string },
    ): Promise<CapabilityGateResult> {
      return module.setCapabilityEnabled(pluginId, kind, name, isEnabled, options);
    },
    update(pluginName: string, source: string, options?: { actor?: string }): Promise<UnknownRecord> {
      return module.update(pluginName, source, options);
    },
  };
}

export function getPluginDb(): TypedPluginDb {
  const typedPath = path.join(process.cwd(), 'dist-ts', 'src', 'plugins', 'db', 'plugin-db.js');
  return resolveTypedModule<TypedPluginDb>(injectedServices?.pluginDb, typedPath);
}
