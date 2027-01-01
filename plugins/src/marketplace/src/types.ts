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

export const InstallAnnotations: ToolAnnotationHints = {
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

export const ListInputShape = {
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const SearchInputShape = {
  query: z.string().optional().describe('Text to search in name or description'),
  type: z.string().optional().describe('Filter by plugin type (for example tool-module)'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

// The host's own rule for a plugin's name and version (src/plugins/manifest-identity.ts), so an id that
// cannot name a plugin is refused here and never becomes a lookup.
const PluginIdSchema = z
  .string()
  .max(165)
  .regex(/^[a-z0-9-_]+@\d+\.\d+\.\d+(-[0-9A-Za-z-.]+)?$/, 'must be a plugin id: name@version');

/** Longest path or URL an install takes. */
const MAX_SOURCE_LENGTH = 4096;

export const VerifyInputShape = {
  pluginId: PluginIdSchema.describe('Plugin ID (name@version)'),
  strictIntegrity: z.boolean().optional().describe('Enforce coverage=all checksum requirement'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const InstallInputShape = {
  url: z
    .string()
    .url()
    .max(MAX_SOURCE_LENGTH)
    .optional()
    .describe('HTTPS URL to plugin zip (http only when the operator allows it)'),
  filePath: z.string().max(MAX_SOURCE_LENGTH).optional().describe('Local path to plugin zip'),
  pluginId: PluginIdSchema.optional().describe('The plugin ID the archive must have'),
  autoLoad: z.boolean().default(false).describe('Activate automatically after install'),
  checksum: z.string().max(200).optional().describe('Expected checksum of the payload'),
  checksumAlgorithm: z.enum(['sha256', 'sha512']).optional().describe('Checksum algorithm (default sha256)'),
  signature: z.string().max(16384).optional().describe('Base64 signature for payload'),
  publicKey: z.string().max(16384).optional().describe('PEM public key for signature verification'),
  signatureAlgorithm: z.string().optional().describe('Signature algorithm'),
} satisfies z.ZodRawShape;

export const RemoveInputShape = {
  pluginId: PluginIdSchema.describe('Plugin ID (name@version) to remove'),
} satisfies z.ZodRawShape;

export const ShowInputShape = {
  pluginId: PluginIdSchema.describe('Plugin ID (name@version)'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const RescanInputShape = {
  pluginId: PluginIdSchema.describe('Plugin ID (name@version)'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export interface PluginManifest {
  manifestVersion?: string;
  type?: string;
  description?: string;
  license?: string;
  copyright?: string;
  repository?: string;
  /** As the manifest has it: a row written before this field was checked may hold anything here. */
  maintainers?: unknown;
  dependenciesPolicy?: string;
  permissions?: Record<string, unknown>;
  signatures?: unknown[];
  dist?: {
    hash?: string;
    fileCount?: number;
    totalBytes?: number;
    coverage?: string;
    checksums?: {
      /** As the manifest has it: a row written before manifests were validated may hold anything here. */
      files?: unknown;
    };
  };
  capabilities?: {
    tools?: string[];
    resources?: string[];
    prompts?: string[];
  };
}

export interface PluginSummaryRecord {
  id: string;
  name: string;
  version: string;
  lifecycle_state: string;
  is_builtin: boolean;
  installed_at: string;
  source_type: string;
  bundle_size_bytes: number;
}

export interface PluginRecord extends PluginSummaryRecord {
  manifest_json: string;
  /**
   * The `plugins.signature_verified` column, written from verifySignatures() by the host's
   * install path. THIS is the signature verdict the marketplace tools report. The alternative —
   * an install.lock.json sitting in the extraction root — is archive content and forgeable; see
   * install-lock.ts.
   */
  signature_verified: boolean;
  /** The `plugins.signer_key_id` column: the trusted key the install verified against, or null. */
  signer_key_id: string | null;
}

export interface PluginExtractionRecord {
  extraction_path: string;
}

/**
 * Where the key a plugin was verified against stands NOW, which the install-time verdict cannot say:
 * `active` still trusted, `revoked` withdrawn since, `absent` no longer in the trust store at all,
 * `unknown` the host could not be asked. Null when there is no signer to ask about.
 */
export type SignerKeyState = 'active' | 'revoked' | 'absent' | 'unknown';

export interface SignerKeyStatus {
  state: SignerKeyState;
  revokedAt: string | null;
  /**
   * What that key's signature covers: `dist`, the code alone, or `manifest`, the whole manifest and the
   * code. Null when the host has no such key or does not say.
   */
  covers: 'dist' | 'manifest' | null;
}

export interface PluginInstallResult {
  pluginId: string;
  manifest?: PluginManifest;
  signatureVerified?: boolean;
  payloadChecksumVerified?: boolean;
  payloadSignatureVerified?: boolean;
  warnings?: string[];
}
