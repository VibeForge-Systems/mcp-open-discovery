// spec-config — what one entry of OPENAPI_BRIDGE_CONFIG may say, and where its credentials may go.
//
// config.ts reads the variable and the host uses it too, so it stays lenient: an entry that is wrong
// here fails that one spec, with a reason, and leaves the others working.

import { z } from 'zod';

import { trimTrailingSlashes } from './bounded-fetch';
import type { SpecConfig, UpstreamAuth } from './types';

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const MAX_ADDRESS = 2048;
const envVar = z.string().min(1);

const AuthSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }),
  z.object({ type: z.literal('bearer'), tokenEnvVar: envVar }),
  z.object({ type: z.literal('apikey'), headerName: z.string().regex(HEADER_NAME), keyEnvVar: envVar }),
  z.object({ type: z.literal('basic'), usernameEnvVar: envVar, passwordEnvVar: envVar }),
]);

const SettingsSchema = z.object({
  baseUrl: z.string().min(1).optional(),
  toolPrefix: z.string().optional(),
  requestTimeout: z.number().int().min(1).max(600_000).optional(),
  upstreamAuth: AuthSchema.optional(),
  specAuth: AuthSchema.optional(),
  allowHttp: z.boolean().optional(),
  sha256: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'must be 64 hexadecimal digits')
    .optional(),
  allowSlashInPathParams: z.boolean().optional(),
  include: z.array(z.string()).optional(),
  exclude: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  nameCap: z.number().int().min(16).max(128).optional(),
});

/** Headers that the bridge or the HTTP client sets, which no parameter of an operation may. */
const RESERVED_HEADERS = new Set([
  'authorization',
  'connection',
  'content-length',
  'content-type',
  'cookie',
  'expect',
  'host',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  // They turn a request into one with another method.
  'x-http-method',
  'x-http-method-override',
  'x-method-override',
]);

export function isReservedHeader(name: string, spec: SpecConfig): boolean {
  // Servers that pass headers on as variables read - and _ alike.
  const canonical = (text: string): string => text.toLowerCase().replaceAll('_', '-');
  const lower = canonical(name);
  const auth = spec.upstreamAuth;
  return (
    RESERVED_HEADERS.has(lower) ||
    lower.startsWith('proxy-') ||
    (auth?.type === 'apikey' && canonical(auth.headerName) === lower)
  );
}

/** Text for one line of output or log: no control characters or line breaks, and not too long. */
export function oneLine(text: string, max = 300): string {
  // eslint-disable-next-line no-control-regex -- removing them is the purpose
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ');
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** An address without its user name, password, query and fragment, any of which can hold a secret. */
export function publicAddress(text: string): string {
  try {
    const url = new URL(text);
    return url.origin === 'null' ? `${url.protocol}…` : url.origin + url.pathname;
  } catch {
    return '(not a valid URL)';
  }
}

/** Where a spec comes from, as shown by the tools and the log. */
export function describeSource(spec: SpecConfig): string {
  return spec.url ? publicAddress(spec.url) : (spec.file ?? '(none)');
}

function parseHttpUrl(text: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`${label} is not a valid absolute URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${label} must use http or https`);
  }
  if (url.username || url.password) {
    throw new Error(`${label} must not hold a user name or password; use specAuth or upstreamAuth`);
  }
  return url;
}

/** The address that every operation's path is appended to, without a trailing slash. */
export function parseBaseUrl(text: string, label: string): string {
  if (text.length > MAX_ADDRESS) {
    throw new Error(`${label} is longer than ${MAX_ADDRESS} characters`);
  }
  if (/[{}]/.test(text)) {
    throw new Error(`${label} has variables in it; set baseUrl to the full address`);
  }
  const url = parseHttpUrl(text, label);
  if (url.search || url.hash) {
    throw new Error(`${label} must not have a query or a fragment`);
  }
  return url.origin + trimTrailingSlashes(url.pathname);
}

function isLoopback(url: URL): boolean {
  return url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
}

function authOf(auth: UpstreamAuth | undefined): Exclude<UpstreamAuth, { type: 'none' }> | undefined {
  return auth && auth.type !== 'none' ? auth : undefined;
}

function readVariable(name: string): string {
  const value = process.env[name];
  if (value === undefined) {
    throw new Error(`the environment variable ${name} is not set`);
  }
  return value;
}

/** The header that carries a spec's credential. Throws, without the value, when there is none to send. */
export function authHeader(configured: UpstreamAuth | undefined): { name: string; value: string } | undefined {
  const auth = authOf(configured);
  if (!auth) {
    return undefined;
  }
  if (auth.type === 'basic') {
    const user = readVariable(auth.usernameEnvVar);
    const password = readVariable(auth.passwordEnvVar);
    if (!user && !password) {
      throw new Error(`the environment variables ${auth.usernameEnvVar} and ${auth.passwordEnvVar} are both empty`);
    }
    return { name: 'Authorization', value: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` };
  }
  const variable = auth.type === 'bearer' ? auth.tokenEnvVar : auth.keyEnvVar;
  const secret = readVariable(variable).trim();
  if (!secret) {
    throw new Error(`the environment variable ${variable} is empty`);
  }
  // Checked here because fetch quotes a value it refuses in its error.
  if (!/^[\t\x20-\x7e\x80-\xff]+$/.test(secret)) {
    throw new Error(`the environment variable ${variable} holds characters that a header cannot carry`);
  }
  return auth.type === 'bearer'
    ? { name: 'Authorization', value: `Bearer ${secret}` }
    : { name: auth.headerName, value: secret };
}

/** Throws the reason why a spec cannot be loaded as configured. */
export function checkSpecConfig(spec: SpecConfig): void {
  const parsed = SettingsSchema.safeParse(spec);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`its configuration is not valid: ${issue?.path.join('.')}: ${issue?.message}`);
  }
  if (!/[a-z0-9]/i.test(spec.toolPrefix ?? spec.apiId)) {
    throw new Error('its tools need a prefix with a letter or a digit in it; set toolPrefix');
  }
  const url = spec.url ? parseHttpUrl(spec.url, 'url') : undefined;
  const upstreamAuth = authOf(spec.upstreamAuth);
  const specAuth = authOf(spec.specAuth);

  if (upstreamAuth && !spec.baseUrl) {
    throw new Error(
      'upstreamAuth needs baseUrl: the credential goes only to an address you configure, not one the document names',
    );
  }
  const base = spec.baseUrl ? new URL(parseBaseUrl(spec.baseUrl, 'baseUrl')) : undefined;
  if (!spec.allowHttp) {
    const plain = (address: URL | undefined): boolean => address?.protocol === 'http:' && !isLoopback(address);
    if (upstreamAuth && plain(base)) {
      throw new Error('baseUrl uses http, which would send the credential unencrypted; use https, or set allowHttp');
    }
    if ((upstreamAuth || specAuth) && plain(url)) {
      throw new Error('url uses http, although the spec has a credential; use https, or set allowHttp');
    }
  }
  authHeader(upstreamAuth);
  authHeader(specAuth);
}
