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

export const ReadOnlyAnnotations: ToolAnnotationHints = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const WriteAnnotations: ToolAnnotationHints = {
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

export const CredentialTypeSchema = z.enum(['password', 'apiKey', 'sshKey', 'oauth', 'certificate', 'custom']);

// apiKey/sshKey/oauthToken/certificate were absent here while the store decrypted all four on
// read, so no caller could ever populate them — and addCredential quietly wrote the URL into
// apiKey instead, which is why a stored apiKey read back as https://host:port.
export const AddCredentialInputShape = {
  id: z.string().min(1).describe('Unique identifier for this credential'),
  type: CredentialTypeSchema.describe('Credential type'),
  username: z
    .string()
    .optional()
    .describe(
      'Username or account name. For an apiKey credential used against Proxmox this is the FULL ' +
        'token identifier as shown in the Proxmox UI, USER@REALM!TOKENID (e.g. root@pam!mcp-readonly).',
    ),
  password: z.string().optional().describe('Password or secret value to encrypt'),
  apiKey: z
    .string()
    .optional()
    .describe(
      'API key or token SECRET to encrypt. For a Proxmox API token this is the secret alone; its identifier goes in username.',
    ),
  sshKey: z.string().optional().describe('SSH private key to encrypt'),
  oauthToken: z.string().optional().describe('OAuth token to encrypt'),
  certificate: z.string().optional().describe('Client certificate to encrypt'),
  url: z.string().optional().describe('Service URL (https://hostname:port)'),
  notes: z.string().optional().describe('Free-form notes'),
  // These were previously magic substrings parsed out of `notes` (realm:xxx, verify_ssl:false).
  // Nothing declared them, nothing validated them, and a typo silently meant the opposite — for
  // verify_ssl, silently meaning VERIFY. A TLS switch is not free text.
  realm: z
    .string()
    .optional()
    .describe(
      'Authentication realm for the target system (Proxmox: pam, pve, ...). Defaults to pam. ' +
        'Not used for apiKey credentials — a token carries its realm inside the identifier.',
    ),
  verify_ssl: z
    .boolean()
    .optional()
    .describe(
      'Verify the TLS certificate of the target system. Defaults to true; set false only for self-signed certificates you accept.',
    ),
} satisfies z.ZodRawShape;

// Only the fields it makes sense to correct after the fact. `id` and `type` are identity, and
// changing a secret is a separate, deliberate act — so secrets are updatable here but every
// field is optional, and an omitted field is left ALONE rather than cleared.
export const UpdateCredentialInputShape = {
  id: z.string().min(1).describe('Credential identifier to update'),
  username: z.string().optional().describe('Username or account name'),
  password: z.string().optional().describe('Replacement password or secret value'),
  apiKey: z.string().optional().describe('Replacement API key or token'),
  sshKey: z.string().optional().describe('Replacement SSH private key'),
  oauthToken: z.string().optional().describe('Replacement OAuth token'),
  certificate: z.string().optional().describe('Replacement client certificate'),
  url: z.string().optional().describe('Service URL (https://hostname:port)'),
  notes: z.string().optional().describe('Free-form notes'),
  realm: z.string().optional().describe('Authentication realm for the target system'),
  verify_ssl: z.boolean().optional().describe('Verify the TLS certificate of the target system'),
} satisfies z.ZodRawShape;

export const GetCredentialInputShape = {
  id: z.string().min(1).describe('Credential identifier to retrieve'),
  // Secrets are MASKED unless this is set. An MCP tool result is persisted into model context
  // and the conversation transcript, so returning plaintext by default meant a single
  // diagnostic call permanently materialised a secret somewhere it was never meant to live.
  reveal: z
    .boolean()
    .default(false)
    .describe(
      'Return secret values in plaintext. Default false: secrets are masked. Setting this writes the decrypted secret into the conversation transcript — use only when the value itself is genuinely needed.',
    ),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const ListCredentialsInputShape = {
  type: CredentialTypeSchema.optional().describe('Filter by credential type'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const RemoveCredentialInputShape = {
  id: z.string().min(1).describe('Credential identifier to remove'),
} satisfies z.ZodRawShape;

export const RotateKeyInputShape = {} satisfies z.ZodRawShape;

export const AddCredentialInputSchema = z.object(AddCredentialInputShape);
export const GetCredentialInputSchema = z.object(GetCredentialInputShape);
export const ListCredentialsInputSchema = z.object(ListCredentialsInputShape);
export const RemoveCredentialInputSchema = z.object(RemoveCredentialInputShape);
export const RotateKeyInputSchema = z.object(RotateKeyInputShape);

export type CredentialType = z.infer<typeof CredentialTypeSchema>;
export type AddCredentialInput = z.infer<typeof AddCredentialInputSchema>;
export type GetCredentialInput = z.infer<typeof GetCredentialInputSchema>;
export type ListCredentialsInput = z.infer<typeof ListCredentialsInputSchema>;
export type RemoveCredentialInput = z.infer<typeof RemoveCredentialInputSchema>;

export interface StoredCredentialEntry {
  id: string;
  type: CredentialType;
  username?: string | undefined;
  url?: string | undefined;
  notes?: string | undefined;
  realm?: string | undefined;
  verify_ssl?: boolean | undefined;
  createdAt: string;
  updatedAt?: string | undefined;
  password?: string | undefined;
  apiKey?: string | undefined;
  sshKey?: string | undefined;
  oauthToken?: string | undefined;
  certificate?: string | undefined;
}

export type CredentialStore = Record<string, StoredCredentialEntry>;

export interface AddCredentialResult {
  success: true;
  message: string;
  id: string;
  type: CredentialType;
}

export interface ListedCredential {
  id: string;
  type: CredentialType;
  username?: string | undefined;
  url?: string | undefined;
  realm?: string | undefined;
  verify_ssl?: boolean | undefined;
  createdAt: string;
}

export interface UpdateCredentialResult {
  success: true;
  message: string;
  id: string;
  updated: string[];
}

export interface ListCredentialsResult {
  credentials: ListedCredential[];
}

export interface RemoveCredentialResult {
  success: true;
  message: string;
}

export interface RotateKeyResult {
  success: true;
  message: string;
}

export interface RetrievedCredential {
  id: string;
  type: CredentialType;
  username?: string | undefined;
  url?: string | undefined;
  notes?: string | undefined;
  realm?: string | undefined;
  verify_ssl?: boolean | undefined;
  createdAt: string;
  updatedAt?: string | undefined;
  password?: string | undefined;
  apiKey?: string | undefined;
  sshKey?: string | undefined;
  oauthToken?: string | undefined;
  certificate?: string | undefined;
}
export const UpdateCredentialInputSchema = z.object(UpdateCredentialInputShape);
export type UpdateCredentialInput = z.infer<typeof UpdateCredentialInputSchema>;
