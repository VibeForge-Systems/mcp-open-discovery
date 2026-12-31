import { boundedFetch, trimTrailingSlashes } from './bounded-fetch';
import type { JsonRpcRequest, ResolvedZabbixConfig, ZabbixClientConfig } from './types';

type UnknownRecord = Record<string, unknown>;

/** How long one tool call may take on the network, over all its requests. */
const CALL_DEADLINE_MS = 45_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** The longest text kept in one field of an answer. */
const MAX_FIELD_LENGTH = 16_384;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Text from the server for an error message: one line, and not too long. */
function forError(text: string): string {
  // eslint-disable-next-line no-control-regex -- removing them is the purpose
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ');
  return flat.length > 500 ? `${flat.slice(0, 500)}…` : flat;
}

class ZabbixApiError extends Error {
  /** Zabbix reports an expired session under general codes, so only the text tells. */
  readonly sessionEnded: boolean;

  constructor(error: UnknownRecord) {
    const text = [error.message, error.data].filter((part) => typeof part === 'string' && part).join(' ');
    super(`Zabbix API error: ${forError(text) || 'no details given'}`);
    // The last one: the server was upgraded to a version that takes the session elsewhere.
    this.sessionEnded = /session|re-?login|not authori[sz]ed|parameter "auth"/i.test(text);
  }
}

/** One tool call's use of a client: every request in it shares a deadline and the caller's cancellation. */
export interface ZabbixCall {
  /**
   * Runs a method that answers with a list of objects, as every *.get method does. Each object must
   * have the `required` fields: a result that is missing one would be reported with a made-up value.
   * It must also have each of `lists`, the related objects that were asked for. Some versions of Zabbix
   * ignore a parameter they do not know, and the missing list would be reported as an empty one.
   */
  getRecords(method: string, params: UnknownRecord, required?: string[], lists?: string[]): Promise<UnknownRecord[]>;
  /** Whether the server is this version of Zabbix or a later one. Logs in when that has not been done. */
  isAtLeast(major: number, minor: number): Promise<boolean>;
}

interface CallLimits {
  startedAt: number;
  signal: AbortSignal | undefined;
}

class ZabbixApiClient {
  private readonly endpoint: string;
  private readonly username: string;
  private readonly password: string;
  private sessionId: string | null = null;
  private version: readonly [major: number, minor: number] = [0, 0];

  constructor(config: ZabbixClientConfig) {
    this.endpoint = endpointFor(config.baseUrl);
    this.username = config.username;
    this.password = config.password;
  }

  startCall(signal?: AbortSignal): ZabbixCall {
    const limits: CallLimits = { startedAt: Date.now(), signal };
    return {
      isAtLeast: async (major, minor) => {
        if (!this.sessionId) {
          await this.authenticate(limits);
        }
        return this.isAtLeast(major, minor);
      },
      getRecords: async (method, params, required = [], lists = []) => {
        const result = await this.apiRequest(method, params, limits);
        if (!Array.isArray(result) || !result.every(isRecord)) {
          throw new Error(`Zabbix answered ${method} with something other than a list of objects`);
        }
        const missing =
          required.find((field) => result.some((record) => typeof record[field] !== 'string')) ??
          lists.find((field) => result.some((record) => !Array.isArray(record[field])));
        if (missing) {
          throw new Error(`Zabbix answered ${method} with a record that has no ${missing}`);
        }
        return result;
      },
    };
  }

  private async authenticate(limits: CallLimits): Promise<string> {
    // Asked at every login, because a server can be upgraded while this client is kept.
    const version = await this.post({ jsonrpc: '2.0', method: 'apiinfo.version', params: {}, id: 1 }, limits);
    const [, major, minor] = /^(\d+)\.(\d+)/.exec(typeof version === 'string' ? version : '') ?? [];
    this.version = [Number(major ?? 0), Number(minor ?? 0)];
    const params = { username: this.username, password: this.password };
    const session = await this.post({ jsonrpc: '2.0', method: 'user.login', params, id: 1 }, limits);
    if (typeof session !== 'string' || !session) {
      throw new Error('Zabbix authentication failed: missing session ID');
    }
    this.sessionId = session;
    return session;
  }

  private isAtLeast(major: number, minor: number): boolean {
    return this.version[0] > major || (this.version[0] === major && this.version[1] >= minor);
  }

  private async apiRequest(method: string, params: UnknownRecord, limits: CallLimits): Promise<unknown> {
    const send = (session: string): Promise<unknown> => {
      const request = { jsonrpc: '2.0' as const, method, params, id: Date.now() };
      // 7.2 removed the `auth` field. Older servers keep it: some web servers in front of them do not
      // pass the Authorization header on.
      return this.isAtLeast(7, 2)
        ? this.post(request, limits, { Authorization: `Bearer ${session}` })
        : this.post({ ...request, auth: session }, limits);
    };
    const session = this.sessionId;
    if (!session) {
      return send(await this.authenticate(limits));
    }
    try {
      return await send(session);
    } catch (error) {
      if (!(error instanceof ZabbixApiError) || !error.sessionEnded) {
        throw error;
      }
      // Another call may have logged in again meanwhile.
      if (this.sessionId === session) {
        this.sessionId = null;
      }
      return send(this.sessionId ?? (await this.authenticate(limits)));
    }
  }

  private async post(
    payload: JsonRpcRequest<UnknownRecord>,
    limits: CallLimits,
    sessionHeader: Record<string, string> = {},
  ): Promise<unknown> {
    let reply;
    try {
      reply = await boundedFetch(
        this.endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json-rpc', ...sessionHeader },
          body: JSON.stringify(payload),
        },
        { ...limits, deadlineMs: CALL_DEADLINE_MS, maxBytes: MAX_RESPONSE_BYTES },
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Zabbix ${payload.method} failed: ${reason}`, { cause: error });
    }

    // A request can carry the password (user.login) or a session ID, and a 307 or 308 asks for it to be
    // sent again wherever its Location points. That would carry them past the check in
    // resolveZabbixConfig, so a redirect is refused instead of followed.
    if (reply.status >= 300 && reply.status < 400) {
      throw new Error(
        `Zabbix answered HTTP ${reply.status} with a redirect, which is not followed because the request carries credentials. ` +
          'Set the base URL to the address the Zabbix API answers at directly.',
      );
    }
    if (!reply.ok) {
      throw new Error(`Zabbix HTTP error: ${reply.status}`);
    }

    let data: unknown;
    try {
      data = JSON.parse(reply.text(), (key, value: unknown) => {
        if (key === '__proto__') {
          return undefined;
        }
        return typeof value === 'string' && value.length > MAX_FIELD_LENGTH
          ? `${value.slice(0, MAX_FIELD_LENGTH)}… [${value.length - MAX_FIELD_LENGTH} more characters]`
          : value;
      });
    } catch {
      data = undefined;
    }
    if (!isRecord(data)) {
      throw new Error('Zabbix answered with something other than a JSON-RPC response; check the base URL');
    }
    if (isRecord(data.error)) {
      throw new ZabbixApiError(data.error);
    }
    if (data.result === undefined) {
      throw new Error('Zabbix API returned no result');
    }
    return data.result;
  }
}

export const DEFAULT_ZABBIX_BASE_URL = 'http://localhost:8080';
const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443' };

/**
 * Parse a Zabbix base URL, refusing what can never be a safe destination for credentials: anything
 * that is not an absolute http(s) URL, userinfo, and a host ending in a dot.
 *
 * The trailing dot is REFUSED rather than normalised away. `zabbix.example.` and `zabbix.example`
 * resolve alike in DNS, but they are different names to TLS certificate matching, to virtual-host
 * routing and to any proxy keyed on the Host header, so treating them as one server would let a
 * caller reach a different backend than the operator named.
 *
 * `label` names the input in the message; the input itself is never echoed, because a URL with
 * userinfo carries a secret and a malformed one may be a secret pasted into the wrong field.
 */
function parseZabbixUrl(url: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Zabbix ${label} is not a valid absolute URL`);
  }
  if (!DEFAULT_PORTS[parsed.protocol]) {
    throw new Error(`Zabbix ${label} must use http or https`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      `Zabbix ${label} must not contain a user name or password; pass credentials as the username and password arguments`,
    );
  }
  if (!parsed.hostname) {
    throw new Error(`Zabbix ${label} has no host`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`Zabbix ${label} must not have a query or a fragment`);
  }
  if (parsed.hostname.endsWith('.')) {
    throw new Error(`Zabbix ${label} must not end its host name with a dot; name the host exactly as configured`);
  }
  return parsed;
}

/**
 * The origin a request to `url` goes to: scheme and host lower-cased (the WHATWG parser does both)
 * and the port written out even when it is the scheme's default, so `HTTPS://Z.Example:443/x` and
 * `https://z.example/y` share the origin `https://z.example:443`. Throws as parseZabbixUrl does.
 */
export function normalisedOrigin(url: string, label: string): string {
  const parsed = parseZabbixUrl(url, label);
  return `${parsed.protocol}//${parsed.hostname}:${parsed.port || DEFAULT_PORTS[parsed.protocol]}`;
}

/**
 * The whole base URL, normalised: the origin as above, then the path with dot segments resolved (the
 * parser does that) and trailing slashes dropped. The endpoint is built from this form, so two base
 * URLs that are equal here send the request to the same place.
 */
export function normalisedBaseUrl(url: string, label: string): string {
  const parsed = parseZabbixUrl(url, label);
  const path = trimTrailingSlashes(parsed.pathname);
  return `${normalisedOrigin(url, label)}${path}`;
}

function sameBaseUrl(left: string, right: string): boolean {
  try {
    return normalisedBaseUrl(left, 'baseUrl') === normalisedBaseUrl(right, 'base URL');
  } catch {
    return false;
  }
}

/** The JSON-RPC endpoint the client posts to. */
function endpointFor(baseUrl: string): string {
  return `${normalisedBaseUrl(baseUrl, 'base URL')}/api_jsonrpc.php`;
}

/**
 * Resolve where a Zabbix call goes and with which credentials, refusing before any network I/O a
 * combination that would send the server's credentials somewhere the operator did not configure.
 *
 * THE RULE. `baseUrl` is written by the caller (the model); `ZABBIX_USERNAME` and `ZABBIX_PASSWORD`
 * are the operator's. When EITHER credential comes from the environment, the request may only go to
 * ZABBIX_BASE_URL itself (or its documented default when that is unset): a caller-supplied `baseUrl`
 * must equal it after normalisation (case, default port, trailing slash, dot segments). The same
 * ORIGIN is not enough. A path-routed reverse proxy serves unrelated applications under one origin,
 * and the localhost default is a port other local services can share, so a different path could
 * hand the login body to a different application. A caller who supplies BOTH username and password
 * may name any http(s) server, since then nothing of the operator's is sent.
 *
 * Userinfo, a query, a fragment and trailing-dot hosts are refused everywhere.
 */
export function resolveZabbixConfig(args: UnknownRecord): ResolvedZabbixConfig {
  const argUsername = typeof args.username === 'string' && args.username ? args.username : undefined;
  const argPassword = typeof args.password === 'string' && args.password ? args.password : undefined;
  const argBaseUrl = typeof args.baseUrl === 'string' && args.baseUrl ? args.baseUrl : undefined;

  const username = argUsername ?? process.env.ZABBIX_USERNAME;
  if (!username) throw new Error('Zabbix username is required: set ZABBIX_USERNAME or pass username as an argument');

  const password = argPassword ?? process.env.ZABBIX_PASSWORD;
  if (!password) throw new Error('Zabbix password is required: set ZABBIX_PASSWORD or pass password as an argument');

  const credentialsFromEnvironment = argUsername === undefined || argPassword === undefined;
  const envBaseUrl = process.env.ZABBIX_BASE_URL || DEFAULT_ZABBIX_BASE_URL;
  const envLabel = 'base URL (ZABBIX_BASE_URL)';
  const baseUrl = argBaseUrl ?? envBaseUrl;
  const label = argBaseUrl === undefined ? envLabel : 'baseUrl';

  const origin = normalisedOrigin(baseUrl, label);

  if (credentialsFromEnvironment && argBaseUrl !== undefined) {
    const pinnedOrigin = normalisedOrigin(envBaseUrl, envLabel);
    if (normalisedBaseUrl(argBaseUrl, label) !== normalisedBaseUrl(envBaseUrl, envLabel)) {
      // Only origins are named: a path can carry something the operator did not mean to print, and the
      // origins are enough to see which server was asked for.
      const where =
        origin === pinnedOrigin
          ? `has the configured origin ${pinnedOrigin} but a different path`
          : `origin ${origin} does not match the configured ZABBIX_BASE_URL origin ${pinnedOrigin}`;
      throw new Error(
        `Zabbix baseUrl ${where}. ` +
          'Credentials from the server environment (ZABBIX_USERNAME, ZABBIX_PASSWORD) are only sent to ZABBIX_BASE_URL itself; ' +
          'omit baseUrl to use it, or pass both username and password as arguments to query a different Zabbix server. ' +
          'No request was sent.',
      );
    }
  }

  // Compared normalised, so naming the configured server in another spelling is not another server.
  // An operator's malformed ZABBIX_BASE_URL names no server, so nothing the call names can equal it.
  const callerChosen = argBaseUrl !== undefined && !sameBaseUrl(argBaseUrl, envBaseUrl);
  return { baseUrl, username, password, callerChosen };
}

const MAX_CLIENTS = 32;
const CLIENT_IDLE_MS = 30 * 60_000;

interface KeptClient extends ZabbixClientConfig {
  client: ZabbixApiClient;
  usedAt: number;
}

/** Clients with their sessions, least recently used first. */
let clients: KeptClient[] = [];
let sweeper: NodeJS.Timeout | undefined;

export function getZabbixClient({ baseUrl, username, password }: ZabbixClientConfig): ZabbixApiClient {
  dropIdleClients();
  const endpoint = normalisedBaseUrl(baseUrl, 'base URL');
  const known = clients.find(
    (kept) => kept.baseUrl === endpoint && kept.username === username && kept.password === password,
  );
  const client = known?.client ?? new ZabbixApiClient({ baseUrl, username, password });
  clients = clients.filter((kept) => kept !== known).slice(-(MAX_CLIENTS - 1));
  clients.push({ client, baseUrl: endpoint, username, password, usedAt: Date.now() });
  sweeper ??= setInterval(dropIdleClients, 60_000).unref();
  return client;
}

function dropIdleClients(): void {
  const now = Date.now();
  clients = clients.filter(({ usedAt }) => now - usedAt < CLIENT_IDLE_MS);
  if (!clients.length) {
    clearInterval(sweeper);
    sweeper = undefined;
  }
}

/** For tests. */
export function keptClientCount(): number {
  return clients.length;
}

const UNIT_SECONDS: Record<string, number> = { h: 3600, d: 86400, w: 604800, m: 2592000, y: 31536000 };
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * A point in time as Unix seconds, or undefined when none is given. Anything it does not know is an
 * error: a guess would answer about another period than the one asked for.
 */
export function parseTime(value: string | undefined, label: string): number | undefined {
  if (!value) {
    return undefined;
  }
  const text = value.trim();
  const now = Math.floor(Date.now() / 1000);
  if (text === 'now') {
    return now;
  }
  const relative = /^(\d{1,6})([hdwmy])$/.exec(text);
  if (relative) {
    return Math.max(0, now - Number(relative[1]) * UNIT_SECONDS[relative[2]!]!);
  }
  if (/^\d{9,10}$/.test(text)) {
    return Number(text);
  }
  const date = DATE_TIME.exec(text);
  const parsed = date ? Date.parse(text) : Number.NaN;
  if (date && !Number.isNaN(parsed)) {
    const [, year, month, day] = date;
    // Date.parse reads 30 February as 2 March.
    if (new Date(`${year}-${month}-${day}T00:00:00Z`).getUTCDate() === Number(day)) {
      return Math.floor(parsed / 1000);
    }
  }
  throw new Error(
    `${label} is not a time this tool knows. Use an ISO 8601 date or time such as 2026-01-31 or 2026-01-31T08:00:00Z, ` +
      'Unix seconds, now, or a time ago such as 6h, 2d, 1w, 3m (30-day months) or 1y.',
  );
}
