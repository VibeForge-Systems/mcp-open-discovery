import type { DiscoveryClaimsConfig } from '../config';
import { endpointCarriesCredentials } from './otlp';

/**
 * THE EXPORT SETTINGS, CHECKED WHEN THE SERVER STARTS.
 *
 * What an export sends describes the operator's network, and with CLAIMS_OTLP_HEADERS it carries a
 * credential as well. A setting that would send either somewhere unsafe stops the start, where the
 * operator is watching, rather than failing the first assert, where only a client is.
 *
 * Nothing is checked while CLAIMS_ENABLED is off: nothing is sent then, so a leftover value is not
 * a reason to refuse to run. No message here repeats an endpoint or a header value.
 */

export const DEFAULT_EXPORT_TIMEOUT_MS = 10_000;
export const MIN_EXPORT_TIMEOUT_MS = 100;
export const MAX_EXPORT_TIMEOUT_MS = 300_000;

/** Header names this server or the HTTP client sets, so a configured one would conflict. */
const RESERVED_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'content-type',
  'expect',
  'host',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_VALUE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;

export interface RawClaimsSettings {
  enabled: boolean;
  endpoint: string | undefined;
  logsEndpoint: string | undefined;
  headers: string | undefined;
  timeoutMs: string | undefined;
  allowInsecureHttp: boolean;
  allowCallerSources: boolean;
}

export function readClaimsSettings(raw: RawClaimsSettings): DiscoveryClaimsConfig {
  const endpoint = raw.endpoint || null;
  const logsEndpoint = raw.logsEndpoint || null;
  const base = { enabled: raw.enabled, endpoint, logsEndpoint, allowCallerSources: raw.allowCallerSources };
  if (!raw.enabled) {
    return { ...base, exportTimeoutMs: DEFAULT_EXPORT_TIMEOUT_MS, headers: {} };
  }
  if (logsEndpoint) {
    assertCollectorEndpoint('CLAIMS_OTLP_LOGS_ENDPOINT', logsEndpoint, raw.allowInsecureHttp);
  } else if (endpoint) {
    assertCollectorEndpoint('CLAIMS_OTLP_ENDPOINT', endpoint, raw.allowInsecureHttp);
  }
  return {
    ...base,
    exportTimeoutMs: parseExportTimeout(raw.timeoutMs),
    headers: parseHeaders(raw.headers),
  };
}

/** Names that always mean this machine. A container's name for its host is another machine. */
function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

function assertCollectorEndpoint(name: string, value: string, allowInsecureHttp: boolean): void {
  // A URL with a user name or password is left to mcp_od_claims_assert, which refuses it and says
  // where the credential belongs. It is never sent, so it is not a reason to stop the start.
  if (endpointCarriesCredentials(value)) {
    return;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a valid absolute URL`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`${name} must be an https or http URL`);
  }
  if (url.protocol === 'http:' && !allowInsecureHttp && !isLoopbackHost(url.hostname)) {
    throw new Error(
      `${name} uses http for a host other than loopback, so anyone on the path could read the exported claims. ` +
        'Use https, or set CLAIMS_ALLOW_INSECURE_HTTP=true to accept that',
    );
  }
}

function parseExportTimeout(raw: string | undefined): number {
  const text = raw?.trim();
  if (!text) {
    return DEFAULT_EXPORT_TIMEOUT_MS;
  }
  const value = /^\d{1,9}$/.test(text) ? Number(text) : Number.NaN;
  if (!(value >= MIN_EXPORT_TIMEOUT_MS && value <= MAX_EXPORT_TIMEOUT_MS)) {
    throw new Error(
      `CLAIMS_EXPORT_TIMEOUT_MS must be a whole number of milliseconds from ${MIN_EXPORT_TIMEOUT_MS} to ${MAX_EXPORT_TIMEOUT_MS}`,
    );
  }
  return value;
}

/**
 * `name=value,name=value`, the form the OpenTelemetry exporters read: values are percent-decoded, so
 * a comma inside one is written %2C. A bad entry is named by its position, because the text of a
 * malformed entry may be the secret itself.
 */
function parseHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  const entries = (raw ?? '').split(',').map((entry) => entry.trim());
  entries.forEach((entry, index) => {
    if (!entry) {
      return;
    }
    const where = `CLAIMS_OTLP_HEADERS entry ${index + 1}`;
    const split = entry.indexOf('=');
    const name = entry.slice(0, Math.max(split, 0)).trim().toLowerCase();
    if (!HEADER_NAME.test(name)) {
      throw new Error(`${where} is not name=value with a valid header name`);
    }
    if (RESERVED_HEADERS.has(name)) {
      throw new Error(`${where} sets a header this server sets itself (${name})`);
    }
    if (Object.hasOwn(headers, name)) {
      throw new Error(`${where} repeats a header name`);
    }
    let value: string;
    try {
      value = decodeURIComponent(entry.slice(split + 1).trim());
    } catch {
      throw new Error(`${where} has a value that is not valid percent-encoding; write a literal % as %25`);
    }
    if (!HEADER_VALUE.test(value)) {
      throw new Error(`${where} has an empty value or one with characters a header cannot carry`);
    }
    Object.defineProperty(headers, name, { value, enumerable: true });
  });
  return headers;
}
