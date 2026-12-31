import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { IncomingMessage } from 'node:http';
import { BlockList, isIPv4, isIPv6 } from 'node:net';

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
 *   unset, Host list applies   an Origin header must name one of the allowed hosts, any scheme and
 *                              port. That is every loopback bind, and any bind with a Host list.
 *   unset, any other bind      every request that carries an Origin header is refused.
 *
 * "Loopback bind" is decided from the address the listening socket actually bound, not from how
 * HTTP_HOST spells it. `127.1`, `localhost.`, `ip6-localhost` or a machine name that /etc/hosts maps
 * to 127.0.1.1 all bind loopback, and a check keyed on the string would have left each of them open.
 *
 * A request without an Origin header is never refused by the Origin check: browsers send one on
 * every cross-origin request that could reach a tool, and command-line and server-side MCP clients
 * send none. That is what lets the check be on for every bind: it asks nothing of a client that is
 * not a browser.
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

const LOOPBACK_RANGES = new BlockList();
LOOPBACK_RANGES.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK_RANGES.addAddress('::1', 'ipv6');

/**
 * True when `address`, an IP address as a listening socket reports it, is loopback: 127.0.0.0/8, ::1,
 * or 127.0.0.0/8 written as an IPv4-mapped IPv6 address. A name is never loopback here; resolve it,
 * or better, pass what `server.address()` reports.
 */
export function isLoopbackAddress(address: string): boolean {
  const value = unbracket(address.trim().toLowerCase());
  if (isIPv4(value)) {
    return LOOPBACK_RANGES.check(value, 'ipv4');
  }
  if (isIPv6(value)) {
    return LOOPBACK_RANGES.check(value, 'ipv6');
  }
  return false;
}

function unbracket(value: string): string {
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
}

/** A hostname in the form URL.hostname gives it, so it compares equal to a parsed Host header. */
function hostnameForm(host: string): string {
  const value = host.trim().toLowerCase();
  const unbracketed = unbracket(value);
  return isIPv6(unbracketed) ? new URL(`http://[${unbracketed}]`).hostname : value;
}

/**
 * What a Host header naming `host` parses to, or null. `127.1` becomes `127.0.0.1`, as it does when
 * the SDK middleware parses the header, so the bind address is allowed however HTTP_HOST spells it.
 */
function hostHeaderName(host: string): string | null {
  return tryUrl(`http://${hostnameForm(host)}`)?.hostname ?? null;
}

function tryUrl(text: string): URL | null {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

function splitList(raw: string | undefined, variable: string): string[] | null {
  if (raw === undefined || raw.trim() === '') {
    return null;
  }
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  // Only commas. Read as an empty list it would refuse every request, localhost and the image's
  // health check included, with nothing to say why; read as unset it would drop a check the
  // operator meant to set.
  if (entries.length === 0) {
    throw new Error(
      `${variable}: '${raw.trim()}' names no entry. Use a comma-separated list, or * to turn the check off.`,
    );
  }
  return entries;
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
  const entries = splitList(raw, variable);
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
  const entries = splitList(raw, variable);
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
      // https://*.example.com parses, but as a literal host that no Origin header carries.
      entry.includes(ANY) ||
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      refuseEntry(variable, entry, 'an http or https origin without a wildcard, such as https://app.example.com');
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

/** The settings the policy is derived from: HTTP_HOST as configured, and the two parsed lists. */
export interface HttpRequestValidationConfig {
  host: string;
  allowedHosts?: string[] | null | undefined;
  allowedOrigins?: string[] | null | undefined;
}

/**
 * The policy for a server configured with `options.host` whose socket bound `options.boundAddress`.
 * Only the bound address decides whether the bind is loopback.
 */
export function resolveHttpRequestValidation(
  options: HttpRequestValidationConfig & { boundAddress: string },
): HttpRequestValidationPolicy {
  const configuredHosts = options.allowedHosts ?? null;
  const configuredOrigins = options.allowedOrigins ?? null;

  let loopbackNames: string[] | null = null;
  if (isLoopbackAddress(options.boundAddress)) {
    const bindNames = [options.host, options.boundAddress]
      .map(hostHeaderName)
      .filter((name): name is string => name !== null);
    loopbackNames = [...new Set([...LOOPBACK_HOSTNAMES, ...bindNames])];
  }

  const anyHost = configuredHosts?.includes(ANY) ?? false;
  const allowedHosts = anyHost ? null : (configuredHosts ?? loopbackNames);

  let allowedOrigins: HttpRequestValidationPolicy['allowedOrigins'];
  if (configuredOrigins !== null) {
    allowedOrigins = configuredOrigins.includes(ANY) ? null : { origins: configuredOrigins };
  } else {
    // HTTP_ALLOWED_HOSTS=* turns off the Host check alone.
    allowedOrigins = { hostnames: allowedHosts ?? loopbackNames ?? [] };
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

function refuse(response: Response, status: number, message: string): void {
  response.status(status).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });
}

/** The checks for one HTTP server: a middleware, and the call that decides what it checks. */
export interface HttpRequestValidation {
  /**
   * Mount ahead of every route and ahead of the body parser and the CORS headers, so a refused
   * request is answered before its body is read and the refusal carries no
   * Access-Control-Allow-Origin a page could use to read it.
   */
  readonly handler: RequestHandler;
  /**
   * Decide the policy from the address the listening socket bound. Call it from the `listening`
   * callback: Node emits that before it accepts a connection, so no request meets an undecided
   * policy. One that did would be refused with 503, never served unchecked.
   */
  decide(boundAddress: string): HttpRequestValidationPolicy;
}

export function createHttpRequestValidation(config: HttpRequestValidationConfig): HttpRequestValidation {
  let decided: { policy: HttpRequestValidationPolicy; hostCheck: RequestHandler | null } | null = null;

  function checkOrigin(
    policy: HttpRequestValidationPolicy,
    request: Request,
    response: Response,
    next: NextFunction,
  ): void {
    const originPolicy = policy.allowedOrigins;
    const origin = request.headers.origin;
    if (originPolicy === null || origin === undefined || originIsAllowed(origin, originPolicy)) {
      next();
      return;
    }
    logger.warn('Refused an HTTP request whose Origin header is not allowed; set HTTP_ALLOWED_ORIGINS to accept it', {
      origin,
    });
    refuse(response, 403, `Invalid Origin: ${origin}`);
  }

  const handler: RequestHandler = (request, response, next) => {
    const current = decided;
    if (current === null) {
      refuse(response, 503, 'The HTTP transport is still starting');
      return;
    }
    const { policy, hostCheck } = current;
    if (hostCheck === null) {
      checkOrigin(policy, request, response, next);
      return;
    }
    // Everything that continues the request happens inside the callback, so an error the SDK passes
    // to it is forwarded, and a call that came later than this function's return still continues.
    let continued = false;
    hostCheck(request, response, (error?: unknown) => {
      continued = true;
      if (error) {
        next(error);
        return;
      }
      checkOrigin(policy, request, response, next);
    });
    // The SDK answers a refusal itself, with 403, and logs nothing.
    if (!continued && response.headersSent) {
      logger.warn('Refused an HTTP request whose Host header is not allowed; set HTTP_ALLOWED_HOSTS to accept it', {
        host: request.headers.host ?? null,
        allowed: policy.allowedHosts,
      });
    }
  };

  return {
    handler,
    decide(boundAddress: string): HttpRequestValidationPolicy {
      const policy = resolveHttpRequestValidation({ ...config, boundAddress });
      decided = {
        policy,
        hostCheck: policy.allowedHosts === null ? null : hostHeaderValidation(policy.allowedHosts),
      };
      return policy;
    },
  };
}

function describeOriginPolicy(origins: HttpRequestValidationPolicy['allowedOrigins']): unknown {
  if (origins === null) {
    return 'off';
  }
  if ('origins' in origins) {
    return origins.origins;
  }
  return origins.hostnames.length > 0 ? { hostnames: origins.hostnames } : 'every Origin header is refused';
}

/** The policy as one line for the startup log. */
export function describeHttpRequestValidation(policy: HttpRequestValidationPolicy): Record<string, unknown> {
  return {
    hostCheck: policy.allowedHosts ?? 'off',
    originCheck: describeOriginPolicy(policy.allowedOrigins),
  };
}

/** Set by proxies and tunnels to say whom they are asking for. */
const FORWARDING_HEADERS = new Set([
  'forwarded',
  'via',
  'x-real-ip',
  'true-client-ip',
  'cf-connecting-ip',
  'cf-connecting-ipv6',
]);

/** Whether a proxy or tunnel says it passed this request on. */
export function isForwarded(request: IncomingMessage): boolean {
  return Object.keys(request.headers).some((name) => name.startsWith('x-forwarded-') || FORWARDING_HEADERS.has(name));
}
