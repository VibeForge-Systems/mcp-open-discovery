import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodRawShape } from 'zod';

import { actorFrom, type CallerExtra } from './caller';
import { credsKeyFromEnvironment } from './creds-crypto';
import { parseEnvFlag } from './env-flag';
import { buildErrorResponse, buildJsonResponse, buildTextResponse, type ToolResponse } from './shared';
import {
  AddCredentialInputShape,
  GetCredentialInputShape,
  ListCredentialsInputShape,
  ReadOnlyAnnotations,
  RemoveAnnotations,
  RemoveCredentialInputShape,
  RevealAnnotations,
  RevealCredentialInputShape,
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
// A setting an older version kept in the notes is turned into the field when the store is loaded, so
// what is shown here is what applies.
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
  return realm ? cell(realm) : '_unset (default: pam)_';
}

function describeVerifySsl(verifySsl: boolean | undefined): string {
  if (verifySsl === true) return 'yes';
  if (verifySsl === false) return '**no**';
  return '_unset (default: verify)_';
}

/**
 * A stored value as markdown shows it: on one line, and unable to end a table cell. Without this a
 * value holding a pipe or a line break could draw rows of its own.
 */
function cell(value: string | undefined): string {
  return (value ?? '')
    .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|');
}

const toolDefinitions: ToolRegistration[] = [
  {
    name: 'mcp_od_credentials_add',
    description: 'Stores an encrypted credential (password, API key, SSH key, OAuth token, etc.).',
    inputSchema: AddCredentialInputShape,
    annotations: WriteAnnotations,
    handler: async (args, extra?: CallerExtra) => {
      try {
        return buildJsonResponse(await addCredential(args, actorFrom(extra)));
      } catch (error) {
        return buildErrorResponse(error, 'Failed to add credential');
      }
    },
  },
  {
    name: 'mcp_od_credentials_get',
    description:
      'Retrieves a stored credential with its secrets masked. Plugins that use a credential take its id, so the secret itself is not needed.',
    inputSchema: GetCredentialInputShape,
    annotations: ReadOnlyAnnotations,
    handler: async ({ response_format, id }, extra?: CallerExtra) => {
      try {
        const result = await getCredential(id, false, actorFrom(extra));
        const markdown = [
          `## Credential: ${cell(result.id)}`,
          `- Type: ${cell(result.type)}`,
          `- Username: ${cell(result.username) || 'N/A'}`,
          `- URL: ${cell(result.url) || 'N/A'}`,
          `- Realm: ${describeRealm(result.realm, result.type)}`,
          `- Verify TLS: ${describeVerifySsl(result.verify_ssl)}`,
          `- Created: ${cell(result.createdAt)}`,
          `- Updated: ${cell(result.updatedAt) || 'never'}`,
          '',
          'Secrets are masked.',
        ].join('\n');
        return buildTextResponse(result, markdown, response_format);
      } catch (error) {
        return buildErrorResponse(error, 'Failed to get credential');
      }
    },
  },
  {
    name: 'mcp_od_credentials_list',
    description: 'Lists all stored credentials (metadata only, no secrets decrypted).',
    inputSchema: ListCredentialsInputShape,
    annotations: ReadOnlyAnnotations,
    handler: async ({ response_format, type }, extra?: CallerExtra) => {
      try {
        const result = await listCredentials(type, actorFrom(extra));
        const rows = result.credentials.length
          ? result.credentials
              .map((credential) =>
                credential.unverified
                  ? `| ${cell(credential.id)} | ${cell(credential.type)} | _does not verify, not used_ | | | |`
                  : `| ${cell(credential.id)} | ${cell(credential.type)} | ${cell(credential.username)} | ${cell(credential.url)} | ${describeRealm(credential.realm, credential.type)} | ${describeVerifySsl(credential.verify_ssl)} |`,
              )
              .join('\n')
          : '| | | | | | |';
        const markdown = `## Stored Credentials (${result.credentials.length})\n\n| ID | Type | Username | URL | Realm | Verify TLS |\n|---|---|---|---|---|---|\n${rows}`;
        return buildTextResponse(result, markdown, response_format);
      } catch (error) {
        return buildErrorResponse(error, 'Failed to list credentials');
      }
    },
  },
  {
    name: 'mcp_od_credentials_update',
    description:
      'Updates fields on an existing credential in place. Omitted fields are left unchanged. ' +
      'Changing the scheme, host or port of the url, or turning verify_ssl off, needs every stored secret again in the same call.',
    inputSchema: UpdateCredentialInputShape,
    annotations: WriteAnnotations,
    handler: async (args, extra?: CallerExtra) => {
      try {
        return buildJsonResponse(await updateCredential(args, actorFrom(extra)));
      } catch (error) {
        return buildErrorResponse(error, 'Failed to update credential');
      }
    },
  },
  {
    name: 'mcp_od_credentials_remove',
    description: 'Permanently removes a stored credential.',
    inputSchema: RemoveCredentialInputShape,
    annotations: RemoveAnnotations,
    handler: async (args, extra?: CallerExtra) => {
      try {
        return buildJsonResponse(await removeCredential(args.id, actorFrom(extra)));
      } catch (error) {
        return buildErrorResponse(error, 'Failed to remove credential');
      }
    },
  },
  {
    name: 'mcp_od_credentials_rotate_key',
    description: 'Generates a new encryption key and re-encrypts all stored credentials.',
    inputSchema: RotateKeyInputShape,
    annotations: WriteAnnotations,
    handler: async (_args, extra?: CallerExtra) => {
      try {
        return buildJsonResponse(await rotateKey(actorFrom(extra)));
      } catch (error) {
        return buildErrorResponse(error, 'Failed to rotate encryption key');
      }
    },
  },
];

/**
 * Registered only when the operator sets MCP_CREDS_ALLOW_REVEAL. Off, no client sees the tool at all.
 * The manifest does not declare it, because a manifest declares what the plugin registers on its own.
 */
const revealTool: ToolRegistration = {
  name: 'mcp_od_credentials_reveal',
  description:
    'Returns a stored credential with its secrets DECRYPTED. They become part of this conversation and its ' +
    'transcript. Every call is audited, and refused if it cannot be.',
  inputSchema: RevealCredentialInputShape,
  annotations: RevealAnnotations,
  handler: async ({ id }, extra?: CallerExtra) => {
    try {
      return buildJsonResponse(await getCredential(id, true, actorFrom(extra)));
    } catch (error) {
      return buildErrorResponse(error, 'Failed to reveal credential');
    }
  },
};

export async function createPlugin(server: McpServer): Promise<void> {
  credsKeyFromEnvironment();
  const revealAllowed = parseEnvFlag('MCP_CREDS_ALLOW_REVEAL', process.env.MCP_CREDS_ALLOW_REVEAL, false);
  for (const tool of revealAllowed ? [...toolDefinitions, revealTool] : toolDefinitions) {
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
