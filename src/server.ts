import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SetLevelRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import type { AppConfig } from './config';
import { assertInstallSourceSettings } from './plugins/marketplace/archive-download';
import { bootstrapBuiltinPlugins, getStats, initialize } from './plugins/plugin-registry';
import { readClaimsSettings } from './discovery-claims/collector-settings';
import { configureDiscoveryClaims } from './discovery-claims/runtime';
import { attachSessionServer, detachSessionServer } from './plugins/plugin-manager';
import { runHostDeactivationHooks, stopPluginSandbox, type SandboxStopOutcome } from './plugins/plugin-tier-runtime';
import { pinRuntimeRoots, resolveDataDir, resolvePluginsRoot } from './runtime/app-root';
import { APP_DESCRIPTION, APP_PACKAGE_NAME, APP_VERSION } from './runtime/metadata';
import { assertBooleanEnvFlags, booleanEnv, optionalBooleanEnv } from './runtime/boolean-env';
import { createSetLevelHandler, logAndNotify } from './runtime/logging';
import { RejectionBudget } from './runtime/rejection-budget';
import { DEFAULT_INTROSPECTION_TIMEOUT_MS } from './runtime/token-introspection';
import {
  assertOAuthTokenChecks,
  createOauthMiddlewareFactory,
  createProtectedResourceMetadataHandler,
  logTokenValidationPosture,
  parseAllowedClientIds,
} from './runtime/oauth';
import { callerLevelSourceFor, configureToolLevels } from './tool-levels/caller';
import { DEFAULT_CALLER_LEVEL, DEFAULT_TOOL_LEVEL_SETTINGS, parseToolLevel } from './tool-levels/levels';
import { clearManagedTransports } from './runtime/transport-state';
import {
  isContainerEnvironment,
  startConfiguredTransports,
  stopConfiguredTransports,
  type ManagedTransports,
} from './transports';
import { assertAmqpLoginAllowed, assertHttpExposureAllowed, lookupBindAddress } from './transports/core/exposure';
import { parseAllowedHosts, parseAllowedOrigins } from './transports/core/http-request-validation';
import { DEFAULT_HTTP_REQUEST_LIMITS } from './transports/core/request-limits';
import { DEFAULT_HTTP_SESSION_LIMITS, parseHttpLimit } from './transports/core/session-limits';
import type { TransportMode } from './types';
import { createLogger } from './utils';

let serverInstance: McpServer | null = null;
let managedTransports: ManagedTransports | null = null;
let serverInitialization: Promise<McpServer> | null = null;
let processHandlersInstalled = false;

/**
 * WHAT THE LAST SHUTDOWN ACTUALLY DID, IN ORDER.
 *
 * §4.4's ordering is the kind of correctness that is invisible once it works: the sandbox goes down
 * BEFORE the transports stop accepting work, and if someone later swaps those two lines nothing
 * fails loudly — a session simply becomes able to receive a proxied call whose child is already
 * gone. An ordering that is correct but unprovable is one the next person quietly breaks, so the
 * order is recorded here as two timestamps a caller can compare rather than left as code order for
 * a reader to trust.
 */
export interface ShutdownTrace {
  /** What the reap did, or null when stopPluginSandbox was never reached. */
  sandbox: SandboxStopOutcome | null;
  /** When the sandbox reap returned. Always <= transportsStoppedAt when both are set. */
  sandboxStoppedAt: number;
  /** When the transports finished closing, or null when there were none to close. */
  transportsStoppedAt: number | null;
  /** False on the mid-boot path: a signal arrived before startServer assigned any transports. */
  hadManagedTransports: boolean;
}

let lastShutdownTrace: ShutdownTrace | null = null;

/** The last shutdown this process performed, as a copy. Null until stopServer() has run. */
export function getLastShutdownTrace(): ShutdownTrace | null {
  return lastShutdownTrace ? { ...lastShutdownTrace } : null;
}

const logger = createLogger('SERVER');

/**
 * The transports to serve when TRANSPORT_MODE is unset: HTTP and AMQP in this project's image,
 * stdio everywhere else.
 *
 * STDIO ALONE OUTSIDE THE IMAGE, terminal or not. A desktop MCP client launches its servers with
 * stdin and stdout on pipes, and this used to answer that launch with stdio AND HTTP, so every
 * client that started the server without setting TRANSPORT_MODE also opened :6270, on every
 * interface and with OAuth off. A process that wants HTTP outside the image says so with
 * TRANSPORT_MODE, as `npm run start:http`, the installer and the image all do.
 */
function detectDefaultTransportModes(): Array<'stdio' | 'http' | 'amqp'> {
  const environmentValue = process.env.TRANSPORT_MODE;
  if (environmentValue) {
    return environmentValue
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry): entry is 'stdio' | 'http' | 'amqp' => entry === 'stdio' || entry === 'http' || entry === 'amqp');
  }

  return isContainerEnvironment() ? ['http', 'amqp'] : ['stdio'];
}

/** Log to stderr, and send the same line to every client whose level includes it. */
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

/**
 * Log an error nothing in the server expected. The message, the stack and the paths in it go to
 * stderr. Clients are told only that something went wrong: every connected client gets the same
 * notification, whoever's request it was.
 */
function serverLogInternalError(message: string, context: Record<string, unknown>): void {
  logger.error(message, context);
  void logAndNotify('error', 'Internal server error');
}

function describeThrown(thrown: unknown): Record<string, unknown> {
  return thrown instanceof Error ? { error: thrown.message, stack: thrown.stack } : { error: String(thrown) };
}

/** OAUTH_INTROSPECTION_TIMEOUT_MS. There is no "no deadline" value: a request would wait on it forever. */
function parseIntrospectionTimeout(raw: string | undefined): number {
  const timeoutMs = parseHttpLimit(raw, 'OAUTH_INTROSPECTION_TIMEOUT_MS', DEFAULT_INTROSPECTION_TIMEOUT_MS);
  if (timeoutMs === 0 || timeoutMs > 60_000) {
    throw new Error('OAUTH_INTROSPECTION_TIMEOUT_MS must be between 1 and 60000');
  }
  return timeoutMs;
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
  // THE BOOT GATE FOR BOOLEANS, and deliberately first. It covers every boolean the server and its
  // built-in plugins read, not only the ones read below, so a value that is neither on nor off
  // stops the process here — before a port is bound, the sandbox child spawned or a plugin loaded.
  assertBooleanEnvFlags();
  // The same for the limits and lists a plugin install reads.
  assertInstallSourceSettings();

  const port = parseIntEnv(process.env.HTTP_PORT || process.env.PORT, 6270);

  const config: AppConfig = {
    nodeEnv: process.env.NODE_ENV || 'development',
    transportModes: detectDefaultTransportModes(),
    port,
    // Loopback outside the image. Inside it, 0.0.0.0 is the only bind a published port reaches, and
    // the image and docker/compose.yml set it explicitly anyway. Serving it with OAuth off needs
    // HTTP_ALLOW_UNAUTHENTICATED: see assertHttpExposureAllowed.
    host: process.env.HTTP_HOST || (isContainerEnvironment() ? '0.0.0.0' : '127.0.0.1'),
    allowedHosts: parseAllowedHosts(process.env.HTTP_ALLOWED_HOSTS),
    allowedOrigins: parseAllowedOrigins(process.env.HTTP_ALLOWED_ORIGINS),
    allowUnauthenticated: booleanEnv('HTTP_ALLOW_UNAUTHENTICATED'),
    sessionLimits: {
      idleTimeoutMs: parseHttpLimit(
        process.env.HTTP_SESSION_IDLE_TIMEOUT_MS,
        'HTTP_SESSION_IDLE_TIMEOUT_MS',
        DEFAULT_HTTP_SESSION_LIMITS.idleTimeoutMs,
      ),
      maxSessions: parseHttpLimit(
        process.env.HTTP_MAX_SESSIONS,
        'HTTP_MAX_SESSIONS',
        DEFAULT_HTTP_SESSION_LIMITS.maxSessions,
      ),
    },
    requestLimits: {
      maxBodyBytes: parseHttpLimit(
        process.env.HTTP_MAX_BODY_BYTES,
        'HTTP_MAX_BODY_BYTES',
        DEFAULT_HTTP_REQUEST_LIMITS.maxBodyBytes,
      ),
      maxConcurrentRequests: parseHttpLimit(
        process.env.HTTP_MAX_CONCURRENT_REQUESTS,
        'HTTP_MAX_CONCURRENT_REQUESTS',
        DEFAULT_HTTP_REQUEST_LIMITS.maxConcurrentRequests,
      ),
      maxStatelessRequests: parseHttpLimit(
        process.env.HTTP_MAX_STATELESS_REQUESTS,
        'HTTP_MAX_STATELESS_REQUESTS',
        DEFAULT_HTTP_REQUEST_LIMITS.maxStatelessRequests,
      ),
    },
    pluginsRoot: resolvePluginsRoot(),
    dataDir: resolveDataDir(),
    logLevel: process.env.LOG_LEVEL || 'info',
    oauth: {
      enabled: booleanEnv('OAUTH_ENABLED'),
      realm: process.env.OAUTH_REALM || 'mcp-open-discovery',
      // What the metadata and an insufficient_scope challenge advertise, and what an app then registers
      // for and asks for. mcp:admin is not in the default: an authorization server that does not define
      // it answers a request that names it with invalid_scope, and nobody could sign in. A realm that
      // scripts/keycloak-realm.js has provisioned defines it, and there it should be advertised, because
      // an app that names scopes when it registers is given those and none of the realm's defaults.
      // Tried on Keycloak 26.3.2 and 26.8.4 in testing/test_keycloak_levels_live.js, both ways.
      supportedScopes: (process.env.OAUTH_SUPPORTED_SCOPES || 'mcp:read mcp:tools mcp:resources')
        .split(' ')
        .filter(Boolean),
      authorizationServer: process.env.OAUTH_AUTHORIZATION_SERVER || null,
      introspectionEndpoint: process.env.OAUTH_INTROSPECTION_ENDPOINT || null,
      clientId: process.env.OAUTH_CLIENT_ID || null,
      clientSecret: process.env.OAUTH_CLIENT_SECRET || null,
      resourceServerUri: process.env.OAUTH_RESOURCE_SERVER_URI || `http://localhost:${port}`,
      // Required while OAuth is on (assertOAuthTokenChecks). It deliberately does NOT default to
      // resourceServerUri: Keycloak omits the resource URI from `aud` unless an audience mapper is
      // configured, so inferring it would reject every real token. See validateAudience.
      audience: process.env.OAUTH_AUDIENCE || null,
      allowedClientIds: parseAllowedClientIds(process.env.OAUTH_ALLOWED_CLIENT_IDS),
      // On by default — the issuer needs no upstream configuration and equals authorizationServer
      // by definition. Escape hatch for an AS whose introspection reports a different issuer form.
      validateIssuer: booleanEnv('OAUTH_VALIDATE_ISSUER'),
      allowMissingIssuer: booleanEnv('OAUTH_ALLOW_MISSING_ISSUER'),
      tokenCacheTtl: parseIntEnv(process.env.OAUTH_TOKEN_CACHE_TTL, 300),
      introspectionTimeoutMs: parseIntrospectionTimeout(process.env.OAUTH_INTROSPECTION_TIMEOUT_MS),
      requireHttps: optionalBooleanEnv('OAUTH_REQUIRE_HTTPS'),
    },
    amqp: {
      enabled: booleanEnv('AMQP_ENABLED'),
      url: process.env.AMQP_URL || 'amqp://guest:guest@localhost:5672',
      exchange: process.env.AMQP_EXCHANGE || 'mcp-open-discovery.notifications',
      queuePrefix: process.env.AMQP_QUEUE_PREFIX || 'mcp-open-discovery.discovery',
      prefetch: parseIntEnv(process.env.AMQP_PREFETCH_COUNT, 1),
      reconnectDelay: parseIntEnv(process.env.AMQP_RECONNECT_DELAY, 5000),
      maxReconnectAttempts: parseIntEnv(process.env.AMQP_MAX_RETRY_ATTEMPTS, 10),
      messageTTL: parseIntEnv(process.env.AMQP_MESSAGE_TTL, 3600000),
      queueTTL: parseIntEnv(process.env.AMQP_QUEUE_TTL, 7200000),
      autoRecoveryEnabled: booleanEnv('AMQP_AUTO_RECOVERY'),
      recoveryRetryInterval: parseIntEnv(
        process.env.AMQP_RECOVERY_RETRY_INTERVAL || process.env.AMQP_RETRY_INTERVAL,
        30000,
      ),
      // -1 is a valid sentinel meaning "infinite retries" — do not clamp it.
      recoveryMaxRetries: parseIntEnv(process.env.AMQP_RECOVERY_MAX_RETRIES, -1),
      recoveryBackoffMultiplier: booleanEnv('AMQP_EXPONENTIAL_BACKOFF')
        ? parseFloatEnv(process.env.AMQP_RECOVERY_BACKOFF_MULTIPLIER, 1.5)
        : 1,
      recoveryMaxRetryInterval: parseIntEnv(
        process.env.AMQP_RECOVERY_MAX_RETRY_INTERVAL || process.env.AMQP_MAX_RETRY_INTERVAL,
        300000,
      ),
    },
    discoveryClaims: readClaimsSettings({
      enabled: booleanEnv('CLAIMS_ENABLED'),
      endpoint: process.env.CLAIMS_OTLP_ENDPOINT,
      logsEndpoint: process.env.CLAIMS_OTLP_LOGS_ENDPOINT,
      headers: process.env.CLAIMS_OTLP_HEADERS,
      timeoutMs: process.env.CLAIMS_EXPORT_TIMEOUT_MS,
      allowInsecureHttp: booleanEnv('CLAIMS_ALLOW_INSECURE_HTTP'),
      allowCallerSources: booleanEnv('CLAIMS_ALLOW_CALLER_SOURCES'),
    }),
    toolLevels: {
      enforced: booleanEnv('MCP_TOOL_LEVELS'),
      amqp: parseToolLevel('AMQP_MAX_LEVEL', process.env.AMQP_MAX_LEVEL) ?? DEFAULT_CALLER_LEVEL,
      httpUnauthenticated: parseToolLevel('HTTP_UNAUTHENTICATED_LEVEL', process.env.HTTP_UNAUTHENTICATED_LEVEL),
    },
  };

  assertOAuthTokenChecks(config.oauth, { allowAnyAudience: booleanEnv('OAUTH_ALLOW_ANY_AUDIENCE') });
  if (config.transportModes.includes('amqp') && config.amqp.enabled) {
    assertAmqpLoginAllowed(config.amqp.url, booleanEnv('AMQP_ALLOW_GUEST_LOGIN'));
  }
  return config;
}

/** What a caller may do on each transport this server starts, stated once at start. */
function logToolLevels({ toolLevels = DEFAULT_TOOL_LEVEL_SETTINGS, transportModes, oauth }: AppConfig): void {
  if (!toolLevels.enforced) {
    logger.warn(
      'MCP_TOOL_LEVELS is off: every caller a transport accepts may call every tool, plugin installs included',
    );
    return;
  }
  const http = oauth.enabled
    ? 'by the scopes of the token'
    : (toolLevels.httpUnauthenticated ??
      `${DEFAULT_CALLER_LEVEL}, or manage for a caller on this host at a loopback bind`);
  logger.info('Tool permission levels', {
    ...(transportModes.includes('stdio') ? { stdio: 'manage' } : {}),
    ...(transportModes.includes('http') ? { http } : {}),
    ...(transportModes.includes('amqp') ? { amqp: toolLevels.amqp } : {}),
  });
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
export async function createSessionServer(transport?: TransportMode): Promise<McpServer> {
  await createMcpServer();

  const server = buildServerShell();
  server.server.setRequestHandler(SetLevelRequestSchema, createSetLevelHandler(transport) as never);
  await attachSessionServer(server, callerLevelSourceFor(transport));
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
  // BEFORE the sandbox child is spawned or a plugin loads, so a refusal is the first thing in the
  // log. The transport checks again from the address its socket bound, which is what counts; a name
  // that does not resolve is left for the bind itself to report.
  if (config.transportModes.includes('http')) {
    const address = await lookupBindAddress(config.host);
    if (address !== null) {
      assertHttpExposureAllowed({
        host: config.host,
        address,
        authenticated: config.oauth.enabled,
        allowUnauthenticated: config.allowUnauthenticated ?? false,
      });
    }
  }

  // BEFORE anything activates a plugin: see pinRuntimeRoots for why the host publishes these two
  // defaults into its own environment. The roots are logged because "which directory did it read?"
  // is the first question for a server that started without its plugins, and the answer used to
  // depend on a working directory nobody had written down.
  const roots = pinRuntimeRoots();
  serverLog('info', 'Starting typed MCP Open Discovery runtime', {
    transportModes: config.transportModes,
    oauthEnabled: config.oauth.enabled,
    amqpEnabled: config.amqp.enabled,
    appRoot: roots.appRoot,
    builtinSourceRoot: roots.builtinSourceRoot,
    dataDir: roots.dataDir,
    pluginsRoot: roots.pluginsRoot,
    ...(roots.pinned.length > 0 ? { defaulted: roots.pinned } : {}),
  });
  // Which token checks are actually in force, stated once. A gap nobody can see is one nobody
  // closes, and "audience is not validated" is exactly that kind of gap.
  logTokenValidationPosture(config.oauth);
  configureToolLevels(config.toolLevels);
  logToolLevels(config);

  // BEFORE plugins bootstrap, so the very first activation fan-out already carries the sink. Wired
  // unconditionally: extraction and the per-call preview are always available, and the enabled
  // flag governs only whether an assert may send anything off this host.
  configureDiscoveryClaims({
    config: config.discoveryClaims,
    identity: {
      name: 'mcp-open-discovery',
      version: APP_VERSION,
      // Distinguishes two instances of this server reporting on the same estate. Minted per
      // process rather than persisted: it identifies a run, not an installation.
      instanceId: randomUUID(),
    },
    onProblem: (message) => serverLog('warn', 'Discovery-claim staging problem', { detail: message }),
  });

  // EVERYTHING FROM createMcpServer() ON IS GUARDED, because createMcpServer() is where the sandbox
  // child is spawned. Without this guard a failed boot leaves that child alive, and main.ts only
  // sets `process.exitCode = 1` — it does not call process.exit — so the host would sit there
  // instead of exiting non-zero. Two throws reach here: 'No transports could be started' below, and
  // the transport manager's own rollback rethrow. A boot that failed must not leave a contained
  // process holding a grant set and a pipe.
  try {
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
  } catch (error) {
    // Best-effort and swallowed: the boot failure is the news, and a reap that also failed must not
    // replace it with a less useful error. stopPlugins does not throw in the first place.
    await stopPlugins().catch(() => undefined);
    throw error;
  }
}

/**
 * Run the plugins' deactivation hooks and stop the sandbox child. Both processes run their hooks at
 * the same time, so together they take no longer than one hook may.
 */
async function stopPlugins(): Promise<SandboxStopOutcome> {
  const [sandbox] = await Promise.all([stopPluginSandbox(), runHostDeactivationHooks()]);
  return sandbox;
}

export async function stopServer(): Promise<void> {
  // §4.4: THE CHILD DIES FIRST, before the transports stop accepting work. That is the opposite of
  // the intuitive order and it is the whole point — no session may receive a proxied call whose
  // child is already gone. Stopping first gives every in-flight proxied call a DEFINED outcome
  // (ERR_SANDBOX_OUTCOME_UNKNOWN); the other ordering lets a call complete and then find its own
  // session transport closed underneath the reply.
  //
  // ABOVE THE GUARD, and not merely for tidiness. installProcessHandlers() runs before startServer,
  // so a SIGTERM arriving during createMcpServer() reaches this function with `managedTransports`
  // still null and a child already spawned. Below the guard, that signal would return without
  // reaping anything.
  const sandbox = await stopPlugins();
  const sandboxStoppedAt = Date.now();

  if (!managedTransports) {
    lastShutdownTrace = { sandbox, sandboxStoppedAt, transportsStoppedAt: null, hadManagedTransports: false };
    clearManagedTransports();
    return;
  }

  try {
    await stopConfiguredTransports(managedTransports);
    managedTransports = null;
  } finally {
    // Recorded even when the transport stop threw. A shutdown that fails part way through is
    // exactly when someone needs to know the child was already reaped — and it was, because the
    // reap ran first and cannot throw.
    lastShutdownTrace = { sandbox, sandboxStoppedAt, transportsStoppedAt: Date.now(), hadManagedTransports: true };
  }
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
      // fatal errors, which correctly exit non-zero. And because stopServer reaps the sandbox
      // FIRST, an error thrown later in the shutdown still exits with the child already gone —
      // the ordering is what keeps a failed shutdown from leaving an orphan.
      //
      // The bounded part is 6s (the plugins' deactivation hooks) + 2s (the sandbox reap) + 5s (HTTP)
      // = 13s, leaving 3s for AMQP's close, which is not bounded at all. Raising this to buy AMQP
      // more room would mask that hole rather than fix it; the hole is worth its own change, and the
      // budget is stated here so the next person adding a stage to this chain can see what is left.
      const SHUTDOWN_TIMEOUT_MS = 16000;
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
      serverLogInternalError('Error during graceful shutdown', { signal, ...describeThrown(error) });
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
    serverLogInternalError('Uncaught exception', describeThrown(error));
    void shutdown('uncaughtException', 1);
  });
  // Unlike an uncaught exception, which can leave any state half changed, a rejection nobody awaited
  // is one failed operation. The server keeps serving everyone else until there are too many.
  const rejections = new RejectionBudget();
  let givingUp = false;
  process.on('unhandledRejection', (reason) => {
    const { total, inWindow, exhausted } = rejections.record();
    serverLogInternalError('Unhandled rejection', { ...describeThrown(reason), total, inWindow });
    if (exhausted && !givingUp) {
      givingUp = true;
      logger.error('Too many unhandled rejections in a short time; exiting', { inWindow });
      void shutdown('unhandledRejection', 1);
    }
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
