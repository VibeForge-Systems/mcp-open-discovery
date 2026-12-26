import { z } from 'zod';

import { NODE_NAME_RULE, PVE_NODE_NAME_MAX_LENGTH, PVE_NODE_NAME_PATTERN, PVE_VMID_PATTERN, VMID_RULE } from './paths';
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

export const ProxmoxReadAnnotations: ToolAnnotationHints = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

export const ProxmoxListAnnotations: ToolAnnotationHints = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

export const OptionalCredsShape = {
  creds_id: z
    .string()
    .optional()
    .describe('Id of the stored credential to use. Needed when more than one is for Proxmox'),
} satisfies z.ZodRawShape;

export const ListNodesInputShape = {
  ...OptionalCredsShape,
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

// The Proxmox API's own formats for these two values (pve-node, pve-vmid); see paths.ts, which
// checks them again where the path is built.
const NodeNameSchema = z
  .string()
  .max(PVE_NODE_NAME_MAX_LENGTH, `node must be ${NODE_NAME_RULE}`)
  .regex(PVE_NODE_NAME_PATTERN, `node must be ${NODE_NAME_RULE}`);

const VmidSchema = z.string().regex(PVE_VMID_PATTERN, `vmid must be ${VMID_RULE}`);

const NODE_DESCRIPTION =
  'Proxmox node name: letters, digits and hyphens, not starting or ending with a hyphen, at most 63 characters';

const VMID_DESCRIPTION = 'Proxmox VMID: an integer from 100 to 999999999, passed as a string, for example "100"';

export const NodeInputShape = {
  node: NodeNameSchema.describe(NODE_DESCRIPTION),
  ...OptionalCredsShape,
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const VmInputShape = {
  node: NodeNameSchema.describe(NODE_DESCRIPTION),
  vmid: VmidSchema.describe(`VM identifier. ${VMID_DESCRIPTION}`),
  ...OptionalCredsShape,
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const ClusterResourcesInputShape = {
  ...OptionalCredsShape,
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const MetricsInputShape = {
  node: NodeNameSchema.describe(NODE_DESCRIPTION),
  vmid: VmidSchema.optional().describe(`Optional VM identifier for VM metrics. ${VMID_DESCRIPTION}`),
  ...OptionalCredsShape,
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export interface StoredCredentialEntry {
  id?: string;
  type: string;
  username?: string;
  password?: string;
  apiKey?: string;
  sshKey?: string;
  oauthToken?: string;
  certificate?: string;
  url?: string;
  notes?: string;
  // Kept in step with the credentials plugin's StoredCredentialEntry. These are the real fields
  // that replaced the magic substrings this plugin used to grep out of `notes`; the store loader
  // turns such a marker in an old record into the field.
  realm?: string;
  verify_ssl?: boolean;
  customField1?: string;
  customField2?: string;
  createdAt?: string;
  updatedAt?: string;
}

export type CredentialStore = Record<string, StoredCredentialEntry>;

/**
 * Proxmox accepts two entirely different authentications, and they share no machinery.
 *
 * TICKET (type: password) POSTs to /access/ticket and carries a PVEAuthCookie afterwards.
 * TOKEN  (type: apiKey)   never touches /access/ticket at all — it sends
 *                         `Authorization: PVEAPIToken=USER@REALM!TOKENID=SECRET` on every request.
 *
 * That is why storing a token as a password could never work: it is not a weaker password, it is a
 * different protocol. `authMode` makes the choice explicit at the type level so a future reader
 * does not have to infer it from which optional field happens to be set.
 *
 * For a token, `tokenId` holds the WHOLE identifier exactly as Proxmox displays it
 * (root@pam!mcp-readonly) — the realm is embedded in it, so the separate `realm` field does not
 * apply and is not consulted.
 */
export interface ProxmoxCredentials {
  hostname: string;
  port: number;
  authMode: 'ticket' | 'token';
  username?: string;
  password?: string;
  /** Full `USER@REALM!TOKENID`, token mode only. */
  tokenId?: string;
  /** The token secret, token mode only. */
  tokenSecret?: string;
  realm: string;
  verify_ssl: boolean;
}

export interface ProxmoxTicket {
  ticket: string;
  CSRFPreventionToken?: string;
}

export interface ProxmoxApiEnvelope<T> {
  data?: T;
  errors?: unknown;
}
