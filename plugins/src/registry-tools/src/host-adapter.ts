import type { AuditEntry, CapabilityStateRecord, MarketplacePlugin, PluginSummaryRecord } from './types';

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
  getAuditLog(pluginId: string | null, limit?: number, beforeId?: number): AuditEntry[];
  getCapabilityStates(pluginIds: string[]): CapabilityStateRecord[];
  insertTrustedKey(keyData: UnknownRecord): void;
  revokeTrustedKey(keyId: string, reason: string, revokedBy?: string): boolean;
  getTrustedKeyRecord(keyId: string): UnknownRecord | undefined;
  listTrustedKeyRecords(): UnknownRecord[];
};

/**
 * The host modules this plugin works on, supplied by the loader and by nothing else. This plugin never
 * looks for them itself: a path to require() would be a guess about where the host is, and the
 * modules bring the host's native addon and database into this plugin's permission budget.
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

/** An injected host module, or a refusal that says why there is none. */
function requireHostService<T>(service: keyof HostServices): T {
  const injected = injectedServices?.[service];
  if (!injected) {
    throw new Error(
      `registry-tools was not given the host's ${service}, so this tool cannot run. The server supplies it only to ` +
        'the copy that ships with it; use that one.',
    );
  }
  return injected as T;
}

function normalizeBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

function toUnknownRecord(value: unknown): UnknownRecord {
  return value as UnknownRecord;
}

export function getPluginManager(): TypedPluginManager {
  const module = requireHostService<TypedPluginManager>('pluginManager');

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
  return requireHostService<TypedPluginDb>('pluginDb');
}
