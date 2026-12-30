import { lookup } from 'node:dns/promises';

import { isLoopbackAddress } from './http-request-validation';

/**
 * WHO MAY REACH A TRANSPORT WITHOUT SIGNING IN.
 *
 * With OAuth off, `/mcp` serves every tool to whoever can reach the port, and a request on the AMQP
 * exchange comes from whoever holds a broker login. Either is a reasonable choice on a host nobody
 * else can reach and a poor default anywhere else, so the server starts that way only when a
 * setting says it is intended. A refusal names the setting.
 */

/** What HTTP_HOST resolves to, or null when it does not resolve and the bind will fail anyway. */
export async function lookupBindAddress(host: string): Promise<string | null> {
  try {
    return (await lookup(host)).address;
  } catch {
    return null;
  }
}

/** Throws when /mcp would be served without a token on an address other hosts may reach. */
export function assertHttpExposureAllowed(exposure: {
  /** HTTP_HOST as configured, for the message. */
  host: string;
  /** The IP address it is, which decides. */
  address: string;
  authenticated: boolean;
  allowUnauthenticated: boolean;
}): void {
  if (exposure.authenticated || exposure.allowUnauthenticated || isLoopbackAddress(exposure.address)) {
    return;
  }
  const bind = exposure.host === exposure.address ? exposure.host : `${exposure.host} (${exposure.address})`;
  throw new Error(
    `Refusing to start: HTTP_HOST=${bind} is not loopback and OAuth is off, so anyone who can reach the port ` +
      'could call every tool. Do one of these:\n' +
      '  set OAUTH_ENABLED=true and the OAuth settings, so /mcp needs a token;\n' +
      '  set HTTP_HOST=127.0.0.1, outside a container;\n' +
      '  set HTTP_ALLOW_UNAUTHENTICATED=true, when something else limits who can reach the port.',
  );
}

/** True for RabbitMQ's built-in account: named in the URL, or used because the URL names no user. */
function usesGuestLogin(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Not a URL: connecting reports that better than a login check can.
    return false;
  }
  return parsed.username === '' || parsed.username.toLowerCase() === 'guest';
}

/** Throws when AMQP would run on RabbitMQ's built-in account, whose password everyone knows. */
export function assertAmqpLoginAllowed(url: string, allowGuestLogin: boolean): void {
  if (allowGuestLogin || !usesGuestLogin(url)) {
    return;
  }
  throw new Error(
    "Refusing to start: AMQP_URL is unset or uses the broker's built-in guest login, so anyone who can reach the " +
      'broker with it could call every tool. Do one of these:\n' +
      '  set AMQP_URL to a broker account of its own;\n' +
      '  set AMQP_ENABLED=false, or leave amqp out of TRANSPORT_MODE;\n' +
      '  set AMQP_ALLOW_GUEST_LOGIN=true, when only this host can reach the broker.',
  );
}
