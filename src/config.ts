import type { HttpSessionLimits } from './types';

export type TransportMode = 'stdio' | 'http' | 'amqp';

export interface OAuthConfig {
  enabled: boolean;
  realm: string;
  protectedEndpoints: string[];
  supportedScopes: string[];
  authorizationServer: string | null;
  introspectionEndpoint: string | null;
  clientId: string | null;
  clientSecret: string | null;
  resourceServerUri: string;
  /**
   * Expected audience. UNSET means audience is not checked — see validateAudience in
   * src/runtime/oauth.ts for why that cannot simply default to resourceServerUri.
   */
  audience: string | null;
  /** The only OAuth clients whose tokens are accepted. Null accepts a token issued to any client. */
  allowedClientIds: string[] | null;
  /** Expected issuer. Defaults to authorizationServer, which is the same value by definition. */
  validateIssuer: boolean;
  tokenCacheTtl: number;
  requireHttps: boolean;
}

export interface AmqpRuntimeConfig {
  enabled: boolean;
  url: string;
  exchange: string;
  queuePrefix: string;
  prefetch: number;
  reconnectDelay: number;
  maxReconnectAttempts: number;
  messageTTL: number;
  queueTTL: number;
  autoRecoveryEnabled: boolean;
  recoveryRetryInterval: number;
  recoveryMaxRetries: number;
  recoveryBackoffMultiplier: number;
  recoveryMaxRetryInterval: number;
}

/**
 * Discovery-claim export.
 *
 * DEFAULT OFF, and that is not timidity. Enabling this ships what the probes found to a collector
 * off this host, so it grants a capability rather than tuning one, and a feature that starts
 * sending inventory somewhere the moment it is installed is the wrong default for a tool an
 * operator points at their own estate.
 *
 * The semantic-convention version is NOT here. It is pinned in code as CLAIM_SEMCONV_VERSION,
 * because a pin is exactly what the design calls for: if two deployments ran different
 * conventions, one attribute rename would split a single entity into two across them. Making it
 * per-deployment would hand an operator a knob whose only use is to break identity joins.
 */
export interface DiscoveryClaimsConfig {
  enabled: boolean;
  /** OTLP base endpoint. `v1/logs` is resolved RELATIVE to it, so a mount prefix survives. */
  endpoint: string | null;
  /** A per-signal logs endpoint, used verbatim when set. Wins over `endpoint`. */
  logsEndpoint: string | null;
  /** Bounds an awaited export. The default for fetch is none at all, which leaks the request. */
  exportTimeoutMs: number;
}

export interface AppConfig {
  nodeEnv: string;
  transportModes: TransportMode[];
  port: number;
  host: string;
  /** HTTP_ALLOWED_HOSTS: null when unset, so the bind address decides; ['*'] turns the check off. */
  allowedHosts: string[] | null;
  /** HTTP_ALLOWED_ORIGINS: null when unset, so the Host check decides; ['*'] turns the check off. */
  allowedOrigins: string[] | null;
  /** HTTP_SESSION_IDLE_TIMEOUT_MS and HTTP_MAX_SESSIONS. */
  sessionLimits: HttpSessionLimits;
  pluginsRoot: string;
  dataDir: string;
  logLevel: string;
  oauth: OAuthConfig;
  amqp: AmqpRuntimeConfig;
  discoveryClaims: DiscoveryClaimsConfig;
}
