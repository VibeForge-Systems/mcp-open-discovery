import { createHash } from 'node:crypto';

import type { OAuthConfig } from '../config';
import { createLogger } from '../utils';
import { booleanEnv } from './boolean-env';

const logger = createLogger('OAUTH');

/**
 * ASKING THE AUTHORIZATION SERVER ABOUT A TOKEN, AND REMEMBERING THE ANSWER FOR A WHILE.
 *
 * Anyone who can reach the port can present a token nobody issued, so what one such request may cost
 * this server and the authorization server is bounded here: one call per token however many requests
 * carry it, a deadline and a size limit on each call, a limit on how many run at once, and a memory
 * of fixed size for the answers. When the question cannot be answered the request is refused.
 */

export type OAuthIntrospectionResult = {
  active: boolean;
  sub?: string;
  scope?: string;
  exp?: number;
  aud?: string;
  iss?: string;
  client_id?: string;
};

/**
 * `inactive` is the authorization server's answer: the token is expired, revoked or unknown.
 * `unavailable` means there was no answer, which says nothing about the token.
 */
export type TokenVerdict =
  { kind: 'active'; token: OAuthIntrospectionResult } | { kind: 'inactive' } | { kind: 'unavailable' };

export const DEFAULT_INTROSPECTION_TIMEOUT_MS = 5000;
/** How long "not active" is remembered. Short: a token can be presented before its issuer has stored it. */
export const INACTIVE_TTL_SECONDS = 30;
/** Entries per cache. Accepted and refused tokens are kept apart, so refused ones cannot displace the others. */
export const TOKEN_CACHE_MAX_ENTRIES = 10_000;
export const MAX_CONCURRENT_INTROSPECTIONS = 32;
const MAX_RESPONSE_BYTES = 64 * 1024;

/**
 * Remembers a value per key until it expires, for at most `maxEntries` keys. The key used longest
 * ago gives way. EXPORTED FOR TEST.
 */
export class ExpiringCache<T> {
  /** Insertion order is order of use: `get` moves an entry to the end. */
  private readonly entries = new Map<string, { value: T; expiresAt: number }>();

  constructor(
    private readonly maxEntries: number,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  set(key: string, value: T, ttlSeconds: number): void {
    this.entries.delete(key);
    if (!(ttlSeconds > 0)) {
      return;
    }
    while (this.entries.size >= this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value!);
    }
    this.entries.set(key, { value, expiresAt: this.now() + ttlSeconds * 1000 });
  }

  get(key: string): T | null {
    const entry = this.entries.get(key);
    if (!entry) {
      return null;
    }
    this.entries.delete(key);
    if (this.now() >= entry.expiresAt) {
      return null;
    }
    this.entries.set(key, entry);
    return entry.value;
  }

  removeExpired(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(key);
      }
    }
  }
}

const activeTokens = new ExpiringCache<OAuthIntrospectionResult>(TOKEN_CACHE_MAX_ENTRIES);
const inactiveTokens = new ExpiringCache<true>(TOKEN_CACHE_MAX_ENTRIES);
/** Calls in progress, by the same key, so requests that carry one token share one call. */
const inProgress = new Map<string, Promise<TokenVerdict>>();

const cleanupTimer = setInterval(
  () => {
    activeTokens.removeExpired();
    inactiveTokens.removeExpired();
  },
  5 * 60 * 1000,
);
cleanupTimer.unref();

/** What the caches hold. EXPORTED FOR TEST. */
export function tokenCacheKeys(): { active: string[]; inactive: string[] } {
  return { active: activeTokens.keys(), inactive: inactiveTokens.keys() };
}

/**
 * The cache key: a hash, so the process does not keep a table of live bearer tokens.
 *
 * WHO ANSWERED IS PART OF IT, not the token alone. Repoint the server at a different authorization
 * server and answers from the previous one no longer match anything, by construction rather than by
 * remembering to flush. NUL occurs in none of the three.
 */
function cacheKey(config: OAuthConfig, token: string): string {
  return createHash('sha256')
    .update([config.authorizationServer ?? '', config.introspectionEndpoint ?? '', token].join('\0'))
    .digest('base64url');
}

/**
 * How long an accepted token is served without asking again: OAUTH_TOKEN_CACHE_TTL, or until the
 * token expires when that is sooner. This is how long a revocation can go unnoticed.
 */
function activeTtlSeconds(config: OAuthConfig, exp: number | undefined): number {
  return exp === undefined ? config.tokenCacheTtl : Math.min(config.tokenCacheTtl, exp - Date.now() / 1000);
}

async function readBoundedText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop by throwing cancels the stream, and with it the connection.
  for await (const chunk of (response.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      throw new Error(`Introspection response is larger than ${MAX_RESPONSE_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Checks what the rest of the server relies on. Throws when the response is not an introspection answer. */
function parseIntrospectionResponse(text: string): OAuthIntrospectionResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // JSON.parse quotes what it was given, and this ends up in a log.
    throw new Error('Introspection response is not JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Introspection response is not a JSON object');
  }
  const result = { ...parsed } as OAuthIntrospectionResult & { exp?: unknown };
  if (result.exp === undefined || result.exp === null) {
    delete result.exp;
    return result;
  }
  // Some authorization servers send the time as a string.
  const exp = Number(result.exp);
  if (!Number.isFinite(exp)) {
    throw new Error('Introspection response has an exp that is not a number');
  }
  return { ...result, exp };
}

async function askAuthorizationServer(
  config: OAuthConfig,
  endpoint: string,
  token: string,
): Promise<OAuthIntrospectionResult> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };
  if (config.clientId && config.clientSecret) {
    headers.Authorization = `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`;
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: new URLSearchParams({ token }),
    // The request carries the caller's token and this server's client secret. They go to the
    // configured endpoint and nowhere it may point.
    redirect: 'error',
    // Covers reading the body too.
    signal: AbortSignal.timeout(config.introspectionTimeoutMs ?? DEFAULT_INTROSPECTION_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Introspection endpoint returned ${response.status}`);
  }
  return parseIntrospectionResponse(await readBoundedText(response));
}

/** The reason a call failed. fetch reports every network error as "fetch failed" and puts the reason in `cause`. */
function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const cause = error.cause instanceof Error ? error.cause.message : '';
  return cause ? `${error.message}: ${cause}` : error.message;
}

async function introspectOverNetwork(config: OAuthConfig, endpoint: string, token: string, key: string) {
  let verdict: TokenVerdict;
  try {
    const result = await askAuthorizationServer(config, endpoint, token);
    if (result.active === true) {
      activeTokens.set(key, result, activeTtlSeconds(config, result.exp));
      verdict = { kind: 'active', token: result };
    } else {
      inactiveTokens.set(key, true, INACTIVE_TTL_SECONDS);
      verdict = { kind: 'inactive' };
    }
  } catch (error) {
    logger.error('Token introspection failed', { error: describeFailure(error) });
    // Not remembered: the next request asks again, so service resumes with the authorization server.
    verdict = { kind: 'unavailable' };
  }
  return verdict;
}

/**
 * Development-only token shortcut. This accepts any `mcp_`-prefixed bearer, with every scope in
 * OAUTH_SUPPORTED_SCOPES, so it is DISABLED unless OAUTH_ALLOW_DEV_TOKENS=true, and only without an introspection endpoint. It
 * must never be keyed off NODE_ENV, since a deployment that merely forgets to set that would
 * otherwise expose an unauthenticated admin path. With neither, every token is refused. An
 * unrecognised value throws into the catch and is refused the same way. Boot has already refused
 * one, so reaching that means the environment changed after start.
 */
function devTokenVerdict(config: OAuthConfig, token: string): TokenVerdict {
  try {
    if (!booleanEnv('OAUTH_ALLOW_DEV_TOKENS') || !token.startsWith('mcp_')) {
      return { kind: 'inactive' };
    }
  } catch (error) {
    logger.error('Token introspection failed', { error: describeFailure(error) });
    return { kind: 'inactive' };
  }
  logger.warn(
    'OAUTH_ALLOW_DEV_TOKENS is enabled: accepting an unverified mcp_ development token with every scope in ' +
      'OAUTH_SUPPORTED_SCOPES. ' +
      'This MUST NOT be set in any exposed or production environment.',
  );
  return {
    kind: 'active',
    token: {
      active: true,
      sub: 'demo-user',
      scope: config.supportedScopes.join(' '),
      exp: Math.floor(Date.now() / 1000) + 3600,
      aud: config.resourceServerUri,
      iss: config.authorizationServer ?? 'demo-auth-server',
      client_id: 'demo-client',
    },
  };
}

export async function introspectToken(config: OAuthConfig, token: string): Promise<TokenVerdict> {
  if (!config.introspectionEndpoint) {
    return devTokenVerdict(config, token);
  }

  const key = cacheKey(config, token);
  const cached = activeTokens.get(key);
  if (cached) {
    return { kind: 'active', token: cached };
  }
  if (inactiveTokens.get(key)) {
    return { kind: 'inactive' };
  }

  const running = inProgress.get(key);
  if (running) {
    return running;
  }
  if (inProgress.size >= MAX_CONCURRENT_INTROSPECTIONS) {
    return { kind: 'unavailable' };
  }
  const call = introspectOverNetwork(config, config.introspectionEndpoint, token, key).finally(() =>
    inProgress.delete(key),
  );
  inProgress.set(key, call);
  return call;
}
