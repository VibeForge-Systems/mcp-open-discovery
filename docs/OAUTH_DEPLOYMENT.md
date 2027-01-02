# OAuth deployment

How to run MCP Open Discovery with OAuth enforced on `/mcp`, on the systemd install that
`scripts/install_ubuntu.sh` produces ([Install](#install)) or with Docker Compose
([Docker Compose](#docker-compose)). Keycloak is the authorization server in both;
[Keycloak in production mode](KEYCLOAK_PRODUCTION.md) covers the realm itself, and
[ServiceNow as an OAuth client](SERVICENOW_OAUTH.md) registers one particular client against it.
[Installing MCP Open Discovery](INSTALL.md) covers both install paths without OAuth. Server
variables named here are defined in [HTTP And OAuth](ENVIRONMENT_VARIABLES.md#http-and-oauth) unless
another link says otherwise. `KEYCLOAK_PUBLIC_URL` and the Keycloak secrets are compose settings,
listed under [Profiles](INSTALL.md#profiles) and [Setting variables](INSTALL.md#setting-variables).

## What the server is, and what it is not

The HTTP transport is an **RFC 7662 resource server**. Every bearer token on
`/mcp` is POSTed to `OAUTH_INTROSPECTION_ENDPOINT`, authenticated with
`OAUTH_CLIENT_ID` / `OAUTH_CLIENT_SECRET` over HTTP Basic, and the `active`
field in the response decides the request. Verdicts are cached in-process for a limited time
([Revocation and the verdict cache](#revocation-and-the-verdict-cache)).

It does **not** verify JWT signatures locally — there is no JWKS fetch. Two
consequences:

- An authorization server with no introspection endpoint cannot be used.
- The introspection endpoint is fully trusted. Keep it on loopback or a private
  network — anything that can answer it can mint access.

Token **identity** is validated in the request path:

- `iss` is checked against `OAUTH_AUTHORIZATION_SERVER`, because
  `OAUTH_VALIDATE_ISSUER` defaults to on. The check needs no upstream
  configuration because the issuer is whatever the AS already emits. A token
  without `iss` is refused unless `OAUTH_ALLOW_MISSING_ISSUER` is on, which is
  for an authorization server that leaves it out of its introspection response.
- `aud` is checked against `OAUTH_AUDIENCE`. Keycloak does not put the resource
  URI in `aud` without an audience mapper, so setting this without one rejects
  every token. `scripts/install_ubuntu.sh`
  provisions the mapper with the `--public-url` value as the audience, verifies
  it by reading it back, and only then writes `OAUTH_AUDIENCE`. Without
  `--public-url` it uses the audience `server.env` already has, or this host's own
  address on a first install.

With OAuth on, the server **does not start** while either has nothing to compare
with. The error names the variable, and the opt-out for a deployment that means
it: `OAUTH_ALLOW_ANY_AUDIENCE=true`, or `OAUTH_VALIDATE_ISSUER=false`
([HTTP and OAuth](ENVIRONMENT_VARIABLES.md#http-and-oauth)).

Tokens are accepted over HTTPS only, on every bind but loopback. See
[`TRUST_PROXY`](#trust_proxy).

`/mcp` requires the scope `mcp:read` of every token. After that, the scopes in the token decide what it may
do: `mcp:read` looks, `mcp:tools` uses, `mcp:admin` manages, and a call above that is answered with a tool
error ([Who can call tools](SECURITY_MODEL.md#who-can-call-tools)). `mcp:resources` is advertised and
decides nothing. Who can obtain which scopes is the access-control decision. In the shipped realm the roles
`mcp-viewer`, `mcp-access` and `mcp-admin` decide
([Who gets access](KEYCLOAK_PRODUCTION.md#who-gets-access)). `OAUTH_ALLOWED_CLIENT_IDS` can narrow it
further, to tokens issued to the clients it lists; a token from another client, or one whose
introspection response names no `client_id`, is refused.

The server logs which of these are in force at startup, and warns when the
audience is not among them or HTTPS is not required. `scope: enforced per endpoint`
is the one `mcp:read` check above. No line warns that `OAUTH_INTROSPECTION_ENDPOINT`
is unset; every token is then refused
([`401` `Token is invalid or expired`](TROUBLESHOOTING.md#401-token-is-invalid-or-expired)).

`docker/compose.yml` passes the server the values you put in `docker/.env`, and with OAuth on it does not
start until the issuer and the audience are there ([Docker Compose](#docker-compose)). The installer
sets them itself.

### Revocation and the verdict cache

The server remembers what the authorization server said about a token, so that not every request costs
a call (`src/runtime/token-introspection.ts`):

- **Accepted:** for [`OAUTH_TOKEN_CACHE_TTL`](ENVIRONMENT_VARIABLES.md#http-and-oauth) seconds, 300 by
  default, or until the token's `exp` when that is sooner. A token revoked in Keycloak, or one whose
  user or session is ended there, is accepted for at most that long.
- **Refused:** for 30 seconds. Requests that arrive together with one token share one call.
- **No answer:** not at all. The request is answered `503`, and the next one asks again.

A call has [`OAUTH_INTROSPECTION_TIMEOUT_MS`](ENVIRONMENT_VARIABLES.md#http-and-oauth) to finish, does
not follow a redirect, and at most 32 run at once; past that, a request with a token the server does
not remember is answered `503`. The cache is keyed by a hash of the token and of the authorization
server's addresses, and holds up to 10,000 tokens of each kind.

To cut off accepted tokens at once, revoke them in Keycloak and restart the server, which empties
the cache.

### Sessions belong to the caller who opened them

With OAuth on, an MCP session can be used only with a token of the same client (`client_id`) and user
(`sub`). Any other token is answered `404` `Session not found`, as for a session that does not exist
(`src/transports/core/session-owners.ts`). A session opened with a token that names no user takes the
first user its client presents, so sessions stay open when the realm starts to send `sub`.

A `GET /mcp` stream is closed when the token that opened it expires. The session stays, and the client
opens another stream with a new token. A tool call that is running then finishes.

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
  `OAUTH_AUTHORIZATION_SERVER` (empty when unset), `scopes_supported` is
  `OAUTH_SUPPORTED_SCOPES`, and `resource_documentation` is the address of
  [Connecting a client](CLIENTS.md) in this repository on GitHub. It is sent with
  `Cache-Control: public, max-age=3600`.
- `/.well-known/oauth-authorization-server` answers `302` to
  `<OAUTH_AUTHORIZATION_SERVER>/.well-known/oauth-authorization-server`, or `404` when that is unset.
  The server serves no `/.well-known/openid-configuration`.
- `401` and `403` responses carry `WWW-Authenticate: Bearer realm="<OAUTH_REALM>"`. Every refusal
  but a missing token adds `error` and `error_description` to it, and `insufficient_scope` adds
  `scope`, the advertised scopes. The challenge has no `resource_metadata` parameter. Clients find
  the metadata at the root well-known path, the other discovery mechanism the MCP specification
  allows.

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

Access can still sit in front for defense in depth, but machine clients then need
`CF-Access-Client-Id` / `CF-Access-Client-Secret` headers _in addition_ to the OAuth bearer.

## Topology

The systemd install behind a Cloudflare Tunnel:

```
MCP client ──HTTPS──> Cloudflare edge ──tunnel──> cloudflared ──HTTP──> :6270
                                                  (same VM)             MCP server
                                                                            │
                                                          introspection     │
                                                     127.0.0.1:8081 <───────┘
                                                        Keycloak
```

No inbound firewall rule is required: `cloudflared` dials **out** to Cloudflare
and the origin hop stays on loopback. Under Docker Compose the server introspects at
`http://keycloak:8080` on the compose network instead, and the proxy reaches the published ports
([Docker Compose](#docker-compose)).

## Install

```bash
sudo ./scripts/install_ubuntu.sh \
  --with-oauth \
  --with-tunnel \
  --public-url https://mcp.example.com \
  --keycloak-public-url https://auth.example.com
```

`--with-oauth` installs Docker and starts only the `postgres-keycloak` and `keycloak`
services from `docker/compose.yml` (not `mcp-server`, which would contend for
port 6270). Before starting them it generates (or, on a re-run, reuses) the
Keycloak admin, database, realm-user and client secrets, and saves them to
`/etc/mcp-open-discovery/keycloak-admin.env` and `docker/.env`, both mode 0600.
It then waits for realm `mcp-open-discovery` to publish its OIDC discovery
document, applies the realm provisioning described in
[MCP client onboarding](KEYCLOAK_PRODUCTION.md#mcp-client-onboarding-dynamic-client-registration)
(the roles and the `mcp:admin` scope, default client scopes, the audience and subject mappers, the
client-registration policies), and writes the OAuth block into `/etc/mcp-open-discovery/server.env`. Once the server is
up it registers a client the way an unapproved caller would and checks that `/mcp` refuses it. If
`/mcp` accepts it, the installer stops the server and fails
([Checking the gate](KEYCLOAK_PRODUCTION.md#checking-the-gate)).

A person needs one of three roles: `mcp-viewer` to look, `mcp-access` to use the tools, `mcp-admin` to manage
plugins and credentials as well. The seeded `mcpuser` has the last two; give everyone else theirs as
[Who gets access](KEYCLOAK_PRODUCTION.md#who-gets-access) shows. Every app a person signs in to can do what
that person can.

`--public-url` names the URL clients reach the server on. It sets `OAUTH_RESOURCE_SERVER_URI`, is
the audience the `mcp-audience` mapper emits (and `OAUTH_AUDIENCE` once the mapper is read back),
and sets `NODE_ENV=production` unless `--node-env` says otherwise. Whatever that says, a server bound
wider than loopback refuses any request to `/mcp` that does not arrive over HTTPS ([`TRUST_PROXY`](#trust_proxy) says how a proxied request counts as HTTPS).

`--with-tunnel` installs only the `cloudflared` binary. It creates no tunnel, route or ingress
rule, because those need Cloudflare credentials the script does not have; it prints the
`cloudflared tunnel login`, `create`, `route dns` and `service install` commands to finish with,
and the ingress points at `http://127.0.0.1:<port>`.

`--keycloak-public-url` gives Keycloak its hostname, which production mode needs before it starts,
and sets `OAUTH_AUTHORIZATION_SERVER`, which `/.well-known/oauth-protected-resource` advertises, to
that URL followed by `/realms/mcp-open-discovery`. Give it the URL MCP clients fetch their tokens
from, as above. When only callers on this host fetch tokens, give it `http://127.0.0.1:8081`, an
address no remote client can reach. Left out, Keycloak gets no hostname and does not start
([Troubleshooting](TROUBLESHOOTING.md#the-installer-stops-with-keycloak-did-not-publish-realm-mcp-open-discovery-within-10-minutes)).
Publishing Keycloak needs the route allowlist in
[Publish an allowlist, not a blocklist](KEYCLOAK_PRODUCTION.md#publish-an-allowlist-not-a-blocklist).

Because `cloudflared` reaches the server over loopback, `--bind 127.0.0.1` is
enough for tunnel-only exposure **of the HTTP transport**. It does not close the
LAN surface on its own. The AMQP transport is on by default, and MCP sessions over
AMQP are gated by the broker account, not by OAuth, which guards HTTP `/mcp` only.
A broker the installer brings listens on loopback; one that was there keeps its
listener, and the run warns when other machines reach it
([AMQP clients on other machines](INSTALL.md#amqp-clients-on-other-machines)). A
tunnel-only host that needs no AMQP can pass `--no-amqp`. With `--with-oauth` the installer defaults `--bind` to `0.0.0.0`. A LAN client then needs a
TLS-terminating proxy, or `OAUTH_REQUIRE_HTTPS=false` in `server.env`, which sends its token over the
LAN in the clear.

On a loopback bind the server also checks the `Host` header, and `cloudflared` forwards the public
hostname in it, so every tunnelled request is answered `403` until
`/etc/mcp-open-discovery/server.env` names that hostname, as in
`HTTP_ALLOWED_HOSTS=mcp.example.com,localhost,127.0.0.1`. The installer writes that line itself
when it binds loopback and `--public-url` is given, and warns when `--with-tunnel` binds loopback
without one. A `server.env` that already sets `HTTP_ALLOWED_HOSTS` keeps its value, as every key
does on a re-run. The local names keep the installer's `/health` check and other callers on this
host working.
[Host and Origin checks](ENVIRONMENT_VARIABLES.md#host-and-origin-checks) defines it, and
`HTTP_ALLOWED_ORIGINS`, which a browser client served from another origin needs.

### Re-running it

A re-run **keeps every key already set in `/etc/mcp-open-discovery/server.env`**.
The template supplies defaults for keys that file does not have; your value wins
for the ones it does.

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

- **`--keycloak-public-url` changed.** `docker/.env` is rewritten on
  every OAuth run, so `KC_HOSTNAME`, and with it the `iss` in every token,
  follows the new URL. `OAUTH_AUTHORIZATION_SERVER` does not. Every request then
  fails with `401 Token issuer not accepted`, and the journal logs
  `Rejecting a token minted by an unexpected issuer` with the expected and
  received values.
- **`--public-url` changed.** The `mcp-audience` mapper is deleted and
  recreated from that run's `--public-url`, while `OAUTH_AUDIENCE` keeps the old
  value. Every request then fails with `401 Token audience not accepted`. A run
  without `--public-url` keeps the audience `server.env` has.

The installer names both keys among the settings it kept. Act on that line: set
`OAUTH_AUTHORIZATION_SERVER` to `<keycloak public URL>/realms/mcp-open-discovery`
and `OAUTH_AUDIENCE` to the `--public-url` value in
`/etc/mcp-open-discovery/server.env`, or re-run with `--overwrite-env`, then
`systemctl restart mcp-open-discovery`. The restart also empties the in-process
verdict cache.

To confirm the issuer is aligned, compare what Keycloak publishes with what the
server expects (use `http://127.0.0.1:8081` as the base when Keycloak is not
published):

```bash
curl -s https://auth.example.com/realms/mcp-open-discovery/.well-known/openid-configuration \
  | jq -r .issuer
sudo sed -n 's/^OAUTH_AUTHORIZATION_SERVER=//p' /etc/mcp-open-discovery/server.env
```

MCP clients see a change of authorization server too. Clients and proxies may
hold the old protected-resource metadata for up to an hour (`max-age=3600`). A
client that follows the MCP specification and notices a different authorization
server must not reuse its old registration and must register again, so expect
every dynamically registered client to re-register, and keep
[Trusted Hosts](KEYCLOAK_PRODUCTION.md#trusted-hosts) admitting it.
Registrations left in the old realm stay there, orphaned.

## Docker Compose

The `oauth` profile in `docker/compose.yml` runs Keycloak and its PostgreSQL beside the
`mcp-server` container, which has no profile and always starts. OAuth works end to end there once
two things the stack does not ship are added: the secrets and the OAuth settings in `docker/.env`, and
the realm provisioning that the Ubuntu installer otherwise applies. TLS comes from a proxy in front, as on
the systemd install.

### Which side sees which address

The server and its clients reach Keycloak at different addresses. The server introspects at
`http://keycloak:8080` on the compose network, which is the default `OAUTH_INTROSPECTION_ENDPOINT`
compose passes it. Clients reach Keycloak at `127.0.0.1:8081` on the Docker host, or at a public
URL through a proxy. A token's `iss` is the realm URL under the hostname Keycloak is configured
with, `KC_HOSTNAME`, which compose fills from `KEYCLOAK_PUBLIC_URL`, whatever address the token was
requested at. Keycloak does not start without it
([What the shipped files configure](KEYCLOAK_PRODUCTION.md#what-the-shipped-files-configure)).

So set `KEYCLOAK_PUBLIC_URL` to the URL clients use, which fixes the issuer, and set
`OAUTH_AUTHORIZATION_SERVER` to that URL followed by `/realms/mcp-open-discovery`. The server
never fetches that URL; it compares it with `iss` and advertises it to clients, so it has to be the
address clients reach.

### What reaches the server

| Variable                                                                    | How it reaches `mcp-server`                                                                   | Set it to                                                                     |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `OAUTH_ENABLED`                                                             | `docker/.env`                                                                                 | `true`                                                                        |
| `OAUTH_CLIENT_SECRET`                                                       | `docker/.env`                                                                                 | the value of `MCP_OAUTH_CLIENT_SECRET`, the secret the realm's client imports |
| `OAUTH_INTROSPECTION_ENDPOINT`, `OAUTH_CLIENT_ID`, `OAUTH_REALM`            | `docker/.env`; the compose defaults name the internal Keycloak and the shipped realm's client | leave them                                                                    |
| `HTTP_ALLOW_UNAUTHENTICATED`                                                | `docker/.env`; compose sets `true`                                                            | `false`, so the server never runs without OAuth                               |
| `OAUTH_AUTHORIZATION_SERVER`, `OAUTH_AUDIENCE`, `OAUTH_RESOURCE_SERVER_URI` | `docker/.env`                                                                                 | the issuer, and the server's public URL for the other two                     |
| `TRUST_PROXY`                                                               | `docker/.env`                                                                                 | the address the proxy connects from ([`TRUST_PROXY`](#trust_proxy))           |
| `HTTP_HOST`                                                                 | hard-coded `0.0.0.0`                                                                          | nothing; the port is published on loopback                                    |

[Docker Compose](ENVIRONMENT_VARIABLES.md#docker-compose) in the variable reference lists every
server variable compose fills and its compose default, and [Profiles](INSTALL.md#profiles) lists the
Keycloak secrets and what each defaults to. An override file that passed the server its OAuth settings
before `docker/compose.yml` did keeps working; add it to every command below.

### Steps

Run these from the repository root. The example publishes the server as `https://mcp.example.com`
and Keycloak as `https://auth.example.com` through a TLS-terminating proxy on the Docker host.

1. Write the secrets to `docker/.env` before Keycloak first starts: its database takes
   `KEYCLOAK_DB_PASSWORD` when the volume is created, and the realm import substitutes the client
   secret and the user password. Add these lines to `docker/.env` if it already exists.

   ```bash
   umask 077
   client_secret="$(openssl rand -hex 32)"
   cat >> docker/.env <<EOF
      OAUTH_ENABLED=true
   HTTP_ALLOW_UNAUTHENTICATED=false
   OAUTH_AUTHORIZATION_SERVER=https://auth.example.com/realms/mcp-open-discovery
   OAUTH_AUDIENCE=https://mcp.example.com
   OAUTH_RESOURCE_SERVER_URI=https://mcp.example.com
   TRUST_PROXY=10.253.0.1
   KEYCLOAK_PUBLIC_URL=https://auth.example.com

   KEYCLOAK_ADMIN_URL=http://localhost:8081
   KEYCLOAK_ADMIN_PASSWORD=$(openssl rand -hex 24)
   KEYCLOAK_DB_PASSWORD=$(openssl rand -hex 32)
   MCP_OAUTH_CLIENT_SECRET=${client_secret}
   OAUTH_CLIENT_SECRET=${client_secret}
   MCP_REALM_USER_PASSWORD=$(openssl rand -hex 24)
   EOF
   ```

   `OAUTH_AUTHORIZATION_SERVER` is `KEYCLOAK_PUBLIC_URL` followed by the realm's path, and the two change
   together. `TRUST_PROXY` is the compose network's gateway: `MCP_NETWORK_PREFIX` followed by `.1`.
   `HTTP_ALLOW_UNAUTHENTICATED=false` keeps the server from starting should `OAUTH_ENABLED` be lost.

   `KEYCLOAK_ADMIN_URL` keeps the admin console on a loopback URL while the public hostname
   routes no `/admin` ([Reaching the console](KEYCLOAK_PRODUCTION.md#reaching-the-console)).

   If the `oauth` profile has started on this host before, as `npm run docker:up:lab` starts it,
   its database keeps the password it was created with, and a realm already imported keeps its
   client secret; the values above match neither. To start over, which discards every change made to the
   realm, remove the two Keycloak services and their volume, `docker_keycloak_postgres_data`
   (`mcp-open-discovery_keycloak_postgres_data` for a stack the redeploy scripts started):

   ```bash
   docker compose -f docker/compose.yml --profile oauth rm -s -f keycloak postgres-keycloak
   docker volume rm docker_keycloak_postgres_data
   ```

2. Check what compose makes of it. `config` prints the result, secrets included, without starting
   anything:

   ```bash
   docker compose -f docker/compose.yml --profile oauth config
   ```

3. Start the stack, and wait for the realm. The first start of Keycloak takes minutes
   ([First start is slow](KEYCLOAK_PRODUCTION.md#first-start-is-slow)); the issuer it prints must
   be `https://auth.example.com/realms/mcp-open-discovery`.

   ```bash
   docker compose -f docker/compose.yml --profile oauth up -d
   curl -s http://127.0.0.1:8081/realms/mcp-open-discovery/.well-known/openid-configuration \
     | jq -r .issuer
   ```

4. Provision the realm: run steps 4 and 5 of
   [Running the realm with compose alone](KEYCLOAK_PRODUCTION.md#running-the-realm-with-compose-alone).
   They set who gets access, add the audience mapper, without which `OAUTH_AUDIENCE` refuses every
   token, let MCP clients register, and check the result.

5. Check what the server enforces. The posture line must read
   `"issuer":"enforced (https://auth.example.com/realms/mcp-open-discovery)"` and
   `"audience":"enforced (https://mcp.example.com)"`, and `GET /` must report `enabled` as
   `true`.

   ```bash
   docker compose -f docker/compose.yml logs mcp-server \
     | grep 'token validation posture'
   curl -s http://127.0.0.1:6270/ | jq .oauth
   ```

6. Get a token from the Docker host and call the server through the proxy:

   ```bash
   TOKEN=$(curl -s -X POST \
     http://127.0.0.1:8081/realms/mcp-open-discovery/protocol/openid-connect/token \
     -d grant_type=client_credentials \
     -d client_id=mcp-open-discovery \
     -d client_secret="$(sed -n 's/^MCP_OAUTH_CLIENT_SECRET=//p' docker/.env)" \
     | jq -r .access_token)
   curl -i -H "Authorization: Bearer $TOKEN" https://mcp.example.com/mcp
   ```

   `400 Invalid or missing session ID` means the token was accepted
   ([Getting a token](#getting-a-token) says why).

The proxy forwards `https://mcp.example.com` to `127.0.0.1:6270` and `https://auth.example.com` to
`127.0.0.1:8081`, routing only the Keycloak paths in
[Publish an allowlist, not a blocklist](KEYCLOAK_PRODUCTION.md#publish-an-allowlist-not-a-blocklist).
It must send `X-Forwarded-Proto: https`. Inside the container, loopback is the container's own, so
the `loopback` default of `TRUST_PROXY` never matches a proxy outside it. A proxy on the Docker host
that connects to the loopback-published port arrives from the compose network's gateway, which is
what the example names. If requests through the proxy are still answered
`400 HTTPS required for OAuth protected resources`, the proxy's connections arrive from another
address; set `TRUST_PROXY` to it.

For a lab on one machine with no proxy, set `KEYCLOAK_PUBLIC_URL=http://localhost:8081` and the issuer to
match, leave out `KEYCLOAK_ADMIN_URL`, use `http://localhost:6270` for the resource URI, the audience
and the mapper, drop `TRUST_PROXY`, set `OAUTH_REQUIRE_HTTPS=false`, because the container's bind is not
loopback, and call `http://localhost:6270/mcp`.

OAuth guards HTTP `/mcp` only. Compose runs the server HTTP-only unless `TRANSPORT_MODE` adds
`amqp`, and an AMQP session is gated by the broker account
([The AMQP transport](SECURITY_MODEL.md#the-amqp-transport)).

## Two settings that are easy to get wrong

### `TRUST_PROXY`

Cloudflare terminates TLS at the edge, so the origin hop is plain HTTP and
`request.protocol` is `http`. On every bind but loopback, and on any bind with
`OAUTH_REQUIRE_HTTPS=true`, OAuth rejects those requests with `400 HTTPS required for
OAuth protected resources`, unless the proxy's `X-Forwarded-Proto` says `https` and
`TRUST_PROXY` names the hop the proxy connects from.

Express only honours `X-Forwarded-Proto` once a trust setting is configured. The default
`TRUST_PROXY` is correct when `cloudflared` runs on the same host as a systemd install. Widen it to
an address or CIDR for an off-box proxy, or for any proxy in front of the container
([Docker Compose](#docker-compose)). A proxy on the same host is covered by the default only when it
connects to `127.0.0.1`; one that connects to the host's LAN address arrives from that address,
which `TRUST_PROXY` then has to name. On a systemd host,
`ss -tn state established '( sport = :6270 )'` lists the address of each connection to the server's
port, the proxy's among them while it holds one open.

[Core Runtime](ENVIRONMENT_VARIABLES.md#core-runtime) defines the values it accepts, and why to set
it to `false` when nothing fronts the server.

### `OAUTH_RESOURCE_SERVER_URI`

Published in `/.well-known/oauth-protected-resource`, which clients read to
discover where to authenticate. It must be the public URL, not the bind
address — pass `--public-url`. Without it the installer falls back to this
host's primary IP, which external clients cannot resolve.

## Getting a token

The realm has the `mcp:` scopes as _default_ scopes, so a token carries the ones its user or service
account has a role for without asking: `mcp:read`, `mcp:tools` and `mcp:resources` with `mcp-access`, and
`mcp:admin` as well with `mcp-admin`. Without a role it carries none ([Who gets access](KEYCLOAK_PRODUCTION.md#who-gets-access)).

Machine-to-machine, via the service account, on the systemd install:

```bash
TOKEN=$(curl -s -X POST \
  http://127.0.0.1:8081/realms/mcp-open-discovery/protocol/openid-connect/token \
  -d grant_type=client_credentials \
  -d client_id=mcp-open-discovery \
  -d client_secret="$(sudo sed -n 's/^OAUTH_CLIENT_SECRET=//p' /etc/mcp-open-discovery/server.env)" \
  | jq -r .access_token)
curl -i -H "Authorization: Bearer $TOKEN" https://mcp.example.com/mcp
```

Under Docker Compose the secret is `MCP_OAUTH_CLIENT_SECRET` in `docker/.env`
([Steps](#steps)). From another machine, send the same request to the Keycloak URL clients reach,
the `--keycloak-public-url` value or `KEYCLOAK_PUBLIC_URL`, in place of `http://127.0.0.1:8081`;
the realm's paths are the ones
[Publish an allowlist, not a blocklist](KEYCLOAK_PRODUCTION.md#publish-an-allowlist-not-a-blocklist)
routes.

An accepted token gets `400 Invalid or missing session ID`. The OAuth check runs first on every
request to `/mcp`, and only a request it passes reaches the route behind it, which answers a `GET`
that names no MCP session with that `400`. A `401` or `403` means the token was refused
([Troubleshooting](#troubleshooting)), and a `400` whose body is
`HTTPS required for OAuth protected resources` means the request was refused before its token was
read.

`/health` answers without a token, in full to a caller on the same host
([Who sees what](OPERATIONS.md#who-sees-what)), so probes and
the installer's post-install check work without credentials.

## Scopes to issue from another authorization server

The authorization server has to answer the server's client, `OAUTH_CLIENT_ID`, about tokens issued to other
clients. Some answer a client only about tokens whose `aud` names it, as Keycloak does from 26.6.2; have
those put it there, beside `OAUTH_AUDIENCE`.

The server reads the level from the token's `scope`, as introspection returns it. An authorization server
other than the shipped realm has to define these scopes and issue them by who the account is, not by what
the app asks for:

| The account may | Issue                          |
| --------------- | ------------------------------ |
| look            | `mcp:read`                     |
| use             | `mcp:read mcp:tools`           |
| manage          | `mcp:read mcp:tools mcp:admin` |

- **Always issue `mcp:read`.** `/mcp` answers a token without it with `403`, whatever else it carries.
- **A provider that never issues `mcp:admin` leaves nobody who can manage over HTTP.** Every such call is
  refused with a text that names `mcp:admin`. Define the scope there, manage over stdio, or set
  `MCP_TOOL_LEVELS=off`, which gives every accepted token every tool.
- Add `mcp:admin` to `OAUTH_SUPPORTED_SCOPES` once the provider defines it and answers an app that asks for
  it on behalf of an account without the permission by leaving it out. Where such a request is an error
  instead, keep it out of the list and have the provider add the scope by itself.
- An account's new permission counts from its next token on.

## Token format

Keycloak issues JWT access tokens. The token-format gate accepts base64url
plus `.` so those pass through to introspection; it rejects anything else
before a network call is made. `testing/test_oauth_jwt_and_proxy.js` covers
this, along with the `X-Forwarded-Proto` behaviour above.

## Hardening checklist

- [ ] `OAUTH_ENABLED` on (`true`, `1`, `yes` or `on`, any case). A value that
      is neither on nor off stops the server from starting rather than leaving
      `/mcp` unauthenticated ([Boolean values](ENVIRONMENT_VARIABLES.md#boolean-values)). Confirm with
      `GET /`, which reports `"oauth":{"enabled":true,...}`.
- [ ] `OAUTH_AUTHORIZATION_SERVER` set to the issuer the realm publishes
      ([Changing a public URL or the authorization server](#changing-a-public-url-or-the-authorization-server)
      shows how to compare them), and `OAUTH_VALIDATE_ISSUER` not turned off. The startup posture
      line then reads `"issuer":"enforced (<issuer>)"`; `DISABLED by OAUTH_VALIDATE_ISSUER` means no
      issuer is checked.
- [ ] `OAUTH_AUDIENCE` set to the server's public URL, with the realm's `mcp-audience` mapper
      emitting the same value, and `OAUTH_ALLOW_ANY_AUDIENCE` off. The posture line then reads
      `"audience":"enforced (<url>)"`; `NOT CHECKED — set OAUTH_AUDIENCE to enable` means a token the realm issued for any other
      resource is accepted here.
- [ ] Only the users and services that need the server hold one of its roles, only those who manage it
      hold `mcp-admin`, and
      `node scripts/keycloak-realm.js verify` exits `0`
      ([Checking the gate](KEYCLOAK_PRODUCTION.md#checking-the-gate)).
- [ ] Where every client is set up by hand, `OAUTH_ALLOWED_CLIENT_IDS` names them. The posture line
      then reads `"clients":"only <ids>"`, and `"clients":"any"` otherwise.
- [ ] The realm's access token lifespan as short as its clients tolerate. `OAUTH_TOKEN_CACHE_TTL` as low as
      the authorization server can bear: a token revoked in Keycloak keeps working here for up to that
      long ([Revocation and the verdict cache](#revocation-and-the-verdict-cache)).
- [ ] `OAUTH_REQUIRE_HTTPS` not turned off, so a token that arrives over plain HTTP is refused, and
      `TRUST_PROXY` no wider than the proxy's own address.
- [ ] `OAUTH_ALLOW_DEV_TOKENS` unset or `false`. With no
      `OAUTH_INTROSPECTION_ENDPOINT` configured, it accepts any `mcp_`-prefixed
      bearer without verification, with every scope in `OAUTH_SUPPORTED_SCOPES`
      ([HTTP and OAuth](ENVIRONMENT_VARIABLES.md#http-and-oauth)).
- [ ] AMQP off (`--no-amqp`), or the broker reachable only from trusted hosts. OAuth guards HTTP
      `/mcp` only.
- [ ] `/etc/mcp-open-discovery/server.env` is `0640 root:mcpod` — it holds the
      client secret, the AMQP password, and `MCP_CREDS_KEY`, which
      [Backup and restore](OPERATIONS.md#backup-and-restore) covers.
- [ ] `/etc/mcp-open-discovery/keycloak-admin.env` and
      `/opt/mcp-open-discovery/docker/.env` are mode `0600` and owned by root
      (`sudo stat -c '%a %U' <file>`); [Passwords](KEYCLOAK_PRODUCTION.md#passwords) says what they
      hold.
- [ ] Keycloak published on `127.0.0.1:8081` only, never a public interface.
- [ ] If Keycloak IS published so clients can fetch tokens, route only
      `^/realms/mcp-open-discovery(/.*)?$` and `^/resources/.*`. Leaving the
      hostname unrestricted also exposes `/admin/realms/*` (the Admin REST API,
      not just the console) and `/realms/master/*` (the admin credential
      surface). [Keeping `/admin` off the internet](KEYCLOAK_PRODUCTION.md#keeping-admin-off-the-internet)
      has the rationale and how to reach the console once it is unpublished.
- [ ] The Keycloak items in [Remaining hardening](KEYCLOAK_PRODUCTION.md#remaining-hardening).

## Troubleshooting

The server checks a request to `/mcp` in the order below and answers the first check that fails.
The `401` and `403` answers carry the `WWW-Authenticate` challenge described under
[What it publishes](#what-it-publishes). Each row links the entry in
[Troubleshooting](TROUBLESHOOTING.md#oauth) that gives the fix.

| Response                                                           | Check that refused it                              | Usual cause in this deployment                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------ | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400 HTTPS required for OAuth protected resources`                 | `OAUTH_REQUIRE_HTTPS` and the request is not HTTPS | `TRUST_PROXY` does not cover the proxy hop, or the client reached the port over plain HTTP ([fix](TROUBLESHOOTING.md#400-https-required-for-oauth-protected-resources))                                                                                                 |
| `401 Bearer token required`                                        | no `Authorization: Bearer` header                  | the client sends no token, or another scheme ([fix](TROUBLESHOOTING.md#401-bearer-token-required))                                                                                                                                                                      |
| `401 Token format invalid`                                         | the token's length and characters                  | a quoted or wrapped token, or `null` from a failed token request ([fix](TROUBLESHOOTING.md#401-token-format-invalid))                                                                                                                                                   |
| `503 The authorization server could not be asked about this token` | introspection                                      | the server's own introspection credential is wrong, or the endpoint is unreachable or too slow; the log says which ([fix](TROUBLESHOOTING.md#503-the-authorization-server-could-not-be-asked-about-this-token-try-again-later))                                         |
| `401 Token is invalid or expired` on a token just minted           | introspection                                      | the token is from another realm, or does not name the server's own client, which Keycloak 26.6.2 and later ask for, or it was presented before Keycloak knew it and is remembered as refused for 30 seconds ([fix](TROUBLESHOOTING.md#401-token-is-invalid-or-expired)) |
| `401 Token has expired`                                            | the token's `exp`                                  | introspection accepted a token whose `exp` has passed by this server's clock ([fix](TROUBLESHOOTING.md#401-token-is-invalid-or-expired))                                                                                                                                |
| `401 Token issuer not accepted`                                    | `iss` against `OAUTH_AUTHORIZATION_SERVER`         | `OAUTH_AUTHORIZATION_SERVER` and Keycloak's hostname disagree: the hostname changed, or the server's value names another URL ([fix](TROUBLESHOOTING.md#401-token-issuer-not-accepted))                                                                                  |
| `401 Token audience not accepted`                                  | `aud` against `OAUTH_AUDIENCE`                     | the user or service account has none of the three roles, or the audience mapper is missing or names another URL ([fix](TROUBLESHOOTING.md#401-token-audience-not-accepted))                                                                                             |
| `401 Token client not accepted`                                    | `client_id` against `OAUTH_ALLOWED_CLIENT_IDS`     | the token was issued to a client the list does not name ([fix](TROUBLESHOOTING.md#401-token-client-not-accepted))                                                                                                                                                       |
| `403 Scope 'mcp:read' required`                                    | the `mcp:read` scope                               | the user or service account has none of the three roles, or `mcp:read` is not a default scope on the client; seen with `OAUTH_ALLOW_ANY_AUDIENCE` on ([fix](TROUBLESHOOTING.md#403-scope-mcpread-required))                                                             |

A `401 Token is invalid or expired` on a fresh token usually means the **resource server's** own
introspection credentials are wrong, not the caller's. The two secrets are easy to conflate when
the same client is used for both roles, as the shipped `mcp-open-discovery` client is, and
rotating one without the other produces exactly this. There is no JWKS to reach: the reachability
that matters is the introspection endpoint's, from where the server runs, `127.0.0.1:8081` on the
systemd install and `keycloak:8080` on the compose network.
