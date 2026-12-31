# Keycloak in production mode

The `oauth` compose profile runs Keycloak 26.8.4 (the image pinned in `docker/compose.yml`) in
**production mode** against PostgreSQL. The Ubuntu installer's `--with-oauth` starts the same two
services from the same file. This page covers what the shipped files configure, starting and
provisioning the realm, its secrets, backing it up, upgrading it, keeping its admin surface
unpublished, and onboarding MCP clients. What the MCP server does with the tokens is in
[OAuth deployment](OAUTH_DEPLOYMENT.md).

## Before real use

The shipped files start a lab. Change these before other people or machines depend on the realm:

- **Every secret under [Passwords](#passwords)**, before the first start. The compose defaults for the
  bootstrap admin and the database are published. The Ubuntu installer generates all four.
- **`KEYCLOAK_PUBLIC_URL`** to the `https` address clients use, behind a proxy that publishes only
  [the allowlisted routes](#publish-an-allowlist-not-a-blocklist).
- **The seeded `mcpuser`**. Create an account per person, give each the role it needs, one of
  them `mcp-admin` ([Who gets access](#who-gets-access)), and disable or delete this one.
- **The bootstrap admin**. Create a named admin with a second factor, and stop using `admin`.
- **[Backups](#backup-and-restore)** of the database and of the file that holds the secrets.
- **Brute-force protection** is on with Keycloak's own thresholds. Review them for your users under
  Realm settings, Security defenses.

A realm that exists already is not changed by a new release of the realm file. To give one the two
settings a new realm has, sign in as in step 3 of
[Running the realm with compose alone](#running-the-realm-with-compose-alone), then:

```bash
curl -fsS -X PUT "$api" -H "Authorization: Bearer $admin_token" \
  -H 'Content-Type: application/json' -d '{"bruteForceProtected":true}'
id=$(curl -fsS -H "Authorization: Bearer $admin_token" "$api/clients?clientId=mcp-open-discovery" | jq -r '.[0].id')
curl -fsS -H "Authorization: Bearer $admin_token" "$api/clients/$id" \
  | jq '.directAccessGrantsEnabled=false' \
  | curl -fsS -X PUT "$api/clients/$id" -H "Authorization: Bearer $admin_token" \
      -H 'Content-Type: application/json' -d @-
```

Leave the client's standard flow as it is when people sign in through it, as ServiceNow's
Authorization Code setup does.

## What the shipped files configure

| Item                        | Setting                                                                                                                                                                                                                                                                                                                                                                                                                                       | Set in                                                |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Image                       | `quay.io/keycloak/keycloak:26.8.4-2`, pinned by digest                                                                                                                                                                                                                                                                                                                                                                                        | `docker/compose.yml`                                  |
| Command                     | `start --import-realm --features-disabled=organization`                                                                                                                                                                                                                                                                                                                                                                                       | `docker/compose.yml`                                  |
| Database                    | `postgres:15-alpine` as `postgres-keycloak`, database and role `keycloak`, password `KEYCLOAK_DB_PASSWORD`, data in the `keycloak_postgres_data` volume                                                                                                                                                                                                                                                                                       | `docker/compose.yml`                                  |
| Hostname                    | `KC_HOSTNAME` from `KEYCLOAK_PUBLIC_URL`, with no default. Production mode does not start without a hostname while its `hostname-strict` option is on, as it is by default, so set it even for a lab on one machine, to `http://localhost:8081`                                                                                                                                                                                               | `docker/compose.yml`                                  |
| Admin console URL           | `KC_HOSTNAME_ADMIN` from `KEYCLOAK_ADMIN_URL`; empty by default                                                                                                                                                                                                                                                                                                                                                                               | `docker/compose.yml`                                  |
| Proxy headers               | `KC_PROXY_HEADERS: xforwarded`, so a proxy's `X-Forwarded-*` headers set the scheme and host                                                                                                                                                                                                                                                                                                                                                  | `docker/compose.yml`                                  |
| Port                        | `127.0.0.1:8081` on the host to `8080` in the container; the health check reads `/health/ready` on `9000` inside it                                                                                                                                                                                                                                                                                                                           | `docker/compose.yml`                                  |
| Bootstrap admin             | `KEYCLOAK_ADMIN_USER` / `KEYCLOAK_ADMIN_PASSWORD`, applied only when the database is first created; [Profiles](INSTALL.md#profiles) gives the shipped login                                                                                                                                                                                                                                                                                   | `docker/compose.yml`                                  |
| Realm                       | `mcp-open-discovery`, imported from `docker/keycloak-realm.json`, mounted as `mcp-open-discovery-realm.json`                                                                                                                                                                                                                                                                                                                                  | `docker/compose.yml`                                  |
| Client `mcp-open-discovery` | confidential, secret `${MCP_OAUTH_CLIENT_SECRET}`; service accounts on, standard flow and direct access grants off, no redirect URI; default client scopes `web-origins`, `acr`, `profile`, `roles`, `email`, `mcp:read`, `mcp:tools`, `mcp:resources`                                                                                                                                                                                        | `docker/keycloak-realm.json`                          |
| Client scopes               | the eight above, and no `offline_access`                                                                                                                                                                                                                                                                                                                                                                                                      | `docker/keycloak-realm.json`                          |
| User                        | `mcpuser`, password `${MCP_REALM_USER_PASSWORD}`                                                                                                                                                                                                                                                                                                                                                                                              | `docker/keycloak-realm.json`                          |
| Added after import          | the roles `mcp-viewer`, `mcp-access` and `mcp-admin`, the client scope `mcp:admin`, the mapping of the `mcp:` scopes to the roles, the realm default client scopes, the `mcp-introspection` and `mcp-subject` mappers on `mcp:read`, the `mcp-audience` mapper beside them (with `--public-url`), the Trusted Hosts policy, and no Allowed Client Scopes policy ([MCP client onboarding](#mcp-client-onboarding-dynamic-client-registration)) | `scripts/keycloak-realm.js`, which the installer runs |

The realm file's `${MCP_OAUTH_CLIENT_SECRET}` and `${MCP_REALM_USER_PASSWORD}`
are resolved from the container environment at import
(`-Dkeycloak.import.replace-placeholders=true`). The container stops with a message that names the
variable while either is empty.

`--import-realm` imports the realm only when the database does not hold it yet. Once it exists,
neither a restart nor a changed `docker/keycloak-realm.json` touches it, so changes to a running
realm go through the admin console or the Admin REST API. The realm, its clients and its users live
in PostgreSQL and survive the container being recreated; Keycloak's `start-dev` mode, which keeps
them in a file inside the container, is not used.

### Why not `--optimized`

`--optimized` skips the startup build and is only valid for an image already
built with `kc.sh build`. The stock `quay.io/keycloak/keycloak` image has not
been, so `start` performs an implicit build instead. That costs startup time,
not correctness. If startup time matters, add a small Dockerfile:

```dockerfile
FROM quay.io/keycloak/keycloak:26.8.4-2 AS builder
ENV KC_DB=postgres KC_HEALTH_ENABLED=true KC_FEATURES_DISABLED=organization
RUN /opt/keycloak/bin/kc.sh build

FROM quay.io/keycloak/keycloak:26.8.4-2
COPY --from=builder /opt/keycloak/ /opt/keycloak/
```

Then change the service's `command:` to `start --optimized --import-realm`. Keep
the service's `entrypoint:`, which checks the two secrets and runs `kc.sh` with `command:` as its
arguments, so an entrypoint that already says `start --optimized` would be handed a second
`start`. `docker/compose.yml` names the image by tag and digest; use both in the `FROM` lines, and keep
them in step with it; 26.0 and 26.1 fail
realm import at startup with "Session not bound to a realm".

## First start is slow

Production mode runs an implicit build, creates the schema, and then imports
the realm. Expect several minutes on the first start; subsequent starts are
quick. The installer waits up to 10 minutes and aborts rather than writing an
OAuth config that cannot work.

## Running the realm with compose alone

The Ubuntu installer writes the secrets, starts the two services and provisions the realm. Without
it, those steps are yours. Run the commands below from the repository root: they name
`docker/compose.yml` and read `docker/.env` by those paths. When the whole stack is already
running, as after step 3 of [OAuth deployment's Docker steps](OAUTH_DEPLOYMENT.md#steps), start at
step 3 here.

1. Set the secrets in `docker/.env` before the first start. The database takes
   `KEYCLOAK_DB_PASSWORD` when its volume is created, and the realm import substitutes
   `MCP_OAUTH_CLIENT_SECRET` and `MCP_REALM_USER_PASSWORD`; with nothing set, Compose falls back to
   the defaults under [Profiles](INSTALL.md#profiles). Set `KEYCLOAK_PUBLIC_URL` too, since Keycloak
   does not start without a hostname
   ([What the shipped files configure](#what-the-shipped-files-configure)). Step 1 of
   [OAuth deployment's Docker steps](OAUTH_DEPLOYMENT.md#steps) writes all of them, with the MCP
   server's settings.

2. Start the two services, and wait until the realm publishes its discovery document:

   ```bash
   docker compose -f docker/compose.yml --profile oauth up -d postgres-keycloak keycloak
   until curl -fsS http://127.0.0.1:8081/realms/mcp-open-discovery/.well-known/openid-configuration >/dev/null; do sleep 5; done
   ```

3. Sign in to the Admin REST API as the bootstrap admin, `admin`; replace it in the command when
   `KEYCLOAK_ADMIN_USER` is set. The admin token is short-lived; request a new one when a later call
   answers `401`.

   ```bash
   kc=http://127.0.0.1:8081
   api=$kc/admin/realms/mcp-open-discovery
   admin_token=$(curl -s -X POST "$kc/realms/master/protocol/openid-connect/token" \
     -d grant_type=password -d client_id=admin-cli -d username=admin \
     --data-urlencode password="$(sed -n 's/^KEYCLOAK_ADMIN_PASSWORD=//p' docker/.env)" \
     | jq -r .access_token)
   ```

4. Provision the realm with the script the installer uses. It needs Node.js on the host, in the
   range `engines.node` in `package.json` gives, and no `npm install`:

   ```bash
   export KEYCLOAK_ADMIN_PASSWORD="$(sed -n 's/^KEYCLOAK_ADMIN_PASSWORD=//p' docker/.env)"
   node scripts/keycloak-realm.js provision \
     --audience https://mcp.example.com \
     --dcr-trusted-hosts claude.ai
   ```

   The script signs in as `admin`; set `KEYCLOAK_ADMIN_USER` when yours has another name.
   `--audience` is the server's public URL; `OAUTH_AUDIENCE` on the server
   ([HTTP and OAuth](ENVIRONMENT_VARIABLES.md#http-and-oauth)) must name the same one. Tokens issued
   before the mapper existed carry no such audience; request new ones. Without
   `--dcr-trusted-hosts` the script leaves the realm's client-registration policies as they are,
   which suits a realm that only machine clients use. `--dcr-default-hosts` names the hosts for a realm
   that has none yet, and keeps the list of one that has.
   [MCP client onboarding](#mcp-client-onboarding-dynamic-client-registration) explains each setting.

5. With the MCP server running, check that a client nobody approved gets no access:

   ```bash
   OAUTH_CLIENT_SECRET="$(sed -n 's/^MCP_OAUTH_CLIENT_SECRET=//p' docker/.env)" \
     node scripts/keycloak-realm.js verify --mcp-url http://127.0.0.1:6270/mcp
   ```

   [Checking the gate](#checking-the-gate) says what it does and what its exit codes mean.

Both commands are safe to repeat, and `--help` lists their options.

## Passwords

The installer generates these and stores them in
`/etc/mcp-open-discovery/keycloak-admin.env` (mode 0600), with a copy in
`/opt/mcp-open-discovery/docker/.env` (0600) so Compose can be run without it. A
[pushed deploy](OPERATIONS.md#push-to-deploy) takes that copy along. Under Compose
alone, `docker/.env` is the only copy.

- `KEYCLOAK_ADMIN_PASSWORD` — the bootstrap admin account.
- `KEYCLOAK_DB_PASSWORD` — the Postgres role.
- `MCP_OAUTH_CLIENT_SECRET` — the `mcp-open-discovery` client secret,
  substituted into the realm at import.
- `MCP_REALM_USER_PASSWORD` — the seeded `mcpuser` password, likewise.

**Back that file up** with the database ([Backup and restore](#backup-and-restore)): without
`KEYCLOAK_DB_PASSWORD` the volume cannot be opened. Re-running the installer reuses all four rather
than rotating them, because rotating the database password would leave Keycloak unable to open the
database it already initialised.

### Rotating and recovering the admin

Compose passes `KEYCLOAK_ADMIN_USER` and `KEYCLOAK_ADMIN_PASSWORD` to Keycloak as its bootstrap
admin, which Keycloak creates only when it creates the `master` realm, on the first start against an
empty database. Changing either variable later changes no account. To rotate the admin password,
change it in Keycloak, then save the new value where the installer and the commands on this page
read it. On an installer host, run these as root from `/opt/mcp-open-discovery`, since only root can
read `docker/.env` there.

1. Sign in as in step 3 of
   [Running the realm with compose alone](#running-the-realm-with-compose-alone), then set the
   password of the `admin` user in the `master` realm. `204` means it changed:

   ```bash
   new_password=$(openssl rand -hex 24)
   admin_id=$(curl -s "$kc/admin/realms/master/users?username=admin&exact=true" \
     -H "Authorization: Bearer $admin_token" | jq -r '.[0].id')
   curl -s -o /dev/null -w '%{http_code}\n' -X PUT "$kc/admin/realms/master/users/$admin_id/reset-password" \
     -H "Authorization: Bearer $admin_token" -H 'Content-Type: application/json' \
     -d "$(jq -n --arg value "$new_password" '{type: "password", value: $value, temporary: false}')"
   ```

2. Save the new value as `KEYCLOAK_ADMIN_PASSWORD`. On an installer host it goes in
   `/etc/mcp-open-discovery/keycloak-admin.env`, which each installer run reads and copies into
   `docker/.env`, and in `docker/.env` for the commands on this page:

   ```bash
   sed -i "s/^KEYCLOAK_ADMIN_PASSWORD=.*/KEYCLOAK_ADMIN_PASSWORD=${new_password}/" \
     /etc/mcp-open-discovery/keycloak-admin.env docker/.env
   ```

   Under Compose alone, `docker/.env` is the only file.

When the saved value does not sign in and the current password is not known, follow Keycloak's
server guide on admin bootstrap and recovery. Its `kc.sh bootstrap-admin user` command adds a
temporary admin account to the existing database. Sign in with that account, set the `admin`
password and save it as above, then delete the temporary account.

## Backup and restore

The realm's state is the PostgreSQL database `keycloak`: every realm, the `master` realm and its
admin account among them, every client and user, and everything provisioned after import.
`docker/keycloak-realm.json` is only the seed for the first start. The database lives in the
`keycloak_postgres_data` volume, which Compose prefixes with its project name:
`docker_keycloak_postgres_data` for the installer and the `npm run docker:*` scripts, and
`mcp-open-discovery_keycloak_postgres_data` for the redeploy scripts
([The redeploy scripts](INSTALL.md#the-redeploy-scripts)). `docker volume ls` lists it.

A backup is a dump of that database plus the secrets file from [Passwords](#passwords). Take the
dump while Keycloak runs; `pg_dump` reads a consistent snapshot. On an installer host, run the
commands as root from `/opt/mcp-open-discovery`.

```bash
docker compose -f docker/compose.yml --profile oauth exec -T postgres-keycloak \
  pg_dump -U keycloak -d keycloak --format=custom </dev/null > keycloak.dump
docker compose -f docker/compose.yml --profile oauth exec -T postgres-keycloak \
  pg_restore --list < keycloak.dump | grep -c 'TABLE DATA'
```

The second command counts the tables in the dump and has to print more than `0`. `exec -T` passes its
standard input on, so without `</dev/null` it would swallow the commands pasted or piped in after it.

The dump holds client secrets and password hashes. Store it as you store the secrets file.
`kc.sh export` is not a substitute here: Keycloak's import and export guide requires the server to
be stopped while it runs.

To restore into the same stack, stop Keycloak, replace the database with an empty one, load the dump
into it, and start Keycloak again. This deletes what the database holds now, so take a dump of that
first if you may want it back. Paste the block as a whole: each command runs only when the one before it
succeeded, and nothing is deleted unless the dump can be read.

```bash
docker compose -f docker/compose.yml --profile oauth exec -T postgres-keycloak \
  pg_restore --list < keycloak.dump > /dev/null &&
docker compose -f docker/compose.yml --profile oauth stop keycloak &&
docker compose -f docker/compose.yml --profile oauth exec -T postgres-keycloak \
  dropdb -U keycloak --maintenance-db=postgres --force keycloak </dev/null &&
docker compose -f docker/compose.yml --profile oauth exec -T postgres-keycloak \
  createdb -U keycloak --maintenance-db=postgres -O keycloak keycloak </dev/null &&
docker compose -f docker/compose.yml --profile oauth exec -T postgres-keycloak \
  pg_restore -U keycloak -d keycloak --exit-on-error < keycloak.dump &&
docker compose -f docker/compose.yml --profile oauth start keycloak
```

`pg_restore --clean` into the existing database does not do. It drops only what the dump contains, and
stops at a table that something a newer Keycloak added depends on.

To restore on a new host, put the saved secrets file in place first:
`/etc/mcp-open-discovery/keycloak-admin.env` before running the installer, or `docker/.env` for
Compose alone. The new volume then takes the same database password, and the server is configured
with the client secret the restored realm holds. Once Keycloak has started, restore the dump as
above. `--import-realm` leaves the restored realm alone, because it already exists.

If the restored client secret differs from the server's `OAUTH_CLIENT_SECRET`
([HTTP and OAuth](ENVIRONMENT_VARIABLES.md#http-and-oauth)), every request fails
with `401 Token is invalid or expired`
([Troubleshooting](OAUTH_DEPLOYMENT.md#troubleshooting)). Set the server's value to the realm's and
restart it.

## Upgrading Keycloak

Keycloak migrates the database schema when a newer release first starts on it, so take a backup
first ([Backup and restore](#backup-and-restore)); restoring that dump onto the old release is the
way back. Read Keycloak's upgrading notes for every release between the two.

**Going from 26.6.1 or earlier to 26.6.2 or later, provision the realm first.** Those releases answer the
server's question about a token only when the token names the server's client, which `provision` sets up.
Without it every request fails with `401 Token is invalid or expired`. From a checkout of this release:

```bash
node scripts/keycloak-realm.js provision
```

It needs `KEYCLOAK_ADMIN_PASSWORD`, as in [Who gets access](#who-gets-access), and works with the old
Keycloak too. Run it some minutes before the upgrade, so that every access token in use is one issued
since. Run after the upgrade, it ends the refusals with the next token each client fetches. `verify` says
whether it is still needed. Re-running the installer upgrades Keycloak and then provisions the realm.

1. Change the image tag. On an installer host, change it in `docker/compose.yml` of the checkout
   you run the installer from: every installer run starts Keycloak from that file alone, and would
   start it again on the old tag against a database the newer release has migrated. Under Compose
   alone, an override file can set it instead:

   ```yaml
   services:
     keycloak:
       image: quay.io/keycloak/keycloak:<release>
   ```

   Keep the Dockerfile in [Why not `--optimized`](#why-not---optimized) on the same tag if you use
   it.

2. Recreate the container and wait for the realm, as in
   [Running the realm with compose alone](#running-the-realm-with-compose-alone). Under Compose
   alone, name the override file too:

   ```bash
   docker compose -f docker/compose.yml -f docker/docker-compose.override.yml --profile oauth up -d keycloak
   ```

   On an installer host, re-running the installer with the flags you installed with does this.

3. Check that the issuer is unchanged
   ([Changing a public URL or the authorization server](OAUTH_DEPLOYMENT.md#changing-a-public-url-or-the-authorization-server)),
   and that a new token is accepted ([Getting a token](OAUTH_DEPLOYMENT.md#getting-a-token)).

The command line keeps `--features-disabled=organization` and `--import-realm`; change it only after
reading the upgrading notes of the release you move to.

### Authorization server metadata at the root path

An issuer with a path, such as `https://auth.example.com/realms/mcp-open-discovery`, has its RFC
8414 metadata at the root of the host with the path appended:
`https://auth.example.com/.well-known/oauth-authorization-server/realms/mcp-open-discovery`.
Keycloak serves well-known documents at that root path from release 26.4, so the pinned release does.
Earlier ones serve the realm's metadata only under the realm path, such as
`/realms/mcp-open-discovery/.well-known/openid-configuration`, and a client that looks for the
issuer's metadata only at the root path finds nothing there.

Three things to check:

- **The route.** The allowlist under
  [Publish an allowlist, not a blocklist](#publish-an-allowlist-not-a-blocklist) routes only
  `/realms/mcp-open-discovery` and `/resources`, so the edge still answers `404` for the root
  path. To publish it, add a route for
  `^/\.well-known/(oauth-authorization-server|openid-configuration)/realms/mcp-open-discovery$`
  to `http://127.0.0.1:8081`.
- **The document.** It answers, and names the issuer the server checks:

  ```bash
  curl -s https://auth.example.com/.well-known/oauth-authorization-server/realms/mcp-open-discovery \
    | jq -r .issuer
  ```

- **The server's redirect.** The MCP server's `/.well-known/oauth-authorization-server` redirects
  to `<OAUTH_AUTHORIZATION_SERVER>/.well-known/oauth-authorization-server`, under the realm path,
  whatever Keycloak's release ([What it publishes](OAUTH_DEPLOYMENT.md#what-it-publishes)). Follow
  it and confirm Keycloak answers there:

  ```bash
  curl -sL https://mcp.example.com/.well-known/oauth-authorization-server | jq -r .issuer
  ```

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

| Path                                 | Service                 |
| ------------------------------------ | ----------------------- |
| `^/realms/mcp-open-discovery(/.*)?$` | `http://127.0.0.1:8081` |
| `^/resources/.*`                     | `http://127.0.0.1:8081` |

`/resources/*` is required — the login pages load their theme assets from there.

Everything else 404s, which covers two things rather than one:

- `/admin`, `/admin/*` — console and Admin REST API.
- `/realms/master/*` — the admin realm, and therefore the surface an attacker
  would use to brute-force admin credentials. Gating only `/admin` would leave
  `/realms/master/protocol/openid-connect/auth` publicly reachable.

This does not affect MCP clients. End-user OIDC lives entirely under
`/realms/mcp-open-discovery/*`, and the resource server introspects over
`127.0.0.1:8081` (or `keycloak:8080` under Compose), bypassing the proxy altogether.

### Reaching the console

Because `/admin` is unpublished, the console is reached over SSH. The installer
sets `KC_HOSTNAME_ADMIN` to a loopback URL whenever `--keycloak-public-url` is
given; without it the console would redirect to the public hostname, which is
not routed, and the forwarded session would land on a 404. Under Compose alone,
`KEYCLOAK_ADMIN_URL=http://localhost:8081` in `docker/.env` does the same.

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

`scripts/keycloak-realm.js` changes those defaults and decides, separately, who gets access. The
installer runs it after the realm is live, and
[Running the realm with compose alone](#running-the-realm-with-compose-alone) runs it by hand. It is
not in `docker/keycloak-realm.json` because `--import-realm` is a no-op once the realm exists, so a
change there would reach fresh installs only.

### Who gets access

Registering is not access. Anyone who can reach the realm's registration endpoint can register a
client, so what a token can do depends on who is behind it:

- Three realm roles carry the three [permission levels](SECURITY_MODEL.md#who-can-call-tools):

  | Role         | Scopes in the token                      | The account may                                                      |
  | ------------ | ---------------------------------------- | -------------------------------------------------------------------- |
  | `mcp-viewer` | `mcp:read`                               | look at what is stored                                               |
  | `mcp-access` | `mcp:read`, `mcp:tools`, `mcp:resources` | look, scan, query systems and save results                           |
  | `mcp-admin`  | the same and `mcp:admin`                 | all of that, and manage plugins, signing keys and stored credentials |

  Each role is mapped to every scope it gives, and Keycloak puts such a scope in a token only when the
  user, or the client's own service account, holds one of its roles. The `mcp-audience` mapper hangs off
  `mcp:read`, so the audience follows the same rule. So does `mcp-subject`, which puts the user's ID in the
  token as `sub`: without it the [audit trail](PLUGIN_OPERATIONS.md#auditing-installed-plugins) names the
  client a change came through and not the person.

  `mcp-introspection` puts the server's own client in the audience as well, so a token has two:
  `"aud": ["mcp-open-discovery", "https://mcp.example.com"]`. The server asks Keycloak about every token,
  and Keycloak 26.6.2 and later answer only a client that the token names. Any other token they call
  invalid.

- **A person** who signs in through any registered client gets the level of the
  highest role they hold, in every app they sign in to. To give an app less, sign in to it with an account
  that has less.
- **A client's service account** (the client credentials grant) gets access when it holds a role.
  One that registered itself holds none.

When it first puts this in place, the script gives `mcp-access` to the seeded user `mcpuser` and to the
service account of the `mcp-open-discovery` client, and `mcp-admin` to `mcpuser` alone, or to the user that
`--grant-admin` names instead. Later runs do not, so a role you take away stays away. Every run lists who
holds which level and who has no access. To give one:

```bash
node scripts/keycloak-realm.js provision --grant-viewer alice
node scripts/keycloak-realm.js provision --grant-user alice
node scripts/keycloak-realm.js provision --grant-admin alice
node scripts/keycloak-realm.js provision --grant-client my-service
node scripts/keycloak-realm.js provision --grant-admin-client my-service
```

or assign the role in the admin console, under the user's or the client's service account roles. An account
has the level of its highest role, so to lower one, take the higher role away there. Two things the script
refuses, because Keycloak looks inside a role that is mapped to a scope: one of the three roles inside the
realm's default roles, which every user and every service account holds, and a role inside `mcp-admin`,
whose holders would then all be issued `mcp:admin`.

A role counts from the next token on: a connected app has a new level when it next refreshes its token,
with no new sign-in. A token already issued works until it expires
([Revocation and the verdict cache](OAUTH_DEPLOYMENT.md#revocation-and-the-verdict-cache)).

`mcp:admin` is a default client scope that is not on the consent page, and it has to stay both. Keycloak
stops refreshing a connection whose client has a default scope the person did not consent to, and it never
adds an optional scope to a connection that exists. The consent text of `mcp:tools` therefore says that it
also covers management when the account may manage. The script writes that text only where there is none.

A second, optional check sits in the MCP server: `OAUTH_ALLOWED_CLIENT_IDS`
([HTTP and OAuth](ENVIRONMENT_VARIABLES.md#http-and-oauth)) accepts tokens issued to the listed
clients only. A client that registers itself gets a new id every time, so use the list where every
client is set up by hand, and leave it empty where clients such as Claude register themselves.

### Advertising `mcp:admin`

An app that names scopes when it registers is given those, and none of the realm's default ones, and most
MCP clients name the scopes the server advertises. So have the server advertise `mcp:admin` once the realm
has it, or an account with `mcp-admin` cannot manage from an app that connects later:

1. Run `provision`.
2. Set `OAUTH_SUPPORTED_SCOPES="mcp:read mcp:tools mcp:resources mcp:admin"` for the server
   ([HTTP and OAuth](ENVIRONMENT_VARIABLES.md#http-and-oauth)) and restart it. In `server.env` leave the
   quotes out. The installer writes this itself on a new host.

An account without the role signs in with such an app as before, and its token leaves the scope out. The
server's default list does not have `mcp:admin`, because a realm that lacks the scope answers a request for
it with `invalid_scope`, and then nobody can sign in. Keep to the order above for the same reason.

An app that registered without `mcp:admin` is repaired by running `provision` again, which adds the scope to
every client that has `mcp:tools`. `verify` lists the clients that lack it.

### Checking the gate

`node scripts/keycloak-realm.js verify` registers a client the way an unapproved caller would, asks
for a token, presents it to `/mcp` when `--mcp-url` is given, and deletes the client again. It first
checks that `/mcp` refuses a request without a token and accepts the shipped client, since otherwise
a refusal would show nothing. The client's redirect URI is on a host the realm trusts, unless
`--dcr-trusted-hosts` names another. It then reports who holds which permission level and whether the realm
issues `mcp:admin`; the exit code does not depend on that. The installer runs it at the end of every `--with-oauth` run.

| Exit code | Meaning                                                                 | What the installer does         |
| --------- | ----------------------------------------------------------------------- | ------------------------------- |
| `0`       | the unapproved client gets no access, or the realm lets nobody register | finishes                        |
| `1`       | it does get access                                                      | stops the server and fails      |
| `2`       | it could not tell, for the reason printed                               | warns, and leaves the server on |
| `64`      | an option or a required environment variable is wrong                   | warns, and leaves the server on |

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

The installer scopes the policy to the client's domain. A realm that names no host yet gets
`claude.ai`, a re-run keeps the hosts it finds, and `--dcr-trusted-hosts` replaces the list, so name
every host with it. The policy is set with:

- `host-sending-registration-request-must-match: false` — clients register from
  cloud IP ranges that cannot be allowlisted and change without notice.
- `client-uris-must-match: true` — registration is restricted to clients whose
  **redirect URIs** are on a trusted domain.

A client redirecting anywhere else is refused:

```
redirect to evil.example.com -> 403  URI doesn't match any trusted host or trusted domain
```

This keeps a sign-in from sending its code to a host you did not list. It does not identify who is
registering: the caller writes the redirect URI, and need not own the host it names.
[Who gets access](#who-gets-access) is what decides that.

Pass `--dcr-trusted-hosts claude.ai,localhost` if you also want Claude Code, which
uses a loopback redirect rather than a hosted callback.

### Allowed Client Scopes policy

This policy is removed. It rejects a registration for the scopes it names, with
`Not permitted to use specified clientScope`. With the `mcp:` scopes among the realm's defaults, this
realm answers registrations under it as follows:

| `scope` in the request | Keycloak 26.3.2 | Keycloak 26.8.4 |
| ---------------------- | --------------- | --------------- |
| `mcp:read`             | 403             | 201             |
| `offline_access`       | 403             | 201             |
| `profile`              | 403             | 201             |
| `openid`               | 403             | 403             |
| none                   | 201             | 201             |

MCP clients send `scope`, and those that use OpenID Connect name `openid` in it, so the policy still blocks
some of them. Without it a client may name any scope, and the role still decides whether a
token carries one ([Who gets access](#who-gets-access)).

### What a connecting client must do

The MCP authorization specification (revision `2026-07-28`) places three
obligations on the client, not on the resource server or the realm. They govern
the client's exchange with the authorization server, which comes before any MCP
session, so they hold whatever protocol version the session then negotiates
([Protocol Versions](TRANSPORT_ARCHITECTURE.md#protocol-versions)):

- Validate the RFC 9207 `iss` parameter of an authorization response, when it is
  present, before redeeming the code.
- Send `application_type` in its registration request: `native` for a loopback
  redirect, `web` for a hosted callback. Left out, OIDC registration assumes
  `web`, which can conflict with a loopback redirect URI.
- Key its registration by the authorization server's issuer, and register again
  when that changes (see
  [Changing a public URL or the authorization server](OAUTH_DEPLOYMENT.md#changing-a-public-url-or-the-authorization-server)).

Keycloak has put `iss` in authorization responses since release 23, and the
shipped `mcp-open-discovery` client does not turn it off. To confirm on a
running realm:

```bash
curl -s http://127.0.0.1:8081/realms/mcp-open-discovery/.well-known/openid-configuration \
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
servers without CIMD. Keycloak 26.8 has CIMD as an experimental feature, off unless you turn it on, so
dynamic registration is the onboarding path here. A client that presents a URL
`client_id` and cannot fall back to registering is refused as an unknown
client.

No CIMD proxy sits in front of Keycloak, by design. It would make this host
fetch client-supplied URLs, a server-side request forgery surface on a machine
that holds network credentials, to serve clients that can already register.

Accepting CIMD clients is Keycloak configuration, with no change to the MCP server:

1. Add `--features=cimd` to the service's `command:`.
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

- [ ] Rotate the bootstrap admin password
      ([Rotating and recovering the admin](#rotating-and-recovering-the-admin)) and create a named
      admin account. Keep the `admin` user: the installer signs in as `admin` with the saved value,
      and a re-run that cannot do so skips realm provisioning with only a warning.
- [ ] `node scripts/keycloak-realm.js verify` exits `0` ([Checking the gate](#checking-the-gate)), and
      only the users and services that need the server hold one of its roles, `mcp-admin` least of all
      ([Who gets access](#who-gets-access)).
- [ ] Delete registered clients nobody recognises; `provision` lists those without access.
- [ ] Back up the database and the secrets file on a schedule
      ([Backup and restore](#backup-and-restore)).
- [ ] Confirm the tunnel routes match the allowlist above, and that requesting
      `https://<keycloak-host>/admin` returns 404 from the edge.
