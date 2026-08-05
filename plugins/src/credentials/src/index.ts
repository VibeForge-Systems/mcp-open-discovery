import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodRawShape } from 'zod';

import { buildErrorResponse, buildJsonResponse, buildTextResponse, type ToolResponse } from './shared';
import {
  AddCredentialInputShape,
  GetCredentialInputShape,
  ListCredentialsInputShape,
  ReadOnlyAnnotations,
  RemoveAnnotations,
  RemoveCredentialInputShape,
  RotateKeyInputShape,
  UpdateCredentialInputShape,
  WriteAnnotations,
} from './types';
import { addCredential, getCredential, listCredentials, removeCredential, rotateKey, updateCredential } from './store';

type ToolRegistration = {
  name: string;
  description: string;
  inputSchema: ZodRawShape;
  handler: (...args: any[]) => Promise<ToolResponse>;
  annotations: Record<string, unknown>;
};

// An UNSET realm or TLS flag must not render as a blank cell. The whole point of promoting these
// out of a free-text notes field was making the posture visible, and a blank column reads as
// "off" — which for verify_ssl is the opposite of what actually happens, since an unset value
// means verification is ON. State the effective default instead of leaving a gap.
//
// These describe only what is STORED. The consumer-side fallback (proxmox reads a legacy
// verify_ssl:false / realm:x marker out of notes when the field is absent) deliberately is not
// reimplemented here: one rule, one implementation. A credential showing the default here may
// still be overridden by a legacy notes marker, and mcp_od_credentials_get shows the notes.
/**
 * The realm column has to answer per credential TYPE, not in the abstract.
 *
 * For an apiKey credential the realm is not a separate setting at all — it is embedded in the
 * token identifier (root@pam!mcp-readonly), and consumers parse it out of there. Rendering a
 * standalone `pam` beside such a credential implied a field that is read and honoured when it is
 * neither, which is precisely the misleading-by-omission problem this column was added to fix.
 * Showing the default for a value nobody consults is worse than showing nothing.
 */
function describeRealm(realm: string | undefined, type: string): string {
  if (type === 'apiKey') {
    return '_in token id_';
  }
  return realm ? realm : '_unset (default: pam)_';
}

function describeVerifySsl(verifySsl: boolean | undefined): string {
  if (verifySsl === true) return 'yes';
  if (verifySsl === false) return '**no**';
  return '_unset (default: verify)_';
}

const toolDefinitions: ToolRegistration[] = [
  {
    name: 'mcp_od_credentials_add',
    description: 'Stores an encrypted credential (password, API key, SSH key, OAuth token, etc.).',
    inputSchema: AddCredentialInputShape,
    annotations: WriteAnnotations,
    handler: async (args) => {
      try {
        return buildJsonResponse(addCredential(args));
      } catch (error) {
        return buildErrorResponse(error instanceof Error ? error.message : 'Failed to add credential');
      }
    },
  },
  {
    name: 'mcp_od_credentials_get',
    description:
      'Retrieves a stored credential. Secrets are MASKED by default; pass reveal=true to decrypt them into the response.',
    inputSchema: GetCredentialInputShape,
    annotations: ReadOnlyAnnotations,
    handler: async ({ response_format, ...args }) => {
      try {
        const result = getCredential(args.id, args.reveal);
        const secretNote = args.reveal
          ? 'Secrets are DECRYPTED in this response and are now part of this transcript.'
          : 'Secrets are masked. Pass reveal=true only if the value itself is needed.';
        const markdown = `## Credential: ${result.id}\n- Type: ${result.type}\n- Username: ${result.username || 'N/A'}\n- URL: ${result.url || 'N/A'}\n- Created: ${result.createdAt}\n\n${secretNote}`;
        return buildTextResponse(result, markdown, response_format);
      } catch (error) {
        return buildErrorResponse(error instanceof Error ? error.message : 'Failed to get credential');
      }
    },
  },
  {
    name: 'mcp_od_credentials_list',
    description: 'Lists all stored credentials (metadata only, no secrets decrypted).',
    inputSchema: ListCredentialsInputShape,
    annotations: ReadOnlyAnnotations,
    handler: async ({ response_format, ...args }) => {
      try {
        const result = listCredentials(args.type);
        const rows = result.credentials.length
          ? result.credentials
              .map(
                (credential) =>
                  `| ${credential.id} | ${credential.type} | ${credential.username || ''} | ${credential.url || ''} | ${describeRealm(credential.realm, credential.type)} | ${describeVerifySsl(credential.verify_ssl)} |`,
              )
              .join('\n')
          : '| | | | | | |';
        const markdown = `## Stored Credentials (${result.credentials.length})\n\n| ID | Type | Username | URL | Realm | Verify TLS |\n|---|---|---|---|---|---|\n${rows}`;
        return buildTextResponse(result, markdown, response_format);
      } catch (error) {
        return buildErrorResponse(error instanceof Error ? error.message : 'Failed to list credentials');
      }
    },
  },
  {
    name: 'mcp_od_credentials_update',
    description:
      'Updates fields on an existing credential in place. Omitted fields are left unchanged, so a URL or TLS setting can be corrected without re-entering secrets.',
    inputSchema: UpdateCredentialInputShape,
    annotations: WriteAnnotations,
    handler: async (args) => {
      try {
        return buildJsonResponse(updateCredential(args));
      } catch (error) {
        return buildErrorResponse(error instanceof Error ? error.message : 'Failed to update credential');
      }
    },
  },
  {
    name: 'mcp_od_credentials_remove',
    description: 'Permanently removes a stored credential.',
    inputSchema: RemoveCredentialInputShape,
    annotations: RemoveAnnotations,
    handler: async (args) => {
      try {
        return buildJsonResponse(removeCredential(args.id));
      } catch (error) {
        return buildErrorResponse(error instanceof Error ? error.message : 'Failed to remove credential');
      }
    },
  },
  {
    name: 'mcp_od_credentials_rotate_key',
    description: 'Generates a new encryption key and re-encrypts all stored credentials.',
    inputSchema: RotateKeyInputShape,
    annotations: WriteAnnotations,
    handler: async () => {
      try {
        return buildJsonResponse(rotateKey());
      } catch (error) {
        return buildErrorResponse(error instanceof Error ? error.message : 'Failed to rotate encryption key');
      }
    },
  },
];

export async function createPlugin(server: McpServer): Promise<void> {
  for (const tool of toolDefinitions) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      },
      tool.handler as unknown as Parameters<typeof server.registerTool>[2],
    );
  }
}