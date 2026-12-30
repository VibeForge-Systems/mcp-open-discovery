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

// Changes nothing, and is still not read-only: clients run read-only tools without asking, and a
// secret that reached a transcript cannot be taken back.
export const RevealAnnotations: ToolAnnotationHints = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const RemoveAnnotations: ToolAnnotationHints = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

export const CredentialTypeSchema = z.enum(['password', 'apiKey', 'sshKey', 'oauth', 'certificate', 'custom']);

/** Ids a new credential may have. Records from before this rule keep theirs. */
export const CREDENTIAL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
export const CREDENTIAL_ID_RULE =
  '1 to 128 letters, digits, dots, underscores, colons, at signs and hyphens, starting with a letter or digit';

/** Longest value of each field, in characters. Every write rewrites the whole store. */
export const FIELD_LIMITS = {
  username: 256,
  password: 4096,
  apiKey: 16_384,
  sshKey: 32_768,
  oauthToken: 16_384,
  certificate: 65_536,
  url: 2048,
  notes: 4096,
  realm: 64,
} as const;

/** How many credentials the store takes. */
export const MAX_CREDENTIALS = 1000;

const text = (field: keyof typeof FIELD_LIMITS) => z.string().max(FIELD_LIMITS[field]);

// apiKey/sshKey/oauthToken/certificate were absent here while the store decrypted all four on
// read, so no caller could ever populate them — and addCredential quietly wrote the URL into
// apiKey instead, which is why a stored apiKey read back as https://host:port.
export const AddCredentialInputShape = {
  id: z
    .string()
    .regex(CREDENTIAL_ID_PATTERN, `id must be ${CREDENTIAL_ID_RULE}`)
    .describe(`Unique identifier for this credential: ${CREDENTIAL_ID_RULE}`),
  type: CredentialTypeSchema.describe('Credential type'),
  username: text('username')
    .optional()
    .describe(
      'Username or account name. For an apiKey credential used against Proxmox this is the FULL ' +
        'token identifier as shown in the Proxmox UI, USER@REALM!TOKENID (e.g. root@pam!mcp-readonly).',
    ),
  password: text('password').optional().describe('Password or secret value to encrypt'),
  apiKey: text('apiKey')
    .optional()
    .describe(
      'API key or token SECRET to encrypt. For a Proxmox API token this is the secret alone; its identifier goes in username.',
    ),
  sshKey: text('sshKey').optional().describe('SSH private key to encrypt'),
  oauthToken: text('oauthToken').optional().describe('OAuth token to encrypt'),
  certificate: text('certificate').optional().describe('Client certificate to encrypt'),
  url: text('url')
    .optional()
    .describe('Service URL, https://hostname:port. Must be https and must not contain a user name or password'),
  notes: text('notes')
    .optional()
    .describe(
      'Free-form notes, stored and shown in plain text. They set neither realm nor verify_ssl. The Proxmox tools recognise a credential by the word proxmox in its id or notes, or by port 8006 in its url; with that word, a url without a port means port 8006',
    ),
  // These were previously magic substrings parsed out of `notes` (realm:xxx, verify_ssl:false).
  // Nothing declared them, nothing validated them, and a typo silently meant the opposite — for
  // verify_ssl, silently meaning VERIFY. A TLS switch is not free text.
  realm: text('realm')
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
  username: text('username').optional().describe('Username or account name'),
  password: text('password').optional().describe('Replacement password or secret value. An empty string removes it'),
  apiKey: text('apiKey').optional().describe('Replacement API key or token'),
  sshKey: text('sshKey').optional().describe('Replacement SSH private key'),
  oauthToken: text('oauthToken').optional().describe('Replacement OAuth token'),
  certificate: text('certificate').optional().describe('Replacement client certificate'),
  url: text('url')
    .optional()
    .describe(
      'Service URL, https://hostname:port. A different scheme, host or port needs the stored secrets in the same call',
    ),
  notes: text('notes')
    .optional()
    .describe('Free-form notes, stored and shown in plain text. They set neither realm nor verify_ssl'),
  realm: text('realm').optional().describe('Authentication realm for the target system'),
  verify_ssl: z
    .boolean()
    .optional()
    .describe(
      'Verify the TLS certificate of the target system. Turning this off needs the stored secrets in the same call',
    ),
} satisfies z.ZodRawShape;

export const GetCredentialInputShape = {
  id: z.string().min(1).describe('Credential identifier to retrieve'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const RevealCredentialInputShape = {
  id: z.string().min(1).describe('Credential identifier to reveal'),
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
  /** In a bound store: what shows a change to any other field. See creds-crypto.ts. */
  mac?: string | undefined;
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
  /** The record was changed outside the server. Only its id is certain, and nothing uses it. */
  unverified?: true;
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
