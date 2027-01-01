export interface PluginManifestV2 {
  manifestVersion: '2';
  name: string;
  version: string;
  entry: string;
  description?: string;
  capabilities?: PluginCapabilities;
  author?: string;
  license?: string;
  copyright?: string;
  /** The author's own statement. It gives nobody a right on this server. */
  maintainers?: PluginMaintainer[];
  homepage?: string;
  repository?: string;
  keywords?: string[];
  dependencies?: string[];
  dist: PluginDist;
  permissions?: PluginPermissions;
  /**
   * The permission level a tool needs, by tool name. A plugin's tools need `use`; `manage` raises one.
   * It cannot lower a level: `look` is ignored and logged (src/tool-levels/table.ts). Protected like the
   * rest of the manifest and no better, so a bundle signed by an operator-added key can lose it.
   */
  toolLevels?: Record<string, 'look' | 'use' | 'manage'>;
  externalDependencies?: ExternalDependency[];
  hostDependencies?: HostDependency[];
  dependenciesPolicy?: DependenciesPolicy;
  signatures?: PluginSignature[];
  sbom?: SbomReference;
  hostRequirements?: HostRequirements;
  engines?: PluginEngines;
  [key: `x-${string}`]: unknown;
}

export interface PluginMaintainer {
  name: string;
  url?: string;
}

export interface PluginCapabilities {
  tools?: string[];
  resources?: string[];
  prompts?: string[];
}

/**
 * DECLARED INTENT FOR A HUMAN REVIEWER. Not a boundary, and not attested.
 *
 * What it actually drives, and only on the in-process path: the allowlist of restricted core
 * modules a plugin may `require()` while it registers — `network` admits net/dns/http/https/tls,
 * `fsRead` admits fs, `exec` admits child_process. ONE function states that mapping and both
 * mechanisms call it (`restrictedModulesAllowedBy`, plugin-loader.ts:105), because it used to be two
 * hand-written copies and they drifted from their own meaning. In a ROUTED tier none of it runs at
 * all: child-host.ts:332 is a bare `require(entryPath)` and reads this block nowhere. The same
 * manifest therefore means different things in the two placements.
 *
 * FOUR THINGS AN AUTHOR READS OFF THIS TYPE AND SHOULD NOT.
 *
 *   THERE IS ONE FILESYSTEM PERMISSION, AND ITS NAME IS NARROWER THAN WHAT IT GRANTS. `fsRead`
 *   admits the `fs` MODULE, and that module carries `writeFileSync`, `appendFileSync`, `mkdirSync`
 *   and `rmSync`. A plugin declaring `fsRead` can write — including into the data directory that
 *   holds the encrypted credential store, because in the host tier it is the server's own process
 *   and the server's own user. There is no read-only `fs` to hand it. `fsWrite` used to sit beside
 *   `fsRead` here and was deleted rather than made real: both booleans were ORed into the same
 *   `allowedModules.add('fs')`, so either one alone admitted the whole module and
 *   `{ fsRead: true, fsWrite: false }` told a reviewer something false. MEASURED, both sites, in
 *   testing/test_plugin_fs_permission_semantics.js. The honest name for the surviving field is
 *   `fs`; renaming it changes the manifest format (every manifest declaring `fsRead`, the schema in
 *   both repositories, and a compatible read for manifests already installed) and is named debt.
 *
 *   `network` is not egress. It gates those five IMPORTS. Global `fetch` is not a module, never
 *   reaches the guard, and is reachable with `network` unset — the shipped `zabbix` plugin declares
 *   `network` and reaches its API through `fetch` without importing any of the five.
 *
 *   There is no field for `dgram`. It is on the restricted list (plugin-loader.ts:11) and nothing
 *   here admits it. But "cannot be granted" is not "cannot be reached", and with every boolean set
 *   true both refusals are escapable, because both only run at load: the static scan matches a
 *   QUOTED specifier anywhere in dist/ (:265), and the `Module._load` patch is removed in a finally
 *   block the moment registration returns (:418) — the same window docs/SECURITY_MODEL.md
 *   ("The permissions block is a declaration") documents.
 *   So `require('dgram')` is refused wherever it is written, at registration or in a handler; but a
 *   handler that builds the specifier by concatenation gets a working `dgram`. MEASURED: so does a
 *   handler that builds `'f'+'s'`, from a bundle declaring no permissions at all. Neither mechanism
 *   is a boundary, and neither runs in a routed tier at all.
 *
 *   The shipped `snmp` plugin spawns snmpget/snmpwalk rather than opening a socket, and declares
 *   `exec`. Nothing in the tree records why it was written that way, so that is a mechanism, not a
 *   worked example of this trade.
 *
 *   None of this is covered by integrity. computeDistHash walks `dist/**` only and the signature
 *   payload is that hash string alone (signature-verifier.ts:12); mcp-plugin.json is a SIBLING of
 *   dist/, so flipping every boolean leaves the hash byte-identical and still verifying. That is
 *   also the argument against ever wiring one of these fields into a real GRANT: an unattested
 *   field in the widening direction would let a bundle widen its own grant by editing a file no
 *   integrity check covers.
 *
 * docs/PLUGIN_AUTHORING.md carries the author-facing form, docs/SECURITY_MODEL.md the enforcement
 * position.
 */
export interface PluginPermissions {
  network?: boolean;
  /** THE filesystem permission. Admits the whole `fs` module, writes included. See the header. */
  fsRead?: boolean;
  exec?: boolean;
}

/**
 * The bundle's integrity record.
 *
 * `hash` is an `mcpod-dist-v2` value: `"mcpod-dist-v2:"` followed by 64 lowercase hex digits, the
 * SHA-256 of the canonical manifest of every regular file under dist/ (one line per file of
 * content digest, byte size and path, in byte order of path). The format, its path and tree rules
 * and its refusal codes are defined in src/plugins/integrity/dist-hash-v2.ts. A retired
 * `sha256:<hex>` value is refused with DIST_HASH_V1 at install and at activation, never compared.
 * Signatures cover the exact UTF-8 bytes of this string.
 *
 * `fileCount` and `totalBytes` are informational and unsigned; producers write the computed values.
 */
export interface PluginDist {
  hash: string;
  hashes?: AdditionalHash[];
  fileCount?: number;
  totalBytes?: number;
  coverage?: 'all' | 'partial';
  checksums?: PluginChecksums;
}

export interface PluginChecksums {
  files?: FileChecksum[];
}

export interface AdditionalHash {
  alg: string;
  value: string;
}

export interface FileChecksum {
  path: string;
  sha256: string;
}

export interface ExternalDependency {
  name: string;
  version: string;
  integrity?: string;
  optional?: boolean;
  source?: 'npm' | 'git' | 'url';
  registry?: string;
  integrities?: IntegrityEntry[];
}

/**
 * A package the HOST provides and binds the plugin's `require()` to, instead of the bundle vendoring
 * it. Only the names in HOST_PROVIDED_DEPENDENCIES (src/plugins/host-dependencies.ts) are accepted,
 * and `version` is a caret range on a release (`^12.8.0`) that the host's own copy must satisfy.
 * See that file for why a bundle never carries a compiled addon.
 */
export interface HostDependency {
  name: string;
  version: string;
}

export interface IntegrityEntry {
  alg: string;
  value: string;
}

export type DependenciesPolicy = 'bundled-only' | 'external-allowed' | 'external-allowlist' | 'sandbox-required';

export interface PluginSignature {
  alg: string;
  signature: string;
  keyId?: string;
  ts?: string;
}

export interface SbomReference {
  path: string;
  format: 'spdx-2.3';
}

export interface HostRequirements {
  os?: string[];
  cpuArch?: string[];
  features?: string[];
}

export interface PluginEngines {
  node?: string;
}

export type PluginManifest = PluginManifestV2;
