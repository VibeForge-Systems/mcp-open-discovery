import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';
import { addAbortSignal } from 'stream';
import tls from 'tls';

import { booleanEnv } from '../../runtime/boolean-env';
import { createLogger } from '../../utils';
import { auditMaxRows, downloadTimeoutMs, maxArchiveFileBytes, maxDownloadBytes } from '../integrity/archive-limits';
import { installSourceRoots } from './install-source';

/**
 * THE DOWNLOAD BEHIND A URL INSTALL.
 *
 * `source` is a caller's string, so the server decides where it may connect, not the caller:
 *
 *   - https only, unless PLUGIN_ALLOW_INSECURE_DOWNLOAD is on;
 *   - only addresses on the public internet, unless PLUGIN_DOWNLOAD_PRIVATE_HOSTS names the host. The
 *     check sits in the connection's own lookup, so the address checked is the address used;
 *   - redirects are followed here, one at a time, and each hop is held to the same rules before any
 *     request is made to it;
 *   - one deadline covers every hop and the body, and the size is counted while the body arrives.
 *
 * What comes back is judged by the importer. Nothing here trusts it.
 */

const logger = createLogger('PLUGIN_DOWNLOAD');

/** The public marketplace needs one: it answers a download with a redirect to its file host. */
export const MAX_REDIRECTS = 5;
const REDIRECT_STATUS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Silence on the connection for this long ends the download, whatever is left of the deadline. */
const IDLE_TIMEOUT_MS = 30_000;

const ARCHIVE_CONTENT_TYPES = ['application/zip', 'application/octet-stream', 'application/x-zip-compressed'];

export type DownloadErrorCode =
  | 'DOWNLOAD_URL_INVALID'
  | 'DOWNLOAD_INSECURE'
  | 'DOWNLOAD_DESTINATION_REFUSED'
  | 'DOWNLOAD_TOO_MANY_REDIRECTS'
  | 'DOWNLOAD_TIMEOUT'
  | 'DOWNLOAD_TOO_LARGE'
  | 'DOWNLOAD_NOT_AN_ARCHIVE'
  | 'DOWNLOAD_BUSY'
  | 'DOWNLOAD_FAILED';

export class DownloadError extends Error {
  readonly code: DownloadErrorCode;

  constructor(code: DownloadErrorCode, message: string, options?: ErrorOptions) {
    super(`${code}: ${message}`, options);
    this.name = 'DownloadError';
    this.code = code;
  }
}

// ── Which addresses are public ───────────────────────────────────────────────────────────────

function blockList(family: 'ipv4' | 'ipv6', subnets: ReadonlyArray<readonly [string, number]>): net.BlockList {
  const list = new net.BlockList();
  for (const [address, prefix] of subnets) {
    list.addSubnet(address, prefix, family);
  }
  return list;
}

const NON_PUBLIC_IPV4 = blockList('ipv4', [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]);
const GLOBAL_IPV6 = blockList('ipv6', [['2000::', 3]]);
/** Inside 2000::/3, but special-purpose, documentation, or carrying an IPv4 address (Teredo, 6to4). */
const NON_PUBLIC_IPV6 = blockList('ipv6', [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
]);
/** The prefix a NAT64 network answers with for a host that has only an IPv4 address. */
const NAT64 = blockList('ipv6', [['64:ff9b::', 96]]);

/** The IPv4 address in the last 32 bits of an IPv6 one. */
function embeddedIpv4(address: string): string {
  // The URL parser writes every IPv6 address in one canonical form, always in hexadecimal groups.
  const groups = new URL(`http://[${address}]/`).hostname.slice(1, -1).split(':');
  const low = Number.parseInt(groups.at(-1) || '0', 16);
  const high = Number.parseInt(groups.at(-2) || '0', 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

export function isPublicAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    return !NON_PUBLIC_IPV4.check(address, 'ipv4');
  }
  // A zone index names an interface, so only a link-local address carries one.
  if (!net.isIPv6(address) || address.includes('%')) {
    return false;
  }
  if (NAT64.check(address, 'ipv6')) {
    return !NON_PUBLIC_IPV4.check(embeddedIpv4(address), 'ipv4');
  }
  return GLOBAL_IPV6.check(address, 'ipv6') && !NON_PUBLIC_IPV6.check(address, 'ipv6');
}

// ── Which hosts are exempt ───────────────────────────────────────────────────────────────────

interface PrivateHost {
  hostname: string;
  /** Null when the entry names no port, which means every port. */
  port: number | null;
}

/**
 * PLUGIN_DOWNLOAD_PRIVATE_HOSTS: comma-separated `host` or `host:port` entries, IPv6 in brackets. A
 * malformed entry throws, so a mistyped name is reported rather than silently exempting nothing.
 */
export function privateDownloadHosts(): PrivateHost[] {
  return (process.env.PLUGIN_DOWNLOAD_PRIVATE_HOSTS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const match = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9._-]+)(?::(\d{1,5}))?$/.exec(entry);
      const port = match?.[2] === undefined ? null : Number(match[2]);
      try {
        if (match?.[1] && (port === null || (port >= 1 && port <= 65535))) {
          return { hostname: new URL(`http://${match[1]}/`).hostname, port };
        }
      } catch {
        // Not a host the URL parser accepts: reported below, with the entry.
      }
      throw new Error(
        `PLUGIN_DOWNLOAD_PRIVATE_HOSTS holds ${JSON.stringify(entry)}, which is not a host name or address, ` +
          'with an optional port. Write entries such as marketplace.example.com or 10.0.0.5:8443, separated by commas.',
      );
    });
}

function portOf(url: URL): number {
  return url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
}

function mayBePrivate(url: URL): boolean {
  return privateDownloadHosts().some(
    (host) => host.hostname === url.hostname && (host.port === null || host.port === portOf(url)),
  );
}

/** Read every setting an install depends on, so a value nobody can use stops the server at start. */
export function assertInstallSourceSettings(): void {
  maxDownloadBytes();
  maxArchiveFileBytes();
  downloadTimeoutMs();
  auditMaxRows();
  privateDownloadHosts();
  installSourceRoots();
}

// ── One hop ──────────────────────────────────────────────────────────────────────────────────

function destinationRefused(url: URL): DownloadError {
  return new DownloadError(
    'DOWNLOAD_DESTINATION_REFUSED',
    `${JSON.stringify(url.host)} is not on the public internet. To install from a private marketplace, name its ` +
      'host in PLUGIN_DOWNLOAD_PRIVATE_HOSTS.',
  );
}

/** Parse one hop's URL and apply every rule that needs no lookup. */
function parseHop(text: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(text, base);
  } catch (error) {
    throw new DownloadError('DOWNLOAD_URL_INVALID', 'the address to download from is not a valid URL.', {
      cause: error,
    });
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new DownloadError('DOWNLOAD_URL_INVALID', 'only an https URL can be downloaded from.');
  }
  if (url.protocol === 'http:' && !booleanEnv('PLUGIN_ALLOW_INSECURE_DOWNLOAD')) {
    throw new DownloadError(
      'DOWNLOAD_INSECURE',
      `${JSON.stringify(url.host)} would be reached over plain http, which nothing protects on the way. Use https, ` +
        'or set PLUGIN_ALLOW_INSECURE_DOWNLOAD=true.',
    );
  }
  // A literal address is connected to without a lookup, so it is checked here.
  const literal = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(literal) && !isPublicAddress(literal) && !mayBePrivate(url)) {
    throw destinationRefused(url);
  }
  return url;
}

/** The lookup a connection uses. It hands back only addresses it has checked, all or none. */
function checkedLookup(url: URL): net.LookupFunction {
  const exempt = mayBePrivate(url);
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
      const first = addresses?.[0];
      if (error || !first) {
        callback(error ?? new Error(`${hostname} has no address`), '', 0);
        return;
      }
      if (!exempt && !addresses.every(({ address }) => isPublicAddress(address))) {
        logger.warn('Refused a plugin download from a host with a private address', {
          host: hostname,
          addresses: addresses.map(({ address }) => address),
        });
        callback(destinationRefused(url), '', 0);
        return;
      }
      if (options.all) {
        callback(null, addresses);
      } else {
        callback(null, first.address, first.family);
      }
    });
  };
}

/** The proxy for a URL from the environment, or null for a direct connection. Read only when opted in. */
function proxyFor(url: URL): URL | null {
  if (!booleanEnv('PLUGIN_DOWNLOAD_USE_PROXY')) {
    return null;
  }
  const configured =
    url.protocol === 'https:'
      ? process.env.HTTPS_PROXY || process.env.https_proxy
      : process.env.HTTP_PROXY || process.env.http_proxy;
  if (!configured) {
    return null;
  }
  const bypass = (process.env.NO_PROXY || process.env.no_proxy || '')
    .split(',')
    .map((entry) =>
      entry
        .trim()
        .toLowerCase()
        .replace(/^\*?\./, ''),
    )
    .filter(Boolean);
  if (bypass.some((entry) => entry === '*' || url.hostname === entry || url.hostname.endsWith(`.${entry}`))) {
    return null;
  }
  return new URL(configured);
}

/** A socket to `url` through the proxy's CONNECT, with TLS on top for https. */
function connectThroughProxy(proxy: URL, url: URL, signal: AbortSignal): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const target = `${url.hostname}:${portOf(url)}`;
    const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
    const connect = (proxy.protocol === 'https:' ? https : http).request({
      host: proxy.hostname.replace(/^\[|\]$/g, ''),
      port: portOf(proxy),
      method: 'CONNECT',
      path: target,
      headers: {
        host: target,
        ...(proxy.username ? { 'proxy-authorization': `Basic ${Buffer.from(credentials).toString('base64')}` } : {}),
      },
      agent: false,
      signal,
    });
    connect.on('error', reject);
    connect.on('response', (response) => {
      response.destroy();
      reject(new Error('the proxy did not open a tunnel'));
    });
    connect.on('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`the proxy refused the connection with HTTP ${response.statusCode ?? 0}`));
        return;
      }
      // The request is over once the tunnel is open, so from here on the deadline is on the socket.
      addAbortSignal(signal, socket);
      if (url.protocol === 'http:') {
        resolve(socket);
        return;
      }
      const servername = net.isIP(url.hostname.replace(/^\[|\]$/g, '')) ? '' : url.hostname;
      const secure = tls.connect({ socket, servername, host: url.hostname }, () => resolve(secure));
      socket.on('error', (error) => secure.destroy(error));
      secure.on('error', reject);
    });
    connect.end();
  });
}

async function requestHop(url: URL, signal: AbortSignal): Promise<http.IncomingMessage> {
  const proxy = proxyFor(url);
  const tunnel = proxy ? await connectThroughProxy(proxy, url, signal) : null;
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).get(
      url,
      {
        signal,
        headers: {
          accept: 'application/zip, application/octet-stream',
          // The size limit is on the bytes received, so they must not expand afterwards.
          'accept-encoding': 'identity',
          connection: 'close',
          'user-agent': 'mcp-open-discovery',
        },
        // No shared agent: it would pool the connection, and could apply proxy settings of its own.
        ...(tunnel ? { createConnection: () => tunnel } : { agent: false, lookup: checkedLookup(url) }),
      },
      resolve,
    );
    request.setTimeout(IDLE_TIMEOUT_MS, () => {
      request.destroy(new DownloadError('DOWNLOAD_TIMEOUT', 'the download stopped sending data.'));
    });
    request.on('error', reject);
    request.on('upgrade', (_response, socket) => {
      socket.destroy();
      reject(new Error('the server switched to another protocol'));
    });
    // Settles a request that ends with no answer. After an answer or an error it changes nothing.
    request.on('close', () => reject(new Error('the connection closed without an answer')));
  });
}

function tooLarge(limit: number): DownloadError {
  return new DownloadError(
    'DOWNLOAD_TOO_LARGE',
    `the download is larger than the ${limit}-byte limit. The limit comes from PLUGIN_MAX_DOWNLOAD_BYTES (a byte count).`,
  );
}

/** Refuse an answer that is plainly not a plugin archive, such as an HTML error page, before reading it. */
function assertLooksLikeArchive(response: http.IncomingMessage, limit: number): void {
  const status = response.statusCode ?? 0;
  if (status !== 200) {
    throw new DownloadError('DOWNLOAD_FAILED', `the download was answered with HTTP ${status}.`);
  }
  const contentType = String(response.headers['content-type'] ?? '').toLowerCase();
  const encoding = String(response.headers['content-encoding'] ?? 'identity').toLowerCase();
  if ((contentType && !ARCHIVE_CONTENT_TYPES.some((type) => contentType.startsWith(type))) || encoding !== 'identity') {
    logger.warn('Refused a plugin download that is not sent as a zip archive', { contentType, encoding });
    throw new DownloadError('DOWNLOAD_NOT_AN_ARCHIVE', 'the server did not send the download as a zip archive.');
  }
  if (Number(response.headers['content-length'] ?? 0) > limit) {
    throw tooLarge(limit);
  }
}

async function readBody(response: http.IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > limit) {
      throw tooLarge(limit);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

/**
 * Downloads that may run at once, whoever asked for them. Each one is held in memory, up to
 * PLUGIN_MAX_DOWNLOAD_BYTES, and none of them holds a plugin's lifecycle lock.
 */
export const MAX_CONCURRENT_DOWNLOADS = 3;
let downloadsRunning = 0;

/** Download the plugin archive a URL names. Refused, not queued, while too many others run. */
export async function downloadPluginArchive(source: string): Promise<Buffer> {
  if (downloadsRunning >= MAX_CONCURRENT_DOWNLOADS) {
    throw new DownloadError(
      'DOWNLOAD_BUSY',
      `${MAX_CONCURRENT_DOWNLOADS} plugin downloads are running already, which is the most at one time. ` +
        'Try again when one has finished.',
    );
  }
  downloadsRunning += 1;
  try {
    return await downloadFollowingRedirects(source);
  } finally {
    downloadsRunning -= 1;
  }
}

/** One download, following at most MAX_REDIRECTS redirects. */
async function downloadFollowingRedirects(source: string): Promise<Buffer> {
  const limit = maxDownloadBytes();
  const timeoutMs = downloadTimeoutMs();
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    let url = parseHop(source);
    for (let redirects = 0; ; redirects += 1) {
      const response = await requestHop(url, deadline);
      try {
        const location = response.headers.location;
        if (!REDIRECT_STATUS.has(response.statusCode ?? 0) || location === undefined) {
          assertLooksLikeArchive(response, limit);
          const body = await readBody(response, limit);
          // A body with no stated length ends when the connection does, so an abort can look like its end.
          deadline.throwIfAborted();
          return body;
        }
        if (redirects >= MAX_REDIRECTS) {
          throw new DownloadError(
            'DOWNLOAD_TOO_MANY_REDIRECTS',
            `the download was redirected more than ${MAX_REDIRECTS} times.`,
          );
        }
        url = parseHop(location, url);
      } finally {
        response.destroy();
      }
    }
  } catch (error) {
    if (deadline.aborted) {
      throw new DownloadError(
        'DOWNLOAD_TIMEOUT',
        `the download did not finish within ${timeoutMs} milliseconds (PLUGIN_DOWNLOAD_TIMEOUT_MS).`,
        { cause: error },
      );
    }
    if (error instanceof DownloadError) {
      throw error;
    }
    // It can name the host, and a host is as long as the caller makes it.
    const detail = (error instanceof Error ? error.message : String(error)).slice(0, 200);
    const proxyHint =
      (process.env.HTTPS_PROXY || process.env.https_proxy) && !booleanEnv('PLUGIN_DOWNLOAD_USE_PROXY')
        ? ' A proxy is configured in the environment, and plugin downloads use it only with PLUGIN_DOWNLOAD_USE_PROXY=true.'
        : '';
    throw new DownloadError('DOWNLOAD_FAILED', `the download failed: ${detail}.${proxyHint}`, { cause: error });
  }
}
