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

export const InstallInputShape = {
  source: z.string().describe('Marketplace URL or local file path to plugin zip'),
  auto_activate: z.boolean().default(false).describe('Automatically activate after install'),
} satisfies z.ZodRawShape;

export const PluginIdInputShape = {
  plugin_id: z.string().describe('Plugin ID in format name@version'),
} satisfies z.ZodRawShape;

// The SDK gates tools, resources and prompts identically (each RegisteredX carries
// enable()/disable()), so the operator surface covers all three rather than tools alone.
// Defaults to 'tool' because that is what an operator reaching for this almost always means.
export const CapabilityGateInputShape = {
  plugin_id: z.string().describe('Plugin ID in format name@version'),
  name: z.string().describe('Exact name of the capability, as registered'),
  kind: z.enum(['tool', 'resource', 'prompt']).default('tool').describe('Which kind of capability the name refers to'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const UpdateInputShape = {
  plugin_name: z.string().describe('Plugin name without version'),
  source: z.string().describe('Marketplace URL or local file path to new version zip'),
} satisfies z.ZodRawShape;

export const AuditLogInputShape = {
  plugin_id: z.string().describe('Plugin ID in format name@version'),
  limit: z.number().int().min(1).max(100).default(20).describe('Number of log entries to return'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const SigningKeyInputShape = {
  key_id: z.string().describe('Unique identifier for this key'),
  public_key_pem: z.string().describe('PEM-encoded public key'),
  algorithm: z.enum(['Ed25519', 'RSA-SHA256']).default('Ed25519').describe('Key algorithm'),
  owner: z.string().describe('Organization or team that owns this key'),
  enterprise_id: z.string().optional().describe('Enterprise identifier'),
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
  key_id: z.string().describe('Id of the trusted key to withdraw'),
  // Trimmed BEFORE the length check, so whitespace alone is refused rather than stored as an empty
  // reason. scripts/revoke-signing-key.js refuses the same input on the host.
  reason: z.string().trim().min(1).describe('Stored trimmed as revoke_reason; write it for whoever reads it next'),
} satisfies z.ZodRawShape;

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
