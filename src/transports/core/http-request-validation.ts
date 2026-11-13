import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import type { Request, RequestHandler, Response } from 'express';
import { isIPv4, isIPv6 } from 'node:net';

import { createLogger } from '../../utils/logger';

/**
 * HOST AND ORIGIN CHECKS ON THE HTTP TRANSPORT: DNS-rebinding protection.
 *
 * A server on loopback is not out of reach of the network. A web page the operator opens can point
 * a hostname it controls at 127.0.0.1 and then make same-origin requests to it, which carry
 * `Host: attacker.example`, and while OAuth is off `/mcp` serves every tool to such a request. The
 * Host check refuses a request that names any host other than the ones this server answers to,
 * and the Origin check refuses a browser request sent from a page this server does not belong to.
 * The MCP Streamable HTTP transport requires servers to validate Origin for exactly this reason.
 *
 * WHEN THEY ARE ON:
 *
 *   HTTP_ALLOWED_HOSTS set     the Host check uses that list, on any bind address. `*` turns it off.
 *   unset, loopback bind       the Host check allows localhost, 127.0.0.1, [::1] and the bind address.
 *   unset, any other bind      no Host check: a container or a host behind a proxy is reached under
 *                              names this process cannot know, so it keeps working as before.
 *
 *   HTTP_ALLOWED_ORIGINS set   an Origin header must be one of those origins. `*` turns it off.
 *   unset                      while the Host check is on, an Origin header must name one of the
 *                              allowed hosts (any scheme and port); otherwise no Origin check.
 *
 * A request without an Origin header is never refused by the Origin check: browsers send one on
 * every cross-origin request, and command-line and server-side MCP clients send none.
 *
 * The Host check is the SDK's own middleware (`hostHeaderValidation`), which compares the Host
 * header's hostname and ignores its port. The SDK has no Origin middleware, so that one is here,
 * answering with the same 403 JSON-RPC shape.
 */

const logger = createLogger('HTTP');

/** The names a loopback-bound server answers to, in the form URL.hostname gives them. */
export const LOOPBACK_HOSTNAMES: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

/** The value that turns a check off. */
const ANY = '*';

/** True when `host` is a loopback bind address: localhost, 127.0.0.0/8, or ::1. */
export function isLoopbackAddress(host: string): boolean {
  const value = host.trim().toLowerCase();
  if (value === 'localhost') {
    return true;
  }
  if (isIPv4(value)) {
    return value.startsWith('127.');
  }
  return hostnameForm(value) === '[::1]';
}

/** A hostname in the form URL.hostname gives it, so it compares equal to a parsed Host header. */
function hostnameForm(host: string): string {
  const value = host.trim().toLowerCase();
  const unbracketed = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
  return isIPv6(unbracketed) ? new URL(`http://[${unbracketed}]`).hostname : value;
}

function tryUrl(text: string): URL | null {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

function splitList(raw: string | undefined): string[] | null {
  if (raw === undefined || raw.trim() === '') {
    return null;
  }
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function refuseEntry(variable: string, entry: string, expected: string): never {
  throw new Error(
    `${variable}: '${entry}' is not ${expected}. Use a comma-separated list, or * to turn the check off.`,
  );
}

/**
 * HTTP_ALLOWED_HOSTS: comma-separated hostnames, without scheme or port. Returns null when unset or
 * empty, so the default applies, and `['*']` when the check is turned off.
 *
 * An entry that is not a bare hostname stops the boot rather than being dropped. A dropped entry
 * would refuse the very clients the operator listed it for, with nothing to say why.
 */
export function parseAllowedHosts(raw: string | undefined, variable = 'HTTP_ALLOWED_HOSTS'): string[] | null {
  const entries = splitList(raw);
  if (entries === null) {
    return null;
  }
  if (entries.includes(ANY)) {
    return [ANY];
  }
  return entries.map((entry) => {
    const candidate = hostnameForm(entry);
    const parsed = tryUrl(`http://${candidate}`);
    // A wildcard such as *.example.com would be kept as a literal name that no Host header matches.
    if (!parsed || parsed.hostname !== candidate || candidate.includes(ANY)) {
      refuseEntry(variable, entry, 'a hostname without a scheme or port, such as mcp.example.com');
    }
    return candidate;
  });
}

/**
 * HTTP_ALLOWED_ORIGINS: comma-separated origins, `scheme://host[:port]`, with http or https. Returns
 * null when unset or empty, so the default applies, and `['*']` when the check is turned off.
 */
export function parseAllowedOrigins(raw: string | undefined, variable = 'HTTP_ALLOWED_ORIGINS'): string[] | null {
  const entries = splitList(raw);
  if (entries === null) {
    return null;
  }
  if (entries.includes(ANY)) {
    return [ANY];
  }
  return entries.map((entry) => {
    const parsed = tryUrl(entry);
    if (
      !parsed ||
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      refuseEntry(variable, entry, 'an http or https origin, such as https://app.example.com');
    }
    return parsed.origin;
  });
}

/** What the HTTP transport checks, resolved from the bind address and the two lists. */
export interface HttpRequestValidationPolicy {
  /** Hostnames the Host header may name, or null when the Host header is not checked. */
  allowedHosts: string[] | null;
  /**
   * What an Origin header may be, or null when it is not checked: a list of exact origins, or a list
   * of hostnames an origin of any scheme and port may name.
   */
  allowedOrigins: { origins: string[] } | { hostnames: string[] } | null;
}

export function resolveHttpRequestValidation(options: {
  host: string;
  allowedHosts?: string[] | null | undefined;
  allowedOrigins?: string[] | null | undefined;
}): HttpRequestValidationPolicy {
  const configuredHosts = options.allowedHosts ?? null;
  const configuredOrigins = options.allowedOrigins ?? null;

  let allowedHosts: string[] | null;
  if (configuredHosts !== null) {
    allowedHosts = configuredHosts.includes(ANY) ? null : configuredHosts;
  } else if (isLoopbackAddress(options.host)) {
    allowedHosts = [...new Set([...LOOPBACK_HOSTNAMES, hostnameForm(options.host)])];
  } else {
    allowedHosts = null;
  }

  let allowedOrigins: HttpRequestValidationPolicy['allowedOrigins'];
  if (configuredOrigins !== null) {
    allowedOrigins = configuredOrigins.includes(ANY) ? null : { origins: configuredOrigins };
  } else {
    allowedOrigins = allowedHosts === null ? null : { hostnames: allowedHosts };
  }

  return { allowedHosts, allowedOrigins };
}

function originIsAllowed(origin: string, policy: NonNullable<HttpRequestValidationPolicy['allowedOrigins']>): boolean {
  // An unparseable origin includes `Origin: null`, which a sandboxed frame or a file:// page sends.
  const parsed = tryUrl(origin);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return false;
  }
  if ('origins' in policy) {
    return policy.origins.includes(parsed.origin);
  }
  return policy.hostnames.includes(parsed.hostname);
}

function refuse(response: Response, message: string): void {
  response.status(403).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });
}

/**
 * The middleware for a policy, to be mounted ahead of every route and ahead of the body parser and
 * the CORS headers, so a refused request is answered before its body is read and the refusal
 * carries no Access-Control-Allow-Origin a page could use to read it.
 */
export function createHttpRequestValidation(policy: HttpRequestValidationPolicy): RequestHandler[] {
  const handlers: RequestHandler[] = [];

  if (policy.allowedHosts !== null) {
    const sdkHostCheck = hostHeaderValidation(policy.allowedHosts);
    handlers.push((request: Request, response: Response, next) => {
      // The SDK middleware is synchronous: it either calls next or has already answered 403.
      let passed = false;
      sdkHostCheck(request, response, () => {
        passed = true;
      });
      if (passed) {
        next();
        return;
      }
      logger.warn('Refused an HTTP request whose Host header is not allowed; set HTTP_ALLOWED_HOSTS to accept it', {
        host: request.headers.host ?? null,
        allowed: policy.allowedHosts,
      });
    });
  }

  const originPolicy = policy.allowedOrigins;
  if (originPolicy !== null) {
    handlers.push((request: Request, response: Response, next) => {
      const origin = request.headers.origin;
      if (origin === undefined || originIsAllowed(origin, originPolicy)) {
        next();
        return;
      }
      logger.warn('Refused an HTTP request whose Origin header is not allowed; set HTTP_ALLOWED_ORIGINS to accept it', {
        origin,
      });
      refuse(response, `Invalid Origin: ${origin}`);
    });
  }

  return handlers;
}

/** The policy as one line for the startup log. */
export function describeHttpRequestValidation(policy: HttpRequestValidationPolicy): Record<string, unknown> {
  const origins = policy.allowedOrigins;
  return {
    hostCheck: policy.allowedHosts ?? 'off',
    originCheck: origins === null ? 'off' : 'origins' in origins ? origins.origins : { hostnames: origins.hostnames },
  };
}
