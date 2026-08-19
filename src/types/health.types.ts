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

export interface AmqpStatus {
  enabled: boolean;
  connected: boolean;
  exchange?: string | undefined;
  queuePrefix?: string | undefined;
  error?: string | undefined;
  recovery?: AmqpRecoveryStatus | undefined;
}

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
  amqp?: AmqpStatus | undefined;
}
