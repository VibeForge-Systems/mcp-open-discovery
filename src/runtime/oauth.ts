import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { Request, RequestHandler, Response } from 'express';

import type { OAuthConfig } from '../config';
import { createLogger } from '../utils';
import { booleanEnv } from './boolean-env';

const logger = createLogger('OAUTH');

type OAuthIntrospectionResult = {
  active: boolean;
  sub?: string;
  scope?: string;
  exp?: number;
  aud?: string;
  iss?: string;
  client_id?: string;
};

/**
 * Cached introspection verdicts, keyed by ISSUER AND TOKEN — not by token alone.
 *
 * A bare token key survives a change of authorization server. Repoint
 * OAUTH_INTROSPECTION_ENDPOINT or OAUTH_AUTHORIZATION_SERVER at a different issuer while the
 * process is live and verdicts minted under the PREVIOUS one stay valid until the token's own exp
 * or tokenCacheTtl elapses — the server keeps honouring decisions made by an authority it no
 * longer trusts. Including the issuer in the key makes that repoint invalidate the cache by
 * construction rather than by remembering to flush it.
 */
class TokenCache {
  private readonly cache = new Map<string, { data: OAuthIntrospectionResult; expiry: number }>();

  private key(issuer: string | null, token: string): string {
    // A separator that cannot occur in a bearer token (isValidTokenFormat restricts it to
    // [A-Za-z0-9-_=.]), so no issuer/token pair can collide with another.
    return `${issuer ?? '<none>'}|${token}`;
  }

  set(issuer: string | null, token: string, data: OAuthIntrospectionResult, ttlSeconds: number): void {
    this.cache.set(this.key(issuer, token), {
      data,
      expiry: Date.now() + ttlSeconds * 1000,
    });
  }

  get(issuer: string | null, token: string): OAuthIntrospectionResult | null {
    const entry = this.cache.get(this.key(issuer, token));
    if (!entry) {
      return null;
    }

    if (Date.now() > entry.expiry) {
      this.cache.delete(this.key(issuer, token));
      return null;
    }

    return entry.data;
  }

  delete(issuer: string | null, token: string): void {
    this.cache.delete(this.key(issuer, token));
  }

  cleanup(): void {
    const now = Date.now();
    // Iterates the COMPOSITE keys, so this stays correct without knowing the issuer.
    for (const [cacheKey, entry] of this.cache.entries()) {
      if (entry.expiry <= now) {
        this.cache.delete(cacheKey);
      }
    }
  }
}

const tokenCache = new TokenCache();
const cleanupTimer = setInterval(() => tokenCache.cleanup(), 5 * 60 * 1000);
cleanupTimer.unref();

function extractBearerToken(authHeader?: string): string | null {
  if (!authHeader) {
    return null;
  }

  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1] ?? null;
}

function isValidTokenFormat(token: string | null): token is string {
  if (!token || token.length < 20) {
    return false;
  }

  // Cheap sanity gate only — the authoritative check is introspection below.
  // '.' is permitted because JWT access tokens are dot-separated base64url
  // segments; without it every token from a JWT-issuing authorization server
  // (Keycloak, Auth0, Entra) is rejected here and never reaches introspection.
  return /^[A-Za-z0-9\-_=.]+$/.test(token);
}

function hasRequiredScope(tokenData: OAuthIntrospectionResult, requiredScope?: string): boolean {
  if (!requiredScope) {
    return true;
  }
  if (!tokenData.scope) {
    return false;
  }
  return tokenData.scope.split(' ').includes(requiredScope);
}

/**
 * Is this token addressed to THIS server?
 *
 * MCP has required audience validation since 2025-06-18: a server MUST verify a token was issued
 * for it. Without it, any token the same authorization server minted for a DIFFERENT resource is
 * accepted here — the confused-deputy shape RFC 8707 resource indicators exist to prevent.
 *
 * WHY THIS CANNOT DEFAULT TO resourceServerUri, which is the trap. Keycloak does not put the
 * resource URI in `aud` unless an audience mapper is configured; by default `aud` is `account`.
 * Turning this on by inference would therefore reject EVERY real token and take the server off the
 * air, which is a worse outcome than the gap it closes. So the operator names it, a server with
 * OAuth on does not start until they do (assertOAuthTokenChecks), and the installer provisions the
 * matching Keycloak mapper — configuration and enforcement land together or not at all.
 *
 * `aud` is a string OR an array per RFC 7662, and both shapes are real.
 */
/**
 * Say out loud which token checks are actually in force.
 *
 * An unset OAUTH_AUDIENCE is a real gap, and a gap nobody can see is one nobody closes — this
 * codebase's recurring failure has been components reporting a posture nobody verified. Stating it
 * once at startup costs nothing and makes the difference between a deliberate choice and an
 * accident visible in the journal.
 */
export function logTokenValidationPosture(config: OAuthConfig): void {
  if (!config.enabled) {
    return;
  }
  logger.info('OAuth token validation posture', {
    issuer: describeIssuerPosture(config),
    audience: config.audience ? `enforced (${config.audience})` : 'NOT CHECKED — set OAUTH_AUDIENCE to enable',
    https: describeHttpsPosture(config),
    clients: config.allowedClientIds ? `only ${config.allowedClientIds.join(', ')}` : 'any',
    scope: 'enforced per endpoint',
  });
  if (config.validateIssuer && !config.authorizationServer) {
    logger.warn(
      'OAUTH_AUTHORIZATION_SERVER is unset, so the token issuer is NOT validated. A token from any ' +
        'issuer the introspection endpoint vouches for will be accepted here.',
    );
  }
  if (config.requireHttps === false) {
    logger.warn(
      'OAUTH_REQUIRE_HTTPS is off, so bearer tokens are accepted over plain HTTP. Anyone on the network ' +
        'path can read one and use it until it expires.',
    );
  }
  if (!config.audience) {
    logger.warn(
      'OAUTH_AUDIENCE is unset, so token audience is NOT validated. Any token this authorization ' +
        'server issued for another resource will be accepted here. Requires a matching Keycloak ' +
        'audience mapper, which scripts/install_ubuntu.sh provisions.',
    );
  }
}

/**
 * What the issuer check does, as validateIssuer below decides it. With no authorization server
 * configured there is nothing to compare `iss` with, so the check passes every token: that is "not
 * checked", whatever OAUTH_VALIDATE_ISSUER says. It used to print as `enforced (null)`.
 */
function describeIssuerPosture(config: OAuthConfig): string {
  if (!config.validateIssuer) {
    return 'DISABLED by OAUTH_VALIDATE_ISSUER';
  }
  if (!config.authorizationServer) {
    return 'NOT CHECKED — set OAUTH_AUTHORIZATION_SERVER to enable';
  }
  return config.allowMissingIssuer
    ? `enforced (${config.authorizationServer}), a token without iss accepted by OAUTH_ALLOW_MISSING_ISSUER`
    : `enforced (${config.authorizationServer})`;
}

function describeHttpsPosture(config: OAuthConfig): string {
  if (config.requireHttps === false) {
    return 'NOT REQUIRED by OAUTH_REQUIRE_HTTPS';
  }
  return config.requireHttps ? 'required' : 'required unless HTTP_HOST binds loopback';
}

/**
 * THE BOOT GATE FOR THE TOKEN CHECKS. With OAuth on, a server that cannot tell whether a token was
 * issued for it, or by whom, does not start unless the operator says that is intended. Both
 * problems are named at once.
 */
export function assertOAuthTokenChecks(config: OAuthConfig, optOuts: { allowAnyAudience: boolean }): void {
  if (!config.enabled) {
    return;
  }
  const problems: string[] = [];
  if (!config.audience && !optOuts.allowAnyAudience) {
    problems.push(
      '  OAUTH_AUDIENCE is unset, so a token issued for another resource would be accepted. Set it to the ' +
        'audience your authorization server puts in tokens for this server, or set OAUTH_ALLOW_ANY_AUDIENCE=true ' +
        'to accept any.',
    );
  }
  if (!config.authorizationServer && config.validateIssuer) {
    problems.push(
      '  OAUTH_AUTHORIZATION_SERVER is unset, so the token issuer cannot be checked. Set it to the issuer URL, ' +
        'or set OAUTH_VALIDATE_ISSUER=false to accept any issuer.',
    );
  }
  if (problems.length > 0) {
    throw new Error(
      `Refusing to start: OAUTH_ENABLED is on and a token check is not configured.\n${problems.join('\n')}`,
    );
  }
}

/**
 * Whether this request has to have arrived over HTTPS.
 *
 * OAUTH_REQUIRE_HTTPS decides when it is set. Unset, HTTPS is required on every bind but loopback,
 * where a bearer never leaves the host. A proxy on this host that reports a plain-HTTP client in
 * X-Forwarded-Proto is the exception: that token did cross a network in the clear.
 */
function httpsIsRequired(config: OAuthConfig, request: Request, bindIsLoopback: boolean): boolean {
  // `?? null` for callers that build the config by hand without the field: unset, not off.
  const configured = config.requireHttps ?? null;
  if (configured !== null) {
    return configured;
  }
  if (!bindIsLoopback) {
    return true;
  }
  const header = request.headers['x-forwarded-proto'];
  const forwarded = (Array.isArray(header) ? header[0] : header)?.split(',')[0]?.trim().toLowerCase();
  return forwarded !== undefined && forwarded !== 'https';
}

export function validateAudience(tokenData: { aud?: string | string[] }, expected: string | null): boolean {
  if (!expected) {
    return true;
  }
  const actual = tokenData.aud;
  if (typeof actual === 'string') {
    return actual === expected;
  }
  if (Array.isArray(actual)) {
    return actual.includes(expected);
  }
  // Configured to check, but the token carries no audience at all. Fail CLOSED: an operator who
  // asked for this check gets it, rather than silently getting nothing.
  return false;
}

/**
 * Was this token minted by the authorization server we actually trust?
 *
 * Unlike audience, this needs no upstream configuration — the issuer is whatever the AS already
 * puts in `iss`, and it equals OAUTH_AUTHORIZATION_SERVER by definition. Verified against the live
 * deployment before enabling: the configured value and Keycloak's published issuer matched exactly.
 *
 * ABSENT is refused like WRONG: nothing shows who minted the token. RFC 7662 makes `iss` OPTIONAL
 * in an introspection response, so a conformant authorization server may omit it; `allowMissing`,
 * which is OAUTH_ALLOW_MISSING_ISSUER, is for that server.
 */
export function validateIssuer(
  tokenData: { iss?: string },
  expected: string | null,
  enabled: boolean,
  allowMissing = false,
): boolean {
  if (!enabled || !expected) {
    return true;
  }
  if (!tokenData.iss) {
    return allowMissing;
  }
  return tokenData.iss === expected;
}

/**
 * OAUTH_ALLOWED_CLIENT_IDS: comma-separated, and null when unset or empty. A value that names nobody,
 * such as a lone comma, stops the boot: read as "unset" it would accept every client, and the
 * operator who wrote it asked for fewer.
 */
export function parseAllowedClientIds(raw: string | undefined): string[] | null {
  if (!raw?.trim()) {
    return null;
  }
  const ids = raw
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (ids.length === 0) {
    throw new Error('OAUTH_ALLOWED_CLIENT_IDS names no client. List client ids, or leave it empty to accept any.');
  }
  return ids;
}

/**
 * Was this token issued to a client the operator listed? RFC 7662 makes `client_id` optional, and a
 * token without one is refused once a list is set, because nothing shows who holds it.
 */
export function validateClient(tokenData: { client_id?: string }, allowed: string[] | null): boolean {
  return !allowed || (typeof tokenData.client_id === 'string' && allowed.includes(tokenData.client_id));
}

function generateWWWAuthenticateHeader(config: OAuthConfig, error?: string, errorDescription?: string): string {
  let challenge = `Bearer realm="${config.realm}"`;
  if (error) {
    challenge += `, error="${error}"`;
  }
  if (errorDescription) {
    challenge += `, error_description="${errorDescription}"`;
  }
  if (error === 'insufficient_scope') {
    challenge += `, scope="${config.supportedScopes.join(' ')}"`;
  }
  return challenge;
}

async function introspectToken(config: OAuthConfig, token: string): Promise<OAuthIntrospectionResult | null> {
  const cached = tokenCache.get(config.authorizationServer, token);
  if (cached) {
    return cached;
  }

  try {
    if (config.introspectionEndpoint) {
      const body = new URLSearchParams({ token });
      const headers: Record<string, string> = {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      };

      if (config.clientId && config.clientSecret) {
        headers.Authorization = `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`;
      }

      const response = await fetch(config.introspectionEndpoint, {
        method: 'POST',
        headers,
        body,
      });

      if (!response.ok) {
        throw new Error(`Introspection endpoint returned ${response.status}: ${response.statusText}`);
      }

      const result = (await response.json()) as OAuthIntrospectionResult;
      if (result.active) {
        const ttlSeconds = result.exp ? Math.max(1, Math.floor(result.exp - Date.now() / 1000)) : config.tokenCacheTtl;
        tokenCache.set(config.authorizationServer, token, result, ttlSeconds);
        return result;
      }

      return null;
    }

    // Development-only token shortcut. This accepts any `mcp_`-prefixed bearer as a
    // full-scope token, so it is DISABLED unless explicitly opted into via
    // OAUTH_ALLOW_DEV_TOKENS=true. It must never be keyed off NODE_ENV alone, since a
    // deployment that merely forgets to set NODE_ENV=production would otherwise expose
    // an unauthenticated admin path. With no introspection endpoint and the flag off,
    // introspection fails closed (returns null -> 401). An unrecognised value throws into the
    // catch below and fails closed the same way. Boot has already refused one, so reaching that
    // means the environment changed after start.
    if (booleanEnv('OAUTH_ALLOW_DEV_TOKENS') && token.startsWith('mcp_')) {
      logger.warn(
        'OAUTH_ALLOW_DEV_TOKENS is enabled: accepting an unverified mcp_ development token as full-scope. ' +
          'This MUST NOT be set in any exposed or production environment.',
      );
      const demoToken: OAuthIntrospectionResult = {
        active: true,
        sub: 'demo-user',
        scope: config.supportedScopes.join(' '),
        exp: Math.floor(Date.now() / 1000) + 3600,
        aud: config.resourceServerUri,
        iss: config.authorizationServer ?? 'demo-auth-server',
        client_id: 'demo-client',
      };
      tokenCache.set(config.authorizationServer, token, demoToken, config.tokenCacheTtl);
      return demoToken;
    }
  } catch (error) {
    logger.error('Token introspection failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return null;
}

export function getProtectedResourceMetadata(config: OAuthConfig): Record<string, unknown> {
  return {
    resource: config.resourceServerUri,
    authorization_servers: config.authorizationServer ? [config.authorizationServer] : [],
    scopes_supported: config.supportedScopes,
    bearer_methods_supported: ['header'],
    resource_documentation: `${config.resourceServerUri}/docs`,
    ...(config.authorizationServer ? { authorization_server: config.authorizationServer } : {}),
  };
}

export function createProtectedResourceMetadataHandler(config: OAuthConfig): RequestHandler {
  return (_request: Request, response: Response) => {
    response.set('Content-Type', 'application/json');
    response.set('Cache-Control', 'public, max-age=3600');
    response.json(getProtectedResourceMetadata(config));
  };
}

/** What a tool handler sees as extra.authInfo.token. Never the bearer: see attachCallerIdentity. */
export const REDACTED_TOKEN = '[redacted]';

/**
 * Hand the validated caller's identity to the MCP layer, WITHOUT the token.
 *
 * WHY IT IS ATTACHED AT ALL. The SDK's HTTP transport forwards `request.auth` to every handler as
 * extra.authInfo, and nothing ever set it, so no handler could say who called it: every audit
 * actor in this server is a constant ('agent', 'operator'), and a revocation records no actor.
 *
 * WHY THE TOKEN IS REDACTED, which the SDK's own type does not do. extra reaches plugin code
 * unfiltered: a host-tier plugin — every installed marketplace bundle — receives the SDK's
 * (args, extra) directly. AuthInfo.token is meant to carry the raw bearer, so filling it in would
 * hand the caller's live access token to third-party code that could replay it against this server.
 * Identity is what handlers need, and it lives in clientId, scopes, expiresAt and extra.sub/iss.
 */
function attachCallerIdentity(request: Request, tokenData: OAuthIntrospectionResult): void {
  const identity: Record<string, unknown> = {};
  if (tokenData.sub) identity.sub = tokenData.sub;
  if (tokenData.iss) identity.iss = tokenData.iss;
  const auth: AuthInfo = {
    token: REDACTED_TOKEN,
    clientId: tokenData.client_id ?? '',
    scopes: tokenData.scope ? tokenData.scope.split(' ').filter(Boolean) : [],
    extra: identity,
  };
  if (tokenData.exp !== undefined) auth.expiresAt = tokenData.exp;
  (request as Request & { auth?: AuthInfo }).auth = auth;
}

export function createOauthMiddlewareFactory(
  config: OAuthConfig,
): (options: {
  requiredScope: string;
  skipPaths: string[];
  optional?: boolean;
  bindIsLoopback?: () => boolean;
}) => RequestHandler {
  return ({ requiredScope = 'mcp:read', skipPaths = [], optional = false, bindIsLoopback = () => false }) => {
    // NOTE: this middleware is typically mounted at a sub-path (e.g. app.use('/mcp', ...)).
    // Express strips the mount prefix, so `request.path` would be '/' for a request to the
    // mount root. Matching skip paths against `request.path` therefore let EVERY /mcp request
    // match the '/' skip entry and bypass auth entirely. We match against the absolute path
    // (request.originalUrl minus query) instead, and deliberately do NOT skip '/'. The other
    // entries (/health, /.well-known/*, /oauth-metadata) are routed outside the mount and never
    // reach this middleware; they remain here only as defense-in-depth for a root-mounted use.
    const effectiveSkipPaths = new Set([
      '/health',
      '/.well-known/oauth-protected-resource',
      '/oauth-metadata',
      '/.well-known/oauth-authorization-server',
      ...skipPaths,
    ]);

    return async (request, response, next) => {
      const absolutePath = request.originalUrl.split('?')[0] ?? request.originalUrl;
      if (effectiveSkipPaths.has(absolutePath)) {
        next();
        return;
      }

      if (!config.enabled) {
        next();
        return;
      }

      // Ahead of the token: one that arrived in the clear is refused without being introspected.
      if (request.protocol !== 'https' && httpsIsRequired(config, request, bindIsLoopback())) {
        response.status(400).json({
          error: 'invalid_request',
          error_description: 'HTTPS required for OAuth protected resources',
        });
        return;
      }

      const authorizationHeader = Array.isArray(request.headers.authorization)
        ? request.headers.authorization[0]
        : request.headers.authorization;
      const token = extractBearerToken(authorizationHeader);

      if (!token) {
        if (optional) {
          next();
          return;
        }
        response.set('WWW-Authenticate', generateWWWAuthenticateHeader(config));
        response.status(401).json({
          error: 'invalid_request',
          error_description: 'Bearer token required',
        });
        return;
      }

      if (!isValidTokenFormat(token)) {
        response.set(
          'WWW-Authenticate',
          generateWWWAuthenticateHeader(config, 'invalid_token', 'Token format invalid'),
        );
        response.status(401).json({
          error: 'invalid_token',
          error_description: 'Token format invalid',
        });
        return;
      }

      const tokenData = await introspectToken(config, token);
      if (!tokenData || !tokenData.active) {
        response.set(
          'WWW-Authenticate',
          generateWWWAuthenticateHeader(config, 'invalid_token', 'Token is invalid or expired'),
        );
        response.status(401).json({
          error: 'invalid_token',
          error_description: 'Token is invalid or expired',
        });
        return;
      }

      if (tokenData.exp && tokenData.exp < Math.floor(Date.now() / 1000)) {
        tokenCache.delete(config.authorizationServer, token);
        response.set('WWW-Authenticate', generateWWWAuthenticateHeader(config, 'invalid_token', 'Token has expired'));
        response.status(401).json({
          error: 'invalid_token',
          error_description: 'Token has expired',
        });
        return;
      }

      // Identity of the token BEFORE its permissions: a token from the wrong issuer or addressed
      // to another resource must be refused regardless of what scopes it claims.
      if (
        !validateIssuer(
          tokenData,
          config.authorizationServer,
          config.validateIssuer,
          config.allowMissingIssuer ?? false,
        )
      ) {
        // Logged with both values because a bare 401 here is undiagnosable — the operator cannot
        // see the token and would be left guessing which of five checks refused it.
        logger.warn('Rejecting a token minted by an unexpected issuer', {
          expected: config.authorizationServer,
          received: tokenData.iss ?? '<none>',
          ...(tokenData.iss ? {} : { hint: 'OAUTH_ALLOW_MISSING_ISSUER accepts a token that names no issuer.' }),
        });
        response.set(
          'WWW-Authenticate',
          generateWWWAuthenticateHeader(config, 'invalid_token', 'Token issuer not accepted'),
        );
        response.status(401).json({ error: 'invalid_token', error_description: 'Token issuer not accepted' });
        return;
      }

      if (!validateAudience(tokenData, config.audience)) {
        logger.warn('Rejecting a token addressed to a different audience', {
          expected: config.audience,
          received: tokenData.aud ?? '<none>',
          hint: 'If every token is being rejected here, Keycloak is not emitting this audience — check the audience mapper.',
        });
        response.set(
          'WWW-Authenticate',
          generateWWWAuthenticateHeader(config, 'invalid_token', 'Token audience not accepted'),
        );
        response.status(401).json({ error: 'invalid_token', error_description: 'Token audience not accepted' });
        return;
      }

      if (!validateClient(tokenData, config.allowedClientIds)) {
        logger.warn('Rejecting a token issued to a client that is not in OAUTH_ALLOWED_CLIENT_IDS', {
          received: tokenData.client_id ?? '<none>',
        });
        response.set(
          'WWW-Authenticate',
          generateWWWAuthenticateHeader(config, 'invalid_token', 'Token client not accepted'),
        );
        response.status(401).json({ error: 'invalid_token', error_description: 'Token client not accepted' });
        return;
      }

      if (!hasRequiredScope(tokenData, requiredScope)) {
        response.set(
          'WWW-Authenticate',
          generateWWWAuthenticateHeader(config, 'insufficient_scope', `Scope '${requiredScope}' required`),
        );
        response.status(403).json({
          error: 'insufficient_scope',
          error_description: `Scope '${requiredScope}' required`,
        });
        return;
      }

      attachCallerIdentity(request, tokenData);
      next();
    };
  };
}
