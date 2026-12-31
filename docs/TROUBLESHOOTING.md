# Troubleshooting

Each entry starts from what appears on screen: an error message, a status code or a log line. Search
this page for that text. Messages are quoted as the server, a dependency or a tool prints
them, and `<…>` marks a part that varies. Each fix links the page that explains the setting or the
behaviour in full.

## Reading the server log

- [The line format](OPERATIONS.md#the-line-format) and
  [Where the log goes](OPERATIONS.md#where-the-log-goes) describe the log, and the second gives the
  command that reads it for each install.
- A healthy start logs `Starting typed MCP Open Discovery runtime` first, with the transports and
  the directories it uses, then `Transport startup complete`, which lists the transports `enabled`,
  `started` and `failed`, and ends with `Typed MCP Open Discovery runtime started`. In the first
  line, `transportModes` lists the transports selected, and `amqpEnabled` echoes `AMQP_ENABLED`,
  which is on by default and only allows AMQP; `Transport startup complete` says what started.
- To see the log of a server that a stdio client launches, run the client's command in a terminal,
  such as `TRANSPORT_MODE=stdio node --disable-sigusr1 /path/to/mcp-open-discovery/dist-ts/src/main.js`: the server
  waits for JSON-RPC on standard input and logs to the terminal until Ctrl-C.
- `GET /health` answers without a token, in full to a caller on the server's host;
  [Health checks](OPERATIONS.md#health-checks) lists its fields.
- A stop logs `Received shutdown signal`, and then an `ERROR` line when the sandbox child is running
  ([below](#the-log-shows-sandbox-child-exited-at-error-after-received-shutdown-signal)).

## Install and build

### `npm ci` warns `EBADENGINE`

**Cause.** The Node.js that runs npm is outside the `engines.node` range in `package.json`,
`^22.15.0 || >=24`. npm installs anyway.

**Fix.** Install a Node.js release in that range ([Requirements](INSTALL.md#requirements)), then run
`npm ci` again, so that the native addon below is fetched or built for it.

### `npm ci` fails with `gyp ERR!` lines from `better-sqlite3`

**Cause.** `better-sqlite3`'s install script, `prebuild-install || node-gyp rebuild --release`,
found no prebuilt binary for this platform and Node.js version, so it compiled one, and the C/C++
toolchain, `make` or Python 3 is missing.

**Fix.** Install the toolchain (`build-essential` and `python3` on Ubuntu) and run `npm ci` again.
[Requirements](INSTALL.md#requirements) lists what the addon needs.

### The server stops at startup with `NODE_MODULE_VERSION` or `Could not locate the bindings file`

After a Node.js upgrade, Node.js reports:

```text
was compiled against a different Node.js version using
NODE_MODULE_VERSION <n>. This version of Node.js requires
NODE_MODULE_VERSION <m>.
```

When the addon was never built, the `bindings` package reports `Could not locate the bindings file.`
followed by the paths it tried under `node_modules/better-sqlite3`.

**Cause.** `better-sqlite3` is a compiled addon, built for one Node.js ABI. A different Node.js
major cannot load it, and an install that skipped or failed its install script has none. The server
opens its plugin database with it during startup, so it stops there.

**Fix.** Rebuild the addon with the Node.js that runs the server, from the checkout:

```bash
npm rebuild better-sqlite3
```

Under systemd, run the installer again from your checkout with the options of the original install.
It builds the application with the Node.js the service runs
([Upgrading an Ubuntu install](OPERATIONS.md#ubuntu-with-systemd)).

### `dist directory missing for plugin <name>`

**Cause.** The built-in plugins are not compiled. The `start`, `start:http`, `start:stdio` and
`start:amqp` scripts compile only the runtime (`build:ts`), and each built-in needs its own `dist/`
under `plugins/src/<name>/`. The server logs one line for each plugin that has none, and exits when
no plugin is left to serve.

**Fix.** Run `npm run build` once after cloning and again after any change under `plugins/src/`
([From source](INSTALL.md#from-source)).

### `error: node v<version> does not satisfy package.json engines.node (^22.15.0 || >=24)`

**Cause.** The Ubuntu installer installs `nodejs` with `apt-get` and checks the version it got
against `engines.node` before building. The packages apt can reach are older than that.

**Fix.** Make a Node.js release in the range available to apt, then run the installer again
([Ubuntu with systemd](INSTALL.md#ubuntu-with-systemd)).

### The Ubuntu installer ends with `✗ http://127.0.0.1:6270/health did not respond within 30s`

**Cause.** The service was started, but `/health` did not answer on `127.0.0.1` within 30 seconds.
The check always asks `127.0.0.1`, so a server installed with `--bind` set to an address other
than `0.0.0.0` or `127.0.0.1` fails it while it serves on that address.

**Fix.** Run the command the installer prints after the failure,
`journalctl -u mcp-open-discovery -n 50 --no-pager`, and look up the first error on this page. For
a server bound to one address, check `/health` on that address.

### The installer stops with `Keycloak did not publish realm 'mcp-open-discovery' within 10 minutes.`

Under Docker Compose the same failure shows as a `keycloak` container that keeps restarting.

**Cause.** Keycloak did not start. Its log says why; the installer prints the command that reads
it, `docker compose -f /opt/mcp-open-discovery/docker/compose.yml logs keycloak`. The usual causes:

- **No hostname.** Keycloak runs in production mode, which does not start without a hostname while
  its `hostname-strict` option is on, as it is by default; the log's error names `hostname`. The
  installer gives Keycloak a hostname only with `--keycloak-public-url`, and compose only when
  `docker/.env` sets `KEYCLOAK_PUBLIC_URL`.
- **A database password that does not open the database.** The `keycloak_postgres_data` volume
  keeps the `KEYCLOAK_DB_PASSWORD` it was created with
  ([Passwords](KEYCLOAK_PRODUCTION.md#passwords)).

**Fix.** Run the installer again with `--keycloak-public-url`
([Install](OAUTH_DEPLOYMENT.md#install)), or set `KEYCLOAK_PUBLIC_URL` in `docker/.env` and start
the profile again ([Steps](OAUTH_DEPLOYMENT.md#steps), which also covers a volume created with
another password).

### On Windows, a `NAME=value npm run …` command fails with `is not recognized`

**Cause.** Command Prompt and PowerShell do not read `NAME=value command`, which is POSIX shell
syntax. Both report the start of the line as a command they do not recognise.

**Fix.** Set the variable first, then run the command. [Windows](INSTALL.md#windows) gives the
PowerShell and Command Prompt forms, and the shells that run the POSIX form as written.

## Startup

### `Refusing to start: a boolean environment variable holds a value that is neither on nor off.`

```text
Error: Refusing to start: a boolean environment variable holds a value that is neither on nor off.
  OAUTH_ENABLED="ture" (turns a protection on)
Accepted: on: 1, true, yes, on; off: 0, false, no, off (case-insensitive). Unset or empty means the flag's default. An unrecognised value is refused rather than defaulted, because a default silently picks one side.
```

With more than one bad value the first line reads
`Refusing to start: <n> boolean environment variables hold a value that is neither on nor off.`,
and each variable gets its own line.

**Cause.** A boolean variable holds a word that is neither on nor off: a typo, or a `{{…}}`
placeholder copied from `scripts/server.env.template` and never filled in. The server checks every
boolean it and its built-in plugins read before it binds a port or loads a plugin.

**Fix.** Set each variable named to one of the accepted words, or unset it, wherever it is set: the
shell, `/etc/mcp-open-discovery/server.env`, `docker/.env`, or a stdio client's `env`.
[Boolean values](ENVIRONMENT_VARIABLES.md#boolean-values) has the rule and the list of variables.

### `Error: No transports could be started`

**Cause.** None of the selected transports came up:

- `TRANSPORT_MODE` names no transport the server knows. Entries other than `stdio`, `http` and
  `amqp`, such as `sse` or `streamable-http`, are dropped without a warning.
- `TRANSPORT_MODE` selects only `amqp`, and the broker is unreachable or `AMQP_ENABLED` is off. The
  `Transport startup complete` line before the error lists the transport under `failed`.

**Fix.** Set `TRANSPORT_MODE` to the transports to serve
([Core Runtime](ENVIRONMENT_VARIABLES.md#core-runtime)). For a broker that cannot be reached, see
[AMQP](#amqp) below.

### `No built-in plugins found: <directory> does not exist.`

In place of `does not exist`, the message reads `contains no plugin directory with an mcp-plugin.json`
for an empty directory, or `cannot be read (<code>)` when the account running the server cannot
read it. The rest of the message says where built-in plugins are read from.

**Cause.** The server reads its built-in plugins from `plugins/src/` in the tree that holds the
`dist-ts/` it was started from, never from the working directory. A copy of `dist-ts/` without
`plugins/src/` beside it, or an incomplete checkout, has none. The message names the directory it
searched.

**Fix.** Start `dist-ts/src/main.js` from a complete checkout or install, readable by the account
that runs it. [Paths and the working directory](ENVIRONMENT_VARIABLES.md#paths-and-the-working-directory)
explains how the server finds its tree.

### `TypeError: invalid IP address: true`

**Cause.** `TRUST_PROXY=true`. Express reads the value as an address, `true` is not one, and the
HTTP transport cannot start. Any other word that is not an address or a name `TRUST_PROXY` accepts
fails the same way.

**Fix.** Set `TRUST_PROXY` to the proxy's address or range, or unset it
([Core Runtime](ENVIRONMENT_VARIABLES.md#core-runtime)).
[`TRUST_PROXY`](OAUTH_DEPLOYMENT.md#trust_proxy) covers a TLS-terminating proxy in front of the
server.

### The log says `HTTP transport listening`, but another process answers on the port

**Cause.** Another process already holds the HTTP port, and the server does not detect it. It logs
`HTTP transport listening` and `Typed MCP Open Discovery runtime started` as usual, without
listening. A server whose only transport is HTTP then exits with status 0 and no further log line;
under systemd that status is not a failure, so the service is not restarted. A server that also
runs stdio or AMQP keeps running without HTTP. Requests to the port reach whatever holds it, which
can be another instance of this server, such as one a stdio client launched with `http` in
`TRANSPORT_MODE` ([below](#a-stdio-servers-log-shows-enabledstdiohttp)).

**Fix.** Find the process that holds the port, and stop it or move one of the two to another port
with `HTTP_PORT` ([Core Runtime](ENVIRONMENT_VARIABLES.md#core-runtime), which also says why a
container stays on 6270):

```bash
ss -ltnp 'sport = :6270'                # Linux
lsof -nP -iTCP:6270 -sTCP:LISTEN        # macOS
```

### After an upgrade, a built-in is listed as `error` with `Tool <name> is already registered`

**Cause.** The release changed the version of a built-in plugin, and the plugin database still has
the earlier version as active. The earlier version's row keeps serving, with the code of the new
release, and the new version's row cannot register the same tools.

**Fix.** Nothing is missing from the tool list, so it can stay as it is. To serve under the new
version, call `mcp_od_registry_deactivate` on the earlier version's id, then
`mcp_od_registry_activate` on the new one. Tools that were switched off stay off.

## stdio clients

### The client's log shows `spawn node ENOENT`

**Cause.** The client could not find `node`. Desktop clients often start commands without the
shell's `PATH`, and a `node` installed by a version manager is outside the system `PATH`.

**Fix.** Give `command` the absolute path to `node`, which `command -v node` prints in a POSIX shell
and `where node` in a Windows command prompt ([stdio](CLIENTS.md#stdio)).

### `Error: Cannot find module '<path>/dist-ts/src/main.js'`

**Cause.** The path in `args` is wrong or relative, or the runtime has not been built.

**Fix.** Run `npm run build` in the checkout, and give `args` the absolute path to
`dist-ts/src/main.js` ([stdio](CLIENTS.md#stdio)).

### A stdio server's log shows `"enabled":["stdio","http"]`

**Cause.** `TRANSPORT_MODE` reaches the server with `http` in it, from the client's entry or from
the environment the client passes on. With `TRANSPORT_MODE` unset, a server outside this
project's image serves stdio only. With `http` added, each launch also binds the HTTP port, on `HTTP_HOST`. It then
holds the port another server on the host needs, or, when that port is taken, logs
`HTTP transport listening` without listening
([above](#the-log-says-http-transport-listening-but-another-process-answers-on-the-port)).

**Fix.** Add `"env": { "TRANSPORT_MODE": "stdio" }` to the client's entry ([stdio](CLIENTS.md#stdio)).

### A stdio client cannot parse the server's output, which starts with `> @vibeforge-systems/mcp-open-discovery@<version> start:stdio`

**Cause.** The client's entry launches the server through `npm run`, or through a wrapper that
prints to standard output. npm prints its script banner on standard output, the stream that carries
JSON-RPC, and `start:stdio` prints a second banner for the `build:ts` step it runs first.

**Fix.** Launch `node` on `dist-ts/src/main.js` directly ([stdio](CLIENTS.md#stdio)).

## HTTP clients

### `curl -s http://127.0.0.1:6270/health` prints nothing

`-s` hides curl's own error. With `-sS` it shows `curl: (7) Failed to connect to 127.0.0.1 port 6270`.

**Cause.** Nothing accepts connections there. The server is not running or has exited (look for the
first error in its log), it serves another port (`HTTP_PORT`), or it runs without HTTP, which is
what a server outside a container does unless `TRANSPORT_MODE` names `http`. From another machine,
a server bound to loopback, the default outside a container, or a firewall gives the same answer.

**Fix.** Start the server as one of the routes in [Installing](INSTALL.md) describes, and check
`HTTP_PORT`, `HTTP_HOST` and `TRANSPORT_MODE` ([Core Runtime](ENVIRONMENT_VARIABLES.md#core-runtime)).

### `406 Not Acceptable`

```json
{
  "jsonrpc": "2.0",
  "error": {
    "code": -32000,
    "message": "Not Acceptable: Client must accept both application/json and text/event-stream"
  },
  "id": null
}
```

A `GET /mcp` answers `Not Acceptable: Client must accept text/event-stream` instead.

**Cause.** An `initialize` request, or any request inside a session, sent without both media types
in `Accept`. The server adds the header itself only for one-shot requests.

**Fix.** Send `Accept: application/json, text/event-stream` on every `POST`, and
`Accept: text/event-stream` on `GET` ([Session clients](TRANSPORT_ARCHITECTURE.md#session-clients)).

### `400` `Bad Request: No valid session ID provided or invalid request`

**Cause.** The server could not read the body as one JSON-RPC 2.0 message. Most often the request
lacks `Content-Type: application/json`, so the body is never parsed; `curl -d` without `-H` sends
`application/x-www-form-urlencoded`. A batch array, or a body without `"jsonrpc":"2.0"`, gets the
same answer.

**Fix.** Send `Content-Type: application/json` and one JSON-RPC message per request
([Limits and errors](TRANSPORT_ARCHITECTURE.md#limits-and-errors)).

### `400` `Invalid or missing session ID`

**Cause.** A `GET` or `DELETE /mcp` with no `Mcp-Session-Id` header. With OAuth on, a bare `GET /mcp`
sent to test a token gets this answer once the token is accepted.

**Fix.** Send the id that `initialize` returned
([Session clients](TRANSPORT_ARCHITECTURE.md#session-clients)).

### `404` `Session not found`

The body is a JSON-RPC error with code `-32001`.

**Cause.** The request's `Mcp-Session-Id` names no live session: the session was deleted, went unused
for `HTTP_SESSION_IDLE_TIMEOUT_MS`, gave way at `HTTP_MAX_SESSIONS`, or was opened before the server
restarted. With OAuth on, it is also the answer when the session was opened with a token of another client
or user
([Sessions belong to the caller who opened them](OAUTH_DEPLOYMENT.md#sessions-belong-to-the-caller-who-opened-them)). A client that follows the MCP specification opens a new session by itself.

**Fix.** Reconnect the client. In a client you write, send `initialize` without the `Mcp-Session-Id`
header ([Session clients](TRANSPORT_ARCHITECTURE.md#session-clients)). For a client that cannot
reconnect and goes quiet for longer than an hour, raise `HTTP_SESSION_IDLE_TIMEOUT_MS`, or set it to
`0`. A restart ends every session whatever that value is.

### `503` `Too many open sessions; try again later`

**Cause.** `HTTP_MAX_SESSIONS` sessions are open and every one is in use, so none can give way to a new
`initialize`. A session with an open `GET` stream counts as in use.

**Fix.** Raise `HTTP_MAX_SESSIONS`, or find the client that opens the sessions. `/health` reports how
many are open as `http.openSessions` ([Session limits](TRANSPORT_ARCHITECTURE.md#session-limits)).

### `503` `Too many requests in progress; try again later`

**Cause.** `HTTP_MAX_CONCURRENT_REQUESTS` requests are running, or `HTTP_MAX_STATELESS_REQUESTS` of them
without a session.

**Fix.** Retry after the `Retry-After` time. Have a client that makes many calls open a session, and raise
the limit if the load is expected
([Limits and errors](TRANSPORT_ARCHITECTURE.md#limits-and-errors)).

### `413` `Request body too large`

**Cause.** The body is larger than `HTTP_MAX_BODY_BYTES`, 1 MiB by default.

**Fix.** Raise `HTTP_MAX_BODY_BYTES`, or send less in one call.

### `/health` answers `{"status":"healthy"}` and nothing else

**Cause.** The request did not come from the server's own host, or a proxy forwarded it. A request to a
port that Docker publishes counts as coming from another host.

**Fix.** Ask on the server's host, inside the container, or with a token
([Who sees what](OPERATIONS.md#who-sees-what)).

### `409 Conflict`

The body's message is `Conflict: Only one SSE stream is allowed per session`.

**Cause.** A second `GET /mcp` stream for a session whose first stream is still open. A session has
one stream for the messages the server sends on its own.

**Fix.** Close the open stream before opening another, or open a new session.

### `400` `Bad Request: Unsupported protocol version: <version> (supported versions: <list>)`

**Cause.** A request other than `initialize` carries an `MCP-Protocol-Version` header that the
pinned MCP SDK does not support.

**Fix.** Send a version from the list, the one `initialize` negotiated, or no header
([Protocol Versions](TRANSPORT_ARCHITECTURE.md#protocol-versions)).

### The response body starts with `event: message`

**Cause.** Answers to requests are server-sent events, one-shot requests included: an
`event: message` line, then the JSON-RPC message on a `data:` line. A client that parses the body as
JSON fails on it.

**Fix.** Read the message from the `data:` line, as `sed -n 's/^data: //p'` does in a shell
([Responses are server-sent events](TRANSPORT_ARCHITECTURE.md#responses-are-server-sent-events)).

## OAuth

With `OAUTH_ENABLED` on, every request to `/mcp` passes the checks below in this order. A refusal is
a JSON body with `error` and `error_description`, and a `401` or `403` also carries the
`WWW-Authenticate` challenge that [What it publishes](OAUTH_DEPLOYMENT.md#what-it-publishes)
describes.
[What the server is, and what it is not](OAUTH_DEPLOYMENT.md#what-the-server-is-and-what-it-is-not)
describes each check. `GET /` answers without a token, and its `oauth.enabled` says whether the
checks run.

### `400` `HTTPS required for OAuth protected resources`

**Cause.** The request reached the server as plain HTTP. HTTPS is required on every bind but loopback,
and anywhere with `OAUTH_REQUIRE_HTTPS=true`. Behind a TLS-terminating proxy, the server takes the
scheme from `X-Forwarded-Proto` only when `TRUST_PROXY` trusts the proxy's address. On a loopback bind,
a request that a proxy passed on gets this answer too unless the proxy says `X-Forwarded-Proto: https`.
nginx does not send that header unless it is configured to.

**Fix.** Have the proxy send `X-Forwarded-Proto: https`, and set `TRUST_PROXY` to cover its address
when it runs on another host ([`TRUST_PROXY`](OAUTH_DEPLOYMENT.md#trust_proxy)). A client that
speaks plain HTTP to the port directly is refused; `OAUTH_REQUIRE_HTTPS=false` accepts it, and its token
then crosses the network in the clear.

### `401` `Bearer token required`

**Cause.** The request has no `Authorization: Bearer <token>` header. A header with another scheme,
such as `Basic`, counts as none.

**Fix.** Configure the client with a token, or let a client that implements MCP authorization
discover the authorization server ([HTTP](CLIENTS.md#http),
[Getting a token](OAUTH_DEPLOYMENT.md#getting-a-token)).

### `401` `Token format invalid`

**Cause.** The token is shorter than 20 characters, or holds a character other than letters, digits,
`-`, `_`, `=` and `.`. A token copied with its quotes or a line break fails here, and so does the
`null` that `jq -r .access_token` prints when the token request itself failed.

**Fix.** Request a new token and check what the request returned
([Getting a token](OAUTH_DEPLOYMENT.md#getting-a-token)).

### `401` `Token is invalid or expired`

**Cause.** The authorization server answered that the token is not active: expired, revoked, or unknown to
it. The answer is remembered for 30 seconds. With `OAUTH_INTROSPECTION_ENDPOINT` unset and `OAUTH_ALLOW_DEV_TOKENS` off, every token is refused this way
without a call.

When the authorization server reports a token active but its `exp` has already passed by the
server's clock, the answer is `401` `Token has expired` instead. Request a new token, and check that
the two hosts' clocks agree.

**Fix.** Request a new token
([Getting a token](OAUTH_DEPLOYMENT.md#getting-a-token)), and check that it comes from the realm that
`OAUTH_INTROSPECTION_ENDPOINT` names.

If every token is refused since Keycloak was upgraded, the tokens do not name the server's own client.
Keycloak 26.6.2 and later then call them invalid, and log `INTROSPECT_TOKEN_ERROR` with
`is not in the token audience`. Run `node scripts/keycloak-realm.js provision` once
([Upgrading Keycloak](KEYCLOAK_PRODUCTION.md#upgrading-keycloak)).

### `503` `The authorization server could not be asked about this token; try again later`

**Cause.** The server got no usable answer about the token, so it neither accepts nor refuses it. The
server log says why, after `Token introspection failed`:

- **`Introspection endpoint returned <status>`.** The
  authorization server refused the server's own introspection request. A `401` means it rejected
  `OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET`. In the Docker Compose stack, the server's
  `OAUTH_CLIENT_SECRET` has to be set to the realm client's secret, as
  [What reaches the server](OAUTH_DEPLOYMENT.md#what-reaches-the-server) describes. A `404` means `OAUTH_INTROSPECTION_ENDPOINT`
  names the wrong path.
- **`fetch failed: <reason>`.** The server could not reach the
  introspection endpoint: a wrong host or port, or an authorization server that is not up yet
  ([First start is slow](KEYCLOAK_PRODUCTION.md#first-start-is-slow)).
- **`The operation was aborted due to timeout`.** The call took longer than
  `OAUTH_INTROSPECTION_TIMEOUT_MS`.
- **No log line.** 32 calls were already running, so the authorization server is slow or many unknown
  tokens arrived at once.

**Fix.** Correct the variables the log points at
([HTTP And OAuth](ENVIRONMENT_VARIABLES.md#http-and-oauth)) and restart the server. A token the server
accepted within the last `OAUTH_TOKEN_CACHE_TTL` seconds keeps working meanwhile.

### `401` `Token issuer not accepted`

The log names both values:
`Rejecting a token minted by an unexpected issuer {"expected":"<OAUTH_AUTHORIZATION_SERVER>","received":"<iss>"}`.

**Cause.** The token's `iss` differs from `OAUTH_AUTHORIZATION_SERVER`, or the introspection response
has none, which the log shows as `<none>`. This happens when the
authorization server's public URL changes and `OAUTH_AUTHORIZATION_SERVER` keeps the old one, or
when the token comes from another realm or server.

**Fix.** Set `OAUTH_AUTHORIZATION_SERVER` to the issuer the authorization server publishes, and
restart.
[Changing a public URL or the authorization server](OAUTH_DEPLOYMENT.md#changing-a-public-url-or-the-authorization-server)
shows how to compare the two. For an authorization server that leaves `iss` out of its introspection
response, set `OAUTH_ALLOW_MISSING_ISSUER=true`.

### `401` `Token audience not accepted`

The log names both values:
`Rejecting a token addressed to a different audience {"expected":"<OAUTH_AUDIENCE>","received":"<aud>",…}`.

**Cause.** The token's `aud` does not include `OAUTH_AUDIENCE`. When every token is refused this way,
the authorization server is not putting that value in `aud`: with Keycloak, the audience mapper is
missing or names another URL. When only some users or clients are refused, they lack the
`mcp-access` role: the audience comes with `mcp:read`, which Keycloak issues to holders of that role.

**Fix.** For one user or client, give it the role
([Who gets access](KEYCLOAK_PRODUCTION.md#who-gets-access)) and request a new token. For all of them,
make the mapper and `OAUTH_AUDIENCE` name the same URL, and restart
([Changing a public URL or the authorization server](OAUTH_DEPLOYMENT.md#changing-a-public-url-or-the-authorization-server)).

### `401` `Token client not accepted`

The log names the client:
`Rejecting a token issued to a client that is not in OAUTH_ALLOWED_CLIENT_IDS {"received":"<client_id>"}`.

**Cause.** `OAUTH_ALLOWED_CLIENT_IDS` is set and does not name the client the token was issued to.
`<none>` means the introspection response carried no `client_id`.

**Fix.** Add the client's id to the list and restart. Clients that register themselves, such as
Claude, get a new id each time; to admit them, leave the variable empty and rely on the
`mcp-access` role ([Who gets access](KEYCLOAK_PRODUCTION.md#who-gets-access)).

### `403` `Invalid Host: <hostname>` or `Invalid Origin: <origin>`

The server logs `Refused an HTTP request whose Host header is not allowed` or the same for
`Origin`, with the header it refused.

**Cause.** The [Host and Origin checks](ENVIRONMENT_VARIABLES.md#host-and-origin-checks) refused the
request. On a bind wider than loopback, every request with an `Origin` header is refused until its
origin is listed, and only browsers send one. On a loopback bind, the `Host` header must name
`localhost`, `127.0.0.1` or `[::1]`, and a browser's `Origin` one of the same. A proxy or tunnel on
the same host that forwards the public hostname in `Host`, such as `cloudflared` in front of
`HTTP_HOST=127.0.0.1`, is refused, and so is a browser client served from another origin.

**Fix.** Set `HTTP_ALLOWED_HOSTS` to the hostnames clients use, such as the tunnel's public name,
and `HTTP_ALLOWED_ORIGINS` to the origins a browser client is served from. Each replaces its
default, so add `localhost` and `127.0.0.1` to the host list when local clients connect too. The
Ubuntu installer writes the host list for a loopback `--bind` with `--public-url`.

### `403` `Scope 'mcp:read' required`

The `WWW-Authenticate` header carries `error="insufficient_scope"` and the advertised scopes.

**Cause.** The token does not carry `mcp:read`, which every request needs. In the shipped realm
that usually means the user or service account has none of the roles `mcp-viewer`, `mcp-access` and
`mcp-admin`.

**Fix.** Give it one ([Who gets access](KEYCLOAK_PRODUCTION.md#who-gets-access)), then request a token with `mcp:read` ([Getting a token](OAUTH_DEPLOYMENT.md#getting-a-token)).
For clients that register themselves, the realm side is under
[Realm default client scopes](KEYCLOAK_PRODUCTION.md#realm-default-client-scopes).

### A tool answers `<tool> needs the permission "manage" (mcp:admin), and this caller has "use"`

The result has `isError: true` and the code `insufficient_scope`. The same text comes with `use` and
`mcp:tools`.

**Cause.** The caller is accepted, and its [permission level](SECURITY_MODEL.md#who-can-call-tools) is
below the one the tool needs. The text says what decides the level: the token, or a setting.

**Fix.** With a token from the shipped realm, one of these:

- The realm is older than the levels. Run `node scripts/keycloak-realm.js provision` once
  ([Upgrading](UPGRADING.md#permission-levels)).
- The account does not have the role. Give it with `provision --grant-admin NAME`
  ([Who gets access](KEYCLOAK_PRODUCTION.md#who-gets-access)).
- The account has the role, and the app registered without the scope. Run `provision` again, and have the
  server advertise the scope ([Advertising `mcp:admin`](KEYCLOAK_PRODUCTION.md#advertising-mcpadmin)).

`node scripts/keycloak-realm.js verify` tells them apart. The app has the new level when it next refreshes
its token, within five minutes unless you raised the lifespan. With another provider, see
[Scopes to issue from another authorization server](OAUTH_DEPLOYMENT.md#scopes-to-issue-from-another-authorization-server).
Without OAuth, set `HTTP_UNAUTHENTICATED_LEVEL`, and for AMQP `AMQP_MAX_LEVEL`
([Permission levels](ENVIRONMENT_VARIABLES.md#permission-levels)).

### Signing in fails with `invalid_scope` after `mcp:admin` was added to `OAUTH_SUPPORTED_SCOPES`

**Cause.** The realm, or the app's own client in it, does not have the scope the server now advertises.

**Fix.** Run `node scripts/keycloak-realm.js provision`, which adds the scope to the realm and to every
client that has `mcp:tools`, and sign in again.

### Startup warns `OAUTH_AUDIENCE is unset, so token audience is NOT validated.`

**Cause.** `OAUTH_ALLOW_ANY_AUDIENCE` is on and `OAUTH_AUDIENCE` is unset, so the server accepts tokens
its authorization server issued for other resources.

**Fix.** Set `OAUTH_AUDIENCE`, with an audience mapper that matches
([What the server is, and what it is not](OAUTH_DEPLOYMENT.md#what-the-server-is-and-what-it-is-not)),
and remove `OAUTH_ALLOW_ANY_AUDIENCE`.

### The server exits with `Refusing to start: OAUTH_ENABLED is on and a token check is not configured.`

**Cause.** OAuth is on, and `OAUTH_AUDIENCE` or `OAUTH_AUTHORIZATION_SERVER` is unset or empty. The lines
under the message say which. Earlier releases started, with a warning, and did not make that check.

**Fix.** Set the audience to the value the realm's mapper emits and the issuer to the one the realm
publishes
([Changing a public URL or the authorization server](OAUTH_DEPLOYMENT.md#changing-a-public-url-or-the-authorization-server)
shows how to compare them). The message also names the setting that accepts tokens without the check.

### The server exits with `Refusing to start: HTTP_HOST=<address> is not loopback and OAuth is off`

**Cause.** With OAuth off, anyone who can reach the port can call its tools, so the server does not
start on such a bind unless the environment says it is intended. The image binds `0.0.0.0`, so
`docker run` without OAuth stops here.

**Fix.** Turn OAuth on ([OAuth deployment](OAUTH_DEPLOYMENT.md)), set `HTTP_HOST=127.0.0.1` outside a
container, or set `HTTP_ALLOW_UNAUTHENTICATED=true` when something else limits who can reach the port.
For `docker run`, publish the port on loopback with it:

```bash
docker run --rm -p 127.0.0.1:6270:6270 -e HTTP_ALLOW_UNAUTHENTICATED=true <image>
```

## AMQP

### The server exits with `Refusing to start: AMQP_URL is unset or uses the broker's built-in guest login`

**Cause.** `TRANSPORT_MODE` names `amqp`, `AMQP_ENABLED` is on, and the login is `guest` or missing. The
broker's accounts are the only access control on this transport.

**Fix.** Create a broker account for the server and put it in `AMQP_URL`, or set `AMQP_ENABLED=false`. On
a broker only this host can reach, `AMQP_ALLOW_GUEST_LOGIN=true` accepts it.

### `Transport startup complete` lists `amqp` under `failed` with `connect ECONNREFUSED <host>:<port>`

```text
Transport startup complete {"enabled":["http","amqp"],"started":["http"],"failed":[{"mode":"amqp","error":"connect ECONNREFUSED 127.0.0.1:5672"}]}
```

**Cause.** No broker accepts connections at the host and port in `AMQP_URL`. The server keeps its
other transports and, with `AMQP_AUTO_RECOVERY` on, retries the broker in the background; the
`amqp.recovery` field of `/health` shows the state, the next attempt and the last error. When AMQP
is the only transport, the start fails with
[`No transports could be started`](#error-no-transports-could-be-started).

**Fix.** Start the broker, or correct `AMQP_URL`
([AMQP Transport](ENVIRONMENT_VARIABLES.md#amqp-transport)). In the Docker Compose stack the broker
is the `amqp` profile ([Docker Compose](INSTALL.md#docker-compose)).

### `ACCESS_REFUSED - Login was refused using authentication mechanism PLAIN`

**Cause.** RabbitMQ rejected the user and password in `AMQP_URL`. RabbitMQ's built-in `guest`
account logs in only over loopback, so a `guest` URL fails against a broker on another host.

**Fix.** Put an account the broker has in `AMQP_URL`: the one the Ubuntu installer created, recorded
in `/etc/mcp-open-discovery/server.env`, or the login the compose `amqp` profile ships
([Docker Compose](INSTALL.md#docker-compose)).

### The client fails with `MCP error -32001: Request timed out`

That is the MCP TypeScript SDK client giving up on an answer.

**Cause.** The request reached no server, or its answer had nowhere to go:

- The server is not serving AMQP. `/health` shows `"connected":true` under `amqp` once it is.
- The client publishes to another exchange than the server's `AMQP_EXCHANGE`, where no server queue
  is bound.
- A client of its own that sends a request without the `replyTo` and `correlationId` properties.
  The server runs the request, but the answer has no address.

**Fix.** Match the client to the server's settings ([AMQP](CLIENTS.md#amqp)). The properties every
request must carry are in the extension contract, §6 of
[the AMQP transport contract](AMQP_SESSION_MODEL.md).

## Plugins and the sandbox

### `Marketplace error: …` from `mcp_od_registry_list_available`

- `MARKETPLACE_URL is not set, so there is no marketplace to list.` No marketplace is configured.
- `Request failed with status code 404`, or
  `Marketplace at <url> did not return a listings catalogue from /api/listings (page 1)`. The URL
  answers but serves no catalogue at `/api/listings`. The project's hosted marketplace,
  `www.mcp-open-discovery.com`, is not serving listings yet and answers this way. A
  `MARKETPLACE_URL` that ends in `/api` sends the request to `/api/api/listings`.

**Fix.** Install plugins from a local archive or a URL
([Installing A Plugin](PLUGIN_OPERATIONS.md#installing-a-plugin)). For a
marketplace that does serve listings, [Plugin Database And Marketplace](ENVIRONMENT_VARIABLES.md#plugin-database-and-marketplace)
gives the shape of `MARKETPLACE_URL`.

### `Signature verification failed for plugin <id>: No valid signature found against trusted keys (<detail>)`

**Cause.** Every install other than a built-in must carry a signature by a key in the server's trust
store. The bundle is unsigned, or its signer's key is not trusted by this server. `<detail>` gives the
reason for each signature. `does not match dist.hash` and `does not match this manifest` mean the key is
trusted and the bundle is not what it signed.

**Fix.** Install a release signed by a publisher this server trusts. For one of VibeForge's own plugins,
check that `PLUGIN_TRUST_SHIPPED_KEYS` is not off and that the key was not revoked
(`mcp_od_registry_list_signing_keys`). Any other publisher's key is provisioned
with `VIBEFORGE_PUBLIC_KEY_PEM` and `VIBEFORGE_PUBLIC_KEY_ID`
([Plugin Policy And Packaging](ENVIRONMENT_VARIABLES.md#plugin-policy-and-packaging)). The one
exception for unsigned URL installs is under
[Reading An Install Result](PLUGIN_OPERATIONS.md#reading-an-install-result).

### `Plugin already installed: <id>`, `<id> is busy: <holder> is already in flight` or `No plugin root available for <id>`

**Cause and fix.** An id that is installed already, an operation on the same plugin still running,
or a superseded version whose files are gone.
[Updating And Rolling Back](PLUGIN_OPERATIONS.md#updating-and-rolling-back) and
[When An Operation Fails](PLUGIN_OPERATIONS.md#when-an-operation-fails) cover each one.

### A credentials tool fails with `Unsupported state or unable to authenticate data`

**Cause.** The server reads a different key from the one the credential store was written with: the
store was restored without its key file, or `MCP_CREDS_KEY` was set, changed or removed after the
secrets were stored.

**Fix.** Give the server the key the store was written with
([What `MCP_CREDS_KEY` changes](OPERATIONS.md#what-mcp_creds_key-changes)).

### A credentials or Proxmox tool says that a credential `does not verify`

**Cause.** The record was changed in the file and not by the server, or the store was written under
another key. When every credential says so, it is the key
([What `MCP_CREDS_KEY` changes](OPERATIONS.md#what-mcp_creds_key-changes)).

**Fix.** Find out who changed the file. Restore the store and its key from a backup, or remove the
credential with `mcp_od_credentials_remove` and add it again.

### A credentials or Proxmox tool fails with `expected a JSON object, got an array`

**Cause.** The credential store was migrated, and this plugin is too old to read it.

**Fix.** Update the plugin. Do not move the store aside, as the rest of the message suggests: it holds
your credentials. The two that read the store are `credentials` and `proxmox`
([Protecting the credential store against changes on disk](OPERATIONS.md#protecting-the-credential-store-against-changes-on-disk)).

### A client that was already connected does not see a new plugin's tools

**Cause.** The server adds the tools to every open session at once and sends
`notifications/tools/list_changed`, but only on a session's `GET` stream
([Session clients](TRANSPORT_ARCHITECTURE.md#session-clients)). A client that holds no stream open, or
that does not read its tool list again when told to, keeps the list it read when it connected. The
same client goes on listing the tools of a plugin that was turned off.

**Fix.** Reconnect the client, or start a new conversation in it. A new connection reads the current
list. `mcp_od_registry_list_plugins` shows whether the plugin is active on the server.

### Some plugins' tools are missing from the tool list

**Cause.** When a plugin fails to activate, the server starts without it. Each such plugin is logged
at `ERROR` with its id and an error code, and is listed in the `error` state
([When An Operation Fails](PLUGIN_OPERATIONS.md#when-an-operation-fails)); `/health` does not count
it. A built-in that failed before it was first installed is in the log only. One cause is a sandbox
child that cannot start
([below](#the-shared-plugin-sandbox-child-could-not-start-so-the-plugins-it-runs-are-not-served)), which
leaves out the plugins it would run.

**Fix.** Read the `Plugin failed to activate at boot and is not served` lines in the log, correct
the cause and restart. Each start tries a plugin in the `error` state again.

### The log shows `Sandbox child exited` at `ERROR` after `Received shutdown signal`

```text
[<time>] [INFO] [SERVER] Received shutdown signal {"signal":"SIGINT"}
[<time>] [ERROR] [SANDBOX] Sandbox child exited; in-flight calls report an UNKNOWN outcome and are NOT retried {"sandbox":"shared","activePlugins":[…]}
```

**Cause.** A normal stop. The server stops the sandbox child as it shuts down and logs the child's
exit at `ERROR` on every stop, whether the signal is Ctrl-C's `SIGINT` or the `SIGTERM` that
systemd and Docker send.

**Fix.** None, when `Received shutdown signal` comes first. Without that line, see
[below](#the-shared-plugin-sandbox-child-could-not-start-so-the-plugins-it-runs-are-not-served).

### `The 'shared' plugin sandbox child could not start, so the plugins it runs are not served.`

The `Plugin failed to activate at boot and is not served` line of each plugin the child would run
carries the start of this message.

**Cause.** The plugins that `MCPOD_SANDBOX_TIER` routes run in a separate Node.js process under
Node's permission model. When that process cannot start, the server starts without those plugins
rather than run them unconfined ([above](#some-plugins-tools-are-missing-from-the-tool-list)). The
child's own lines are logged as warnings prefixed `[shared]`, and name the cause, such as
`Cannot find module` for an incomplete build, or `Access to this API has been restricted` for a
grant that does not cover the deployment's layout. They are followed by
`Sandbox child exited; in-flight calls report an UNKNOWN outcome and are NOT retried` with no
`Received shutdown signal` before it.

**Fix.** For an incomplete build, run `npm run build`. `MCPOD_SANDBOX_TIER=off` runs every plugin in
the server process, which removes the boundary, so use it only to get running while the cause is
fixed ([Sandbox tier](ENVIRONMENT_VARIABLES.md#sandbox-tier),
[The tiers](PLUGIN_SANDBOXING.md#the-tiers--what-is-built-and-what-is-not)).

### `The plugin sandbox is not restarted automatically` or `The plugin sandbox is not restarted again`

**Cause.** The sandbox child exited while a call was waiting for it, broke a limit, or exited more than 3
times in 10 minutes. Its plugins, `prompts` and `openapi-bridge` by default, stay listed, and every call
to them reports an unknown outcome. The lines before it, marked `[shared]`, are what the child wrote.

**Fix.** Call `mcp_od_registry_deactivate` and then `mcp_od_registry_activate` for one of these plugins,
which brings the child back with all of them, or restart the server.

### `OAuth is off and a plugin runs in the sandbox, which can call every tool of this server over HTTP`

**Cause.** The server recognises requests of its sandbox child on Linux only
([There is no network permission](PLUGIN_SANDBOXING.md#there-is-no-network-permission)), and this one
runs on another system or cannot read `/proc`.

**Fix.** Turn OAuth on ([its settings](ENVIRONMENT_VARIABLES.md#http-and-oauth)), or use stdio.

### `No plugin is run in the sandbox, because this process was started without --disable-sigusr1`

**Cause.** On Windows, a server started without the flag cannot keep a process in the sandbox from
opening its debugger, so it starts without the plugins it would route
([Signals](PLUGIN_SANDBOXING.md#signals)).

**Fix.** Add the flag to the command that starts the server:
`node --disable-sigusr1 dist-ts/src/main.js`. The `npm run start*` scripts pass it.

### `The sandbox child's answer for plugin '<id>' was refused: <reason>`

**Cause.** A plugin in the sandbox child tried to register something the server does not accept from
it: a name that its manifest does not declare, a name that another installed plugin declares, or more
than [the limits](PLUGIN_SANDBOXING.md#limits-on-what-the-child-sends) allow. The error code is
`ERR_SANDBOX_ADVERTISEMENT_REFUSED`, nothing of the answer is registered, and the plugin is not served.

**Fix.** For `openapi-bridge`, the reason names the tool. If another plugin declares that name, set
`toolPrefix` for the specification
([its settings](ENVIRONMENT_VARIABLES.md#sandbox-tier)); if a limit was reached, expose fewer operations
with `include`, `exclude` or `tags`. A shipped plugin that is refused without a change of configuration
does not match its manifest: reinstall the server.

### `<name> is not a shared-tier plugin. MCPOD_SANDBOX_TIER selects a subset of: <list>.`

A plugin the shared tier refuses by name gets
`<name> cannot be served by the shared tier, and a missing write grant is not the reason.` followed
by the reason.

**Cause.** `MCPOD_SANDBOX_TIER` names a plugin outside the shared tier, or one the tier cannot
serve. No plugin activates with such a value, so the server logs this message for each plugin and
exits ([below](#no-plugin-is-active-n-plugins-failed-to-activate-at-boot)).

**Fix.** Name only plugins the tier serves, or use one of its keywords
([Sandbox tier](ENVIRONMENT_VARIABLES.md#sandbox-tier)), and restart.

### `No plugin is active: <n> plugin(s) failed to activate at boot.`

**Cause.** Every plugin failed, so the server had nothing to serve and refused to start. The cause
is the deployment rather than one plugin: a build without the plugins, or an `MCPOD_SANDBOX_TIER`
value the server refuses.

**Fix.** Read the `Plugin failed to activate at boot and is not served` lines above it, correct the
cause and restart.

### A tool fails with `ERR_ACCESS_DENIED`

The tool's error text is Node.js's own, such as
`Access to this API has been restricted. Use --allow-fs-read to manage permissions.`, and its
`structuredContent.denied` carries the `code`, `permission` and `resource`. The server log has a
warning containing `Tool <name> was refused by the runtime: ERR_ACCESS_DENIED`, with the same
permission and resource. `ERR_DLOPEN_DISABLED` is the same refusal for loading a native addon.

**Cause.** The plugin runs in the sandbox child, where Node.js allows reads of the granted paths
only, and no writes, child processes or worker threads. Nothing checks this at activation: the
refusal comes at the first call that touches the resource.

**Fix.** For a built-in that needs the resource, set `MCPOD_SANDBOX_TIER` so that it no longer
routes that plugin, which runs it in the server process with less containment
([What Node's permission model can constrain](PLUGIN_SANDBOXING.md#what-nodes-permission-model-can-constrain)).
For a plugin author,
[Reads Are Granted, Writes Are Not Asked For](PLUGIN_AUTHORING.md#reads-are-granted-writes-are-not-asked-for-and-both-fail-at-first-tool-call)
says what a routed plugin can rely on.

### `Mixed Zod versions detected in object shape.` or `inputSchema must be a Zod schema or raw shape, received an unrecognized object`

**Cause.** A tool's `inputSchema` is a JSON Schema object rather than a zod raw shape or a
`z.object(...)`, or the fields of one raw shape mix zod 3 and zod 4. The plugin does not activate.

**Fix.** Pass a raw shape built with one zod major, or a `z.object(...)`
([Tool Input Schemas](PLUGIN_AUTHORING.md#tool-input-schemas)).

### `External dependency '<name>' denied (PLUGIN_ALLOW_RUNTIME_DEPS disabled)`

The loader refuses a restricted core module the same way, with
`Plugin '<plugin>' attempted to require restricted core module '<module>' (resolves to '<root>') without the matching permission`.

**Cause.** A plugin that runs in the server process requires a package by name while `createPlugin`
runs, which the load-time guard refuses whether or not the bundle vendors the package, or requires a
core module its manifest does not grant.

**Fix.** Vendor every runtime dependency into the bundle and require it at the top level of a
module, not inside `createPlugin` ([Packaging Rules](PLUGIN_AUTHORING.md#packaging-rules)), and
declare the core modules the plugin needs
([What The Manifest `permissions` Block Means](PLUGIN_AUTHORING.md#what-the-manifest-permissions-block-means)).

### An `snmp` tool fails with `Unable to execute <command>`

```text
Unable to execute snmpget. Install Net-SNMP host binaries or start the Docker mcp-server container for project <name>, or set MCP_OD_SNMP_DOCKER_CONTAINER explicitly. [snmp container detection: host — <reason>]
```

**Cause.** The server runs outside a container, the host has no Net-SNMP command of that name on
`PATH`, and no running compose `mcp-server` container belongs to the project the message names. That
project is `COMPOSE_PROJECT_NAME`, or the name of the server's working directory when that is unset.

**Fix.** Install the Net-SNMP tools on the host (`snmp` on Ubuntu,
[System tools](INSTALL.md#system-tools)), or start the compose stack under the project the message
names, or set `MCP_OD_SNMP_DOCKER_CONTAINER` to the name of a running container that has them, as
the message says.

### An `nmap`, `snmp` or `net-utils` tool refuses its input or stops early

| The message says                                                  | Cause and fix                                                                                                                                                                                                       |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `The targets cover … addresses and one scan may cover …`          | The scan is larger than `MCP_OD_MAX_SCAN_ADDRESSES`. Split it, or raise the variable                                                                                                                                |
| `spawn nmap ENOENT`                                               | The server's host or container has no Nmap. [The published image](INSTALL.md#nmap-in-the-published-image) leaves it out, and one more file adds it. Elsewhere, install it ([System tools](INSTALL.md#system-tools)) |
| `8 scans are already running`                                     | Wait for one to finish. A client that cancels its call ends the scan                                                                                                                                                |
| `timing_template 5` and `MCP_OD_NMAP_ALLOW_T5`                    | Use 4, or turn the variable on                                                                                                                                                                                      |
| `has … addresses and one call covers at most …`                   | The range is larger than `MCP_OD_MAX_SNMP_DISCOVERY_ADDRESSES`, a /24 by default. Split it, or raise the variable                                                                                                   |
| `Cut off at the largest result`, or `truncated` in an SNMP result | The device or scan had more than one result holds. Ask for less, or raise `MCP_OD_MAX_RESULT_BYTES`                                                                                                                 |
| `Proxmox answered with something other than what was asked for`   | The answer lacks the field the message names, or is not from the Proxmox API. Check the credential's address, and what a proxy in between returns                                                                   |
| `SNMPv3 …` when a session is created                              | The options do not fit together: a user is always needed, a key needs its protocol, and privacy needs authentication                                                                                                |
| `Unknown object identifier` for a name                            | The MIB that defines the name is not installed where the command runs ([System tools](INSTALL.md#system-tools)). Use the numeric OID, or for `mcp_od_snmp_table` install the MIB                                    |
| `did not finish within … seconds`                                 | The program was ended at its deadline. Ask for less, or raise the call's timeout where it has one                                                                                                                   |

## Docker

### `docker compose ps` shows `mcp-server` as `unhealthy` or `Restarting`

**Cause.** The container's health check fetches `http://localhost:6270/health` inside it, and the
server is not answering there: it stops at startup and the restart policy starts it again, or
`HTTP_PORT` was changed from 6270.

**Fix.** Read `docker compose -f docker/compose.yml logs mcp-server` and look up the first error on
this page. Leave `HTTP_PORT` at 6270 ([Core Runtime](ENVIRONMENT_VARIABLES.md#core-runtime)).
[The container health check](OPERATIONS.md#the-container-health-check) shows how to read the last
probes.

### A variable set in `docker/.env` has no effect

For example, `mcp_od_registry_list_available` answers
`Marketplace error: MARKETPLACE_URL is not set, …` although `docker/.env` sets it.

**Cause.** Compose passes the container only the variables `docker/compose.yml` names for
`mcp-server`, and `docker/.env` and the shell fill only those. A `.env` at the repository root is not
read.

**Fix.** Add the variable to `mcp-server` in an override file ([Overrides](INSTALL.md#overrides)).
[Docker Compose](ENVIRONMENT_VARIABLES.md#docker-compose) in the variable reference lists the names
Compose does pass.

### Containers are still running after `npm run docker:down`

**Cause.** `npm run docker:down` names no profile, and Compose's `down` leaves the containers of a
profile it is not given, so the script removes only `mcp-server`. A stack that `npm run deploy:sh`
or `npm run deploy:ps` started belongs to another Compose project, `mcp-open-discovery` by
default, which `docker:down` does not touch.

**Fix.** Run `down` with the profiles named ([Profiles](INSTALL.md#profiles)), and for a stack the
redeploy scripts started, with their project named as well
([The redeploy scripts](INSTALL.md#the-redeploy-scripts)). `docker ps` lists what is still running.

### Starting the stack fails with `port is already allocated` or `address already in use`

Docker Engine 29 reports `Bind for 0.0.0.0:6270 failed: port is already allocated` when another
container publishes the port, and `failed to bind host port 0.0.0.0:6270/tcp: address already in use`
when a process outside Docker listens on it.

**Cause.** Something else holds a port the stack publishes: another container, or a server started
from source on the same host, which holds `6270` too. The other compose stack, started by the
`docker:*` scripts or by the redeploy scripts, usually fails earlier, at
[network creation](#starting-the-stack-fails-with-invalid-pool-request-pool-overlaps-with-other-one-on-this-address-space).

**Fix.** Stop the stack or the process that holds the port
([The redeploy scripts](INSTALL.md#the-redeploy-scripts)). `docker ps` shows each container's
published ports, and the `ss` and `lsof` commands
[above](#the-log-says-http-transport-listening-but-another-process-answers-on-the-port) find a
process outside Docker.

### Starting the stack fails with `invalid pool request: Pool overlaps with other one on this address space`

The line before it names the network, such as
`failed to create network docker_mcp-network: Error response from daemon: invalid pool request: Pool overlaps with other one on this address space`.

**Cause.** Another Docker network already holds the compose network's subnet, `10.253.0.0/24` by
default. Often it is the other compose stack: the `docker:*` scripts and the redeploy scripts run
separate Compose projects, and each creates its own network on that subnet.

**Fix.** Stop the other stack ([The redeploy scripts](INSTALL.md#the-redeploy-scripts)), or move
this one to a free `/24` with `MCP_NETWORK_PREFIX` ([Setting variables](INSTALL.md#setting-variables)).
`docker network ls` lists the networks that exist.

### `/health` shows `"amqp":{"enabled":false` with the `amqp` profile running

**Cause.** The profile starts only RabbitMQ. The container serves HTTP alone until `TRANSPORT_MODE`
selects `amqp` as well.

**Fix.** Start the stack with `TRANSPORT_MODE=http,amqp npm run docker:up:amqp`. `/health` then
shows `"connected":true` under `amqp` once the server holds a broker connection
([Docker Compose](INSTALL.md#docker-compose)).

## Still stuck?

- Search the open and closed issues, or open one, in
  [GitHub issues](https://github.com/VibeForge-Systems/mcp-open-discovery/issues). Include the `version` from
  `GET /health` or `package.json`, `TRANSPORT_MODE`, `node --version`, the operating system, how the
  server was installed, and the log from `Starting typed MCP Open Discovery runtime` to the first
  error. Read the log before posting it: tool errors and log lines can name internal hosts and paths.
- Do not report a security vulnerability in an issue. [SECURITY.md](../SECURITY.md#reporting-a-vulnerability)
  says how to report one privately.
- [Known limitations](../SECURITY.md#known-limitations) lists the gaps the server does not close,
  with what an operator does about each.
