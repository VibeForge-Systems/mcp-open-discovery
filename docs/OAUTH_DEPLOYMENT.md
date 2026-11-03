# OAuth deployment (bare-metal + Cloudflare Tunnel)

How to run MCP Open Discovery 3.0 with OAuth enforced on a VM that has no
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
  An _absent_ `iss` is tolerated — RFC 7662 makes it optional — but a present and
  wrong one is refused.
- `aud` is checked against `OAUTH_AUDIENCE`, and is **off unless that is set**.
  Keycloak does not put the resource URI in `aud` without an audience mapper, so
  enabling this without one rejects every token. `scripts/install_ubuntu.sh`
  provisions the mapper with the `--public-url` value as the audience, verifies
  it by reading it back, and only then writes `OAUTH_AUDIENCE`. Without
  `--public-url` it leaves the check off.

The server logs which of these are in force at startup, and warns when the
audience is not among them.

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
- [ ] `OAUTH_ENABLED=true`, spelled exactly that way. The server turns OAuth on
      only for the lowercase string `true`; `1`, `yes`, `on` and `TRUE` all leave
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
