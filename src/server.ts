import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SetLevelRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import type { AppConfig } from './config';
import { bootstrapBuiltinPlugins, getStats, initialize } from './plugins/plugin-registry';
import { attachSessionServer, detachSessionServer } from './plugins/plugin-manager';
import { APP_DESCRIPTION, APP_PACKAGE_NAME, APP_VERSION } from './runtime/metadata';
import { createSetLevelHandler, logAndNotify } from './runtime/logging';
import {
  createOauthMiddlewareFactory,
  createProtectedResourceMetadataHandler,
  logTokenValidationPosture,
} from './runtime/oauth';
import { clearManagedTransports } from './runtime/transport-state';
import { startConfiguredTransports, stopConfiguredTransports, type ManagedTransports } from './transports';
import { createLogger } from './utils';

let serverInstance: McpServer | null = null;
let managedTransports: ManagedTransports | null = null;
let serverInitialization: Promise<McpServer> | null = null;
let processHandlersInstalled = false;

const logger = createLogger('SERVER');

function detectDefaultTransportModes(): Array<'stdio' | 'http' | 'amqp'> {
  const environmentValue = process.env.TRANSPORT_MODE;
  if (environmentValue) {
    return environmentValue
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry): entry is 'stdio' | 'http' | 'amqp' => entry === 'stdio' || entry === 'http' || entry === 'amqp');
  }

  const isContainer = Boolean(
    process.env.DOCKER_CONTAINER || process.env.KUBERNETES_SERVICE_HOST || process.env.container,
  );
  const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (isContainer) {
    return ['http', 'amqp'];
  }
  if (isInteractive) {
    return ['stdio'];
  }
  return ['stdio', 'http'];
}

function serverLog(
  level: 'debug' | 'info' | 'warn' | 'error',
  message: string,
  context?: Record<string, unknown>,
): void {
  if (level === 'error') {
    logger.error(message, context);
    void logAndNotify('error', message, context);
    return;
  }
  if (level === 'warn') {
    logger.warn(message, context);
    void logAndNotify('warning', message, context);
    return;
  }
  if (level === 'debug') {
    logger.debug(message, context);
    void logAndNotify('debug', message, context);
    return;
  }

  logger.info(message, context);
  void logAndNotify('info', message, context);
}

// Parse a numeric env var, falling back to the default when the value is missing OR malformed.
// The plain `parseInt(process.env.X || 'default')` pattern only covers empty/undefined, not a
// set-but-non-numeric value like 'abc', which would otherwise propagate NaN into config.
function parseIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseFloatEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function createAppConfig(): AppConfig {
  const port = parseIntEnv(process.env.HTTP_PORT || process.env.PORT, 6270);

  return {
    nodeEnv: process.env.NODE_ENV || 'development',
    transportModes: detectDefaultTransportModes(),
    port,
    host: process.env.HTTP_HOST || '0.0.0.0',
    pluginsRoot: process.env.PLUGINS_ROOT || 'plugins',
    dataDir: process.env.DATA_DIR || 'data',
    logLevel: process.env.LOG_LEVEL || 'info',
    requireSignatures: /^(1|true)$/i.test(process.env.REQUIRE_SIGNATURES || process.env.PLUGIN_REQUIRE_SIGNED || ''),
    allowRuntimeDependencies: /^(1|true)$/i.test(process.env.PLUGIN_ALLOW_RUNTIME_DEPS || ''),
    strictCapabilities: /^(1|true)$/i.test(process.env.STRICT_CAPABILITIES || ''),
    strictIntegrity: /^(1|true)$/i.test(process.env.STRICT_INTEGRITY || ''),
    oauth: {
      enabled: process.env.OAUTH_ENABLED === 'true',
      realm: process.env.OAUTH_REALM || 'mcp-open-discovery-3',
      protectedEndpoints: (process.env.OAUTH_PROTECTED_ENDPOINTS || '/mcp').split(',').map((entry) => entry.trim()),
      supportedScopes: (process.env.OAUTH_SUPPORTED_SCOPES || 'mcp:read mcp:tools mcp:resources')
        .split(' ')
        .filter(Boolean),
      authorizationServer: process.env.OAUTH_AUTHORIZATION_SERVER || null,
      introspectionEndpoint: process.env.OAUTH_INTROSPECTION_ENDPOINT || null,
      clientId: process.env.OAUTH_CLIENT_ID || null,
      clientSecret: process.env.OAUTH_CLIENT_SECRET || null,
      resourceServerUri: process.env.OAUTH_RESOURCE_SERVER_URI || `http://localhost:${port}`,
      // UNSET means the audience is not checked. It deliberately does NOT default to
      // resourceServerUri: Keycloak omits the resource URI from `aud` unless an audience mapper is
      // configured, so inferring it would reject every real token. See validateAudience.
      audience: process.env.OAUTH_AUDIENCE || null,
      // On by default — the issuer needs no upstream configuration and equals authorizationServer
      // by definition. Escape hatch for an AS whose introspection reports a different issuer form.
      validateIssuer: !/^(0|false|no|off)$/i.test(process.env.OAUTH_VALIDATE_ISSUER || ''),
      tokenCacheTtl: parseIntEnv(process.env.OAUTH_TOKEN_CACHE_TTL, 300),
      requireHttps: process.env.NODE_ENV === 'production',
    },
    amqp: {
      enabled: process.env.AMQP_ENABLED !== 'false',
      url: process.env.AMQP_URL || 'amqp://guest:guest@localhost:5672',
      exchange: process.env.AMQP_EXCHANGE || 'mcp-open-discovery-3.notifications',
      queuePrefix: process.env.AMQP_QUEUE_PREFIX || 'mcp-open-discovery-3.discovery',
      prefetch: parseIntEnv(process.env.AMQP_PREFETCH_COUNT, 1),
      reconnectDelay: parseIntEnv(process.env.AMQP_RECONNECT_DELAY, 5000),
      maxReconnectAttempts: parseIntEnv(process.env.AMQP_MAX_RETRY_ATTEMPTS, 10),
      messageTTL: parseIntEnv(process.env.AMQP_MESSAGE_TTL, 3600000),
      queueTTL: parseIntEnv(process.env.AMQP_QUEUE_TTL, 7200000),
      autoRecoveryEnabled: process.env.AMQP_AUTO_RECOVERY !== 'false',
      recoveryRetryInterval: parseIntEnv(
        process.env.AMQP_RECOVERY_RETRY_INTERVAL || process.env.AMQP_RETRY_INTERVAL,
        30000,
      ),
      // -1 is a valid sentinel meaning "infinite retries" — do not clamp it.
      recoveryMaxRetries: parseIntEnv(process.env.AMQP_RECOVERY_MAX_RETRIES, -1),
      recoveryBackoffMultiplier:
        process.env.AMQP_EXPONENTIAL_BACKOFF === 'false'
          ? 1
          : parseFloatEnv(process.env.AMQP_RECOVERY_BACKOFF_MULTIPLIER, 1.5),
      recoveryMaxRetryInterval: parseIntEnv(
        process.env.AMQP_RECOVERY_MAX_RETRY_INTERVAL || process.env.AMQP_MAX_RETRY_INTERVAL,
        300000,
      ),
    },
  };
}

function buildServerShell(): McpServer {
  return new McpServer(
    {
      name: APP_PACKAGE_NAME,
      version: APP_VERSION,
      description: APP_DESCRIPTION,
    },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: { listChanged: true },
        prompts: { listChanged: true },
        logging: {},
      },
    },
  );
}

/**
 * Create a server bound to a single transport.
 *
 * The MCP SDK refuses to connect one server to two transports — the shared
 * instance reuse its advisories describe — so every connection gets its own.
 * Plugin bootstrap stays one-time via createMcpServer(); this only replays the
 * already-loaded capabilities onto the new instance, so it is cheap per session.
 */
export async function createSessionServer(): Promise<McpServer> {
  await createMcpServer();

  const server = buildServerShell();
  server.server.setRequestHandler(SetLevelRequestSchema, createSetLevelHandler() as never);
  await attachSessionServer(server);
  return server;
}

/** Release a session server once its transport has closed. */
export function releaseSessionServer(server: McpServer): void {
  detachSessionServer(server);
}

export async function createMcpServer(): Promise<McpServer> {
  if (serverInstance) {
    return serverInstance;
  }

  if (serverInitialization) {
    return serverInitialization;
  }

  serverInitialization = (async () => {
    // The template server. It carries the canonical registration state and is
    // deliberately never connected to a transport; sessions replay from it.
    const server = buildServerShell();

    server.server.setRequestHandler(SetLevelRequestSchema, createSetLevelHandler() as never);
    await initialize(server);
    await bootstrapBuiltinPlugins();

    serverInstance = server;
    return server;
  })();

  try {
    return await serverInitialization;
  } catch (error) {
    serverInitialization = null;
    throw error;
  }
}

export async function startServer(config: AppConfig = createAppConfig()): Promise<{
  server: McpServer;
  stats: ReturnType<typeof getStats>;
}> {
  serverLog('info', 'Starting typed MCP Open Discovery runtime', {
    transportModes: config.transportModes,
    oauthEnabled: config.oauth.enabled,
    amqpEnabled: config.amqp.enabled,
  });
  // Which token checks are actually in force, stated once. A gap nobody can see is one nobody
  // closes, and "audience is not validated" is exactly that kind of gap.
  logTokenValidationPosture(config.oauth);

  // Bootstrap plugins once. The returned template carries the canonical
  // registration state; transports get a factory so each connection gets its
  // own server instance rather than sharing this one.
  const server = await createMcpServer();
  const started = await startConfiguredTransports(
    { create: createSessionServer, release: releaseSessionServer },
    config,
    {
      oauthMiddleware: createOauthMiddlewareFactory(config.oauth),
      protectedResourceMetadataHandler: createProtectedResourceMetadataHandler(config.oauth),
    },
  );
  managedTransports = started.managed;

  if (!started.results.transports.some((result) => result.started)) {
    throw new Error('No transports could be started');
  }

  return {
    server,
    stats: getStats(),
  };
}

export async function stopServer(): Promise<void> {
  if (!managedTransports) {
    clearManagedTransports();
    return;
  }

  await stopConfiguredTransports(managedTransports);
  managedTransports = null;
}

export function installProcessHandlers(): void {
  if (processHandlersInstalled) {
    return;
  }

  processHandlersInstalled = true;

  const shutdown = async (signal: string, exitCode = 0): Promise<void> => {
    try {
      serverLog('info', 'Received shutdown signal', { signal });
      // Bound the stop so a hung transport cannot block SIGTERM shutdown forever. The timeout
      // RESOLVES (does not reject), so we still exit with the intended code. Transport stops
      // are already best-effort, so reaching the catch below should be reserved for unexpected
      // fatal errors, which correctly exit non-zero.
      const SHUTDOWN_TIMEOUT_MS = 10000;
      let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => {
        shutdownTimer = setTimeout(() => {
          serverLog('warn', 'Graceful shutdown timed out; exiting anyway', { signal });
          resolve();
        }, SHUTDOWN_TIMEOUT_MS);
      });
      try {
        await Promise.race([stopServer(), timeout]);
      } finally {
        if (shutdownTimer) {
          clearTimeout(shutdownTimer);
        }
      }
      process.exit(exitCode);
    } catch (error) {
      serverLog('error', 'Error during graceful shutdown', {
        signal,
        error: error instanceof Error ? error.message : String(error),
      });
      process.exit(1);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('uncaughtException', (error) => {
    serverLog('error', 'Uncaught exception', {
      error: error.message,
      stack: error.stack,
    });
    void shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (reason) => {
    serverLog('error', 'Unhandled rejection', {
      reason: reason instanceof Error ? reason.message : String(reason),
      stack: reason instanceof Error ? reason.stack : undefined,
    });
    void shutdown('unhandledRejection', 1);
  });
}

export async function runServerAsMain(config: AppConfig = createAppConfig()): Promise<void> {
  installProcessHandlers();
  const { stats } = await startServer(config);
  serverLog('info', 'Typed MCP Open Discovery runtime started', {
    transportModes: config.transportModes,
    registry: stats,
  });
}

export function getServerInstance(): McpServer | null {
  return serverInstance;
}

export function getManagedTransports(): ManagedTransports | null {
  return managedTransports;
}
