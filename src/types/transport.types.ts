export type TransportMode = 'stdio' | 'http' | 'amqp';

export interface BaseTransportConfig {
  enabled: boolean;
  mode: TransportMode;
}

export interface StdioTransportConfig extends BaseTransportConfig {
  mode: 'stdio';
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
  create(): Promise<import('@modelcontextprotocol/sdk/server/mcp.js').McpServer>;
  release?(server: import('@modelcontextprotocol/sdk/server/mcp.js').McpServer): void;
}
