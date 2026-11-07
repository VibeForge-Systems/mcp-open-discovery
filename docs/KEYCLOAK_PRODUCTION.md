# Keycloak in production mode

The `oauth` compose profile runs Keycloak 26.3.2 (the image pinned in
`docker/compose.yml`) in **production mode** against PostgreSQL. This document
covers what changed, why, and how to migrate an existing `start-dev` instance
without losing your realm.

## What changed

|          | Before                        | Now                                                     |
| -------- | ----------------------------- | ------------------------------------------------------- |
| Command  | `start-dev --import-realm`    | `start --import-realm --features-disabled=organization` |
| Database | H2 file, inside the container | PostgreSQL 15, named volume                             |
| Hostname | derived from the request      | `KC_HOSTNAME` when set                                  |
| Proxy    | `KC_PROXY` (deprecated)       | `KC_PROXY_HEADERS: xforwarded`                          |

The realm file's `${MCP_OAUTH_CLIENT_SECRET}` and `${MCP_REALM_USER_PASSWORD}`
are resolved from the container environment at import
(`-Dkeycloak.import.replace-placeholders=true`), so both must be set before the
first start.

`start-dev` is a development mode. It stores everything in an H2 file inside
the container's writable layer and relaxes hostname checks. That is fine for a
loopback-only lab and unsuitable the moment Keycloak is reachable from the
internet: the realm, its clients, and every user live in a file that vanishes
if the container is recreated.

### Why not `--optimized`

`--optimized` skips the startup build and is only valid for an image already
built with `kc.sh build`. The stock `quay.io/keycloak/keycloak` image has not
been, so `start` performs an implicit build instead. That costs startup time,
not correctness. If startup time matters later, add a small Dockerfile:

```dockerfile
FROM quay.io/keycloak/keycloak:26.3.2 AS builder
ENV KC_DB=postgres KC_HEALTH_ENABLED=true KC_FEATURES_DISABLED=organization
RUN /opt/keycloak/bin/kc.sh build

FROM quay.io/keycloak/keycloak:26.3.2
COPY --from=builder /opt/keycloak/ /opt/keycloak/
```

Then change the service's `command:` to `start --optimized --import-realm`. Keep
the image's own `kc.sh` entrypoint: Compose appends `command:` to `ENTRYPOINT`,
so an entrypoint that already says `start --optimized` would be handed a second
`start`. Keep the tag in step with `docker/compose.yml`; 26.0 and 26.1 fail
realm import at startup with "Session not bound to a realm".

## First start is slow

Production mode runs an implicit build, creates the schema, and then imports
the realm. Expect several minutes on the first start; subsequent starts are
quick. The installer waits up to 10 minutes and aborts rather than writing an
OAuth config that cannot work.

## Migrating an existing start-dev realm

`--import-realm` is a no-op once the realm exists in the target database, so it
will not overwrite live state. Two paths:

### If you never changed anything through the admin console

Nothing to export. `docker/keycloak-realm.json` holds the client, its scopes and
one seeded user (`mcpuser`), and it is re-imported into the fresh Postgres
database automatically. It does **not** hold what the installer adds through the
admin API: the realm default client scopes, the `mcp-audience` mapper and the
client-registration policies. Re-run the installer afterwards to put them back.
Without the mapper, a server with `OAUTH_AUDIENCE` set rejects every token.

Run these from `/opt/mcp-open-discovery`, so Compose picks up `docker/.env`, which
the installer writes with the Keycloak passwords and the realm secrets. Without
that file, Compose falls back to `admin`/`admin`, `change_me_dev_only`, and empty
values for `MCP_OAUTH_CLIENT_SECRET` and `MCP_REALM_USER_PASSWORD`.

```bash
cd /opt/mcp-open-discovery
sudo docker compose -f docker/compose.yml --profile oauth down
sudo ./scripts/install_ubuntu.sh --with-oauth <the flags you installed with>
```

The installer brings `postgres-keycloak` and `keycloak` back up itself. The old
H2 data lived in the container layer, so `down` discards it. That is intended
here: you are rebuilding from the realm JSON.

### If you added users, clients, or rotated secrets in the console

Export first, while the old container is still running. Export writes through
the server, so do it before switching the database:

```bash
# 1. Export the realm, including users, from the running dev instance.
docker compose -f docker/compose.yml --profile oauth exec keycloak \
  /opt/keycloak/bin/kc.sh export \
    --dir /tmp/kc-export \
    --realm mcp-open-discovery-3 \
    --users realm_file

# 2. Copy it out of the container before the container is destroyed.
docker compose -f docker/compose.yml --profile oauth cp \
  keycloak:/tmp/kc-export ./keycloak-export

# 3. Switch to the Postgres-backed stack. Run from /opt/mcp-open-discovery so
#    Compose reads docker/.env (see above for what it falls back to otherwise).
docker compose -f docker/compose.yml --profile oauth down
docker compose -f docker/compose.yml --profile oauth up -d postgres-keycloak keycloak

# 4. Import the export into the new database.
docker compose -f docker/compose.yml --profile oauth cp \
  ./keycloak-export keycloak:/tmp/kc-import
docker compose -f docker/compose.yml --profile oauth exec keycloak \
  /opt/keycloak/bin/kc.sh import --dir /tmp/kc-import --override true
docker compose -f docker/compose.yml --profile oauth restart keycloak
```

Two cautions on step 4. `--override true` replaces the realm that
`--import-realm` just created from the JSON, which is what you want when the
export is newer — but it is destructive, so confirm the export is complete
first. And the export contains **user credentials and client secrets in
cleartext**: keep `./keycloak-export` out of version control and delete it once
the import succeeds.

If the export's client secret differs from `OAUTH_CLIENT_SECRET` in
`/etc/mcp-open-discovery/server.env`, introspection will start failing closed
with 401 on every request. Reconcile them after importing: `OAUTH_CLIENT_SECRET`
in `server.env`, and `MCP_OAUTH_CLIENT_SECRET` in
`/etc/mcp-open-discovery/keycloak-admin.env` and `docker/.env`, which the
installer reads first on its next run. Then re-run the installer, which restores
the realm provisioning the export may not carry.

## Passwords

The installer generates these and stores them in
`/etc/mcp-open-discovery/keycloak-admin.env` (mode 0600), with a copy in
`/opt/mcp-open-discovery/docker/.env` (0600) so Compose can be run without it:

- `KEYCLOAK_ADMIN_PASSWORD` — the bootstrap admin account.
- `KEYCLOAK_DB_PASSWORD` — the Postgres role.
- `MCP_OAUTH_CLIENT_SECRET` — the `mcp-open-discovery-3` client secret,
  substituted into the realm at import.
- `MCP_REALM_USER_PASSWORD` — the seeded `mcpuser` password, likewise.

**Back that file up.** Unlike the dev setup, the database now holds real state,
and without `KEYCLOAK_DB_PASSWORD` the volume cannot be opened. Re-running the
installer reuses all four rather than rotating them, precisely because rotating the
database password would leave Keycloak unable to open the database it already
initialised.

## Keeping `/admin` off the internet

Publishing Keycloak so clients can obtain tokens also publishes the admin
console **and** the Admin REST API, which share the `/admin` prefix. The API is
the real exposure: `/admin/realms/*` accepts bearer tokens and needs no browser.

Keycloak has **no native access control** for this. `--hostname-admin` looks
like the answer but is a URL-generation option — the upstream guide describes it
as "the address for accessing the administration console… if you are exposing
the administration console using a reverse proxy on a different address." It
changes the URLs Keycloak emits, not who may reach the path. Reachability has to
be decided upstream.

### Publish an allowlist, not a blocklist

Route only the paths clients actually need. Cloudflare evaluates ingress rules
top to bottom, first match wins, paths accept Go regular expressions, and a
dashboard-managed tunnel appends an automatic catch-all — so anything you do not
route returns 404 at the edge and never reaches the VM.

For the Keycloak hostname, create exactly these routes:

| Path                                   | Service                 |
| -------------------------------------- | ----------------------- |
| `^/realms/mcp-open-discovery-3(/.*)?$` | `http://127.0.0.1:8081` |
| `^/resources/.*`                       | `http://127.0.0.1:8081` |

`/resources/*` is required — the login pages load their theme assets from there.

Everything else 404s, which covers two things rather than one:

- `/admin`, `/admin/*` — console and Admin REST API.
- `/realms/master/*` — the admin realm, and therefore the surface an attacker
  would use to brute-force admin credentials. Gating only `/admin` would leave
  `/realms/master/protocol/openid-connect/auth` publicly reachable.

This does not affect MCP clients. End-user OIDC lives entirely under
`/realms/mcp-open-discovery-3/*`, and the resource server introspects over
`127.0.0.1:8081`, bypassing Cloudflare altogether.

### Reaching the console

Because `/admin` is unpublished, the console is reached over SSH. The installer
sets `KC_HOSTNAME_ADMIN` to a loopback URL whenever `--keycloak-public-url` is
given; without it the console would redirect to the public hostname, which is
not routed, and the forwarded session would land on a 404.

```bash
ssh -L 8081:127.0.0.1:8081 <user>@<host>
# then browse http://localhost:8081/admin
```

### If you need browser admin from anywhere

Cloudflare Access on a path-scoped application is a reasonable second choice —
deny-by-default, enforced at the edge — but it is weaker, because requests still
reach the origin once a session exists.

If you take that route, note that a wildcard **does not cover its parent path**:
`example.com/alpha/*` does not match `example.com/alpha`. Protecting the admin
surface therefore needs four applications — `/admin`, `/admin/*`,
`/realms/master`, `/realms/master/*` — and omitting any one is a bypass. That
fragility is the main argument for simply not routing the paths.

## MCP client onboarding (dynamic client registration)

Spec-compliant MCP clients register themselves with the authorization server
(RFC 7591) rather than using credentials you paste in. Keycloak allows this, but
its defaults block it in three ways that produce misleading errors.

The installer applies all of this after the realm is live, via the admin API and
idempotently. It is not in `keycloak-realm.json` because `--import-realm` is a
no-op once the realm exists — a JSON-only fix would help fresh installs and
leave every existing one to be repaired by hand.

### Realm default client scopes

A dynamically registered client inherits the realm's default client scopes.
Without the `mcp:*` scopes there, the client registers fine and then the
authorization request fails:

```
oauth_error=invalid_scope
error_description=Invalid scopes: openid mcp:read
```

The standard OIDC scopes are set alongside them. Assigning only the `mcp:*`
scopes leaves registered clients without the claims `profile`, `email`, and
`roles` provide.

### Trusted Hosts

Anonymous registration is refused by default:

```
Policy 'Trusted Hosts' rejected request to client-registration service.
Details: Host not trusted.
```

The installer scopes the policy to the client's domain (`--dcr-trusted-hosts`,
default `claude.ai`) with:

- `host-sending-registration-request-must-match: false` — clients register from
  cloud IP ranges that cannot be allowlisted and change without notice.
- `client-uris-must-match: true` — registration is restricted to clients whose
  **redirect URIs** are on a trusted domain.

So it is not open registration. A client redirecting anywhere else is refused:

```
redirect to evil.example.com -> 403  URI doesn't match any trusted host or trusted domain
```

Add `localhost` to `--dcr-trusted-hosts` if you also want Claude Code, which
uses a loopback redirect rather than a hosted callback.

### Allowed Client Scopes policy

This policy is removed. It rejects any registration that names a scope
explicitly — with `Not permitted to use specified clientScope` — regardless of
what its own allowlist contains, and regardless of whether the scope is a realm
default or optional scope. Every combination was tested against a live server:

```
scope="mcp:read"                    403
scope="offline_access"              403
scope="profile"                     403
(no scope field)                    201
```

Since every spec-compliant MCP client sends `scope`, the policy blocks all of
them. Trusted Hosts remains the boundary on who may register, and the resource
server independently enforces `mcp:read` on `/mcp` at introspection time, so
the scope ceiling is set where it is actually checked.

### What a connecting client must do

The MCP authorization specification (revision `2026-07-28`) places three
obligations on the client, not on the resource server or the realm:

- Validate the RFC 9207 `iss` parameter of an authorization response, when it is
  present, before redeeming the code.
- Send `application_type` in its registration request: `native` for a loopback
  redirect, `web` for a hosted callback. Left out, OIDC registration assumes
  `web`, which can conflict with a loopback redirect URI.
- Key its registration by the authorization server's issuer, and register again
  when that changes (see
  [Changing a public URL or the authorization server](OAUTH_DEPLOYMENT.md#changing-a-public-url-or-the-authorization-server)).

Keycloak has put `iss` in authorization responses since release 23, and the
shipped `mcp-open-discovery-3` client does not turn it off. To confirm on a
running realm:

```bash
curl -s http://127.0.0.1:8081/realms/mcp-open-discovery-3/.well-known/openid-configuration \
  | jq .authorization_response_iss_parameter_supported
```

`true` means the realm advertises it. That flag is realm-wide, but the switch
that removes `iss` is per client: **Exclude Issuer From Authentication
Response**, under the client's OpenID Connect Compatibility Modes. If a client
reports a missing `iss`, check that switch on the client it registered as.

### Client ID Metadata Documents

The MCP specification deprecates dynamic registration in favour of Client ID
Metadata Documents (CIMD), where the `client_id` is an HTTPS URL that the
authorization server fetches, and keeps dynamic registration for authorization
servers without CIMD. Keycloak 26.3.2 has no CIMD support, so dynamic
registration is the onboarding path here. A client that presents a URL
`client_id` and cannot fall back to registering is refused as an unknown
client.

No CIMD proxy sits in front of Keycloak, by design. It would make this host
fetch client-supplied URLs, a server-side request forgery surface on a machine
that holds network credentials, to serve clients that already register through
Trusted Hosts.

Accepting CIMD clients is a Keycloak upgrade and configuration, with no change
to the MCP server. Keycloak 26.8 ships CIMD as the experimental `cimd` feature:

1. Move the image in `docker/compose.yml` to a release with the feature, keeping
   the tag in [Why not `--optimized`](#why-not---optimized) in step, and add
   `--features=cimd` to the service's `command:`.
2. Create a client-policy profile with the `client-id-metadata-document`
   executor, and a client policy that applies it.
3. Set the executor's **Trusted domains** to the client domains you onboard (an
   empty list denies every domain) and keep **Allow http scheme** off.

Keycloak then does the fetching, bounded by that list. With the optional
`resource-indicators` feature (RFC 8707) also enabled, the executor's
**Resource indicator allow list** adds an accepted `resource` value to the
client's `aud`, which can do the job of the installer's `mcp-audience` mapper
for those clients.

## Remaining hardening

- [ ] Rotate the bootstrap admin password and create a named admin account.
      Write the new password to `KEYCLOAK_ADMIN_PASSWORD` in
      `/etc/mcp-open-discovery/keycloak-admin.env` and keep the `admin` user: the
      installer signs in as `admin` with that saved value, and a re-run that
      cannot do so skips realm provisioning with only a warning.
- [ ] Back up the `keycloak_postgres_data` volume (`docker_keycloak_postgres_data`
      under the default Compose project name) on a schedule.
- [ ] Confirm the tunnel routes match the allowlist above, and that requesting
      `https://<keycloak-host>/admin` returns 404 from the edge.
