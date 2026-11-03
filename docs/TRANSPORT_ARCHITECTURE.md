# Transport Architecture

This document describes the transport model used by the extracted TypeScript-first runtime in this repository.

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

Every claim below is cited to a line of that source. Line numbers move; the named symbol is the durable
part of each citation, and a claim you cannot re-derive from the cited symbol should be treated as stale
and reported.

## Design Summary

The runtime does **not** bind one `McpServer` to every transport. It loads plugins once onto a template
server that is never connected to anything, captures what they registered, and replays that captured set
onto a **separate `McpServer` per connection**.

- **One template server, never bound to a transport.** `mcpServerRef` (`plugin-manager.ts:78`) holds the
  canonical registration state. It is deliberately never connected: the MCP SDK refuses to connect one
  server to two transports, which is the shared-instance reuse behind its cross-client data-leak advisory.
- **One server per connection.** Every live connection gets its own instance from `createSessionServer()`
  (`server.ts:220`), tracked in the `sessionServers` set (`plugin-manager.ts:83`) and dropped by
  `detachSessionServer()` (`plugin-manager.ts:1030`) when its transport closes.
- **Load once, replay many.** A plugin is loaded and its registrations captured exactly once, into the
  global `activeRegistrations` map (`plugin-manager.ts:85`, written at `plugin-manager.ts:1377`).
  `attachSessionServer()` (`plugin-manager.ts:964`) replays that same captured set onto each new session
  server; `fanOutCaptured()` (`plugin-manager.ts:433`) pushes a newly activated plugin onto sessions that
  are already connected.
- **Shared logging and shutdown handling** across all transports (`installProcessHandlers()`,
  `server.ts:360`).

### What the per-session server is, and what it is not

The per-session server exists for **SDK correctness** (one server may be bound to exactly one transport —
see the comment at `transport-manager.ts:167-168`) and for the **cross-client data-leak advisory**
(`streamable-http-transport.ts:100-102`). It is **not** a per-connection capability scope.

- **Capabilities do not vary per connection.** One global `activeRegistrations` map is applied to every
  session server. The only filter applied on top is the operator's capability gate, and that gate is read
  from the database keyed by plugin alone — `SELECT ... WHERE plugin_id = ?` in `getDisabledCapabilities()`
  (`src/plugins/db/plugin-db.ts:423-434`), consulted per plugin at every apply in `applyCapabilityGates()`
  (`plugin-manager.ts:372`). There is no session, connection, or client column anywhere in that decision,
  so every session is served the same capability set.
- **`Mcp-Session-Id` is transport routing only.** Over HTTP it is used solely as a lookup key into the
  `sessions` record to find the transport that owns the request — `handlePostRequest()`
  (`streamable-http-transport.ts:157-159`) and the GET/DELETE handlers
  (`streamable-http-transport.ts:306-326`). No authorization or capability decision reads it.

Handles are tracked per `(server, plugin)` pair in `appliedRegistrations` (`plugin-manager.ts:92`), because
a registration handle only removes a capability from the server that issued it — the same plugin applied to
three session servers yields three independent handle sets.

> The earlier revision of this document summarised the design as "one server instance". That predates
> commit `5f4863c` ("fix(transports)!: give every connection its own McpServer") and was false from that
> commit onward. See also `docs/AMQP_SESSION_MODEL.md` §7 item 5, which flags the same staleness.

## Startup Flow

1. `src/main.ts` builds the app config via `createAppConfig()` (`server.ts:122`) and calls
   `runServerAsMain()` (`server.ts:429`).
2. `createMcpServer()` (`server.ts:234`) builds the **template** server once and memoises it. Concurrent
   callers await the same in-flight promise rather than building a second one.
3. The typed plugin registry initialises and bootstraps built-in plugins onto that template —
   `initialize(server)` and `bootstrapBuiltinPlugins()` (`server.ts:249-250`,
   `src/plugins/plugin-registry.ts:53` and `:94`). This is the one-time load whose output is captured.
4. `startConfiguredTransports()` (`transport-manager.ts:147`) is handed a **server factory**, not the
   template — `{ create: createSessionServer, release: releaseSessionServer }` (`server.ts:304`). Each
   transport calls `create()` to obtain its own server:
   - stdio: one server for the transport (`transport-manager.ts:169`);
   - HTTP: one server per session, and one per stateless one-shot request (created, replayed and released within that request), both in `createSessionTransport()` (`streamable-http-transport.ts:103`);
   - AMQP: one server per transport attach (`AmqpServerRuntime.attachTransport()` in the `amqp-mcp-transport`
     package, exported as `NativeAmqpRuntimeAdapter`).
5. Process handlers manage graceful shutdown for `SIGINT`, `SIGTERM`, uncaught exceptions, and unhandled
   rejections (`server.ts:407-426`). The stop is time-bounded so a hung transport cannot block `SIGTERM`
   shutdown forever (`server.ts:382`).

## Transport Modes

### stdio

Used for CLI-style integrations and local agent workflows. Gets its own `McpServer` for the same reason
HTTP sessions do (`transport-manager.ts:167-169`).

### HTTP

Uses the streamable HTTP transport from the MCP SDK. Paths come from `createHttpConfig()`
(`transport-manager.ts:115-125`), which fixes `healthPath` to `/health` and `mcpPath` to `/mcp`; they are
config fields, not literals, at every use site. Routes registered in `setupRoutes()`
(`streamable-http-transport.ts:240`):

- `GET /` — service descriptor: name, version, the two endpoint paths, and an OAuth summary.
- `GET /health` — see [Health Model](#health-model).
- `POST /mcp`, `GET /mcp`, `DELETE /mcp` — the MCP endpoint.
- `GET /.well-known/oauth-protected-resource`, `GET /oauth-metadata`,
  `GET /.well-known/oauth-authorization-server` — served whether or not OAuth is enabled; see
  [OAuth Integration](#oauth-integration).

Two request shapes are served on `POST /mcp` (`handlePostRequest()`, `streamable-http-transport.ts:151`):

- **Session-based.** A schema-valid `initialize` **request** — validated with `isInitializeRequest` and
  additionally required to carry an `id`, because a schema-valid _notification_ would otherwise open a
  session (`streamable-http-transport.ts:173-182`) — mints a session id, records the transport in
  `sessions`, and creates one server for it. Subsequent calls route by `Mcp-Session-Id`.
- **Stateless one-shot.** Any other well-formed JSON-RPC 2.0 body is served by a per-request transport
  built in the SDK's stateless mode (`sessionIdGenerator` omitted, `streamable-http-transport.ts:86-98`),
  which is closed in a `finally` once the response is written. It is never registered in `sessions` and
  never receives a session id.

Anything else is answered `400` (`streamable-http-transport.ts:230-237`).

A POST whose `Mcp-Session-Id` names no live session is not rejected: it is served as a stateless
one-shot like any other JSON-RPC 2.0 body, so a client whose session has gone is never told so with the
spec's `404`. `GET` and `DELETE /mcp` with a missing or unknown session id are answered
`400 Invalid or missing session ID`.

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

§6 is ratified (2026-08-19; `AMQP_SESSION_MODEL.md` §7 item 1). The pins in
`testing/test_amqp_extension_contract.js` run against the installed package, so a package upgrade that
breaks a clause fails this repository's merge bar, not just the package's own tests.

## Transport Auto-Selection

If `TRANSPORT_MODE` is unset, the runtime chooses a default based on the environment
(`detectDefaultTransportModes()`, `server.ts:56`, and `determineEnabledTransports()`,
`transport-manager.ts:71`):

- container (`DOCKER_CONTAINER`, `KUBERNETES_SERVICE_HOST`, or `container` set): `http,amqp`
- interactive shell (both `stdin` and `stdout` are TTYs): `stdio`
- otherwise: `stdio,http`

When `TRANSPORT_MODE` is set it is split on commas, trimmed, lowercased, and filtered to `stdio`, `http`,
and `amqp`. Unrecognised entries are silently dropped; if no valid entry survives, no transport starts and
`startServer()` throws `No transports could be started` (`server.ts:313-314`).

> Open item, not fixable from this document: these defaults are implemented **twice** — once in
> `server.ts:56-76` (feeding `config.transportModes`) and once in `transport-manager.ts:71-91` (the
> fallback when `config.transportModes` is empty). They agree today. Nothing enforces that they keep
> agreeing.

## Health Model

`GET /health` is assembled by `buildHealthResponse()` (`transport-manager.ts:93-113`) and includes:

- service status (`status: 'healthy'` — a liveness signal, not a computed health assessment)
- runtime version string
- plugin registry stats (`registry`)
- uptime and timestamp
- an OAuth field carrying **only** `enabled`, `realm`, and `protectedEndpoints`
- AMQP status snapshot (`amqp`): connection state plus the recovery loop's state, present even when AMQP is not selected (then `enabled: false`)
- plugin sandbox status (`sandbox`), from three synchronous getters that never call into the sandbox child

The OAuth field is a deliberately narrowed subset, not the config object. `config.oauth` carries
`clientId`, `clientSecret`, and `introspectionEndpoint`, which `res.json()` would serialise onto this
**unauthenticated** endpoint — the code carries an explicit warning against widening it
(`transport-manager.ts:100-102`). The health route is registered before the OAuth middleware and outside its
`mcpPath` mount, so it is never token-protected; `/health` is additionally in the middleware's own
hard-coded skip set as defence-in-depth (`runtime/oauth.ts:333-339`).

## OAuth Integration

OAuth is optional (`config.oauth.enabled`, set from `booleanEnv('OAUTH_ENABLED')` in `createAppConfig()`; see the boolean rule in `docs/ENVIRONMENT_VARIABLES.md`) and
applied at the HTTP transport boundary only. No other transport consults it.

Only the middleware depends on `config.oauth.enabled`. The runtime wires:

- middleware mounted on `config.mcpPath` with `requiredScope: 'mcp:read'`
  (`streamable-http-transport.ts:284-286`) — mounted only when both `oauthEnabled` and an
  `oauthMiddleware` factory are present;
- protected resource metadata at `/.well-known/oauth-protected-resource` and `/oauth-metadata`, registered
  only when a handler is supplied (`streamable-http-transport.ts:267-270`) — and `startServer()` always supplies
  one (`server.ts:308`), so it is served even with OAuth disabled;
- `GET /.well-known/oauth-authorization-server`, always registered, which `302`-redirects to the
  configured authorization server's equivalent path and answers `404` when none is configured
  (`streamable-http-transport.ts:272-282`).

Note that `OAUTH_PROTECTED_ENDPOINTS` (default `/mcp`, `server.ts:140`) is reported on `/health` and nowhere
else, and nothing enforces it: `createOauthMiddlewareFactory()` (`runtime/oauth.ts:319-339`) never
reads `config.protectedEndpoints`, and what is actually protected is the mount point `config.mcpPath`
plus the middleware's own skip set. Setting `OAUTH_PROTECTED_ENDPOINTS` alone does not protect a
different path — it only changes what `/health` advertises.

## Current Boundaries

The extracted transport stack is intentionally narrower than the broader legacy documentation set.

Current 3.0 docs should assume:

- typed HTTP transport is the source of truth for HTTP behavior
- typed AMQP transport is the source of truth for AMQP behavior, with
  [AMQP_SESSION_MODEL.md §6](./AMQP_SESSION_MODEL.md#6-the-extension-contract-ratified-2026-08-19)
  as its extension contract
- `src/plugins/plugin-manager.ts` is the source of truth for how capabilities reach a connection
- repo-local package scripts and Docker files are the deployment contract

Do not treat legacy-root transport narratives as authoritative unless the same behavior is visible in the
typed source tree.
