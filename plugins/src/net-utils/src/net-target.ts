// CANONICAL validation of network targets. This file is the single source of truth; the per-plugin
// plugins/src/<name>/src/net-target.ts copies are generated from it by
// plugins/scripts/sync-shared.js. Do NOT edit the per-plugin copies directly — edit this file and
// run `node plugins/scripts/sync-shared.js`. Only plugins that hold a src/net-target.ts vendor it.
//
// A value is accepted as it stands or refused with an error. Nothing is ever stripped or rewritten:
// a corrected target is a different target, and probing it would answer a question nobody asked.
import net from 'node:net';

const MAX_HOST_LENGTH = 253;
/** Underscore is outside RFC 1123, but container names, SRV and DMARC records use it. */
const LABEL = /^[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?$/;
/**
 * A name cannot end in one of these. The resolver reads it as an IPv4 address in short or hex form,
 * and nmap reads `10.0-255.0-255.1-9` as a range of addresses.
 */
const NUMERIC_LABEL = /^(?:[\d-]+|0x[0-9a-f]*)$/i;
const ZONE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,14}$/;

function quoted(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value.slice(0, 80)) : typeof value;
}

export type HostKind = 'ipv4' | 'ipv6' | 'name';

/** What a host string is, or null when it is not a host. IPv6 is accepted without brackets. */
export function hostKind(value: string): HostKind | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_HOST_LENGTH) {
    return null;
  }
  if (net.isIPv4(value)) {
    return 'ipv4';
  }
  if (value.includes(':')) {
    const [address, zone, ...rest] = value.split('%');
    const zoneOk = zone === undefined || (rest.length === 0 && ZONE.test(zone));
    return zoneOk && net.isIPv6(address ?? '') ? 'ipv6' : null;
  }
  const labels = (value.endsWith('.') ? value.slice(0, -1) : value).split('.');
  if (!labels.every((label) => LABEL.test(label))) {
    return null;
  }
  return NUMERIC_LABEL.test(labels[labels.length - 1] ?? '') ? null : 'name';
}

export function isHost(value: string): boolean {
  return hostKind(value) !== null;
}

export const HOST_RULE = 'must be an IPv4 address, an IPv6 address or a hostname';

export function requireHost(value: string, what = 'host'): string {
  if (!isHost(value)) {
    throw new Error(`Invalid ${what} ${quoted(value)}: it ${HOST_RULE}`);
  }
  return value;
}

/** The host inside optional square brackets, as `[::1]`. Null when it is not a host. */
export function unbracketHost(value: string): string | null {
  const inner = /^\[(.*)\]$/.exec(value)?.[1];
  if (inner !== undefined) {
    return hostKind(inner) === 'ipv6' ? inner : null;
  }
  return isHost(value) ? value : null;
}

/** Linux allows 15 characters. It takes more kinds of them than these, but no tool that names interfaces does. */
export function isInterfaceName(value: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_.:@#+-]{0,14}$/.test(value);
}

export interface ScanTarget {
  /** Exactly what the caller wrote. */
  text: string;
  /** Null for a hostname, which can have addresses of either family. */
  family: 4 | 6 | null;
  /** How many addresses the text covers. */
  addresses: number;
}

/** One octet, or a range of them as `10-20`. The count, or 0 when it is neither. */
function octetCount(text: string): number {
  const match = /^(0|[1-9]\d{0,2})(?:-(0|[1-9]\d{0,2}))?$/.exec(text);
  if (!match) {
    return 0;
  }
  const low = Number(match[1]);
  const high = match[2] === undefined ? low : Number(match[2]);
  return low <= high && high <= 255 ? high - low + 1 : 0;
}

/** One target: a host, a CIDR block, or an IPv4 range such as `192.168.1.10-20`. Null for anything else. */
export function parseScanTarget(text: string): ScanTarget | null {
  const kind = hostKind(text);
  if (kind) {
    return { text, family: kind === 'name' ? null : kind === 'ipv6' ? 6 : 4, addresses: 1 };
  }
  const cidr = /^([0-9A-Fa-f.:]+)\/(\d{1,3})$/.exec(text);
  if (cidr) {
    const family = net.isIP(cidr[1] ?? '');
    const bits = family === 6 ? 128 : 32;
    const prefix = Number(cidr[2]);
    return family !== 0 && prefix <= bits
      ? { text, family: family === 6 ? 6 : 4, addresses: 2 ** (bits - prefix) }
      : null;
  }
  const octets = text.length <= 31 ? text.split('.') : [];
  if (octets.length !== 4) {
    return null;
  }
  const addresses = octets.reduce((total, octet) => total * octetCount(octet), 1);
  return addresses > 0 ? { text, family: 4, addresses } : null;
}
