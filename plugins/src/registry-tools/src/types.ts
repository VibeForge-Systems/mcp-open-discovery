import { z } from 'zod';

import { ResponseFormatSchema, type ResponseFormat, type ToolResponse } from './shared';

export { ResponseFormatSchema };
export type { ResponseFormat, ToolResponse };

export interface ToolAnnotationHints {
  [key: string]: unknown;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export const ReadAnnotations: ToolAnnotationHints = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const OpenReadAnnotations: ToolAnnotationHints = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

export const WriteAnnotations: ToolAnnotationHints = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

// A write that stays on this host. add_signing_key writes one trust-store row and reaches nothing
// outside the server, so it does not share WriteAnnotations' openWorldHint with install and update,
// which fetch from wherever `source` points.
export const TrustStoreWriteAnnotations: ToolAnnotationHints = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

export const RemoveAnnotations: ToolAnnotationHints = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

// include_capabilities defaults to FALSE deliberately. Expanding all 11 plugins lists ~85
// capabilities on every call to report that nothing is unusual; the gated ones are surfaced
// unconditionally by the deviation line instead. Turn it on to get the capability -> plugin
// ownership mapping that disable/enable_capability need for their plugin_id and name arguments.
export const ListPluginsInputShape = {
  filter_state: z
    .enum(['all', 'active', 'inactive', 'installed', 'error'])
    .default('all')
    .describe('Filter by lifecycle state'),
  limit: z.number().int().min(1).max(200).default(50).describe('Results per page'),
  offset: z.number().int().min(0).default(0).describe('Skip N results for pagination'),
  include_capabilities: z
    .boolean()
    .default(false)
    .describe(
      'List every tool, resource and prompt each plugin registers, with its on/off state. Disabled ones are always shown regardless of this flag.',
    ),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const ReadOnlyResponseInputShape = {
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

// The host's own rule for a plugin's name and version (src/plugins/manifest-identity.ts), so an id that
// cannot name a plugin is refused here and never becomes a lookup.
const PluginNameSchema = z
  .string()
  .max(100)
  .regex(/^[a-z0-9-_]+$/, 'must be a plugin name: lowercase letters, digits, - and _');
const PluginIdSchema = z
  .string()
  .max(165)
  .regex(/^[a-z0-9-_]+@\d+\.\d+\.\d+(-[0-9A-Za-z-.]+)?$/, 'must be a plugin id: name@version');

/** Longest path or URL an install takes. */
const MAX_SOURCE_LENGTH = 4096;

export const InstallInputShape = {
  source: z.string().min(1).max(MAX_SOURCE_LENGTH).describe('Marketplace URL or local file path to plugin zip'),
  auto_activate: z.boolean().default(false).describe('Automatically activate after install'),
} satisfies z.ZodRawShape;

export const PluginIdInputShape = {
  plugin_id: PluginIdSchema.describe('Plugin ID in format name@version'),
} satisfies z.ZodRawShape;

// The SDK gates tools, resources and prompts identically (each RegisteredX carries
// enable()/disable()), so the operator surface covers all three rather than tools alone.
// Defaults to 'tool' because that is what an operator reaching for this almost always means.
export const CapabilityGateInputShape = {
  plugin_id: PluginIdSchema.describe('Plugin ID in format name@version'),
  name: z.string().min(1).max(1024).describe('Exact name of the capability, as registered'),
  kind: z.enum(['tool', 'resource', 'prompt']).default('tool').describe('Which kind of capability the name refers to'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const UpdateInputShape = {
  plugin_name: PluginNameSchema.describe('Plugin name without version'),
  source: z.string().min(1).max(MAX_SOURCE_LENGTH).describe('Marketplace URL or local file path to new version zip'),
} satisfies z.ZodRawShape;

export const AuditLogInputShape = {
  plugin_id: PluginIdSchema.optional().describe(
    'Plugin ID in format name@version, installed or not. Leave it out for every plugin, removed ones and refused installs included',
  ),
  limit: z.number().int().min(1).max(100).default(20).describe('Number of log entries to return'),
  before_id: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Return entries older than this one: the next_before_id of the previous page'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

// Trust-store text is echoed back into tool output and terminals, so it carries no control
// characters: an ESC sequence in a stored value rewrites what the next operator sees.
const NO_CONTROL_CHARACTERS = /^\P{Cc}*$/u;

// 200 is the manifest schema's own cap on a signature's keyId, so a longer id could never be named by
// a signature and would only ever be noise in the trust store.
const TrustedKeyIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(NO_CONTROL_CHARACTERS, 'key_id may not contain control characters');

export const SigningKeyInputShape = {
  key_id: TrustedKeyIdSchema.describe('Unique identifier for this key'),
  public_key_pem: z.string().min(1).max(16384).describe('PEM-encoded public key'),
  algorithm: z
    .enum(['Ed25519', 'RSA-SHA256', 'ECDSA-P256-SHA256'])
    .default('Ed25519')
    .describe('What the key signs with. The key has to be of that kind, or it is refused'),
  owner: z
    .string()
    .max(200)
    .regex(NO_CONTROL_CHARACTERS, 'owner may not contain control characters')
    .describe('Organization or team that owns this key'),
  enterprise_id: z
    .string()
    .max(200)
    .regex(NO_CONTROL_CHARACTERS, 'enterprise_id may not contain control characters')
    .optional()
    .describe('Enterprise identifier'),
  // Recorded as given. This used to be hardcoded to 'enterprise' whatever the source published, so
  // a marketplace key added from its own GET /api/keys (key_type 'vibeforge') landed in the trust
  // store as a different type than its publisher said it was.
  key_type: z
    .enum(['vibeforge', 'enterprise'])
    .default('enterprise')
    .describe(
      "A label, copied to an installed plugin's signer_type; it grants no extra trust. " +
        "'vibeforge' for the marketplace publishing key, 'enterprise' for an organisation's own",
    ),
} satisfies z.ZodRawShape;

export const RevokeSigningKeyInputShape = {
  key_id: TrustedKeyIdSchema.describe('Id of the trusted key to withdraw'),
  // Trimmed BEFORE the length check, so whitespace alone is refused rather than stored as an empty
  // reason. The same limits are enforced again at the database sink (normalizeRevokeReason), which
  // scripts/revoke-signing-key.js writes through too; this copy exists so a caller is told here.
  reason: z
    .string()
    .trim()
    .min(1)
    .max(1024)
    .regex(NO_CONTROL_CHARACTERS, 'reason may not contain control characters')
    .describe('Stored trimmed as revoke_reason, at most 1024 characters; write it for whoever reads it next'),
} satisfies z.ZodRawShape;

// Revoked keys are listed by default: "what happened to the old key, and who withdrew it" is the
// question nothing else over MCP can answer. Hiding them is the opt-in.
export const ListSigningKeysInputShape = {
  include_revoked: z
    .boolean()
    .default(true)
    .describe('List revoked keys too, with when, by whom and why. False shows only the keys that verify now'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

/** One trust-store row as listed: everything but the PEM, which the fingerprint stands in for. */
export interface TrustedKeyListing {
  key_id: string;
  key_type: string | null;
  algorithm: string | null;
  owner: string | null;
  enterprise_id: string | null;
  added_at: string | null;
  added_by: string | null;
  state: 'active' | 'revoked';
  revoked_at: string | null;
  revoked_by: string | null;
  revoke_reason: string | null;
  /**
   * What a signature by this key covers: `dist`, the plugin's code alone, or `manifest`, the whole
   * manifest and the code. Null when the host does not say.
   */
  signature_covers: 'dist' | 'manifest' | null;
  /** sha256 over the SubjectPublicKeyInfo DER; null when the stored PEM does not parse. */
  fingerprint: string | null;
}

export interface PluginSummaryRecord {
  id: string;
  name: string;
  version: string;
  lifecycle_state: string;
  is_builtin: boolean;
}

export interface CapabilityStateRecord {
  pluginId: string;
  kind: 'tool' | 'resource' | 'prompt';
  name: string;
  /** The operator's gate. */
  enabled: boolean;
  /** The plugin's lifecycle. A capability is only SERVED when both are true. */
  active: boolean;
}

export interface AuditEntry {
  id: number;
  plugin_id: string;
  event: string;
  actor: string;
  occurred_at: string;
  detail?: string | null;
}

export interface MarketplacePlugin {
  name: string;
  version: string;
  description?: string;
}
