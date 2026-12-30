import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandler } from 'express';

import { clearManagedTransports, setManagedTransports } from '../../runtime/transport-state';
import { APP_VERSION } from '../../runtime/metadata';
import type {
  AmqpStatus,
  AmqpTransportConfig,
  HealthResponse,
  HttpTransportConfig,
  McpServerFactory,
  TransportManagerResult,
  TransportMode,
  TransportStartResult,
} from '../../types';
import type { AppConfig } from '../../config';
import { createLogger } from '../../utils';
import { getStats } from '../../plugins/plugin-registry';
import { sandboxStatus } from '../../plugins/plugin-tier-runtime';
import {
  createAmqpRuntime,
  getAmqpTransportStatus,
  startAmqpTransport,
  type AmqpTransportRuntime,
} from '../amqp/amqp-transport';
import { describeAmqpHealth } from './health-disclosure';
import {
  startStreamableHttpTransport,
  stopStreamableHttpTransport,
  type HttpTransportRuntime,
  type OAuthMiddlewareFactory,
} from './streamable-http-transport';

const logger = createLogger('TRANSPORT_MANAGER');

/** The one path that serves MCP, and so the one OAuth protects. */
const MCP_PATH = '/mcp';

export interface EnvironmentInfo {
  isContainer: boolean;
  isInteractive: boolean;
  nodeEnv: string;
  transportMode?: string | undefined;
}

export interface ManagedTransports {
  stdioTransport?: StdioServerTransport;
  // The server bound to the stdio transport, held so shutdown can release it.
  stdioServer?: McpServer | undefined;
  http?: HttpTransportRuntime;
  amqpRuntime?: AmqpTransportRuntime;
  startedModes: TransportMode[];
  serverFactory?: McpServerFactory;
}

export interface StartTransportOptions {
  oauthMiddleware?: OAuthMiddlewareFactory | null;
  protectedResourceMetadataHandler?: RequestHandler | null;
  amqpRuntime?: AmqpTransportRuntime;
}

/**
 * True inside this project's image, which sets DOCKER_CONTAINER. The one predicate both the default
 * transports and the default HTTP_HOST in src/server.ts are derived from.
 *
 * THE IMAGE'S OWN MARKER AND NOTHING ELSE. `container`, which podman sets, is also set inside a
 * toolbox or distrobox, where an MCP client launches the server over stdio on the host's own
 * network, and KUBERNETES_SERVICE_HOST is set in every pod, whatever it runs.
 */
export function isContainerEnvironment(): boolean {
  return Boolean(process.env.DOCKER_CONTAINER);
}

function detectEnvironment(): EnvironmentInfo {
  const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  return {
    isContainer: isContainerEnvironment(),
    isInteractive,
    nodeEnv: process.env.NODE_ENV || 'development',
    transportMode: process.env.TRANSPORT_MODE,
  };
}

export function determineEnabledTransports(
  config: Pick<AppConfig, 'transportModes'>,
  environment = detectEnvironment(),
): TransportMode[] {
  if (config.transportModes.length > 0) {
    return config.transportModes;
  }
  if (environment.transportMode) {
    return environment.transportMode
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry): entry is TransportMode => entry === 'stdio' || entry === 'http' || entry === 'amqp');
  }
  if (environment.isContainer) {
    return ['http', 'amqp'];
  }
  // stdio alone outside the image, with or without a terminal. See detectDefaultTransportModes in
  // src/server.ts: a client launching the server over stdio must not also open an HTTP port.
  return ['stdio'];
}

function buildHealthResponse(
  config: AppConfig,
  amqpStatus: AmqpStatus | undefined,
  http: HttpTransportRuntime | undefined,
): HealthResponse {
  return {
    status: 'healthy',
    version: APP_VERSION,
    registry: getStats(),
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    // Only expose non-sensitive OAuth fields. Never assign the whole config.oauth
    // object here — it carries clientId, clientSecret, and introspectionEndpoint,
    // which res.json() would serialize onto the /health response.
    oauth: {
      enabled: config.oauth.enabled,
      realm: config.oauth.realm,
      protectedEndpoints: config.oauth.enabled ? [MCP_PATH] : [],
    },
    http: http && { openSessions: http.sessionLimiter.size },
    amqp: amqpStatus && describeAmqpHealth(amqpStatus),
    // Three sync getters, never listChildTools(). See SandboxHealth for why a health
    // probe must not be able to turn itself into a request against the contained process.
    sandbox: sandboxStatus(),
  };
}

function createHttpConfig(config: AppConfig): HttpTransportConfig {
  return {
    enabled: true,
    mode: 'http',
    host: config.host,
    port: config.port,
    healthPath: '/health',
    mcpPath: MCP_PATH,
    oauthEnabled: config.oauth.enabled,
    // `?? null` for callers that build the config by hand without these fields: unset, not off.
    allowedHosts: config.allowedHosts ?? null,
    allowedOrigins: config.allowedOrigins ?? null,
    allowUnauthenticated: config.allowUnauthenticated ?? false,
    unauthenticatedLevel: config.toolLevels?.httpUnauthenticated ?? null,
    sessionLimits: config.sessionLimits,
    requestLimits: config.requestLimits,
  };
}

function createAmqpConfig(config: AppConfig): AmqpTransportConfig {
  return {
    enabled: config.amqp.enabled,
    mode: 'amqp',
    url: config.amqp.url,
    exchange: config.amqp.exchange,
    queuePrefix: config.amqp.queuePrefix,
    prefetch: config.amqp.prefetch,
    reconnectDelay: config.amqp.reconnectDelay,
    maxReconnectAttempts: config.amqp.maxReconnectAttempts,
    messageTTL: config.amqp.messageTTL,
    queueTTL: config.amqp.queueTTL,
    autoRecoveryEnabled: config.amqp.autoRecoveryEnabled,
    recoveryRetryInterval: config.amqp.recoveryRetryInterval,
    recoveryMaxRetries: config.amqp.recoveryMaxRetries,
    recoveryBackoffMultiplier: config.amqp.recoveryBackoffMultiplier,
    recoveryMaxRetryInterval: config.amqp.recoveryMaxRetryInterval,
  };
}

export async function startConfiguredTransports(
  serverFactory: McpServerFactory,
  config: AppConfig,
  options: StartTransportOptions = {},
): Promise<{ results: TransportManagerResult; managed: ManagedTransports }> {
  const enabled = determineEnabledTransports(config);
  const results: TransportStartResult[] = [];
  const managed: ManagedTransports = {
    amqpRuntime: options.amqpRuntime ?? createAmqpRuntime(),
    startedModes: [],
    serverFactory,
  };

  // If a later transport throws, everything started so far must still be torn
  // down: the exception escapes before `managed` is returned, so the caller has
  // no handle to stop it and any server already created would never be released.
  try {
    for (const mode of enabled) {
      if (mode === 'stdio') {
        const transport = new StdioServerTransport();
        // stdio gets its own server for the same reason HTTP sessions do: one
        // server instance may be bound to exactly one transport.
        const stdioServer = await serverFactory.create('stdio');
        await stdioServer.connect(transport);
        managed.stdioTransport = transport;
        managed.stdioServer = stdioServer;
        results.push({ mode: 'stdio', started: true, details: 'Stdio transport connected' });
        managed.startedModes.push('stdio');
        continue;
      }

      if (mode === 'http') {
        const http = await startStreamableHttpTransport(serverFactory, createHttpConfig(config), {
          oauthMiddleware: options.oauthMiddleware ?? null,
          protectedResourceMetadataHandler: options.protectedResourceMetadataHandler ?? null,
          authorizationServer: config.oauth.authorizationServer,
          getHealthResponse: () =>
            buildHealthResponse(config, getAmqpTransportStatus(managed.amqpRuntime), managed.http),
        });
        managed.http = http.runtime;
        results.push(http.result);
        managed.startedModes.push('http');
        continue;
      }

      if (mode === 'amqp') {
        const amqpResult = await startAmqpTransport(serverFactory, createAmqpConfig(config), managed.amqpRuntime);
        results.push(amqpResult);
        if (amqpResult.started) {
          managed.startedModes.push('amqp');
        }
      }
    }
  } catch (error) {
    await stopConfiguredTransports(managed).catch(() => undefined);
    throw error;
  }

  setManagedTransports(managed);

  logger.info('Transport startup complete', {
    enabled,
    started: results.filter((result) => result.started).map((result) => result.mode),
    failed: results.filter((result) => !result.started).map((result) => ({ mode: result.mode, error: result.error })),
  });

  return { results: { transports: results }, managed };
}

export async function stopConfiguredTransports(managed: ManagedTransports): Promise<void> {
  // startConfiguredTransports returns { results, managed }. Being handed that wrapper instead
  // of its .managed leaves every branch below falsy, so shutdown becomes a silent no-op and the
  // listening socket stays bound — a failure mode with no error and no log. TypeScript catches
  // it in src/, but the JS test suite and any downstream JS consumer get no such check, so
  // detect and unwrap rather than fail quietly.
  const wrapper = managed as ManagedTransports & { managed?: ManagedTransports };
  if (wrapper?.managed && !wrapper.http && !wrapper.stdioTransport) {
    logger.warn(
      'stopConfiguredTransports was passed the startConfiguredTransports result object; unwrapping .managed. ' +
        'Pass `started.managed` — without this the transports would not have been stopped.',
    );
    managed = wrapper.managed;
  }

  // Each transport stop is best-effort: one failing stop (e.g. an AMQP close() rejecting on a
  // dead broker) must neither throw nor skip the other stops, so a graceful shutdown still
  // completes and exits with the intended code.
  if (managed.http) {
    try {
      await stopStreamableHttpTransport(managed.http);
    } catch (error) {
      logger.warn('Error stopping HTTP transport during shutdown', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (managed.stdioTransport) {
    try {
      try {
        await managed.stdioTransport.close();
      } finally {
        // finally: a rejecting close must not skip the release.
        if (managed.stdioServer) {
          managed.serverFactory?.release?.(managed.stdioServer);
          managed.stdioServer = undefined;
        }
      }
    } catch (error) {
      logger.warn('Error closing stdio transport during shutdown', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (managed.amqpRuntime?.stop) {
    try {
      await managed.amqpRuntime.stop();
    } catch (error) {
      logger.warn('Error stopping AMQP transport during shutdown', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  clearManagedTransports();
}

export function getTransportStatus(
  config: AppConfig,
  managed: ManagedTransports = { startedModes: [] },
): {
  environment: EnvironmentInfo;
  health: HealthResponse;
  active: TransportMode[];
} {
  const environment = detectEnvironment();
  const active = [...new Set(managed.startedModes ?? [])];

  return {
    environment,
    health: buildHealthResponse(config, getAmqpTransportStatus(managed.amqpRuntime), managed.http),
    active,
  };
}
