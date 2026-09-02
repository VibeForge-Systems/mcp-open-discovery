export interface PluginManifestV2 {
  manifestVersion: '2';
  name: string;
  version: string;
  entry: string;
  description?: string;
  capabilities?: PluginCapabilities;
  author?: string;
  license?: string;
  homepage?: string;
  repository?: string;
  keywords?: string[];
  dependencies?: string[];
  dist: PluginDist;
  permissions?: PluginPermissions;
  externalDependencies?: ExternalDependency[];
  dependenciesPolicy?: DependenciesPolicy;
  signatures?: PluginSignature[];
  sbom?: SbomReference;
  hostRequirements?: HostRequirements;
  engines?: PluginEngines;
  [key: `x-${string}`]: unknown;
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
 * `fsRead` or `fsWrite` admits fs, `exec` admits child_process (plugin-loader.ts:317, with the
 * static scan's copy of the same mapping at :167). In a ROUTED tier none of that runs at all:
 * child-host.ts:332 is a bare `require(entryPath)` and reads this block nowhere. The same manifest
 * therefore means different things in the two placements.
 *
 * THREE THINGS AN AUTHOR READS OFF THIS TYPE AND SHOULD NOT.
 *
 *   `network` is not egress. It gates those five IMPORTS. Global `fetch` is not a module, never
 *   reaches the guard, and is reachable with `network` unset — the shipped `zabbix` plugin declares
 *   `network` and reaches its API through `fetch` without importing any of the five.
 *
 *   There is no field for `dgram`. It is on the restricted list (plugin-loader.ts:11) and nothing
 *   here admits it. But "cannot be granted" is not "cannot be reached", and with all four booleans
 *   set true both refusals are escapable, because both only run at load: the static scan matches a
 *   QUOTED specifier anywhere in dist/ (:225), and the `Module._load` patch is removed in a finally
 *   block the moment registration returns (:385) — the same window SECURITY.md:88-89 documents. So
 *   `require('dgram')` is refused wherever it is written, at registration or in a handler; but a
 *   handler that builds the specifier by concatenation gets a working `dgram`, measured. Neither
 *   mechanism is a boundary, and neither runs in a routed tier at all.
 *
 *   The shipped `snmp` plugin spawns snmpget/snmpwalk rather than opening a socket, and declares
 *   `exec`. Nothing in the tree records why it was written that way, so that is a mechanism, not a
 *   worked example of this trade.
 *
 *   None of this is covered by integrity. computeDistHash walks `dist/**` only and the signature
 *   payload is that hash string alone (signature-verifier.ts:12); mcp-plugin.json is a SIBLING of
 *   dist/, so flipping all four booleans leaves the hash byte-identical and still verifying.
 *
 * docs/PLUGIN_AUTHORING.md carries the author-facing form, SECURITY.md the enforcement position.
 */
export interface PluginPermissions {
  network?: boolean;
  fsRead?: boolean;
  fsWrite?: boolean;
  exec?: boolean;
}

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
