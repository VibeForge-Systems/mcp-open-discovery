import type { IncomingMessage } from 'node:http';

import type { AmqpErrorKind, AmqpStatus } from '../../types';
import { isLoopbackAddress } from './http-request-validation';

/**
 * WHO IS SHOWN THE DETAILED /health BODY, AND WHAT MAY BE IN IT.
 */

/** Set by proxies and tunnels to say whom they are asking for. */
const FORWARDING_HEADERS = new Set([
  'forwarded',
  'via',
  'x-real-ip',
  'true-client-ip',
  'cf-connecting-ip',
  'cf-connecting-ipv6',
]);

function isForwarded(request: IncomingMessage): boolean {
  return Object.keys(request.headers).some((name) => name.startsWith('x-forwarded-') || FORWARDING_HEADERS.has(name));
}

/**
 * Whether a process on this host sent the request for itself: a local monitor, the container's
 * health check, or od-deploy waiting for a release.
 *
 * From the socket, never from a header. The two ends having one address counts as well as loopback:
 * od-deploy asks on the address in HTTP_HOST, and a connection from a host to its own address comes
 * from that address. A proxy or tunnel on this host connects the same way on somebody else's behalf,
 * which its forwarding header gives away.
 */
export function isSameHostCaller(request: IncomingMessage): boolean {
  const { remoteAddress, localAddress } = request.socket;
  if (!remoteAddress || isForwarded(request)) {
    return false;
  }
  return isLoopbackAddress(remoteAddress) || remoteAddress === localAddress;
}

const AMQP_ERROR_KINDS: ReadonlyArray<readonly [RegExp, AmqpErrorKind]> = [
  [/ACCESS[_-]REFUSED|authentication|\b403\b/i, 'access-refused'],
  [/ECONNREFUSED/i, 'connection-refused'],
  [/ENOTFOUND|EAI_AGAIN/i, 'host-not-found'],
  [/ETIMEDOUT|time[d]?[ -]?out/i, 'timed-out'],
  [/certificate|\bTLS\b|\bSSL\b/i, 'tls-failed'],
  [/ECONNRESET|EPIPE|EHOSTUNREACH|ENETUNREACH|clos(e|ed|ing)\b|heartbeat/i, 'connection-lost'],
];

/** One of a fixed set of words. The text can carry the broker's own words, or a URL with a login in it. */
export function amqpErrorKind(text: string | undefined): AmqpErrorKind | undefined {
  if (text === undefined) {
    return undefined;
  }
  return AMQP_ERROR_KINDS.find(([pattern]) => pattern.test(text))?.[1] ?? 'other';
}

/** The AMQP status with each error text replaced by its kind. The text itself is in the server's log. */
export function describeAmqpHealth(status: AmqpStatus): AmqpStatus {
  const { error, recovery, ...rest } = status;
  return {
    ...rest,
    ...(error === undefined ? {} : { error: amqpErrorKind(error) }),
    ...(recovery === undefined ? {} : { recovery: { ...recovery, lastError: amqpErrorKind(recovery.lastError) } }),
  };
}
