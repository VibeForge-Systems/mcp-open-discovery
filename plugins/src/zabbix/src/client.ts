import type { JsonRpcRequest, JsonRpcResponse, ZabbixClientConfig } from './types';

const clients = new Map<string, ZabbixApiClient>();

type UnknownRecord = Record<string, unknown>;

class ZabbixApiClient {
  private readonly baseUrl: string;
  private readonly username: string;
  private readonly password: string;
  private sessionId: string | null = null;

  constructor(config: ZabbixClientConfig) {
    this.baseUrl = config.baseUrl;
    this.username = config.username;
    this.password = config.password;
  }

  async authenticate(): Promise<void> {
    const payload: JsonRpcRequest<UnknownRecord> = {
      jsonrpc: '2.0',
      method: 'user.login',
      params: {
        username: this.username,
        password: this.password,
      },
      id: 1,
    };
    const data = await this.post<string>(payload);
    if (!data) {
      throw new Error('Zabbix authentication failed: missing session ID');
    }
    this.sessionId = data;
  }

  async apiRequest<T>(method: string, params: UnknownRecord = {}): Promise<T> {
    if (!this.sessionId) {
      await this.authenticate();
    }

    try {
      return await this.post<T>(this.buildRequest(method, params));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('Session') || message.includes('-32602')) {
        this.sessionId = null;
        await this.authenticate();
        return this.post<T>(this.buildRequest(method, params));
      }
      throw error;
    }
  }

  private buildRequest(method: string, params: UnknownRecord): JsonRpcRequest<UnknownRecord> {
    const payload: JsonRpcRequest<UnknownRecord> = {
      jsonrpc: '2.0',
      method,
      params,
      id: Date.now(),
    };

    if (this.sessionId) {
      payload.auth = this.sessionId;
    }

    return payload;
  }

  private async post<T>(payload: JsonRpcRequest<UnknownRecord>): Promise<T> {
    // redirect: 'manual'. Every request carries either the password (user.login) or a session ID
    // (the auth field), and fetch re-sends the body of a 307 or 308 to wherever the Location header
    // points, on any origin. That would carry them past the origin check in resolveZabbixConfig, so a
    // redirect is refused instead of followed. A 301, 302 or 303 turned the POST into a GET without a
    // body, which the JSON-RPC endpoint never answers, so no working setup relied on following one.
    const response = await fetch(endpointFor(this.baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json-rpc' },
      body: JSON.stringify(payload),
      redirect: 'manual',
    });

    if (response.status >= 300 && response.status < 400) {
      throw new Error(
        `Zabbix answered HTTP ${response.status} with a redirect, which is not followed because the request carries credentials. ` +
          'Set the base URL to the address the Zabbix API answers at directly.',
      );
    }

    if (!response.ok) {
      throw new Error(`Zabbix HTTP error: ${response.status} ${response.statusText}`);
    }

    const data = (await response.json()) as JsonRpcResponse<T>;
    if (data.error) {
      throw new Error(`Zabbix API error: ${data.error.message}`);
    }
    if (typeof data.result === 'undefined') {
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
 * parser does that) and trailing slashes dropped, then any query and fragment unchanged. Two base
 * URLs that are equal here send the request to the same endpoint.
 */
export function normalisedBaseUrl(url: string, label: string): string {
  const parsed = parseZabbixUrl(url, label);
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${normalisedOrigin(url, label)}${path}${parsed.search}${parsed.hash}`;
}

/** The JSON-RPC endpoint the client posts to, built exactly as ZabbixApiClient builds it. */
function endpointFor(baseUrl: string): string {
  return `${baseUrl.replace(/\/$/, '')}/api_jsonrpc.php`;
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
 * Both the base URL and the derived endpoint are checked, so string concatenation cannot move the
 * request to another origin after the base URL passed. Userinfo and trailing-dot hosts are refused
 * everywhere.
 */
export function resolveZabbixConfig(args: UnknownRecord): ZabbixClientConfig {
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
  if (normalisedOrigin(endpointFor(baseUrl), label) !== origin) {
    throw new Error(`Zabbix ${label} does not resolve to a single origin`);
  }

  if (credentialsFromEnvironment && argBaseUrl !== undefined) {
    const pinnedOrigin = normalisedOrigin(envBaseUrl, envLabel);
    if (normalisedBaseUrl(argBaseUrl, label) !== normalisedBaseUrl(envBaseUrl, envLabel)) {
      // Only origins are named: a path or query can carry something the operator did not mean to
      // print, and the origins are enough to see which server was asked for.
      const where =
        origin === pinnedOrigin
          ? `has the configured origin ${pinnedOrigin} but a different path or query`
          : `origin ${origin} does not match the configured ZABBIX_BASE_URL origin ${pinnedOrigin}`;
      throw new Error(
        `Zabbix baseUrl ${where}. ` +
          'Credentials from the server environment (ZABBIX_USERNAME, ZABBIX_PASSWORD) are only sent to ZABBIX_BASE_URL itself; ' +
          'omit baseUrl to use it, or pass both username and password as arguments to query a different Zabbix server. ' +
          'No request was sent.',
      );
    }
  }

  return { baseUrl, username, password };
}

export function getZabbixClient(config: ZabbixClientConfig): ZabbixApiClient {
  // JSON-encoded so that no choice of field values can make two configs share a key: with a plain
  // `:` join, a colon inside one field can stand in for the separator.
  const key = JSON.stringify([config.baseUrl, config.username, config.password]);
  let client = clients.get(key);
  if (!client) {
    client = new ZabbixApiClient(config);
    clients.set(key, client);
  }
  return client;
}

export function parseTimeString(value?: string): number | undefined {
  if (!value) {
    return undefined;
  }

  const relative = value.match(/^(\d+)([hdwmy])$/);
  if (relative) {
    const magnitude = Number.parseInt(relative[1] ?? '0', 10);
    const unit = relative[2];
    const multipliers: Record<string, number> = { h: 3600, d: 86400, w: 604800, m: 2592000, y: 31536000 };
    if (!unit) {
      return Math.floor(Date.now() / 1000) - 3600;
    }
    return Math.floor(Date.now() / 1000) - magnitude * (multipliers[unit] ?? 3600);
  }

  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Math.floor(Date.now() / 1000) - 3600 : Math.floor(parsed / 1000);
}
