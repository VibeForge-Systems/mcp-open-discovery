import fs from 'node:fs';
import path from 'node:path';

import type {
  PluginExtractionRecord,
  PluginInstallResult,
  PluginRecord,
  PluginSummaryRecord,
} from './types';

type UnknownRecord = Record<string, unknown>;

type TypedPluginDb = {
  /**
   * The host returns the raw `plugins` row (`SELECT *`), so it is typed as such: booleans arrive
   * as SQLite 0/1 and the column set is the schema's, not this plugin's view of it.
   * normalizePluginRecord below is the single place that converts one into the other.
   */
  getPlugin(pluginId: string): UnknownRecord | undefined;
  getAllPlugins(filter?: { state?: string }): PluginSummaryRecord[];
  getCurrentExtraction(pluginId: string): PluginExtractionRecord | undefined;
};

type TypedPluginManager = {
  install(
    source: string,
    options?: {
      actor?: string;
      autoActivate?: boolean;
      pluginId?: string;
      checksum?: string;
      checksumAlgorithm?: string;
      signature?: string;
      publicKey?: string;
      signatureAlgorithm?: 'Ed25519' | 'RSA-SHA256';
    },
  ): Promise<PluginInstallResult>;
  uninstall(pluginId: string, options?: { actor?: string }): Promise<{ uninstalled: boolean; pluginId: string }>;
};

function loadTypedModule<T>(modulePath: string): T {
  if (!fs.existsSync(modulePath)) {
    throw new Error(`Unable to locate typed host module at ${modulePath}. Build the typed host before loading this plugin.`);
  }

  return require(modulePath) as T;
}

function normalizeBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

/**
 * Project the host's plugin row onto the shape this plugin uses.
 *
 * Every field is named and converted here, and that is now a security property rather than
 * tidiness: `signature_verified` is the authoritative signature verdict (SQLite hands it back as
 * 0/1, callers want a boolean), and the tools that report signature state read it from this
 * projection. The previous version of getPlugin() below short-circuited to a raw cast whenever
 * the row had a `manifest_json` key, which typed away columns it never mentioned — so the one
 * true source of signature state was invisible to the plugin, and the tools fell back to reading
 * a file out of the extracted archive instead.
 */
function normalizePluginRecord(record: UnknownRecord): PluginRecord {
  return {
    id: String(record.id ?? ''),
    name: String(record.name ?? ''),
    version: String(record.version ?? ''),
    lifecycle_state: String(record.lifecycle_state ?? ''),
    is_builtin: normalizeBoolean(record.is_builtin),
    installed_at: String(record.installed_at ?? ''),
    source_type: String(record.source_type ?? ''),
    bundle_size_bytes: Number(record.bundle_size_bytes ?? 0),
    manifest_json: String(record.manifest_json ?? '{}'),
    // Fail CLOSED. A row missing the column, or carrying anything other than a true/1/'1', is
    // reported as unverified — "we could not read a verification" must never render as "signed".
    signature_verified: normalizeBoolean(record.signature_verified),
    signer_key_id: typeof record.signer_key_id === 'string' && record.signer_key_id ? record.signer_key_id : null,
  };
}

export function getPluginDb(): {
  getPlugin(pluginId: string): PluginRecord | undefined;
  getAllPlugins(filter?: { state?: string }): PluginSummaryRecord[];
  getCurrentExtraction(pluginId: string): PluginExtractionRecord | undefined;
} {
  const typedPath = path.join(process.cwd(), 'dist-ts', 'src', 'plugins', 'db', 'plugin-db.js');
  const module = loadTypedModule<TypedPluginDb>(typedPath);

  return {
    getPlugin(pluginId: string): PluginRecord | undefined {
      const record = module.getPlugin(pluginId);
      if (!record) {
        return undefined;
      }
      return normalizePluginRecord(record);
    },
    getAllPlugins(filter?: { state?: string }): PluginSummaryRecord[] {
      return module.getAllPlugins(filter);
    },
    getCurrentExtraction(pluginId: string): PluginExtractionRecord | undefined {
      return module.getCurrentExtraction(pluginId);
    },
  };
}

export function getPluginManager(): {
  install(
    source: string,
    options?: {
      actor?: string;
      autoActivate?: boolean;
      pluginId?: string;
      checksum?: string;
      checksumAlgorithm?: string;
      signature?: string;
      publicKey?: string;
      signatureAlgorithm?: 'Ed25519' | 'RSA-SHA256';
    },
  ): Promise<PluginInstallResult>;
  uninstall(pluginId: string, options?: { actor?: string }): Promise<{ uninstalled: boolean; pluginId: string }>;
} {
  const typedPath = path.join(process.cwd(), 'dist-ts', 'src', 'plugins', 'plugin-manager.js');
  const module = loadTypedModule<TypedPluginManager>(typedPath);

  return {
    async install(
      source: string,
      options?: {
        actor?: string;
        autoActivate?: boolean;
        pluginId?: string;
        checksum?: string;
        checksumAlgorithm?: string;
        signature?: string;
        publicKey?: string;
        signatureAlgorithm?: 'Ed25519' | 'RSA-SHA256';
      },
    ): Promise<PluginInstallResult> {
      return module.install(source, options);
    },
    async uninstall(pluginId: string, options?: { actor?: string }): Promise<{ uninstalled: boolean; pluginId: string }> {
      const result = await module.uninstall(pluginId, options);
      return {
        uninstalled: normalizeBoolean((result as UnknownRecord).uninstalled),
        pluginId: String((result as UnknownRecord).pluginId ?? pluginId),
      };
    },
  };
}