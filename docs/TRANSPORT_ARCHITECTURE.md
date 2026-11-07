# Transport Architecture

How the server starts its three transports (stdio, streamable HTTP and AMQP), how every connection gets
its own MCP server, and what an HTTP client can rely on.

The source of truth is:

- `src/server.ts`
- `src/plugins/plugin-manager.ts`
- `src/transports/core/transport-manager.ts`
- `src/transports/core/streamable-http-transport.ts`
- `src/transports/amqp/amqp-transport.ts`
- the `amqp-mcp-transport` package ([VibeForge-Systems/amqp-mcp-transport](https://github.com/VibeForge-Systems/amqp-mcp-transport)),
  pinned in `package.json` and installed by `npm ci`. Its source is `src/transports/amqp-server-transport.ts` and
  `src/transports/amqp-server-runtime.ts` in **that** repository, not this one; the installed copy ships only the compiled
  `node_modules/amqp-mcp-transport/dist/transports/amqp-server-transport.js` and `amqp-server-runtime.js` (with `.d.ts`),
  and this repository reaches it only through `src/transports/amqp/amqp-transport.ts`

Each claim below names the file and symbol it rests on. A claim that the named symbol no longer bears out
is stale; report it.

## Architecture at a Glance

```mermaid
flowchart TB
    Main["src/main.ts<br/>createAppConfig, runServerAsMain"]

    subgraph ServerTs["src/server.ts"]
        direction TB
        Start["startServer"]
        Template["template McpServer<br/>createMcpServer: plugins load once,<br/>never connected to a transport"]
        Factory["server factory<br/>createSessionServer, releaseSessionServer:<br/>one McpServer per connection"]
    end

    subgraph TransportsDir["src/transports/"]
        direction TB
        Manager["core/transport-manager.ts<br/>startConfiguredTransports"]
        Stdio["stdio<br/>SDK StdioServerTransport"]
        Http["streamable HTTP<br/>core/streamable-http-transport.ts<br/>GET /, GET /health, /mcp"]
        OAuth["OAuth middleware on /mcp<br/>src/runtime/oauth.ts<br/>mounted only when OAuth is enabled"]
        Amqp["AMQP<br/>amqp/amqp-transport.ts, an adapter<br/>to the amqp-mcp-transport package"]
    end

    AuthServer(["authorization server"])
    Broker(["AMQP broker"])

    subgraph PluginsDir["src/plugins/"]
        direction TB
        Registry["plugin-registry.ts<br/>initialize, bootstrapBuiltinPlugins"]
        PM["plugin-manager.ts<br/>install, activate, captures each plugin's<br/>registrations once, replays them per connection"]
        Tier{"plugin-tier.ts<br/>resolvePluginTier"}
        Loader["host tier, the default<br/>plugin-loader.ts loads the plugin<br/>into the server process"]
        Routed["shared-sandbox tier<br/>plugin-tier-runtime.ts"]
        Market["marketplace/<br/>catalogue client, local import, staging"]
        Verify["integrity/signature-verifier.ts<br/>verifySignatures"]
    end

    Catalogue(["marketplace service"])

    subgraph HostProcess["plugins in the server process"]
        direction TB
        Installed["every installed plugin"]
        StoreTools["marketplace, registry-tools<br/>mcp_od_store_* and mcp_od_registry_* tools"]
        Memory["memory-cmdb"]
        Credentials["credentials"]
        OtherBuiltins["net-utils, nmap, proxmox,<br/>snmp, zabbix"]
    end

    subgraph SandboxDir["src/sandbox/"]
        direction TB
        Supervisor["supervisor.ts<br/>SandboxSupervisor"]
        Child["one shared child process<br/>node --permission, child-host.ts,<br/>grant set from grants.ts"]
        RoutedBuiltins["prompts, openapi-bridge<br/>(zabbix only when the operator routes it)"]
    end

    subgraph DataDir["DATA_DIR"]
        direction TB
        PluginDb[("plugin_store.db<br/>plugins, capability gates,<br/>trusted signing keys, audit log")]
        MemoryDb[("mcp_memory.db")]
        CredStore[("mcp_creds_store.json")]
    end

    Main --> Start
    Start --> Template
    Start -->|"hands the factory to"| Manager
    Manager --> Stdio
    Manager --> Http
    Manager --> Amqp
    Http --> OAuth
    OAuth -->|"token introspection"| AuthServer
    Amqp --> Broker
    Stdio -->|"create()"| Factory
    Http -->|"create() per session<br/>and per one-shot request"| Factory
    Amqp -->|"create() per transport attach"| Factory
    Factory -->|"attachSessionServer"| PM
    Template -->|"initialize"| Registry
    Registry --> PM
    PM --> PluginDb
    PM --> Tier
    Tier -->|"installed plugins and<br/>built-ins not routed"| Loader
    Tier -->|"routed built-ins only"| Routed
    Loader --> HostProcess
    Routed --> Supervisor
    Supervisor -->|"MCP over stdio"| Child
    Child --> RoutedBuiltins
    PM -->|"install"| Market
    Market --> Catalogue
    PM -->|"install"| Verify
    Verify -->|"trust anchors"| PluginDb
    StoreTools -->|"host services"| PM
    Memory --> MemoryDb
    Credentials --> CredStore

    classDef core fill:#0f766e,stroke:#115e59,stroke-width:2px,color:#ffffff
    classDef transport fill:#0ea5e9,stroke:#0369a1,stroke-width:2px,color:#ffffff
    classDef plugins fill:#7c3aed,stroke:#5b21b6,stroke-width:2px,color:#ffffff
    classDef sandbox fill:#ca8a04,stroke:#a16207,stroke-width:2px,color:#111827
    classDef external fill:#475569,stroke:#334155,stroke-width:2px,color:#ffffff

    class Main,Start,Template,Factory core
    class Manager,Stdio,Http,OAuth,Amqp transport
    class Registry,PM,Tier,Loader,Routed,Market,Verify,Installed,StoreTools,Memory,Credentials,OtherBuiltins plugins
    class Supervisor,Child,RoutedBuiltins sandbox
    class AuthServer,Broker,Catalogue,PluginDb,MemoryDb,CredStore external
```

The tier decision is made per plugin, at activation. Only the built-ins a deployment routes cross into the
sandbox child, `prompts` and `openapi-bridge` by default; every installed plugin, and every other built-in,
runs in the server process. [SECURITY_MODEL.md](SECURITY_MODEL.md#where-the-boundary-is-per-plugin-tier) states what
that means for an operator, and [PLUGIN_SANDBOXING.md](PLUGIN_SANDBOXING.md#the-tiers--what-is-built-and-what-is-not)
describes the tiers and how routing is configured. The rest of this document covers the server, its
factory and the transports.

## Design Summary

The runtime does **not** bind one `McpServer` to every transport. It loads plugins once onto a template
server that is never connected to anything, captures what they registered, and replays that captured set
onto a **separate `McpServer` per connection**.

- **One template server, never bound to a transport.** `mcpServerRef` in `plugin-manager.ts` holds the
  canonical registration state. It is deliberately never connected: the MCP SDK refuses to connect one
  server to two transports, which is the shared-instance reuse behind its cross-client data-leak advisory.
- **One server per connection.** Every live connection gets its own instance from `createSessionServer()`
  in `server.ts`, tracked in the `sessionServers` set in `plugin-manager.ts` and dropped by
  `detachSessionServer()` when its transport closes.
- **Load once, replay many.** A plugin is loaded and its registrations captured exactly once, into the
  global `activeRegistrations` map in `plugin-manager.ts`, written by `activatePluginCapabilities()`.
  `attachSessionServer()` replays that same captured set onto each new
  session server; `fanOutCaptured()` pushes a newly activated plugin onto sessions that are already
  connected.
- **Shared logging and shutdown handling** across all transports (`installProcessHandlers()` in
  `server.ts`).

### What the per-session server is, and what it is not

The per-session server exists for **SDK correctness** (one server may be bound to exactly one transport —
see the comment on the stdio branch of `startConfiguredTransports()`) and for the **cross-client data-leak
advisory** (the comment in `createSessionTransport()`, `streamable-http-transport.ts`). It is **not** a
per-connection capability scope.

- **Capabilities do not vary per connection.** One global `activeRegistrations` map is applied to every
  session server. The only filter applied on top is the operator's capability gate, and that gate is read
  from the database keyed by plugin alone — `SELECT ... WHERE plugin_id = ?` in `getDisabledCapabilities()`
  (`src/plugins/db/plugin-db.ts`), consulted per plugin at every apply in `applyCapabilityGates()`
  (`plugin-manager.ts`). There is no session, connection, or client column anywhere in that decision,
  so every session is served the same capability set.
- **`Mcp-Session-Id` is transport routing only.** Over HTTP it is used solely as a lookup key into the
  `sessions` record to find the transport that owns the request — in `handlePostRequest()` and in the
  `GET` and `DELETE` handlers that `setupRoutes()` registers. No authorization or capability decision
  reads it.

Handles are tracked per `(server, plugin)` pair in `appliedRegistrations` (`plugin-manager.ts`), because
a registration handle only removes a capability from the server that issued it — the same plugin applied to
three session servers yields three independent handle sets.

## Startup Flow

1. `src/main.ts` builds the app config via `createAppConfig()` and calls `runServerAsMain()`, both in
   `server.ts`.
2. `createMcpServer()` builds the **template** server once and memoises it. Concurrent callers await the
   same in-flight promise rather than building a second one. `stopServer()` stops the sandbox child and
   the transports and leaves the template in place, so a later `startServer()` in the same process (both
   are exported from `src/index.ts`) reuses it. To restart the server, start a new process.
3. The typed plugin registry initialises and bootstraps built-in plugins onto that template —
   `initialize(server)` and `bootstrapBuiltinPlugins()` in `src/plugins/plugin-registry.ts`, both called
   from `createMcpServer()`. This is the one-time load whose output is captured.
4. `startConfiguredTransports()` (`transport-manager.ts`) is handed a **server factory**, not the
   template — `{ create: createSessionServer, release: releaseSessionServer }` in `startServer()`. Each
   transport calls `create()` to obtain its own server:
   - stdio: one server for the transport (the stdio branch of `startConfiguredTransports()`);
   - HTTP: one server per session, and one per stateless one-shot request (created, replayed and released
     within that request), both in `createSessionTransport()` (`streamable-http-transport.ts`);
   - AMQP: one server per transport attach (`AmqpServerRuntime.attachTransport()` in the `amqp-mcp-transport`
     package, exported as `NativeAmqpRuntimeAdapter`).
5. Process handlers manage graceful shutdown for `SIGINT`, `SIGTERM`, uncaught exceptions, and unhandled
   rejections (`installProcessHandlers()`). The stop is time-bounded (`SHUTDOWN_TIMEOUT_MS` in the same
   function) so a hung transport cannot block `SIGTERM` shutdown forever.

## Transport Modes

### stdio

Used for CLI-style integrations and local agent workflows. Gets its own `McpServer` for the same reason
HTTP sessions do (the stdio branch of `startConfiguredTransports()`).

### HTTP

Uses the streamable HTTP transport from the MCP SDK. Paths come from `createHttpConfig()`
(`transport-manager.ts`), which fixes `healthPath` to `/health` and `mcpPath` to `/mcp`; they are
config fields, not literals, at every use site. Routes registered in `setupRoutes()`
(`streamable-http-transport.ts`):

- `GET /` — service descriptor: name, version, the two endpoint paths, and an OAuth summary.
- `GET /health` — see [Health Model](#health-model).
- `POST /mcp`, `GET /mcp`, `DELETE /mcp` — the MCP endpoint.
- `GET /.well-known/oauth-protected-resource`, `GET /oauth-metadata`,
  `GET /.well-known/oauth-authorization-server` — served whether or not OAuth is enabled; see
  [OAuth Integration](#oauth-integration).

Two request shapes are served on `POST /mcp` (`handlePostRequest()`):

- **Session-based.** A schema-valid `initialize` **request** — validated with `isInitializeRequest` and
  additionally required to carry an `id`, because a schema-valid _notification_ would otherwise open a
  session (the `isInitializeCall` check) — mints a session id, records the transport in `sessions`, and
  creates one server for it. Subsequent calls route by `Mcp-Session-Id`.
- **Stateless one-shot.** Any other well-formed JSON-RPC 2.0 body is served by a per-request transport
  built in the SDK's stateless mode (`sessionIdGenerator` omitted in `createSessionTransport()`), which is
  closed in a `finally` once the response is written. It is never registered in `sessions` and never
  receives a session id.

Anything else is answered `400`; [Limits and errors](#limits-and-errors) lists what a client sees.

A POST whose `Mcp-Session-Id` names no live session is not rejected: it is served as a stateless
one-shot like any other JSON-RPC 2.0 body, so a client whose session has gone is never told so with the
spec's `404`. `GET` and `DELETE /mcp` with a missing or unknown session id are answered
`400 Invalid or missing session ID`.

**Only the real Node request and response reach the SDK.** Every `handleRequest()` call passes the
`IncomingMessage` and `ServerResponse` exactly as Node produced them and, for a POST, the body
Express has already parsed. The SDK's Node transport converts them to Web-standard objects through
`@hono/node-server`, which subscribes to stream events on the incoming request. A hand-built request
object, or a spread copy of a real one (`{ ...request }` drops the `EventEmitter` prototype), has no
`.on()`: the converter then throws `incoming.on is not a function` from its response-close cleanup,
after the response is written and outside any handler, and the process handlers shut the server
down. To change a header, mutate the real request in place, as `withholdCredentialHeaders()` and
the stateless branch's `Accept` override in `handlePostRequest()` do.
`testing/test_stateless_http_post.js` (contract group) sends a one-shot POST over a real socket and
asserts a `200` carrying the request's own id, with the per-request server released afterwards.

The stateless transport is built with `sessionIdGenerator` **omitted** from its options
(`createSessionTransport()`). The SDK's own stateless example sets it to `undefined`, which
`npm run typecheck:strict` rejects: the option is declared optional, and `tsconfig.strict.json`
sets `exactOptionalPropertyTypes`.

### AMQP

Uses the typed AMQP runtime adapter (`startAmqpTransport()` and `createAmqpRuntime()` in `amqp-transport.ts`)
and participates in the same server lifecycle as the other transports. It is configured from the same app
config object built in `src/server.ts`.

The transport and its recovery adapter are not in this tree. They are the `amqp-mcp-transport` package
(github.com/VibeForge-Systems/amqp-mcp-transport), pinned in `package.json` to the tarball attached to that
repository's GitHub Release and installed by `npm ci` — so the installer, the Docker build and a developer
checkout all get it with no extra step. The lockfile records the tarball's sha512 and `npm ci` refuses a
mismatch (`EINTEGRITY`); nothing is built at install time. Upgrading is a one-line `package.json` change
plus `npm install`.
`amqp-transport.ts` only supplies this server's logger and short-circuits a disabled transport; the mapping from app config to the package's options is `createAmqpConfig()` in `transport-manager.ts`. Symbol citations in this section
are to that package's source.

**AMQP's session model differs from HTTP's, and the difference matters.** Over HTTP a session is one per
client connection. Over AMQP a "session" is **one per server endpoint and zero per client**: `sessionId` is
a server-minted `randomUUID()` (`AMQPServerTransport` constructor) used only to name the exclusive request
queue (`setupInfrastructure()`) and to namespace the internal request ids (`amqp-<sessionId>-<n>`) that replace each client's JSON-RPC id inside the process (`handleIncomingMessage()`); the client's own id and AMQP `correlationId` are what go back on the wire. No
client ever sees it. All AMQP clients publish to one topic exchange and are served by a single queue bound to
`mcp.request.#` and `mcp.client-notification.#` (`setupInfrastructure()`), backed by **one** `McpServer` per
transport attach (`AmqpServerRuntime.attachTransport()`).

The normative statements of what the AMQP transport promises are the **extension contract** in
[AMQP_SESSION_MODEL.md §6](./AMQP_SESSION_MODEL.md#6-the-extension-contract-ratified-2026-08-19).
Treat that section, not this one, as authoritative for AMQP semantics — including per-request correlation
requirements, the absence of a protocol session, notification broadcast behaviour, the unavailability of
server-initiated requests (sampling and elicitation), and delivery bounds. The endpoint-vs-session
distinction summarised above is developed in full in that document's §1.1.

§6 is ratified. The pins in `testing/test_amqp_extension_contract.js` run against the installed package,
so a package upgrade that breaks a clause fails this repository's merge bar, not just the package's own
tests.

## HTTP Client Compatibility

What an MCP client gets from `POST`, `GET` and `DELETE /mcp`. How the server handles each request is
under [HTTP](#http); the protocol versions it negotiates are under [Protocol Versions](#protocol-versions).

### Session clients

The mode for IDEs, agents and other long-lived integrations:

1. `POST /mcp` an `initialize` request that carries an `id`, sending
   `Accept: application/json, text/event-stream`. Without both media types the SDK answers
   `406 Not Acceptable` and no session is created; the server does not supply the header on this path.
2. Read the session id from the `Mcp-Session-Id` response header.
3. Send that header on every later `POST`, `GET` and `DELETE`. `GET /mcp`, sent with
   `Accept: text/event-stream`, opens the session's stream for messages the server initiates; one such
   stream is allowed per session, and a second is answered `409`. `DELETE /mcp` ends the session.

Notifications the server sends on its own, such as `notifications/tools/list_changed` and log messages,
travel only on that `GET` stream: `broadcast()` in `src/runtime/notifications.ts` and `emitLog()` in
`src/runtime/logging.ts` send them to each session, and the SDK writes a message that answers no request
to that stream. A session with no stream open does not receive them, and nothing stores them for later
delivery.

A session ends when the client deletes it, when its transport closes, or when the server stops. After a
restart the old id names nothing: a `POST` that carries it is answered as a one-shot request with no
session, and `GET` and `DELETE` are answered `400`. To open a new session, send `initialize` **without**
the `Mcp-Session-Id` header; an `initialize` that carries a stale id is itself served one-shot and opens
nothing.

### One-shot clients

A well-formed JSON-RPC 2.0 `POST` with no session id, or with an id the server does not know, is
answered directly in the SDK's stateless mode: no `initialize` first, and no session id back. The
server sets the `Accept` pair itself on this path, so a client that sends only
`Content-Type: application/json` is served;
[Stateless MCP POST](QUICK_REFERENCE.md#stateless-mcp-post) has an example. This suits smoke tests and
simple scripted clients.

A one-shot request receives only the messages that belong to its own response. Notifications the
server sends on its own never reach it, because it has no session.

Each one-shot request also gets a server of its own: the factory creates it, every active plugin's
registrations are replayed onto it, and it is released once the response is written. A session pays
that once, so a client that makes repeated calls should open one.

### Browser clients

The CORS layer (`setupCors()` in `streamable-http-transport.ts`) answers every request with
`Access-Control-Allow-Origin: *`, allows the `GET`, `POST`, `DELETE` and `OPTIONS` methods and the
`Content-Type`, `mcp-session-id`, `last-event-id` and `Authorization` request headers, and answers
every preflight `200`. It exposes no response headers, so a browser client on another origin cannot read
`Mcp-Session-Id`, and `MCP-Protocol-Version` is not an allowed request header. Such a client can make
one-shot requests only.

### Responses are server-sent events

The transport is not configured for plain-JSON responses: `createSessionTransport()` does not set the
SDK's `enableJsonResponse`. A `POST /mcp` that carries a request, one-shot or in a session, is answered
as an SSE stream (`Content-Type: text/event-stream`), each JSON-RPC message in the `data:` line of an
`event: message` frame. A client that reads the body as JSON must take the payload from the `data:`
line. A `POST` that carries only notifications or responses is answered `202` with no body.

Two more behaviours of the SDK's transport matter to anything between the client and the server:

- An open SSE stream receives a `: keepalive` comment line every 15 seconds. That is the SDK default;
  `createSessionTransport()` passes no `keepAliveMs`, so it cannot be changed. Conforming SSE parsers
  ignore comment lines.
- SSE responses carry `X-Accel-Buffering: no` and `Cache-Control: no-cache, no-transform`.

Behind a reverse proxy, turn response buffering off for `text/event-stream`: nginx honours the
`X-Accel-Buffering` header, and other proxies need it set in their own configuration. A proxy idle or
read timeout shorter than 15 seconds still closes an idle stream between keepalives.

### Limits and errors

- **Body size and parsing.** Express's JSON parser (`express.json`, registered in `setupCors()`) runs
  before the MCP layer, with a 10 MB limit. A body sent as `application/json` that does not parse is
  answered `400`, and one over the limit `413`. Either answer is Express's default error response, not a
  JSON-RPC error, and outside `NODE_ENV=production` it includes a stack trace.
- **Not a JSON-RPC message.** A body that parses but is not a single JSON-RPC 2.0 message (a batch array,
  for example), sent without a live session, is answered `400` with JSON-RPC error `-32000`,
  `Bad Request: No valid session ID provided or invalid request`.
- **Unknown session on `GET` or `DELETE`.** Answered `400` with the plain-text body
  `Invalid or missing session ID`.
- **Credential headers.** `Authorization`, `Proxy-Authorization` and `Cookie` are removed from every
  `/mcp` request after the OAuth middleware has run and before the MCP layer sees it
  (`withholdCredentialHeaders()`), with OAuth on or off. A tool handler never receives them, so a client
  cannot pass credentials to a plugin in a request header.

### Not provided

- **Session expiry or a session cap.** There is no idle timeout or TTL, nothing in the environment
  configures one, and nothing limits how many sessions are open at once; each keeps its own server
  until it ends. A session lasts until the client deletes it, its transport closes, or the server
  stops (`stopStreamableHttpTransport()` closes every session).
  [Known limitations](../SECURITY.md#known-limitations) says what an operator does about it.
- **Stream resumability.** No event store is configured, so `Last-Event-ID` is not honoured, even though
  CORS allows the header. A message sent while a stream is down is lost.
- **Origin and Host validation.** Neither header is checked: the SDK's DNS-rebinding protection is not
  enabled, and CORS answers `*`. What that means for an exposed or browser-reachable server, and what an
  operator does about it, is in
  [SECURITY_MODEL.md](SECURITY_MODEL.md#browsers-and-the-loopback-address).

## Protocol Versions

Version negotiation is the MCP SDK's, unchanged: nothing in `src/` sets a protocol version or
narrows the supported list, so the pinned `@modelcontextprotocol/sdk` decides it for every transport.

- **Latest:** `2025-11-25`, the SDK's `LATEST_PROTOCOL_VERSION`.
- **Also negotiated:** `2025-06-18`, `2025-03-26`, `2024-11-05` and `2024-10-07`
  (`SUPPORTED_PROTOCOL_VERSIONS`). An `initialize` that asks for one of these gets it back; one that
  asks for any other version is answered with `2025-11-25`.
- **Over HTTP**, a request other than `initialize` that carries an `MCP-Protocol-Version` header
  outside that list is answered `400`. A request without the header is accepted.
- **MCP `2026-07-28` is not negotiated.** It arrives with this server's move to SDK v2;
  [ADR-amqp-2026-07-28-contract.md](./adr/ADR-amqp-2026-07-28-contract.md#41-nothing-changes-until-phase-3)
  lists what lands with it.

`testing/test_stdio_boot_handshake.js` checks the version a booted server answers `initialize` with
against the SDK's own `SUPPORTED_PROTOCOL_VERSIONS`. `testing/test_conformance_harness.js` asserts the
`2025-11-25` behaviour and pins which `2026-07-28` requirements are already met, so a change in
either direction fails the suite.

## Transport Auto-Selection

If `TRANSPORT_MODE` is unset, the runtime chooses a default based on the environment
(`detectDefaultTransportModes()` in `server.ts`, and `determineEnabledTransports()` in
`transport-manager.ts`):

- container (`DOCKER_CONTAINER`, `KUBERNETES_SERVICE_HOST`, or `container` set): `http,amqp`
- interactive shell (both `stdin` and `stdout` are TTYs): `stdio`
- otherwise: `stdio,http`

When `TRANSPORT_MODE` is set it is split on commas, trimmed, lowercased, and filtered to `stdio`, `http`,
and `amqp`. Unrecognised entries are silently dropped; if no valid entry survives, no transport starts and
`startServer()` throws `No transports could be started`.

These defaults are implemented **twice**: once in `detectDefaultTransportModes()` (feeding
`config.transportModes`) and once in `determineEnabledTransports()` (the fallback when
`config.transportModes` is empty). The two agree, and nothing enforces that they keep agreeing.

## Health Model

`GET /health` is assembled by `buildHealthResponse()` (`transport-manager.ts`) and includes:

- service status (`status: 'healthy'` — a liveness signal, not a computed health assessment)
- runtime version string
- plugin registry stats (`registry`)
- uptime and timestamp
- an OAuth field carrying **only** `enabled`, `realm`, and `protectedEndpoints`
- AMQP status snapshot (`amqp`): connection state plus the recovery loop's state, present even when AMQP is not selected (then `enabled: false`)
- plugin sandbox status (`sandbox`), from three synchronous getters that never call into the sandbox child

The OAuth field is a deliberately narrowed subset, not the config object. `config.oauth` carries
`clientId`, `clientSecret`, and `introspectionEndpoint`, which `res.json()` would serialise onto this
**unauthenticated** endpoint — the code carries an explicit warning against widening it (the comment in
`buildHealthResponse()`). The health route is registered before the OAuth middleware and outside its
`mcpPath` mount, so it is never token-protected; `/health` is additionally in the middleware's own
hard-coded skip set as defence-in-depth (`effectiveSkipPaths` in `createOauthMiddlewareFactory()`,
`src/runtime/oauth.ts`).

## OAuth Integration

OAuth is optional (`config.oauth.enabled`, set from `booleanEnv('OAUTH_ENABLED')` in `createAppConfig()`; see the boolean rule in `docs/ENVIRONMENT_VARIABLES.md`) and
applied at the HTTP transport boundary only. No other transport consults it.

Only the middleware depends on `config.oauth.enabled`. The runtime wires, in `setupRoutes()`:

- middleware mounted on `config.mcpPath` with `requiredScope: 'mcp:read'` — mounted only when both
  `oauthEnabled` and an `oauthMiddleware` factory are present;
- protected resource metadata at `/.well-known/oauth-protected-resource` and `/oauth-metadata`, registered
  only when a handler is supplied — and `startServer()` always supplies one, so it is served even with
  OAuth disabled;
- `GET /.well-known/oauth-authorization-server`, always registered, which `302`-redirects to the
  configured authorization server's equivalent path and answers `404` when none is configured.

Note that `OAUTH_PROTECTED_ENDPOINTS` (default `/mcp`, read in `createAppConfig()`) is reported on
`/health` and nowhere else, and nothing enforces it: `createOauthMiddlewareFactory()` (`runtime/oauth.ts`)
never reads `config.protectedEndpoints`, and what is actually protected is the mount point `config.mcpPath`
plus the middleware's own skip set. Setting `OAUTH_PROTECTED_ENDPOINTS` alone does not protect a
different path — it only changes what `/health` advertises.
