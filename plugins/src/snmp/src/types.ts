import { z } from 'zod';

import { HOST_RULE, unbracketHost } from './net-target';
import { ResponseFormatSchema, type ResponseFormat, type ToolResponse } from './shared';

import { isOid } from './varbinds';

export { ResponseFormatSchema };
export type { ResponseFormat, ToolResponse };

export const SECURITY_LEVELS = ['noAuthNoPriv', 'authNoPriv', 'authPriv'] as const;
export type SecurityLevel = (typeof SECURITY_LEVELS)[number];

export interface ToolAnnotationHints {
  [key: string]: unknown;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export const SessionCreateAnnotations: ToolAnnotationHints = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

export const SessionCloseAnnotations: ToolAnnotationHints = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const SnmpReadAnnotations: ToolAnnotationHints = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

export const SnmpGetAnnotations: ToolAnnotationHints = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

const HostSchema = z
  .string()
  .max(255)
  .refine((value) => unbracketHost(value) !== null, `host ${HOST_RULE}`)
  .describe('Hostname or IP address of target device');

const OidSchema = z.string().max(512).refine(isOid, 'Use a numeric OID or a name such as SNMPv2-MIB::sysName.0');

/** What Net-SNMP takes as one argument. It cannot carry a NUL, and no agent needs more than this. */
const CredentialSchema = z.string().min(1).max(255);
/** Net-SNMP refuses a shorter passphrase. */
const PassphraseSchema = z.string().min(8).max(255);

const CommunitySchema = CredentialSchema.optional().describe('SNMP community string');
const VersionSchema = z.enum(['1', '2c', '3']).optional().describe('SNMP version');
/** For the tools that take no user and no keys, and so cannot speak version 3. */
const CommunityVersionSchema = z
  .enum(['1', '2c'])
  .optional()
  .describe('SNMP version. For version 3, use mcp_od_snmp_create_session.');
const PortSchema = z.number().int().min(1).max(65535).optional().describe('SNMP port (default: 161)');
const TimeoutSchema = z
  .number()
  .int()
  .min(1000)
  .max(60_000)
  .optional()
  .describe('Time to wait for each answer, in ms (1000-60000, default: 5000)');
const RangeSchema = z
  .string()
  .max(64)
  .describe('IPv4 network in CIDR notation, /24 or smaller unless the server allows more (e.g., 192.168.1.0/24)');

export const SnmpSessionOptionsShape = {
  community: CommunitySchema,
  version: VersionSchema,
  port: PortSchema,
  timeout: TimeoutSchema,
  retries: z.number().int().min(0).max(5).optional().describe('Retry count (0-5, default: 1)'),
  user: CredentialSchema.optional().describe('SNMPv3 username (v3 only)'),
  authProtocol: z.enum(['md5', 'sha', 'sha224', 'sha256', 'sha384', 'sha512']).optional(),
  authKey: PassphraseSchema.optional().describe('SNMPv3 auth key, at least 8 characters (v3 only)'),
  privProtocol: z.enum(['des', 'aes', 'aes128', 'aes192', 'aes256']).optional(),
  privKey: PassphraseSchema.optional().describe('SNMPv3 privacy key, at least 8 characters (v3 only)'),
  securityLevel: z
    .enum(SECURITY_LEVELS)
    .optional()
    .describe('SNMPv3 security level (v3 only). Unset, it is the highest level the given keys allow.'),
} satisfies z.ZodRawShape;

export const CreateSessionInputShape = {
  host: HostSchema,
  ...SnmpSessionOptionsShape,
} satisfies z.ZodRawShape;

const SessionIdSchema = z.string().max(64).describe('Session ID from mcp_od_snmp_create_session');

export const CloseSessionInputShape = {
  sessionId: SessionIdSchema,
} satisfies z.ZodRawShape;

export const SessionOidArrayInputShape = {
  sessionId: SessionIdSchema,
  oids: z.array(OidSchema).min(1).max(100).describe('Array of OIDs to retrieve (at most 100)'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const SessionOidInputShape = {
  sessionId: SessionIdSchema,
  oid: OidSchema.describe('Base OID'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const DiscoverInputShape = {
  targetRange: RangeSchema,
  community: CommunitySchema,
  version: CommunityVersionSchema,
  port: PortSchema,
  timeout: TimeoutSchema,
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const HostInputShape = {
  host: HostSchema,
  community: CommunitySchema,
  version: CommunityVersionSchema,
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const TopologyInputShape = {
  networkRange: RangeSchema,
  community: CommunitySchema,
  version: CommunityVersionSchema,
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export interface SnmpSessionOptions {
  host: string;
  community: string;
  version: '1' | '2c' | '3';
  port: number;
  timeout: number;
  retries: number;
  user?: string;
  authProtocol?: 'md5' | 'sha' | 'sha224' | 'sha256' | 'sha384' | 'sha512';
  authKey?: string;
  privProtocol?: 'des' | 'aes' | 'aes128' | 'aes192' | 'aes256';
  privKey?: string;
  securityLevel?: SecurityLevel;
}

export interface SnmpSessionRecord {
  options: SnmpSessionOptions;
  lastUsed: number;
  /** Values the device sent outside what was asked for, over all the requests of this session. */
  dropped: number;
}

export interface SnmpResponseItem {
  oid: string;
  type: string;
  value: string;
}

export interface CommandExecutionResult {
  output: string;
  truncated: boolean;
}

/**
 * Values read from a device. `truncated` means the device had more than the server keeps, and `dropped`
 * counts the values it sent that nobody had asked for.
 */
export interface SnmpItems {
  items: SnmpResponseItem[];
  truncated: boolean;
  dropped: number;
}

export interface InterfaceDetails {
  index?: string;
  description?: string;
  type?: string;
  speed?: string;
  physAddress?: string;
  adminStatus?: string;
  operStatus?: string;
  name?: string;
  mac?: string;
}
