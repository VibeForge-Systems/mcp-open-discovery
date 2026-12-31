import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';

import type {
  HealthResponse,
  HttpTransportConfig,
  McpServerFactory,
  PluginRegistryStats,
  TransportStartResult,
} from '../../types';
import { sandboxStatus } from '../../plugins/plugin-tier-runtime';
import { isFromSandbox, refuseSandboxPeers, warnIfSandboxCanCallServer } from '../../sandbox/loopback-guard';
import { forgetSessionLevel } from '../../runtime/logging';
import { APP_DISPLAY_NAME, APP_PACKAGE_NAME, APP_VERSION } from '../../runtime/metadata';
import { runAsHttpCaller, type CallerLevel } from '../../tool-levels/caller';
import { levelFromScopes, unauthenticatedHttpLevel } from '../../tool-levels/levels';
import { createLogger } from '../../utils/logger';
import { assertHttpExposureAllowed } from './exposure';
import {
  createHttpRequestValidation,
  describeHttpRequestValidation,
  isLoopbackAddress,
} from './http-request-validation';
import { isSameHostCaller } from './health-disclosure';
import { DEFAULT_HTTP_REQUEST_LIMITS, Slots } from './request-limits';
import { DEFAULT_HTTP_SESSION_LIMITS, SessionLimiter } from './session-limits';
import { SessionOwners } from './session-owners';

/** The longest delay a timer takes. A longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** How long a connection is silent before the kernel starts asking whether its peer is still there. */
const TCP_KEEPALIVE_DELAY_MS = 60 * 1000;

export interface HttpTransportRuntime {
  app: Express;
  server: HttpServer;
  sessions: Record<string, StreamableHTTPServerTransport>;
  sessionLimiter: SessionLimiter;
}

/** What the routes of one listening server share. */
interface HttpState {
  sessions: Record<string, StreamableHTTPServerTransport>;
  limiter: SessionLimiter;
  owners: SessionOwners;
  /** POST requests to the MCP path in progress. */
  requests: Slots;
  /** Those without a session, each of which holds a server until it is answered. */
  stateless: Slots;
}

/** What the OAuth middleware found out about the caller. Undefined with OAuth off. */
function callerOf(request: Request): AuthInfo | undefined {
  return (request as Request & { auth?: AuthInfo }).auth;
}

/** Builds the OAuth middleware. `bindIsLoopback` is asked per request, once the socket is bound. */
export type OAuthMiddlewareFactory = (options: {
  requiredScope: string;
  skipPaths: string[];
  bindIsLoopback?: () => boolean;
}) => express.RequestHandler;

export interface StartHttpTransportOptions {
  getHealthResponse?: () => HealthResponse;
  oauthMiddleware?: OAuthMiddlewareFactory | null;
  protectedResourceMetadataHandler?: express.RequestHandler | null;
  authorizationServer?: string | null;
}

// Route all HTTP transport logging through the shared logger, which writes to STDERR.
// STDOUT is the JSON-RPC channel for the stdio transport; a stray console.log to stdout
// would corrupt the protocol stream.
const logger = createLogger('HTTP');

function log(level: 'debug' | 'info' | 'warn' | 'error', message: string, data?: unknown): void {
  logger[level](message, data);
}

function defaultHealthResponse(): HealthResponse {
  const emptyRegistry: PluginRegistryStats = {
    totalPlugins: 0,
    activePlugins: 0,
    activeTools: 0,
    activeResources: 0,
    activePrompts: 0,
  };
  return {
    status: 'healthy',
    version: APP_VERSION,
    registry: emptyRegistry,
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    oauth: {
      enabled: false,
      realm: APP_PACKAGE_NAME,
      protectedEndpoints: [],
    },
    // The REAL sandbox status even in the fallback response. The registry above is empty because a
    // transport started without a health provider has no registry to report; the sandbox is a
    // process-wide fact, and reporting it as stopped while a child is running would be a lie that
    // only surfaces when someone is debugging that child.
    sandbox: sandboxStatus(),
  };
}

/**
 * Mounted after the Origin check, so an Origin header that gets here is an allowed one and is echoed
 * exactly. `*` is sent only when HTTP_ALLOWED_ORIGINS is `*`, which the caller says with `anyOrigin`.
 */
function setupCors(app: Express, anyOrigin: boolean): void {
  app.use((request, response, next) => {
    const { origin } = request.headers;
    if (anyOrigin) {
      response.header('Access-Control-Allow-Origin', '*');
    } else {
      response.vary('Origin');
      if (origin !== undefined) {
        response.header('Access-Control-Allow-Origin', origin);
      }
    }
    if (anyOrigin || origin !== undefined) {
      response.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      response.header('Access-Control-Allow-Headers', 'Content-Type, mcp-session-id, last-event-id, Authorization');
    }
    if (request.method === 'OPTIONS') {
      response.sendStatus(200);
      return;
    }
    next();
  });
}

async function createSessionTransport(
  serverFactory: McpServerFactory,
  // The shared state, the caller and the initialize response for a session; null for a stateless one-shot.
  session: { state: HttpState; caller: AuthInfo | undefined; response: Response } | null,
): Promise<StreamableHTTPServerTransport> {
  // A stateless transport OMITS sessionIdGenerator, which is the SDK's
  // documented stateless mode: no session is created, no initialize handshake
  // is demanded, and a one-shot request body is answered directly.
  const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport(
    session
      ? {
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sessionId) => {
            session.state.sessions[sessionId] = transport;
            session.state.owners.record(sessionId, session.caller);
            session.state.limiter.opened(sessionId);
            session.state.limiter.hold(sessionId, session.response);
          },
        }
      : {},
  );

  // One server per session. Connecting a shared server to a second transport is
  // rejected by the SDK, and is the reuse pattern behind its cross-client data
  // leak advisory — two sessions must not share a server instance.
  const server = await serverFactory.create('http');

  transport.onclose = () => {
    if (session && transport.sessionId) {
      delete session.state.sessions[transport.sessionId];
      session.state.owners.forget(transport.sessionId);
      session.state.limiter.closed(transport.sessionId);
    }
    forgetSessionLevel(transport.sessionId);
    serverFactory.release?.(server);
  };

  try {
    await server.connect(transport as unknown as Parameters<typeof server.connect>[0]);
  } catch (error) {
    // Release immediately: onclose does not fire for a transport that never
    // connected, so the session server would otherwise be tracked forever.
    serverFactory.release?.(server);
    throw error;
  }
  return transport;
}

const CREDENTIAL_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie']);

/**
 * Remove credentials from a request before the MCP layer sees it.
 *
 * The SDK copies every request header into each handler's extra.requestInfo.headers, and extra
 * reaches plugin code unfiltered: a host-tier plugin — every installed marketplace bundle — gets the
 * SDK's (args, extra) directly. So the caller's raw bearer token sat at
 * extra.requestInfo.headers.authorization for third-party code to read and replay against this
 * server. The OAuth middleware, which runs before these routes, is the only reader that needs it,
 * and the identity it established reaches handlers through extra.authInfo with the token redacted.
 *
 * Both the parsed headers and rawHeaders are cleared: @hono/node-server, which the SDK uses to
 * build the Web request, has read either depending on its version. Unconditional, so a bearer sent
 * to a server with OAuth off is withheld too.
 */
function withholdCredentialHeaders(request: Request): void {
  for (const name of CREDENTIAL_HEADERS) {
    delete request.headers[name];
  }
  const raw = request.rawHeaders;
  for (let index = raw.length - 2; index >= 0; index -= 2) {
    if (CREDENTIAL_HEADERS.has((raw[index] ?? '').toLowerCase())) {
      raw.splice(index, 2);
    }
  }
}

/**
 * Answer a request that names a session this server does not have: it expired, was deleted, gave way
 * at the cap, or belongs to an earlier run of the process. A session of another caller is answered
 * the same, so the answer does not say whether it exists.
 *
 * 404 IS THE ANSWER THE MCP SPECIFICATION REQUIRES, and what tells the client to initialize again.
 * A POST used to be served here as a stateless one-shot instead, which kept the client working and
 * hid from it that its session was gone, and with it every notification, list_changed included.
 * The code and message are the ones the SDK's own transport uses.
 */
function answerSessionNotFound(response: Response, requestId?: unknown): void {
  response.status(404).json({
    jsonrpc: '2.0',
    error: { code: -32001, message: 'Session not found' },
    id: typeof requestId === 'string' || typeof requestId === 'number' ? requestId : null,
  });
}

/** Answer a request that finds HTTP_MAX_CONCURRENT_REQUESTS or HTTP_MAX_STATELESS_REQUESTS in progress. */
function answerBusy(response: Response, requestId?: unknown): void {
  response
    .status(503)
    .set('Retry-After', '1')
    .json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Too many requests in progress; try again later' },
      id: typeof requestId === 'string' || typeof requestId === 'number' ? requestId : null,
    });
}

/**
 * End a session's notification stream when the token that opened it expires. The session stays: the
 * client opens another stream with a new token, as it does after any disconnect. A POST in progress
 * is left to finish, because the call it answers was authorized when it started.
 */
function endStreamAtExpiry(caller: AuthInfo | undefined, transport: StreamableHTTPServerTransport, response: Response) {
  const expiresAt = caller?.expiresAt;
  if (expiresAt === undefined) {
    return;
  }
  let timer: NodeJS.Timeout;
  const arm = (): void => {
    const remaining = expiresAt * 1000 - Date.now();
    if (remaining <= 0) {
      transport.closeStandaloneSSEStream();
      return;
    }
    timer = setTimeout(arm, Math.min(remaining, MAX_TIMER_MS));
    timer.unref();
  };
  response.once('close', () => clearTimeout(timer));
  timer = setTimeout(arm, 0);
}

async function handlePostRequest(
  request: Request,
  response: Response,
  serverFactory: McpServerFactory,
  state: HttpState,
): Promise<void> {
  const sessionIdHeader = request.headers['mcp-session-id'];
  const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;
  const { limiter } = state;
  const existingTransport = sessionId ? state.sessions[sessionId] : undefined;
  const requestBody = request.body as { id?: unknown; method?: string; jsonrpc?: string } | undefined;

  if (sessionId && existingTransport && state.owners.permits(sessionId, callerOf(request))) {
    limiter.hold(sessionId, response);
    await existingTransport.handleRequest(request, response, requestBody);
    return;
  }
  // Whatever the body holds, an initialize included: a client opens a session without an id.
  if (sessionId) {
    answerSessionNotFound(response, requestBody?.id);
    return;
  }

  // isInitializeRequest, not a `method === 'initialize'` string test. The SDK
  // validates the full InitializeRequest schema, so a body that merely names the
  // method is answered with 400 and never initializes: onsessioninitialized and
  // onclose both stay silent, the transport is never recorded in `sessions`, and
  // the session server is never released. Anyone able to POST /mcp could grow
  // the live-server set without bound, one server per request.
  // `id` is required as well as the schema match. InitializeRequestSchema does
  // not demand one, so a schema-valid *notification* would open a session and
  // return 202 with a sessionId already assigned — passing the guard below and
  // accumulating one server per request. initialize is a request in MCP; a body
  // without an id is malformed and must not create a session.
  const isInitializeCall =
    isInitializeRequest(requestBody) &&
    typeof requestBody === 'object' &&
    requestBody !== null &&
    (requestBody as { id?: unknown }).id !== undefined;

  if (isInitializeCall) {
    const doneOpening = await limiter.admit();
    if (!doneOpening) {
      log('warn', 'Refused a new HTTP session: HTTP_MAX_SESSIONS are open and every one is in use', {
        open: limiter.size,
      });
      response
        .status(503)
        .set('Retry-After', '30')
        .json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Too many open sessions; try again later' },
          id: (requestBody as { id?: unknown }).id ?? null,
        });
      return;
    }
    try {
      const transport = await createSessionTransport(serverFactory, {
        state,
        caller: callerOf(request),
        response,
      });
      try {
        await transport.handleRequest(request, response, requestBody);
      } catch (error) {
        await transport.close().catch(() => undefined);
        throw error;
      }
      // A rejected initialize leaves sessionId undefined and nothing else will
      // ever close this transport, so close it here to trigger onclose -> release.
      if (!transport.sessionId) {
        await transport.close().catch(() => undefined);
      }
    } finally {
      doneOpening();
    }
    return;
  }

  if (requestBody?.jsonrpc === '2.0') {
    // Stateless one-shot POST: the transport is per-request (no session, so it is not
    // registered in `sessions`) and is built in the SDK's stateless mode, which answers the
    // request directly with no initialize handshake and no session id. It MUST be closed once
    // the response is written, or every stateless request leaks a transport, its listeners, and
    // a server-side connection.
    //
    // The request and response go to the SDK EXACTLY as Node produced them. Since SDK 1.26.0
    // the Node transport converts them to Web-standard objects via @hono/node-server, which
    // subscribes to stream events on the incoming message. A hand-built request object — or a
    // spread copy of a real one, since { ...request } drops the EventEmitter prototype — has no
    // .on(): @hono/node-server 1.x caught that and answered 500, and 2.x (SDK >= 1.30) throws
    // an UNCAUGHT 'incoming.on is not a function' from its response-close cleanup. This branch
    // used to do both (a synthetic initialize into a mock response, then a spread copy), which
    // is why every stateless POST answered 500 from the 1.26.0 bump onward. Only real
    // IncomingMessage/ServerResponse objects may be handed to the SDK.
    const releaseSlot = state.stateless.take();
    if (!releaseSlot) {
      answerBusy(response, requestBody.id);
      return;
    }
    let transport: StreamableHTTPServerTransport | undefined;
    try {
      transport = await createSessionTransport(serverFactory, null);
      // One-shot clients (curl-style) often omit the Accept pair the streamable transport
      // insists on, so force it. @hono/node-server 1.x snapshots headers from rawHeaders and
      // never sees this override — under it, header-less clients get a descriptive 406 rather
      // than the 500 they got before this fix; from 2.x the override is honoured and they work.
      request.headers.accept = 'application/json, text/event-stream';
      await transport.handleRequest(request, response, requestBody);
    } finally {
      await Promise.resolve(transport?.close?.()).catch(() => undefined);
      // After the close, which releases the server: the number of servers is what this bounds.
      releaseSlot();
    }
    return;
  }

  response.status(400).json({
    jsonrpc: '2.0',
    error: {
      code: -32000,
      message: 'Bad Request: No valid session ID provided or invalid request',
    },
    id: requestBody?.id ?? null,
  });
}

/** Serve a GET or DELETE, which only mean something for a live session. */
async function handleSessionRequest(request: Request, response: Response, state: HttpState): Promise<void> {
  withholdCredentialHeaders(request);
  const sessionIdHeader = request.headers['mcp-session-id'];
  const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;
  if (!sessionId) {
    response.status(400).send('Invalid or missing session ID');
    return;
  }
  const transport = state.sessions[sessionId];
  if (!transport || !state.owners.permits(sessionId, callerOf(request))) {
    answerSessionNotFound(response);
    return;
  }
  state.limiter.hold(sessionId, response);
  if (request.method === 'GET') {
    endStreamAtExpiry(callerOf(request), transport, response);
  }
  await transport.handleRequest(request, response);
}

function setupRoutes(
  app: Express,
  serverFactory: McpServerFactory,
  state: HttpState,
  config: HttpTransportConfig,
  options: StartHttpTransportOptions,
  bindIsLoopback: () => boolean,
): void {
  const authenticate = (config.oauthEnabled && options.oauthMiddleware) || null;

  // The detailed body names versions, processes, counts and broker objects. It is for a caller on
  // this host, or one that signs in; anyone else learns whether the server is up. The sandbox child
  // is on this host and is not such a caller, with a token or without: /mcp refuses it as well.
  const health = (): HealthResponse => options.getHealthResponse?.() ?? defaultHealthResponse();
  const authenticateHealth = authenticate?.({ requiredScope: 'mcp:read', skipPaths: [], bindIsLoopback });
  app.get(
    config.healthPath,
    (request, response, next) => {
      response.set('Cache-Control', 'no-store');
      if (isFromSandbox(request.socket)) {
        response.json({ status: health().status });
      } else if (isSameHostCaller(request)) {
        response.json(health());
      } else if (authenticateHealth && request.headers.authorization !== undefined) {
        void authenticateHealth(request, response, next);
      } else {
        response.json({ status: health().status });
      }
    },
    (_request, response) => {
      response.json(health());
    },
  );

  app.get('/', (_request, response) => {
    response.json({
      service: APP_DISPLAY_NAME,
      endpoints: {
        health: config.healthPath,
        mcp: config.mcpPath,
      },
      oauth: {
        enabled: config.oauthEnabled,
        oauth_metadata: config.oauthEnabled ? '/.well-known/oauth-protected-resource' : undefined,
        authorizationServer: options.authorizationServer ?? null,
      },
    });
  });

  if (options.protectedResourceMetadataHandler) {
    app.get('/.well-known/oauth-protected-resource', options.protectedResourceMetadataHandler);
    app.get('/oauth-metadata', options.protectedResourceMetadataHandler);
  }

  app.get('/.well-known/oauth-authorization-server', (_request, response) => {
    if (!options.authorizationServer) {
      response.status(404).json({
        error: 'not_found',
        error_description: 'Authorization server not configured',
      });
      return;
    }

    response.redirect(302, `${options.authorizationServer}/.well-known/oauth-authorization-server`);
  });

  // THE ORDER IS THE POINT: who is asking, then whether there is room, then the body. A request
  // without a valid token costs no parsing, and takes no place from one that has a token.
  if (authenticate) {
    app.use(config.mcpPath, authenticate({ requiredScope: 'mcp:read', skipPaths: [], bindIsLoopback }));
  }

  const takeSlot: express.RequestHandler = (_request, response, next) => {
    const release = state.requests.take();
    if (!release) {
      answerBusy(response);
      return;
    }
    // 'close' follows every response, whether it finished or the client left.
    response.once('close', release);
    next();
  };
  const { maxBodyBytes } = config.requestLimits ?? DEFAULT_HTTP_REQUEST_LIMITS;
  // Per request: a session's next request can carry a token with other scopes, or come through a proxy.
  const callerLevelOf = (request: Request): CallerLevel =>
    authenticate
      ? { level: levelFromScopes(callerOf(request)?.scopes ?? []), decidedBy: 'token' }
      : {
          level: unauthenticatedHttpLevel(config.unauthenticatedLevel ?? null, {
            sameHost: isSameHostCaller(request),
            bindIsLoopback: bindIsLoopback(),
          }),
          decidedBy: 'http',
        };
  const parseBody = express.json({ limit: maxBodyBytes === 0 ? Number.POSITIVE_INFINITY : maxBodyBytes });

  app.post(config.mcpPath, takeSlot, parseBody, async (request, response) => {
    withholdCredentialHeaders(request);
    try {
      await runAsHttpCaller(callerLevelOf(request), () => handlePostRequest(request, response, serverFactory, state));
    } catch (error) {
      log('error', 'Failed to handle HTTP MCP request', {
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      if (!response.headersSent) {
        response.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: (request.body as { id?: unknown } | undefined)?.id ?? null,
        });
      }
    }
  });

  app.get(config.mcpPath, (request, response) => handleSessionRequest(request, response, state));
  app.delete(config.mcpPath, (request, response) => handleSessionRequest(request, response, state));
}

/** The status an error asks for, when it names one in the 4xx or 5xx range; 500 otherwise. */
function httpStatusOf(error: unknown): number {
  const record =
    error !== null && typeof error === 'object' ? (error as { status?: unknown; statusCode?: unknown }) : {};
  const raw = record.status ?? record.statusCode;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 400 && raw <= 599 ? raw : 500;
}

const CLIENT_ERROR_MESSAGES: Readonly<Record<number, string>> = {
  413: 'Request body too large',
  415: 'Unsupported request body encoding',
};

/**
 * The last middleware. It answers every error that reaches Express with a JSON-RPC error and no
 * stack trace.
 *
 * Without it Express's own handler answers, and outside NODE_ENV=production its HTML page carries
 * the error's stack. A body sent as JSON that does not parse is one such error: express.json raises
 * it before any route runs. NODE_ENV does not decide this. It defaults to development, and
 * docker/compose.yml passes that default through.
 *
 * A 5xx is logged with its message. A 4xx is the client's own error and is not logged.
 *
 * EXPORTED FOR TEST.
 */
export function answerUnhandledError(error: unknown, request: Request, response: Response, next: NextFunction): void {
  if (response.headersSent) {
    // Nothing can be answered any more. Express's handler then closes the socket and writes nothing.
    next(error);
    return;
  }
  const status = httpStatusOf(error);
  let rpcError: { code: number; message: string };
  if ((error as { type?: unknown } | null)?.type === 'entity.parse.failed') {
    rpcError = { code: -32700, message: 'Parse error' };
  } else if (status < 500) {
    rpcError = { code: -32600, message: CLIENT_ERROR_MESSAGES[status] ?? 'Bad request' };
  } else {
    log('error', 'Unhandled HTTP request error', {
      method: request.method,
      path: request.path,
      error: error instanceof Error ? error.message : String(error),
    });
    rpcError = { code: -32603, message: 'Internal server error' };
  }
  response.status(status).json({ jsonrpc: '2.0', error: rpcError, id: null });
}

// The port a client can actually connect to. A configured port of 0 asks the
// kernel to assign one, so echoing the configured value back would report
// "listening on 127.0.0.1:0" — a number nothing is reachable on. Falls back to
// the configured value only if address() is unavailable, which cannot happen
// while the listening callback is running.
function listeningPortOf(server: HttpServer, configuredPort: number): number {
  const address = server.address();
  return address && typeof address === 'object' ? address.port : configuredPort;
}

// The IP address the socket bound, which HTTP_HOST may only name: `localhost`, `127.1` and a machine
// name mapped to 127.0.1.1 all come back as a loopback address here. The same fallback as above.
function listeningAddressOf(server: HttpServer, configuredHost: string): string {
  const address = server.address();
  return address && typeof address === 'object' ? address.address : configuredHost;
}

export async function startStreamableHttpTransport(
  serverFactory: McpServerFactory,
  config: HttpTransportConfig,
  options: StartHttpTransportOptions = {},
): Promise<{ result: TransportStartResult; runtime: HttpTransportRuntime }> {
  const app = express();

  // Behind a TLS-terminating proxy (Cloudflare Tunnel, nginx) the origin hop is
  // plain HTTP, so request.protocol is 'http' and OAuth's HTTPS check
  // rejects every request with 400. Express only honours X-Forwarded-Proto when
  // a trust setting is configured. Defaults to 'loopback' because the common
  // case is a tunnel daemon on the same host; set TRUST_PROXY to widen it, and
  // leave it off entirely when nothing fronts the server (trusting the header
  // from an untrusted client would let it fake HTTPS).
  const trustProxy = process.env.TRUST_PROXY?.trim() || 'loopback';
  if (trustProxy !== 'false') {
    app.set('trust proxy', trustProxy);
  }

  // FIRST, ahead of the body parser, the CORS headers and every route: a request naming a host or
  // origin this server does not answer to is refused before anything else reads it. What it checks
  // is decided once the socket is bound, from the address it bound.
  const requestValidation = createHttpRequestValidation(config);
  app.use(requestValidation.handler);
  app.use(config.mcpPath, refuseSandboxPeers());

  // No prototype: a session id is looked up here straight from a request header, and `constructor`
  // or `toString` must be an unknown session rather than an inherited function.
  const sessions: Record<string, StreamableHTTPServerTransport> = Object.create(null);
  const limits = config.sessionLimits ?? DEFAULT_HTTP_SESSION_LIMITS;
  const sessionLimiter = new SessionLimiter({
    ...limits,
    close: async (sessionId) => sessions[sessionId]?.close(),
    onIdleClosed: (closed, open) =>
      log('info', 'Closed idle HTTP sessions', { closed, open, idleTimeoutMs: limits.idleTimeoutMs }),
  });
  setupCors(app, config.allowedOrigins?.includes('*') ?? false);
  // Known once the socket is bound. Until then the answer is the stricter one.
  let boundToLoopback = false;
  const requestLimits = config.requestLimits ?? DEFAULT_HTTP_REQUEST_LIMITS;
  const state: HttpState = {
    sessions,
    limiter: sessionLimiter,
    owners: new SessionOwners(),
    requests: new Slots(requestLimits.maxConcurrentRequests),
    stateless: new Slots(requestLimits.maxStatelessRequests),
  };
  setupRoutes(app, serverFactory, state, config, options, () => boundToLoopback);
  // LAST, after every route, so every error any of them raises reaches it.
  app.use(answerUnhandledError);

  const runtime = await new Promise<HttpTransportRuntime>((resolve, reject) => {
    const httpServer = app.listen(config.port, config.host, () => {
      const boundAddress = listeningAddressOf(httpServer, config.host);
      boundToLoopback = isLoopbackAddress(boundAddress);
      try {
        // Checked on what mounts /mcp behind a token, not on the setting alone. No request has been
        // served: the validation above answers 503 until it is decided, below.
        assertHttpExposureAllowed({
          host: config.host,
          address: boundAddress,
          authenticated: config.oauthEnabled && Boolean(options.oauthMiddleware),
          allowUnauthenticated: config.allowUnauthenticated ?? false,
        });
      } catch (error) {
        httpServer.close();
        httpServer.closeAllConnections();
        reject(error);
        return;
      }
      const policy = requestValidation.decide(boundAddress);
      log('info', 'HTTP transport listening', {
        host: config.host,
        address: boundAddress,
        port: listeningPortOf(httpServer, config.port),
        ...describeHttpRequestValidation(policy),
        sessionIdleTimeoutMs: limits.idleTimeoutMs,
        maxSessions: limits.maxSessions,
        ...requestLimits,
      });
      warnIfSandboxCanCallServer(config.oauthEnabled);
      sessionLimiter.start();
      resolve({ app, server: httpServer, sessions, sessionLimiter });
    });
    // A client that lost power or its network never closes its socket. While it holds a GET stream
    // open its session counts as in use, so without a probe that session would never expire.
    httpServer.on('connection', (socket) => socket.setKeepAlive(true, TCP_KEEPALIVE_DELAY_MS));
    httpServer.on('error', reject);
  });

  return {
    result: {
      mode: 'http',
      started: true,
      details: `HTTP transport listening on ${config.host}:${listeningPortOf(runtime.server, config.port)}`,
    },
    runtime,
  };
}

export async function stopStreamableHttpTransport(runtime: HttpTransportRuntime, timeoutMs = 5000): Promise<void> {
  runtime.sessionLimiter.stop();

  // 1. Close every per-session transport so long-lived SSE/GET connections are released.
  await Promise.allSettled(
    Object.values(runtime.sessions).map((transport) => Promise.resolve(transport.close?.()).catch(() => undefined)),
  );
  for (const sessionId of Object.keys(runtime.sessions)) {
    delete runtime.sessions[sessionId];
    forgetSessionLevel(sessionId);
  }

  // 2. Stop accepting new connections and force-drop lingering sockets so close() can complete.
  //    http.Server.close() otherwise waits forever for keep-alive/SSE sockets to drain.
  const closePromise = new Promise<void>((resolve) => {
    runtime.server.close(() => resolve());
    const serverWithClosers = runtime.server as typeof runtime.server & {
      closeIdleConnections?: () => void;
      closeAllConnections?: () => void;
    };
    serverWithClosers.closeIdleConnections?.();
    serverWithClosers.closeAllConnections?.();
  });

  // 3. Bound the wait so a stuck socket cannot hang shutdown. The timeout RESOLVES (never
  //    rejects) so callers proceed with a warning rather than corrupting the exit path.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      log('warn', 'HTTP transport close timed out; proceeding with shutdown', { timeoutMs });
      resolve();
    }, timeoutMs);
  });

  try {
    await Promise.race([closePromise, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }

  // 4. Confirm the listener actually released its port. A server that is still bound after
  //    shutdown keeps accepting connections, so this must be loud rather than inferred from
  //    the absence of an error. address() returns null once the handle is closed.
  const stillBound = runtime.server.address();
  if (stillBound) {
    log('error', 'HTTP transport still bound after close; the port remains open', {
      address: stillBound,
    });
  }
}
