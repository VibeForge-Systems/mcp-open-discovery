# OAuth deployment (bare-metal + Cloudflare Tunnel)

How to run MCP Open Discovery with OAuth enforced on a VM that has no
inbound ports open. For the Docker lab setup see `docker/compose.yml`; this
document covers the systemd install produced by `scripts/install_ubuntu.sh`.
For registering one particular client against the realm, see
`docs/SERVICENOW_OAUTH.md`.

## What the server is, and what it is not

The HTTP transport is an **RFC 7662 resource server**. Every bearer token on
`/mcp` is POSTed to `OAUTH_INTROSPECTION_ENDPOINT`, authenticated with
`OAUTH_CLIENT_ID` / `OAUTH_CLIENT_SECRET` over HTTP Basic, and the `active`
field in the response decides the request. Verdicts are cached in-process,
bounded by the token's own `exp`.

It does **not** verify JWT signatures locally — there is no JWKS fetch. Two
consequences:

- An authorization server with no introspection endpoint cannot be used.
- The introspection endpoint is fully trusted. Keep it on loopback or a private
  network — anything that can answer it can mint access.

Token **identity** is validated in the request path:

- `iss` is checked against `OAUTH_AUTHORIZATION_SERVER`. On by default; it needs
  no upstream configuration because the issuer is whatever the AS already emits.
  It checks nothing while `OAUTH_AUTHORIZATION_SERVER` is unset. An _absent_ `iss`
  is tolerated — RFC 7662 makes it optional — but a present and wrong one is
  refused.
- `aud` is checked against `OAUTH_AUDIENCE`, and is **off unless that is set**.
  Keycloak does not put the resource URI in `aud` without an audience mapper, so
  enabling this without one rejects every token. `scripts/install_ubuntu.sh`
  provisions the mapper with the `--public-url` value as the audience, verifies
  it by reading it back, and only then writes `OAUTH_AUDIENCE`. Without
  `--public-url` it leaves the check off.

Permission is a single scope check. The middleware is mounted once on `/mcp` and
requires `mcp:read`. `mcp:tools` and `mcp:resources` are advertised, in
`scopes_supported` and in the `insufficient_scope` challenge, but no code checks
them, so a token carrying `mcp:read` reaches every tool, as
[SECURITY.md](../SECURITY.md#security-model-and-operator-responsibilities) states.
Deciding who can obtain a token with `mcp:read` is the access-control decision.

The server logs which of these are in force at startup, and warns when the
audience is not among them. Read `issuer: enforced (null)` as no issuer check:
it means `OAUTH_AUTHORIZATION_SERVER` is unset. `scope: enforced per endpoint`
is the one `mcp:read` check above.

The Docker lab profile leaves these checks off. The `mcp-server` service in
`docker/compose.yml` passes no `OAUTH_AUTHORIZATION_SERVER`, `OAUTH_AUDIENCE` or
`OAUTH_RESOURCE_SERVER_URI`, so with OAuth on it checks neither `iss` nor `aud`
and advertises no authorization server. Add them in a local Compose
override file before any client but a lab one connects. The installer sets the
first and third itself, and the second when given `--public-url`.

### Not an authorization server, and not an OAuth client

There is no `/authorize`, `/token` or `/register` endpoint. Keycloak is the
authorization server, so the authorization-server side of the MCP authorization
specification (client registration, the RFC 9207 `iss` response parameter) is
Keycloak configuration: see
[MCP client onboarding](KEYCLOAK_PRODUCTION.md#mcp-client-onboarding-dynamic-client-registration).

The server never runs an authorization-code flow and never registers with
anyone. Its authorization layer holds one OAuth credential, the introspection
client (`OAUTH_CLIENT_ID` / `OAUTH_CLIENT_SECRET`), used only for its own
introspection calls. Credentials that plugins hold for the systems they reach
are not part of this layer.

One instance trusts one authorization server: there is one
`OAUTH_AUTHORIZATION_SERVER`, one introspection endpoint and one introspection
credential, and the metadata lists a single authorization server. With issuer
validation on, a token whose `iss` names any other issuer is refused. Several
realms or identity providers in front of one instance are not supported.

### What it publishes

- `/.well-known/oauth-protected-resource`, also served at `/oauth-metadata`, is
  the RFC 9728 protected-resource metadata: `resource` is
  `OAUTH_RESOURCE_SERVER_URI`, `authorization_servers` holds
  `OAUTH_AUTHORIZATION_SERVER` (empty when unset), and `scopes_supported` is
  `OAUTH_SUPPORTED_SCOPES`. It is sent with `Cache-Control: public, max-age=3600`.
- `401` and `403` responses carry `WWW-Authenticate: Bearer realm="<OAUTH_REALM>"`
  with `error` and `error_description`, plus `scope` on `insufficient_scope`.
  The challenge has no `resource_metadata` parameter. Clients find the metadata
  at the root well-known path, the other discovery mechanism the MCP
  specification allows.

Clients learn where to authenticate only from that metadata, so
`OAUTH_AUTHORIZATION_SERVER` has to be an address they can reach (see
[Install](#install)). How the routes are wired, including that they are served
with OAuth off, is in
[TRANSPORT_ARCHITECTURE.md](TRANSPORT_ARCHITECTURE.md#oauth-integration).

### Why Cloudflare Access is not the authorization server

Cloudflare Access authenticates at the edge and issues its own JWT, validated
against Cloudflare's JWKS. It publishes no introspection endpoint, so there is
nothing to point `OAUTH_INTROSPECTION_ENDPOINT` at. Cloudflare's role here is
**transport** (Tunnel), not identity. Keycloak remains the authorization server.

You can still layer Access in front for defense in depth, but machine clients
then need `CF-Access-Client-Id` / `CF-Access-Client-Secret` headers _in addition_
to the OAuth bearer.

## Topology

```
MCP client ──HTTPS──> Cloudflare edge ──tunnel──> cloudflared ──HTTP──> :6270
                                                  (same VM)             MCP server
                                                                            │
                                                          introspection     │
                                                     127.0.0.1:8081 <───────┘
                                                        Keycloak
```

No inbound firewall rule is required: `cloudflared` dials **out** to Cloudflare
and the origin hop stays on loopback.

## Install

```bash
sudo ./scripts/install_ubuntu.sh \
  --with-oauth \
  --with-tunnel \
  --public-url https://mcp.example.com
```

This installs Docker and starts only the `postgres-keycloak` and `keycloak`
services from `docker/compose.yml` (not `mcp-server`, which would contend for
port 6270). Before starting them it generates (or, on a re-run, reuses) the
Keycloak admin, database, realm-user and client secrets, and saves them to
`/etc/mcp-open-discovery/keycloak-admin.env` and `docker/.env`, both mode 0600.
It then waits for realm `mcp-open-discovery-3` to publish its OIDC discovery
document, applies the realm provisioning described in
`docs/KEYCLOAK_PRODUCTION.md` (default client scopes, the audience mapper, the
client-registration policies), and writes the OAuth block into
`/etc/mcp-open-discovery/server.env`.

Add `--keycloak-public-url https://auth.example.com` when MCP clients must fetch
their own tokens. Without it, `OAUTH_AUTHORIZATION_SERVER`, which
`/.well-known/oauth-protected-resource` advertises, is the loopback
`http://127.0.0.1:8081/realms/mcp-open-discovery-3`, and no remote client can
reach that. Publishing Keycloak needs the route allowlist in
`docs/KEYCLOAK_PRODUCTION.md`.

Because `cloudflared` reaches the server over loopback, `--bind 127.0.0.1` is
enough for tunnel-only exposure **of the HTTP transport**. It does not close the
LAN surface on its own. The AMQP transport is on by default, the installer
leaves `rabbitmq-server` on its stock listener (port 5672 on every interface),
and MCP sessions over AMQP are gated by the broker account, not by OAuth, which
guards HTTP `/mcp` only. For a tunnel-only host, pass `--no-amqp`, or bind
RabbitMQ to loopback and firewall 5672. The installer defaults `--bind` to
`0.0.0.0` for direct LAN clients.

### Re-running it

A re-run **keeps every key already set in `/etc/mcp-open-discovery/server.env`**.
The template supplies defaults for keys that file does not have; your value wins
for the ones it does. That is what makes a redeploy safe — before it, the file
was overwritten and only three secrets were recovered by name, so an operator
who had turned `REQUIRE_SIGNATURES` on got it back off, silently.

The corollary matters just as much: **a flag you pass on a re-run does not
change a setting already in that file.** Re-running with a different
`--public-url` will not move `OAUTH_RESOURCE_SERVER_URI`, and `--with-oauth` on
a host installed without it will not flip `OAUTH_ENABLED` — even though that
same run still goes and installs and configures Keycloak, so you end up with a
working authorization server that the MCP server is not using.

The installer names every setting it kept. For the ones a flag **on that command
line** was behind, it also prints the flag and both values. So re-running with
`--port 7000 --with-oauth` on a host set up without either gives you these two
lines, alongside the same line for the other keys `--with-oauth` decides
(`OAUTH_INTROSPECTION_ENDPOINT`, `OAUTH_CLIENT_ID`):

```
! HTTP_PORT: this run computed '7000' after --port, the file already has '6270' — KEPT '6270'
! OAUTH_ENABLED: this run computed 'true' after --with-oauth, the file already has 'false' — KEPT 'false'
```

Read those lines. To take the new values, edit the file and `systemctl restart
mcp-open-discovery`, or re-run with `--overwrite-env`, which rewrites the file
from the template and discards hand-edited settings (generated secrets are still
reused).

Only flags you actually typed get one of those lines. A plain `sudo
./scripts/install_ubuntu.sh` with no flags still renders every default — `OAUTH_ENABLED`
among them — but a default is not a request, so the names-only list is all you
get. Nothing there is claiming you asked to turn OAuth off.

One more line to take seriously if it appears: a warning that `server.env` did
not end with a newline. Nothing the installer writes can produce that, so it
means a previous run was killed part-way through writing the file, and the value
it just preserved for the named setting may be a truncated fragment (`6270` cut
down to `62`). It is kept rather than discarded — a short value you meant and a
short value left by a dead process look identical — so check the one it names.

### Changing a public URL or the authorization server

A re-run keeps `OAUTH_AUTHORIZATION_SERVER` and `OAUTH_AUDIENCE` in `server.env`,
but it rewrites the Keycloak side from that run's flags, so the two can fall out
of step:

- **`--keycloak-public-url` added or changed.** `docker/.env` is rewritten on
  every OAuth run, so `KC_HOSTNAME`, and with it the `iss` in every token,
  follows the new URL. `OAUTH_AUTHORIZATION_SERVER` does not. Every request then
  fails with `401 Token issuer not accepted`, and the journal logs
  `Rejecting a token minted by an unexpected issuer` with the expected and
  received values.
- **`--public-url` changed or left off.** The `mcp-audience` mapper is deleted and
  recreated from that run's `--public-url`, while `OAUTH_AUDIENCE` keeps the old
  value. Every request then fails with `401 Token audience not accepted`.

The installer names both keys among the settings it kept. Act on that line: set
`OAUTH_AUTHORIZATION_SERVER` to `<keycloak public URL>/realms/mcp-open-discovery-3`
and `OAUTH_AUDIENCE` to the `--public-url` value in
`/etc/mcp-open-discovery/server.env`, or re-run with `--overwrite-env`, then
`systemctl restart mcp-open-discovery`. The restart also empties the in-process
verdict cache.

To confirm the issuer is aligned, compare what Keycloak publishes with what the
server expects (use `http://127.0.0.1:8081` as the base when Keycloak is not
published):

```bash
curl -s https://auth.example.com/realms/mcp-open-discovery-3/.well-known/openid-configuration \
  | jq -r .issuer
sudo sed -n 's/^OAUTH_AUTHORIZATION_SERVER=//p' /etc/mcp-open-discovery/server.env
```

MCP clients see a change of authorization server too. Clients and proxies may
hold the old protected-resource metadata for up to an hour (`max-age=3600`). A
client that follows the MCP specification and notices a different authorization
server must not reuse its old registration and must register again, so expect
every dynamically registered client to re-register, and keep
[Trusted Hosts](KEYCLOAK_PRODUCTION.md#trusted-hosts) admitting it.
Registrations left in a realm that is no longer used stay there, orphaned.

## Two settings that are easy to get wrong

### `TRUST_PROXY`

Cloudflare terminates TLS at the edge, so the origin hop is plain HTTP and
`request.protocol` is `http`. When `NODE_ENV=production`, OAuth's `requireHttps`
check rejects those requests with `400 HTTPS required for OAuth protected
resources`.

Express only honours `X-Forwarded-Proto` once a trust setting is configured.
`TRUST_PROXY` defaults to `loopback`, which is correct when `cloudflared` runs
on the same host. Widen it to a CIDR for an off-box proxy.

Set it to `false` when nothing fronts the server. Trusting the header from a
direct client would let that client assert HTTPS it does not have.

### `OAUTH_RESOURCE_SERVER_URI`

Published in `/.well-known/oauth-protected-resource`, which clients read to
discover where to authenticate. It must be the public URL, not the bind
address — pass `--public-url`. Without it the installer falls back to this
host's primary IP, which external clients cannot resolve.

## Getting a token

The realm grants `mcp:read`, `mcp:tools`, and `mcp:resources` as _default_
scopes, so tokens carry all three without asking.

Machine-to-machine, via the service account:

```bash
curl -s -X POST \
  http://127.0.0.1:8081/realms/mcp-open-discovery-3/protocol/openid-connect/token \
  -d grant_type=client_credentials \
  -d client_id=mcp-open-discovery-3 \
  -d client_secret="$(sudo sed -n 's/^OAUTH_CLIENT_SECRET=//p' /etc/mcp-open-discovery/server.env)" \
  | jq -r .access_token
```

Then:

```bash
curl -H "Authorization: Bearer $TOKEN" https://mcp.example.com/mcp
```

An accepted token gets `400 Invalid or missing session ID`: a bare GET carries
no MCP session. A 401 or 403 means the token was refused.

`/health` is deliberately outside the protected paths so probes and the
installer's post-install check work without credentials.

## Token format

Keycloak issues JWT access tokens. The token-format gate accepts base64url
plus `.` so those pass through to introspection; it rejects anything else
before a network call is made. `testing/test_oauth_jwt_and_proxy.js` covers
this, along with the `X-Forwarded-Proto` behaviour above.

## Shutting down cleanly

`startConfiguredTransports` returns `{ results, managed }`. Pass **`started.managed`**
to `stopConfiguredTransports`, not the wrapper:

```js
const started = await startConfiguredTransports(serverFactory, config, options);
await stopConfiguredTransports(started.managed); // correct
await stopConfiguredTransports(started); // was a silent no-op
```

Handing over the wrapper leaves `managed.http` undefined, which skipped every
stop branch with no error and no log — the listening socket stayed bound and
kept accepting connections. `stopConfiguredTransports` now detects that shape,
warns, and unwraps it, and `stopStreamableHttpTransport` logs an error if the
server is still bound after close. `testing/test_transport_shutdown_releases_port.js`
asserts the port is genuinely released by rebinding it, for both the correct
call and the misuse.

## Hardening checklist

- [ ] `OAUTH_ALLOW_DEV_TOKENS` unset or `false`. With no
      `OAUTH_INTROSPECTION_ENDPOINT` configured, it accepts any `mcp_`-prefixed
      bearer as full-scope without verification.
- [ ] `OAUTH_ENABLED` on (`true`, `1`, `yes` or `on`, any case). A value that
      is neither on nor off stops the server from starting rather than leaving
      `/mcp` unauthenticated. Confirm with `/health`, which reports
      `"oauth":{"enabled":true,...}`.
- [ ] `/etc/mcp-open-discovery/server.env` is `0640 root:mcpod` — it holds the
      client secret, the AMQP password, and `MCP_CREDS_KEY`.
- [ ] `/etc/mcp-open-discovery/keycloak-admin.env` and
      `/opt/mcp-open-discovery/docker/.env` are `0600 root`. Both hold the
      Keycloak admin and database passwords, the client secret and the `mcpuser`
      password. Back up the first; Compose reads the second.
- [ ] Keycloak published on `127.0.0.1:8081` only, never a public interface.
- [ ] If Keycloak IS published so clients can fetch tokens, route only
      `^/realms/mcp-open-discovery-3(/.*)?$` and `^/resources/.*`. Leaving the
      hostname unrestricted also exposes `/admin/realms/*` (the Admin REST API,
      not just the console) and `/realms/master/*` (the admin credential
      surface). See the Keycloak production guide under docs/ for the full
      rationale and how to reach the console once it is unpublished.
- [ ] Rotate the Keycloak admin password, then write the new value to
      `KEYCLOAK_ADMIN_PASSWORD` in `/etc/mcp-open-discovery/keycloak-admin.env`
      (and `docker/.env`). The installer signs in as `admin` with that saved
      value. If it is stale, a re-run only warns, with
      `could not obtain a Keycloak admin token; skipping realm provisioning`,
      and the realm stops receiving the scope, audience-mapper and
      registration-policy updates.
- [ ] `REQUIRE_SIGNATURES=true` once plugin signing keys are provisioned.
- [ ] Back up `MCP_CREDS_KEY`. Losing it makes every stored credential
      permanently unreadable.
