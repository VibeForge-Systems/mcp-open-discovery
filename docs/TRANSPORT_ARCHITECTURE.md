# Transport Architecture

How the server starts its three transports (stdio, streamable HTTP and AMQP), how every connection
gets its own MCP server, and what an HTTP client can rely on. The runtime diagram, and what each
directory of the source tree holds, are in [Architecture](ARCHITECTURE.md).

The source of truth is:

- `src/server.ts`
- `src/plugins/plugin-manager.ts`
- `src/transports/core/transport-manager.ts`
- `src/transports/core/streamable-http-transport.ts`
- `src/transports/core/http-request-validation.ts`
- `src/transports/amqp/amqp-transport.ts`
- the `@vibeforge-systems/amqp-mcp-transport` package, whose source is in its own repository; see [AMQP](#amqp)

Each claim below names the file and symbol it rests on.

## Design Summary

The runtime does **not** bind one `McpServer` to every transport. It loads plugins once onto a
template server that is never connected to anything, captures what they registered, and replays that
captured set onto a **separate `McpServer` per connection**.

- **One template server, never bound to a transport.** `mcpServerRef` in
  `src/plugins/plugin-manager.ts` holds the canonical registration state. It is never connected: the
  MCP SDK refuses to connect one server to a second transport (`Already connected to a transport`),
  because one server instance shared by two connections can send one client's responses to the
  other.
- **One server per connection.** Every live connection gets its own instance from
  `createSessionServer()` in `src/server.ts`, tracked in the `sessionServers` set in
  `src/plugins/plugin-manager.ts` and dropped by `detachSessionServer()` when its transport closes.
- **Load once, replay many.** A plugin is loaded and its registrations captured exactly once, into
  the global `activeRegistrations` map in `src/plugins/plugin-manager.ts`, written by
  `activatePluginCapabilities()`. `attachSessionServer()` replays that same captured set onto each
  new session server; `fanOutCaptured()` pushes a newly activated plugin onto sessions that are
  already connected.
- **Shared logging and shutdown handling** across all transports (`installProcessHandlers()` in
  `src/server.ts`).

### What the per-session server is, and what it is not

The per-session server exists for **SDK correctness** (one server may be bound to exactly one
transport; see the comment on the stdio branch of `startConfiguredTransports()`) and to keep **one
client's responses from reaching another** (the comment in `createSessionTransport()`,
`src/transports/core/streamable-http-transport.ts`). It is **not** a per-connection capability
scope.

- **Capabilities do not vary per connection.** One global `activeRegistrations` map is applied to
  every session server. The only filter applied on top is the operator's capability gate, and that
  gate is read from the database keyed by plugin alone: `getDisabledCapabilities()`
  (`src/plugins/db/plugin-db.ts`) selects by `plugin_id`, and `applyCapabilityGates()`
  (`src/plugins/plugin-manager.ts`) consults it per plugin at every apply. There is no session,
  connection or client column anywhere in that decision, so every session is served the same
  capability set.
- **`Mcp-Session-Id` grants nothing by itself.** Over HTTP it is a lookup key into the `sessions` record,
  in `handlePostRequest()` and `handleSessionRequest()`. With OAuth on, the caller's token also has to
  belong to the client and user that opened the session (`SessionOwners` in
  `src/transports/core/session-owners.ts`). No capability decision reads it.

Handles are tracked per `(server, plugin)` pair in `appliedRegistrations`
(`src/plugins/plugin-manager.ts`), because a registration handle only removes a capability from the
server that issued it: the same plugin applied to three session servers yields three independent
handle sets.

## Startup Flow

1. `src/main.ts` calls `createAppConfig()` and then `runServerAsMain()`, both in `src/server.ts`.
2. `createAppConfig()` first runs the boolean boot gate, `assertBooleanEnvFlags()` in
   `src/runtime/boolean-env.ts`. It parses every variable in that file's `BOOLEAN_ENV_FLAGS` table,
   plugin-owned ones included, among them `OAUTH_ENABLED` and the AMQP flags `AMQP_ENABLED`,
   `AMQP_AUTO_RECOVERY` and `AMQP_EXPONENTIAL_BACKOFF`. A value that is neither on nor off stops the
   process with `Refusing to start:` and one line per offending variable, before a port is bound, the
   sandbox child is spawned or a plugin is loaded. [Boolean values](ENVIRONMENT_VARIABLES.md#boolean-values)
   gives the accepted words and each flag's default.
3. `runServerAsMain()` installs the process handlers and calls `startServer()`, which pins the data
   and plugin roots (`pinRuntimeRoots()` in `src/runtime/app-root.ts`) and logs them on the
   `Starting typed MCP Open Discovery runtime` line.
4. `createMcpServer()` builds the **template** server once and memoises it. Concurrent callers await
   the same in-flight promise rather than building a second one. `stopServer()` stops the sandbox
   child and the transports and leaves the template in place, so a later `startServer()` in the same
   process (both are exported from `src/index.ts`) reuses it. To restart the server, start a new
   process.
5. The typed plugin registry initialises and bootstraps built-in plugins onto that template:
   `initialize(server)` and `bootstrapBuiltinPlugins()` in `src/plugins/plugin-registry.ts`, both
   called from `createMcpServer()`. This is the one-time load whose output is captured.
6. `startConfiguredTransports()` (`src/transports/core/transport-manager.ts`) is handed a **server
   factory**, not the template: `{ create: createSessionServer, release: releaseSessionServer }` in
   `startServer()`. It starts the selected transports in the order `TRANSPORT_MODE` lists them, and
   each transport calls `create()` to obtain its own server:
   - stdio: one server for the transport (the stdio branch of `startConfiguredTransports()`);
   - HTTP: one server per session, and one per stateless one-shot request (created, replayed and
     released within that request), both in `createSessionTransport()`
     (`src/transports/core/streamable-http-transport.ts`);
   - AMQP: one server per transport attach (`AmqpServerRuntime.attachTransport()` in the
     `@vibeforge-systems/amqp-mcp-transport` package, exported as `NativeAmqpRuntimeAdapter`).
7. `startConfiguredTransports()` logs `Transport startup complete` with the transports it enabled,
   the ones that started and, under `failed`, each one that did not and why.

On `SIGINT`, `SIGTERM`, an uncaught exception or too many unhandled rejections, `installProcessHandlers()`
stops the sandbox child first and the transports after it, within a time limit, and exits; see
[Shutting down](OPERATIONS.md#shutting-down).

### When startup fails

Two transport failures stop the boot. In each, `startServer()` stops the sandbox child and rethrows,
and `src/main.ts` prints the error and exits with code `1`.

- **No transport started.** When `startConfiguredTransports()` returns and no transport reports
  `started`, `startServer()` throws `No transports could be started`. That happens when
  `TRANSPORT_MODE` names no valid transport ([Transport Auto-Selection](#transport-auto-selection)),
  and when it selects `amqp` alone and AMQP does not start: `AMQP_ENABLED` is off, or the broker
  cannot be reached at boot.
- **A transport throws while starting.** `startConfiguredTransports()` stops every transport it has
  already started and rethrows. For example, `TRUST_PROXY=true` makes the HTTP transport throw
  `invalid IP address: true` ([Core Runtime](ENVIRONMENT_VARIABLES.md#core-runtime)), and the boot
  fails even when stdio started before it.

An AMQP transport that does not start does not throw: it reports `started: false`. Beside a transport
that did start, the boot succeeds without AMQP and the `failed` list of `Transport startup complete`
names it. When the cause was the broker, the package's recovery loop retries in the background
([AMQP](#amqp)).

An HTTP port that another process already holds stops nothing: the HTTP transport reports itself
listening and the boot goes on without it
([Troubleshooting](TROUBLESHOOTING.md#the-log-says-http-transport-listening-but-another-process-answers-on-the-port)).
Troubleshooting also gives the fixes for
[`No transports could be started`](TROUBLESHOOTING.md#error-no-transports-could-be-started).

## Transport Modes

### stdio

Used for CLI-style integrations and local agents. Gets its own `McpServer` for the same
reason HTTP sessions do (the stdio branch of `startConfiguredTransports()`).

### HTTP

Uses the streamable HTTP transport from the MCP SDK, on Express. Paths come from
`createHttpConfig()` (`src/transports/core/transport-manager.ts`), which fixes `healthPath` to
`/health` and `mcpPath` to `/mcp`; they are config fields, not literals, at every use site. Routes
registered in `setupRoutes()` (`src/transports/core/streamable-http-transport.ts`):

- `GET /`: service descriptor: name, the two endpoint paths, and an OAuth summary.
- `GET /health`: see [Health Model](#health-model).
- `POST /mcp`, `GET /mcp`, `DELETE /mcp`: the MCP endpoint.
- `GET /.well-known/oauth-protected-resource`, `GET /oauth-metadata`,
  `GET /.well-known/oauth-authorization-server`: served whether or not OAuth is enabled; see
  [OAuth Integration](#oauth-integration).

Two request shapes are served on `POST /mcp` (`handlePostRequest()`):

- **Session-based.** A schema-valid `initialize` **request**, validated with `isInitializeRequest`
  and also required to carry an `id` (the `isInitializeCall` check), mints a session id, records the
  transport in `sessions`, and creates one server for it. Without the `id` check a schema-valid
  _notification_ would open a session. Subsequent calls route by `Mcp-Session-Id`.
- **Stateless one-shot.** Any other well-formed JSON-RPC 2.0 body with no `Mcp-Session-Id` is served by a per-request
  transport built in the SDK's stateless mode (`sessionIdGenerator` omitted in
  `createSessionTransport()`), which is closed in a `finally` once the response is written. It is
  never registered in `sessions` and never receives a session id.

Anything else is answered `400`; [Limits and errors](#limits-and-errors) lists what a client sees.

**Host and Origin are checked first.** `startStreamableHttpTransport()` mounts
the middleware from `createHttpRequestValidation()` (`src/transports/core/http-request-validation.ts`)
ahead of the body parser, the CORS layer and every route, so a refused request is answered `403`
before its body is read, without an `Access-Control-Allow-Origin` header, and without an MCP server
being created for it. What it checks is decided in the `listening` callback, from the address
`server.address()` reports, so `HTTP_HOST=127.1` or a name that resolves to `127.0.1.1` is a
loopback bind like `127.0.0.1`; a request that met the middleware before that would be answered
`503`, and Node accepts none before it. `resolveHttpRequestValidation()` decides what is checked:

- **Loopback bind, the default outside a container** (the socket bound `127.0.0.0/8` or `::1`). The
  `Host` header must name `localhost`, `127.0.0.1`, `[::1]` or the bind address, on any port. This
  is the SDK's `hostHeaderValidation` middleware, the replacement its 1.32 release recommends for
  the deprecated `allowedHosts` and `enableDnsRebindingProtection` options of
  `StreamableHTTPServerTransport`. An `Origin` header, when present, must be an `http` or `https`
  origin naming one of the same hosts, on any port; `Origin: null` is refused. The SDK has no
  Origin middleware, so that one is local.
- **Any other bind, such as `0.0.0.0` in the image.** `Host` is not checked, because the server is
  reached under names it cannot know: a published port, a proxy, a tunnel. A request that carries an
  `Origin` header is refused.
- **`HTTP_ALLOWED_HOSTS` or `HTTP_ALLOWED_ORIGINS` set.** The list replaces the default for its
  header, on any bind address, and `*` turns that check off. An unset origin list follows the host list, and
  `HTTP_ALLOWED_HOSTS=*` leaves the origin default in place. [Host and Origin checks](ENVIRONMENT_VARIABLES.md#host-and-origin-checks) defines both.

The `HTTP transport listening` log line states what is checked, and each refusal is logged with the
header it refused. `testing/test_http_exposure_default.js` (contract group) sends foreign and
loopback `Host` and `Origin` headers over a real socket to each kind of bind.

A request whose `Mcp-Session-Id` names no live session, or one that belongs to another caller, is answered `404` with JSON-RPC error `-32001`,
`Session not found`, whatever its method and body (`answerSessionNotFound()`). The MCP specification
requires that status, and it is what tells a client to initialize again. `GET` and `DELETE /mcp`, which
mean nothing without a session, are answered `400 Invalid or missing session ID` with no id.

**Credential headers are withheld from the MCP layer.** `withholdCredentialHeaders()` removes
`Authorization`, `Proxy-Authorization` and `Cookie` from every `POST`, `GET` and `DELETE /mcp`
request, from both the parsed `headers` and `rawHeaders`, before the request reaches the SDK. The
OAuth middleware is mounted on `/mcp` ahead of those handlers, so it has already read the bearer
token. The removal runs whether OAuth is on or off. The reason is the SDK: it copies every request
header into each handler's `extra.requestInfo.headers`, and a host-tier plugin, which every installed
plugin is, receives `extra` directly, so without the removal plugin code could read the caller's
token and replay it against this server. The identity OAuth validated reaches handlers as
`extra.authInfo` instead, with its `token` field set to `[redacted]` (`attachCallerIdentity()` and
`REDACTED_TOKEN` in `src/runtime/oauth.ts`). A client therefore cannot pass a credential to a plugin
in one of these headers.

**Only the real Node request and response reach the SDK.** Every `handleRequest()` call passes the
`IncomingMessage` and `ServerResponse` exactly as Node produced them and, for a POST, the body Express
has already parsed. The SDK's Node transport converts them to Web-standard objects through
`@hono/node-server`, which subscribes to stream events on the incoming request. A hand-built request
object, or a spread copy of a real one (`{ ...request }` drops the `EventEmitter` prototype), has no
`.on()`: the converter then throws `incoming.on is not a function` from its response-close cleanup,
after the response is written and outside any handler, and the process handlers shut the server
down. To change a header, mutate the real request in place, as `withholdCredentialHeaders()` and the
stateless branch's `Accept` override in `handlePostRequest()` do.
`testing/test_stateless_http_post.js` (contract group) sends a one-shot POST over a real socket and
asserts a `200` carrying the request's own id, with the per-request server released afterwards.

The stateless transport is built with `sessionIdGenerator` **omitted** from its options
(`createSessionTransport()`). The SDK's own stateless example sets it to `undefined`, which
`npm run typecheck:strict` rejects: the option is declared optional, and `tsconfig.strict.json` sets
`exactOptionalPropertyTypes`.

### AMQP

Uses the typed AMQP runtime adapter (`startAmqpTransport()` and `createAmqpRuntime()` in
`src/transports/amqp/amqp-transport.ts`) and participates in the same server lifecycle as the other
transports. It is configured from the same app config object built in `src/server.ts`, and runs only
when `TRANSPORT_MODE` selects `amqp` and `AMQP_ENABLED` is not off.

The transport and its recovery adapter are not in this tree. They are the
`@vibeforge-systems/amqp-mcp-transport` package
([VibeForge-Systems/amqp-mcp-transport](https://github.com/VibeForge-Systems/amqp-mcp-transport)),
pinned in `package.json` to an exact version on npm and installed by `npm ci`, so the installer, the
Docker build and a developer checkout all get it with no extra step. The lockfile records the
package's sha512 and `npm ci` refuses a mismatch (`EINTEGRITY`); nothing is built at install time.
The package depends on `amqplib`, and so does this server, directly, on the same range, so one copy
is installed. Upgrading is a `package.json` change plus `npm install`; keep the two `amqplib`
ranges in step.
The installed copy holds only the compiled `dist/`. `src/transports/amqp/amqp-transport.ts` supplies
this server's logger and short-circuits a disabled transport; the mapping from app config to the
package's options is `createAmqpConfig()` in `src/transports/core/transport-manager.ts`. The
remaining symbol citations in this section are to that package's source.

**AMQP's session model differs from HTTP's, and the difference matters.** Over HTTP a session is one
per client connection. Over AMQP a "session" is **one per server endpoint and zero per client**:
`sessionId` is a server-minted `randomUUID()` (`AMQPServerTransport` constructor) used only to name
the exclusive request queue (`setupInfrastructure()`) and to namespace the internal request ids
(`amqp-<sessionId>-<n>`) that replace each client's JSON-RPC id inside the process
(`handleIncomingMessage()`); the client's own id and AMQP `correlationId` are what go back on the
wire. No client ever sees it.

All AMQP clients publish to one topic exchange (`routingExchangeName()`), and one exclusive queue
per server endpoint (`setupInfrastructure()`) serves every client, backed by **one** `McpServer`
per transport attach (`AmqpServerRuntime.attachTransport()`). The
[operating notes](AMQP_SESSION_MODEL.md#8-operating-notes) of the AMQP transport contract list
every name and routing key on the broker, and
[AMQP Transport](ENVIRONMENT_VARIABLES.md#amqp-transport) defines the variables.

When the broker cannot be reached at boot, or the transport closes later, the package's recovery loop
(`AmqpServerRuntime`) attaches a new transport with a new server on the schedule the recovery
variables set, unless `AMQP_AUTO_RECOVERY` is off. `/health` reports the loop's state under
`amqp.recovery`.

The normative statements of what the AMQP transport promises are the **extension contract**, §6 of
the [AMQP transport contract](AMQP_SESSION_MODEL.md). That section, not this one, is authoritative
for AMQP semantics: per-request correlation requirements, the absence of a protocol session,
notification broadcast behaviour, the unavailability of server-initiated requests (sampling and
elicitation), and delivery bounds.

§6 is ratified. The pins in `testing/test_amqp_extension_contract.js` run against the installed
package, so a package upgrade that breaks a clause fails this repository's merge bar, not just the
package's own tests.

## HTTP Client Compatibility

What an MCP client gets from `POST`, `GET` and `DELETE /mcp`. How the server handles each request is
under [HTTP](#http); the protocol versions it negotiates are under
[Protocol Versions](#protocol-versions).

### Session clients

The mode for IDEs, agents and other long-lived integrations:

1. `POST /mcp` an `initialize` request that carries an `id`, sending
   `Accept: application/json, text/event-stream`. Without both media types the SDK answers
   `406 Not Acceptable` and no session is created; the server does not supply the header on this
   path.
2. Read the session id from the `Mcp-Session-Id` response header.
3. Send that header on every later `POST`, `GET` and `DELETE`. The first `POST` is
   `notifications/initialized`, which the MCP lifecycle asks of every client; the server answers it
   `202` with no body, and answers the session's requests whether or not it has arrived.
   `GET /mcp`, sent with `Accept: text/event-stream`, opens the session's stream for messages the
   server initiates; one such stream is allowed per session, and a second is answered `409`.
   `DELETE /mcp` ends the session.

Notifications the server sends on its own, such as `notifications/tools/list_changed` and log
messages, travel only on that `GET` stream: `broadcast()` in `src/runtime/notifications.ts` and
`emitLog()` in `src/runtime/logging.ts` send them to each session, and the SDK writes a message that
answers no request to that stream. A session with no stream open does not receive them, and nothing
stores them for later delivery.

A session ends when the client deletes it, when it has gone unused for the
[idle timeout](#session-limits), when it gives way at the session cap, or when the server stops. After
that every request that carries the old id is answered `404`, and the client has to open a new session:
send `initialize` **without** the `Mcp-Session-Id` header, since an `initialize` that carries the old id
is answered `404` too. The MCP SDK's TypeScript client does not do this on its own. Its call rejects
with a `StreamableHTTPError` whose `code` is `404`, and the application connects again with a new
transport.

### Session limits

Each session holds a server of its own, with every active plugin's registrations, so the server ends
the ones nobody uses (`src/transports/core/session-limits.ts`):

- **Idle timeout, `HTTP_SESSION_IDLE_TIMEOUT_MS`, one hour by default.** A session is in use while any
  response is open: a running tool call, however long, or a `GET` stream. The clock starts when the
  last one ends. TCP keepalive ends the connection of a client that vanished without closing it, so
  its stream does not hold the session.
- **Cap, `HTTP_MAX_SESSIONS`, 1000 by default.** An `initialize` that would pass the cap ends the
  session unused for longest. When every session is in use it is answered `503` with a `Retry-After`
  header and JSON-RPC error `-32000`, `Too many open sessions; try again later`. One-shot requests are not counted; they have
  [a limit of their own](#limits-and-errors).

`0` turns either off. A client whose session was ended is told so with a `404` on its next request, and
opens another. The new session starts from the current tool list and the default log level. For a client
that holds no `GET` stream and does not reconnect after a `404`, raise the timeout. The startup line `HTTP transport listening` states both limits, `Closed idle HTTP
sessions` reports each sweep that closed any, and `/health` reports the open count as
`http.openSessions`.
`testing/test_http_session_limits.js` (contract group) checks all of this over real sockets.

### One-shot clients

A well-formed JSON-RPC 2.0 `POST` with no session id is answered directly in the SDK's stateless mode:
no `initialize` first, and no session id back. The
server sets the `Accept` pair itself on this path, so a client that sends only
`Content-Type: application/json` is served; [Stateless MCP POST](QUICK_REFERENCE.md#stateless-mcp-post)
has an example. This suits smoke tests and simple scripted clients.

A one-shot request receives only the messages that belong to its own response. Notifications the
server sends on its own never reach it, because it has no session.

Each one-shot request also gets a server of its own: the factory creates it, every active plugin's
registrations are replayed onto it, and it is released once the response is written. A session pays
that once, so a client that makes repeated calls should open one.

### Browser clients

The CORS layer (`setupCors()` in `src/transports/core/streamable-http-transport.ts`) answers every
request whose `Origin` passed the [Host and Origin checks](#http) by echoing that origin in
`Access-Control-Allow-Origin`, or with `*` when `HTTP_ALLOWED_ORIGINS` is `*`. It allows the `GET`, `POST`, `DELETE` and `OPTIONS`
methods and the `Content-Type`, `mcp-session-id`, `last-event-id` and `Authorization` request
headers, and answers every preflight `200`. It exposes no response headers, so a browser client on
another origin cannot read `Mcp-Session-Id`, and `MCP-Protocol-Version` is not an allowed request
header. Such a client can make one-shot requests only. The client's origin must be in `HTTP_ALLOWED_ORIGINS`, or be a loopback origin when the server
binds loopback.

### Responses are server-sent events

The transport is not configured for plain-JSON responses: `createSessionTransport()` does not set the
SDK's `enableJsonResponse`. A `POST /mcp` that carries a request, one-shot or in a session, is
answered as an SSE stream (`Content-Type: text/event-stream`), each JSON-RPC message in the `data:`
line of an `event: message` frame. A client that reads the body as JSON must take the payload from
the `data:` line. A `POST` that carries only notifications or responses is answered `202` with no
body.

Two more behaviours of the SDK's transport matter to anything between the client and the server:

- An open SSE stream receives a `: keepalive` comment line every 15 seconds. That is the SDK default;
  `createSessionTransport()` passes no `keepAliveMs`, so it cannot be changed. Conforming SSE parsers
  ignore comment lines.
- SSE responses carry `X-Accel-Buffering: no` and `Cache-Control: no-cache, no-transform`.

Behind a reverse proxy, turn response buffering off for `text/event-stream`: nginx honours the
`X-Accel-Buffering` header, and other proxies need it set in their own configuration. A proxy idle or
read timeout shorter than 15 seconds still closes an idle stream between keepalives.

### Limits and errors

- **Order.** `POST /mcp` checks the token first, then takes a place among the requests in progress, and
  only then reads the body (`setupRoutes()`). A request without a valid token costs no parsing and takes
  no place.
- **Requests in progress.** At most `HTTP_MAX_CONCURRENT_REQUESTS`, 256 by default, `POST` requests run
  at once, and at most `HTTP_MAX_STATELESS_REQUESTS`, 64 by default, of them without a session. One more
  is answered `503` with a `Retry-After` header and JSON-RPC error `-32000`,
  `Too many requests in progress; try again later`. A place is held until the response ends, and a
  one-shot request's until its server is released. `testing/test_http_request_limits.js` checks both.
- **Body size and parsing.** Express's JSON parser (`express.json`) runs before the MCP layer, with a
  limit of `HTTP_MAX_BODY_BYTES`, 1 MiB by default. A body sent as `application/json` that does not parse is
  answered `400` with JSON-RPC error `-32700`, `Parse error`. One over the limit is answered `413`, and
  one with an unknown `Content-Encoding` `415`, each with `-32600`. Any other error that reaches
  Express is answered `500` with `-32603`, `Internal server error`, and logged with its message.
  `answerUnhandledError()` writes these answers. None carries a stack trace, whatever `NODE_ENV` says.
- **Not a JSON-RPC message.** A body that parses but is not a single JSON-RPC 2.0 message (a batch
  array, for example), sent without a live session, is answered `400` with JSON-RPC error `-32000`,
  `Bad Request: No valid session ID provided or invalid request`.
- **A session that has ended.** Any request whose `Mcp-Session-Id` names no live session is answered
  `404` with JSON-RPC error `-32001`, `Session not found`.
- **No session id on `GET` or `DELETE`.** Answered `400` with the plain-text body
  `Invalid or missing session ID`.
- **Every session in use.** At the [session cap](#session-limits), an `initialize` is answered `503`.
- **Credential headers.** `Authorization`, `Proxy-Authorization` and `Cookie` never reach a tool
  handler; see [HTTP](#http).

### Not provided

- **Rate or connection limits per client.** The [session cap](#session-limits) and the [limits on requests in progress](#limits-and-errors) are
  shared by all clients, so one client can use them up. A reverse proxy in front of the port is
  where such a limit goes.
- **Stream resumability.** No event store is configured, so `Last-Event-ID` is not honoured, even
  though CORS allows the header. A message sent while a stream is down is lost.
- **Host validation on a wide bind.** On a bind other than loopback `Host` is not checked unless
  `HTTP_ALLOWED_HOSTS` is set ([HTTP](#http)). What a browser can do is in [SECURITY_MODEL.md](SECURITY_MODEL.md#browsers-and-the-loopback-address).
- **TLS.** The HTTP transport listens on plain HTTP (`startStreamableHttpTransport()`). TLS is
  terminated in front of it, by a reverse proxy or a tunnel, and `TRUST_PROXY` says which hops may
  report that a request arrived over HTTPS ([Core Runtime](ENVIRONMENT_VARIABLES.md#core-runtime)).
- **Authentication on stdio and AMQP.** OAuth guards the HTTP `/mcp` route only
  ([OAuth Integration](#oauth-integration)). Whoever can launch the server over stdio, or publish to
  the broker it consumes from, is a caller: over stdio with every permission level, over AMQP with the one
  `AMQP_MAX_LEVEL` sets, `use` by default.
  [Who can call tools](SECURITY_MODEL.md#who-can-call-tools) covers each transport.

## Protocol Versions

Version negotiation is the MCP SDK's, unchanged: nothing in `src/` sets a protocol version or narrows
the supported list, so the pinned `@modelcontextprotocol/sdk` decides it for every transport.

- **Latest:** `2025-11-25`, the SDK's `LATEST_PROTOCOL_VERSION`.
- **Also negotiated:** `2025-06-18`, `2025-03-26`, `2024-11-05` and `2024-10-07`
  (`SUPPORTED_PROTOCOL_VERSIONS`). An `initialize` that asks for one of these gets it back; one that
  asks for any other version is answered with `2025-11-25`.
- **Over HTTP**, a request other than `initialize` that carries an `MCP-Protocol-Version` header
  outside that list is answered `400`. A request without the header is accepted.
- **MCP `2026-07-28` is not negotiated.** It arrives with this server's move to SDK v2;
  [ADR-amqp-2026-07-28-contract.md](./adr/ADR-amqp-2026-07-28-contract.md#41-nothing-changes-until-the-move-to-2x)
  lists what lands with it.

`testing/test_stdio_boot_handshake.js` checks the version a booted server answers `initialize` with
against the SDK's own `SUPPORTED_PROTOCOL_VERSIONS`. `testing/test_conformance_harness.js` asserts the
`2025-11-25` behaviour and pins which `2026-07-28` requirements are already met, so a change in either
direction fails the suite.

## Transport Auto-Selection

If `TRANSPORT_MODE` is unset, the runtime chooses its transports from the environment: `http,amqp` in
the image, and `stdio` everywhere else, whether or not standard input and output are a
terminal. An MCP client that launches the server over pipes therefore opens no HTTP port, and the
HTTP host defaults to `127.0.0.1` outside the image and `0.0.0.0` in it (`createAppConfig()`).
[Core Runtime](ENVIRONMENT_VARIABLES.md#core-runtime) defines `TRANSPORT_MODE`, the default for each
case and how a set value is parsed, and
[Container auto-detection](ENVIRONMENT_VARIABLES.md#container-auto-detection) the variable that marks
the image. The image sets `TRANSPORT_MODE=http` (`docker/Dockerfile`) and
`docker/compose.yml` passes `${TRANSPORT_MODE:-http}`, so the container default does not apply to
them; [What the container runs](INSTALL.md#what-the-container-runs) says how to add AMQP there. A
value that names no valid transport fails the boot ([When startup fails](#when-startup-fails)).

These defaults are implemented **twice**: once in `detectDefaultTransportModes()` (feeding
`config.transportModes`) and once in `determineEnabledTransports()` (the fallback when
`config.transportModes` is empty). `testing/test_http_exposure_default.js` checks both outside
the image and in it.

## Health Model

`GET /health` is assembled by `buildHealthResponse()` (`src/transports/core/transport-manager.ts`);
[Health checks](OPERATIONS.md#health-checks) lists every field and what it means, and
[who is sent more than `status`](OPERATIONS.md#who-sees-what).

Its `oauth` field carries **only** `enabled`, `realm` and `protectedEndpoints`, which is the MCP path while
OAuth is on and empty while it is off: a narrowed subset,
not the config object. `config.oauth` carries `clientId`, `clientSecret`, and
`introspectionEndpoint`, which `res.json()` would serialise onto this endpoint;
the comment in `buildHealthResponse()` warns against widening it. AMQP errors are replaced by a fixed set
of words (`describeAmqpHealth()` in `src/transports/core/health-disclosure.ts`), because an error's text
can carry a broker URL.
`/health` is registered outside the middleware's mount on `/mcp`, and runs the same middleware for a caller
on another host that sends an `Authorization` header.

## OAuth Integration

OAuth is optional (`config.oauth.enabled`, set from `booleanEnv('OAUTH_ENABLED')` in
`createAppConfig()`; see [Boolean values](ENVIRONMENT_VARIABLES.md#boolean-values)) and applied at the
HTTP transport boundary only. No other transport consults it.

Only the middleware depends on `config.oauth.enabled`. The runtime wires, in `setupRoutes()`:

- middleware mounted on `config.mcpPath` with `requiredScope: 'mcp:read'`, mounted only when both
  `oauthEnabled` and an `oauthMiddleware` factory are present;
- protected resource metadata at `/.well-known/oauth-protected-resource` and `/oauth-metadata`,
  registered only when a handler is supplied; `startServer()` always supplies one, so it is served
  even with OAuth disabled;
- `GET /.well-known/oauth-authorization-server`, always registered, which `302`-redirects to the
  configured authorization server's equivalent path and answers `404` when none is configured.

What is protected is the mount point `config.mcpPath`. No setting adds another path.

Before the transports start, `assertOAuthTokenChecks()` (`src/runtime/oauth.ts`) refuses OAuth without
an audience or an issuer to check, and `assertHttpExposureAllowed()`
(`src/transports/core/exposure.ts`) refuses a bind wider than loopback without OAuth. The transport
runs the second again on the address its socket bound.
