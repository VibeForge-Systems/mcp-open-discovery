import type { ToolLevel } from '../tool-levels/levels';

export type TransportMode = 'stdio' | 'http' | 'amqp';

export interface BaseTransportConfig {
  enabled: boolean;
  mode: TransportMode;
}

export interface StdioTransportConfig extends BaseTransportConfig {
  mode: 'stdio';
}

/**
 * How long an unused HTTP session is kept, and how many may be open at once.
 *
 * WHY BOTH. The SDK ends a session when the client sends DELETE or when the server closes its
 * transport, and at no other time. A client that goes away without a DELETE leaves its transport,
 * and an McpServer carrying every active plugin's registrations, until the process stops. The
 * timeout collects those. The cap bounds what a client can do between two sweeps by opening
 * sessions faster than they age.
 */
export interface HttpSessionLimits {
  /** Close a session this long after its last response ended. 0 keeps it until the client ends it. */
  idleTimeoutMs: number;
  /** The most sessions open at once. 0 means no cap. */
  maxSessions: number;
}

/** What one request, and all of them together, may cost. 0 turns a limit off. */
export interface HttpRequestLimits {
  /** The largest request body read. A larger one is answered 413. */
  maxBodyBytes: number;
  /** The most POST requests to the MCP path in progress at once. */
  maxConcurrentRequests: number;
  /** The most of those without a session, each of which builds a server of its own. */
  maxStatelessRequests: number;
}

export interface HttpTransportConfig extends BaseTransportConfig {
  mode: 'http';
  host: string;
  port: number;
  healthPath: string;
  mcpPath: string;
  oauthEnabled: boolean;
  /**
   * HTTP_ALLOWED_HOSTS as parsed: null when unset, ['*'] when turned off. See
   * src/transports/core/http-request-validation.ts for what the transport does with each.
   */
  allowedHosts?: string[] | null;
  /** HTTP_ALLOWED_ORIGINS as parsed: null when unset, ['*'] when turned off. */
  allowedOrigins?: string[] | null;
  /** Serve /mcp without a token on a bind wider than loopback. Off, starting such a transport fails. */
  allowUnauthenticated?: boolean;
  /** HTTP_UNAUTHENTICATED_LEVEL. Null or absent when it is unset: see unauthenticatedHttpLevel. */
  unauthenticatedLevel?: ToolLevel | null;
  /** HTTP_SESSION_IDLE_TIMEOUT_MS and HTTP_MAX_SESSIONS. Absent, the transport uses its defaults. */
  sessionLimits?: HttpSessionLimits | undefined;
  requestLimits?: HttpRequestLimits | undefined;
}

export interface AmqpTransportConfig extends BaseTransportConfig {
  mode: 'amqp';
  url: string;
  exchange: string;
  queuePrefix: string;
  prefetch?: number;
  reconnectDelay?: number;
  maxReconnectAttempts?: number;
  messageTTL?: number;
  queueTTL?: number;
  autoRecoveryEnabled?: boolean;
  recoveryRetryInterval?: number;
  recoveryMaxRetries?: number;
  recoveryBackoffMultiplier?: number;
  recoveryMaxRetryInterval?: number;
}

export type TransportConfig = StdioTransportConfig | HttpTransportConfig | AmqpTransportConfig;

export interface TransportStartResult {
  mode: TransportMode;
  started: boolean;
  details?: string | undefined;
  error?: string | undefined;
}

export interface TransportManagerResult {
  transports: TransportStartResult[];
}

/**
 * Supplies a server per connection.
 *
 * The MCP SDK refuses to bind one server to a second transport — the shared
 * instance reuse behind its cross-client data-leak advisory — so transports
 * must not hold a single server across sessions or reconnects. `create` returns
 * a fresh instance already carrying the active plugin capabilities; `release`
 * lets the owner stop tracking it once its transport has closed.
 */
export interface McpServerFactory {
  /** `transport` is the one the server will be connected to. */
  create(transport?: TransportMode): Promise<import('@modelcontextprotocol/sdk/server/mcp.js').McpServer>;
  release?(server: import('@modelcontextprotocol/sdk/server/mcp.js').McpServer): void;
}
