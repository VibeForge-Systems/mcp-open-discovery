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
  creds_id: z.string().optional(),
} satisfies z.ZodRawShape;

export const ListNodesInputShape = {
  ...OptionalCredsShape,
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const NodeInputShape = {
  node: z.string().describe('Proxmox node name'),
  ...OptionalCredsShape,
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const VmInputShape = {
  node: z.string().describe('Proxmox node name'),
  vmid: z.string().describe('VM identifier'),
  ...OptionalCredsShape,
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const ClusterResourcesInputShape = {
  ...OptionalCredsShape,
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const MetricsInputShape = {
  node: z.string().describe('Proxmox node name'),
  vmid: z.string().optional().describe('Optional VM identifier for VM metrics'),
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
  // that replaced the magic substrings this plugin used to grep out of `notes`; the notes
  // fallback in client.ts stays for credentials written before they existed.
  realm?: string;
  verify_ssl?: boolean;
  customField1?: string;
  customField2?: string;
}

export interface RetrievedCredential extends StoredCredentialEntry {
  id: string;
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
  errors?: string[];
}
