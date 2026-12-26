import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { pipeline, Readable, type Duplex } from 'node:stream';
import zlib from 'node:zlib';

/** Bytes of body kept, counted after decompression. The rest is not read. */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface FetchOptions {
  maxRedirects: number;
  /** For the whole fetch: every redirect and the body. */
  deadlineMs: number;
  userAgent?: string | undefined;
  signal?: AbortSignal | undefined;
  /** Refuse any address that is not on the public internet. */
  publicOnly?: boolean;
}

export interface FetchResult {
  /** The URL that gave this answer, after any redirects. */
  url: string;
  redirects: number;
  status: number;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
}

const NON_PUBLIC_IPV4 = new net.BlockList();
for (const [address, prefix] of [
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
] as const) {
  NON_PUBLIC_IPV4.addSubnet(address, prefix, 'ipv4');
}
const GLOBAL_IPV6 = new net.BlockList();
GLOBAL_IPV6.addSubnet('2000::', 3, 'ipv6');
/** Inside 2000::/3, but special-purpose, documentation, or carrying an IPv4 address (Teredo, 6to4). */
const NON_PUBLIC_IPV6 = new net.BlockList();
for (const [address, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  NON_PUBLIC_IPV6.addSubnet(address, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    return !NON_PUBLIC_IPV4.check(address, 'ipv4');
  }
  return net.isIPv6(address) && GLOBAL_IPV6.check(address, 'ipv6') && !NON_PUBLIC_IPV6.check(address, 'ipv6');
}

function refusal(host: string): Error {
  return new Error(`${host} is not a public internet address, and MCP_OD_FETCH_PUBLIC_ONLY refuses those`);
}

/** The check sits in the connection's own lookup, so the address checked is the address used. */
const publicLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    const first = addresses?.[0];
    if (error || !first) {
      callback(error ?? new Error(`${hostname} has no address`), '', 0);
    } else if (!addresses.every(({ address }) => isPublicAddress(address))) {
      callback(refusal(hostname), '', 0);
    } else if (options.all) {
      callback(null, addresses);
    } else {
      callback(null, first.address, first.family);
    }
  });
};

function parseHttpUrl(text: string, base?: URL): URL {
  const url = new URL(text, base);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Only http/https URLs are supported');
  }
  if (url.username || url.password) {
    throw new Error('A URL with a user name or password in it is not supported');
  }
  return url;
}

function request(url: URL, options: FetchOptions, signal: AbortSignal): Promise<http.IncomingMessage> {
  if (options.publicOnly) {
    // A literal address is connected to without a lookup.
    const literal = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(literal) && !isPublicAddress(literal)) {
      return Promise.reject(refusal(literal));
    }
  }
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    client
      .get(
        url,
        {
          signal,
          headers: {
            accept: '*/*',
            'accept-encoding': 'gzip, deflate, br',
            // One connection per request, so none is left in a pool.
            connection: 'close',
            'user-agent': options.userAgent ?? 'mcp-open-discovery',
          },
          // Without the restriction, the default agent applies the proxy settings Node was started with.
          ...(options.publicOnly ? { agent: false, lookup: publicLookup } : {}),
        },
        resolve,
      )
      .on('error', reject)
      // Without these two, an answer that is not an HTTP response would leave the promise unsettled.
      .on('upgrade', (_response, socket) => {
        socket.destroy();
        reject(new Error('The server switched to another protocol, which is not supported'));
      })
      .on('close', () => reject(new Error('The connection closed without a response')));
  });
}

const MAX_ENCODINGS = 5;

/** A decoder that returns what it has when the data stops early, as browsers do. */
function decoderFor(encoding: string, firstByte: number): Duplex | null {
  const lenient = { flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH };
  switch (encoding) {
    case 'gzip':
    case 'x-gzip':
      return zlib.createGunzip(lenient);
    case 'deflate':
      // Some servers send the bare format, without the zlib header, whose low four bits are 8.
      return (firstByte & 0x0f) === 8 ? zlib.createInflate(lenient) : zlib.createInflateRaw(lenient);
    case 'br':
      return zlib.createBrotliDecompress({
        flush: zlib.constants.BROTLI_OPERATION_FLUSH,
        finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
      });
    default:
      return null;
  }
}

/** The body, decoded. A body in an encoding this does not know is returned as it came. */
async function* decodedBody(response: http.IncomingMessage): AsyncGenerator<Buffer> {
  const source = response[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  const first = await source.next();
  if (first.done) {
    return;
  }
  const encodings = (response.headers['content-encoding'] ?? '')
    .toLowerCase()
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name && name !== 'identity');
  if (encodings.length > MAX_ENCODINGS) {
    throw new Error('The body is encoded too many times');
  }
  // The encodings are named in the order they were applied.
  const decoders = encodings.reverse().map((name) => decoderFor(name, first.value[0] ?? 0));
  const known = decoders.filter((decoder) => decoder !== null);
  const raw = Readable.from(
    (async function* () {
      yield first.value;
      yield* { [Symbol.asyncIterator]: () => source };
    })(),
  );
  if (known.length === 0 || known.length < decoders.length) {
    for await (const chunk of raw as AsyncIterable<Buffer>) yield chunk;
    return;
  }
  // The loop below gets any error from the last stream, so the callback has nothing to add.
  pipeline([raw, ...known], () => {});
  for await (const chunk of known[known.length - 1] as AsyncIterable<Buffer>) yield chunk;
}

async function readBody(response: http.IncomingMessage): Promise<{ body: string; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  for await (const chunk of decodedBody(response)) {
    const room = MAX_BODY_BYTES - size;
    chunks.push(chunk.subarray(0, room));
    size += Math.min(chunk.length, room);
    if (chunk.length > room) {
      truncated = true;
      break;
    }
  }
  return { body: new TextDecoder().decode(Buffer.concat(chunks), { stream: truncated }), truncated };
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * GET a URL. Follows at most `maxRedirects` redirects, then returns the redirect itself, so the
 * caller sees where it leads.
 */
export async function fetchUrl(text: string, options: FetchOptions): Promise<FetchResult> {
  const deadline = AbortSignal.timeout(options.deadlineMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  let url = parseHttpUrl(text);
  try {
    for (let redirects = 0; ; redirects += 1) {
      const response = await request(url, options, signal);
      try {
        const status = response.statusCode ?? 0;
        const location = response.headers.location;
        if (REDIRECTS.has(status) && location !== undefined && redirects < options.maxRedirects) {
          url = parseHttpUrl(location, url);
          continue;
        }
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(response.headers)) {
          if (value !== undefined) {
            headers[name] = Array.isArray(value) ? value.join(', ') : value;
          }
        }
        const body = await readBody(response);
        // A body with no stated length ends when the connection does, so a stop looks like its end.
        signal.throwIfAborted();
        return { url: url.href, redirects, status, headers, ...body };
      } finally {
        response.destroy();
      }
    }
  } catch (error) {
    if (deadline.aborted) {
      throw new Error(`The fetch did not finish within ${options.deadlineMs / 1000} seconds`, { cause: error });
    }
    if (options.signal?.aborted) {
      throw new Error('The call was cancelled, so the fetch was stopped', { cause: error });
    }
    throw error;
  }
}
