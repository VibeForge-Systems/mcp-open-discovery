import type { PluginManifestV2 } from './manifest.types';

export type PluginLifecycleState = 'installed' | 'active' | 'inactive' | 'error' | 'updating' | 'uninstalling';

export type PluginSourceType = 'marketplace' | 'local';
export type SignerType = 'vibeforge' | 'enterprise' | 'local' | null;
export type TrustedKeyType = 'vibeforge' | 'enterprise';
export type SigningAlgorithm = 'Ed25519' | 'RSA-SHA256' | 'ECDSA-P256-SHA256';

export interface PluginRecord {
  id: string;
  name: string;
  version: string;
  manifest_json: string;
  dist_hash: string;
  bundle_size_bytes: number;
  signature_data: string | null;
  signature_verified: 0 | 1;
  signer_key_id: string | null;
  signer_type: SignerType;
  lifecycle_state: PluginLifecycleState;
  is_builtin: 0 | 1;
  activation_count: number;
  last_activated: string | null;
  last_deactivated: string | null;
  last_error: string | null;
  installed_at: string;
  installed_by: string;
  source_url: string | null;
  source_type: PluginSourceType;
  previous_version_id: string | null;
  update_pending: 0 | 1;
}

export interface PluginSummary {
  id: string;
  name: string;
  version: string;
  lifecycle_state: PluginLifecycleState;
  is_builtin: boolean;
  installed_at: string;
  source_type: PluginSourceType;
  bundle_size_bytes: number;
}

export interface PluginInstallOptions {
  actor?: string | undefined;
  isBuiltin?: boolean | undefined;
  autoActivate?: boolean | undefined;
  pluginId?: string | undefined;
  checksum?: string | undefined;
  /** sha256 or sha512. Without it, the checksum's own prefix decides, and sha256 when it has none. */
  checksumAlgorithm?: string | undefined;
  signature?: string | undefined;
  publicKey?: string | undefined;
  signatureAlgorithm?: SigningAlgorithm | undefined;
}

export interface PluginActivateOptions {
  actor?: string | undefined;
}

export interface PluginInstallResult {
  pluginId: string;
  manifest: PluginManifestV2;
  signatureVerified: boolean;
  payloadChecksumVerified?: boolean;
  payloadSignatureVerified?: boolean;
  /** The built-in this release took over from, when the install activated it and one was serving. */
  replacedVersion?: string | undefined;
  /** What the operator should know about the package. Nothing here stopped the install. */
  warnings?: string[];
}

export interface PluginActivateResult {
  activated: boolean;
  pluginId: string;
  toolCount?: number | undefined;
  resourceCount?: number | undefined;
  promptCount?: number | undefined;
  alreadyActive?: boolean | undefined;
  /** The built-in this release took over from, when one was serving. */
  replacedVersion?: string | undefined;
}

/**
 * One registration a live server refused to give up.
 *
 * Deactivation fans out across the template server and every connected session,
 * and a failure on one of them must not stop the others — but it must not be
 * invisible either. A session listed here is still serving the capability after
 * a "successful" deactivate, so the caller can see exactly what is still live
 * instead of trusting a bare `deactivated: true`.
 */
export interface PluginRegistrationRemovalFailure {
  /** 'template' for the canonical server, 'session-N' for a live connection. */
  target: string;
  kind: 'tool' | 'resource' | 'prompt';
  name: string;
  error: string;
}

export interface PluginDeactivateResult {
  deactivated: boolean;
  pluginId: string;
  /** Registrations actually withdrawn, summed across every live server. */
  registrationsRemoved: number;
  /** Empty when every live server gave every registration up. */
  removalFailures: PluginRegistrationRemovalFailure[];
}

export interface PluginUninstallResult {
  uninstalled: boolean;
  pluginId: string;
  /** Registrations actually withdrawn, summed across every live server. */
  registrationsRemoved: number;
  /** Empty when every live server gave every registration up. */
  removalFailures: PluginRegistrationRemovalFailure[];
}

export interface PluginHotSwapResult {
  hotSwapped: boolean;
  previousVersion: string;
  newVersion: string;
}

export type PluginCapabilityKind = 'tool' | 'resource' | 'prompt';

/**
 * One live server that could not be made to honour a gate change.
 *
 * The same shape and the same reasoning as PluginRegistrationRemovalFailure, kept separate
 * because it means something different: a target listed here is still SERVING a capability the
 * operator just switched off (or still withholding one they switched on). Reporting `gated: true`
 * with this list non-empty is the honest answer; reporting it empty when a handle refused would be
 * the same silence that once let a deactivate claim success while clients kept the tool.
 */
export interface PluginCapabilityGateFailure {
  /** 'template' for the canonical server, 'session-N' for a live connection. */
  target: string;
  kind: PluginCapabilityKind;
  name: string;
  error: string;
}

export interface PluginCapabilityGateResult {
  pluginId: string;
  kind: PluginCapabilityKind;
  name: string;
  /** What the operator asked for, and what the database now records. */
  enabled: boolean;
  /** Live registrations actually toggled, summed across the template and every session. */
  registrationsGated: number;
  /** Empty when every live server honoured the change. */
  gateFailures: PluginCapabilityGateFailure[];
  /** Every capability of this plugin currently gated off, so the caller sees the whole picture. */
  disabled: { tools: string[]; resources: string[]; prompts: string[] };
}

export type PluginAuditEvent =
  | 'installed'
  | 'activated'
  | 'deactivated'
  | 'updated'
  | 'uninstalled'
  | 'activation_failed'
  // An install that installed nothing: what it was given was refused.
  | 'install_refused'
  // A tool call whose caller lacks the permission level the tool needs.
  | 'tool_call_refused'
  // Stands for entries removed to keep the log within PLUGIN_AUDIT_MAX_ROWS.
  | 'log_summarised'
  | 'hot_swap_started'
  | 'hot_swap_completed'
  | 'hot_swap_failed'
  // Distinct from activated/deactivated on purpose: those withdraw a whole plugin, these gate one
  // named capability while the rest of it keeps serving. Collapsing them would make the audit log
  // unable to answer why a single tool stopped answering.
  | 'capability_enabled'
  | 'capability_disabled'
  // A builtin's stored row rewritten at boot to match the manifest shipped beside its code. Not
  // 'updated': nothing was installed, and the version did not change.
  | 'builtin_refreshed';

export interface PluginAuditEntry {
  id: number;
  plugin_id: string;
  plugin_name: string;
  version: string;
  event: PluginAuditEvent;
  actor: string;
  detail: string | null;
  occurred_at: string;
}

export interface PluginExtractionRecord {
  id: number;
  plugin_id: string;
  extraction_path: string;
  extracted_hash: string;
  extracted_at: string;
  is_current: 0 | 1;
}

export interface PluginRegistryStats {
  totalPlugins: number;
  activePlugins: number;
  activeTools: number;
  activeResources: number;
  activePrompts: number;
}

export interface PluginLoaderResultItem {
  id: string;
  name?: string;
  version?: string;
  tools: number;
  resources: number;
  prompts: number;
  path?: string;
}

export interface PluginLoaderErrorItem {
  id: string;
  /** The error's own code (DIST_HASH_V1, ENOENT, ...), or ACTIVATION_FAILED when it carries none. */
  code?: string;
  /** One line, bounded, with absolute filesystem paths replaced by `<path>`. */
  error: string;
}

export interface PluginLoaderTimings {
  totalMs: number;
  validationMs?: number;
  importMs?: number;
  reconcileMs?: number;
  registerMs?: number;
}

export interface PluginLoaderStats {
  toolsRegistered: number;
  resourcesRegistered: number;
  promptsRegistered: number;
  invalidTools: number;
  warnings: number;
}

export interface PluginLoaderResult {
  loaded: PluginLoaderResultItem[];
  failed: PluginLoaderErrorItem[];
  skipped?: Array<{ id: string; reason: string }>;
  timings?: PluginLoaderTimings;
  stats?: PluginLoaderStats;
}
