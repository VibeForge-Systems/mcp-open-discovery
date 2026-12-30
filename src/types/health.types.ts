import type { PluginRegistryStats } from './lifecycle.types';

export type AmqpRecoveryState = 'disabled' | 'idle' | 'waiting' | 'attempting' | 'stopped';

// Optional fields are declared `?: T | undefined` so that under exactOptionalPropertyTypes the
// runtime may explicitly set them to undefined (e.g. clearing nextRetryAt) as well as omit them.
export interface AmqpRecoveryStatus {
  enabled: boolean;
  state: AmqpRecoveryState;
  retryCount: number;
  maxRetries?: number | undefined;
  retryIntervalMs?: number | undefined;
  maxRetryIntervalMs?: number | undefined;
  backoffMultiplier?: number | undefined;
  nextRetryAt?: string | undefined;
  lastAttemptAt?: string | undefined;
  lastError?: string | undefined;
}

/** What /health says of an AMQP error, in place of its text. */
export type AmqpErrorKind =
  'access-refused' | 'connection-refused' | 'connection-lost' | 'host-not-found' | 'timed-out' | 'tls-failed' | 'other';

export interface AmqpStatus {
  enabled: boolean;
  connected: boolean;
  exchange?: string | undefined;
  queuePrefix?: string | undefined;
  error?: string | undefined;
  recovery?: AmqpRecoveryStatus | undefined;
}

/**
 * The plugin sandbox, as three synchronous facts.
 *
 * SYNC GETTERS ONLY, and that is a constraint rather than a description. This is built for the
 * /health probe, which a caller on this host reads without a token, so the obvious richer answer — ask the child what it is holding —
 * is refused: `listChildTools()` is an async IPC round trip with a 60s default timeout, and wiring
 * it here would let anyone who can reach /health make a request of the contained process, and hold
 * a health handler open for a minute while doing it.
 */
export interface SandboxHealth {
  /** Whether a sandbox child is currently alive. False when this deployment routes nothing. */
  running: boolean;
  pid: number | null;
  /** How many plugins the host is currently proxying into it. */
  activePlugins: number;
}

/** The detailed body. A caller who is neither on this host nor signed in is sent its `status` alone. */
export interface HealthResponse {
  status: 'healthy' | 'degraded' | 'unhealthy';
  version: string;
  registry: PluginRegistryStats;
  uptime: number;
  timestamp: string;
  oauth: {
    enabled: boolean;
    realm: string;
    protectedEndpoints: string[];
  };
  /** Absent when the HTTP transport is not running. */
  http?: { openSessions: number } | undefined;
  amqp?: AmqpStatus | undefined;
  sandbox: SandboxHealth;
}
