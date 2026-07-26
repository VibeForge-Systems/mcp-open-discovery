# Keycloak in production mode

The `oauth` compose profile runs Keycloak in **production mode** against
PostgreSQL. This document covers what changed, why, and how to migrate an
existing `start-dev` instance without losing your realm.

## What changed

| | Before | Now |
|---|---|---|
| Command | `start-dev --import-realm` | `start --import-realm` |
| Database | H2 file, inside the container | PostgreSQL 15, named volume |
| Hostname | derived from the request | `KC_HOSTNAME` when set |
| Proxy | `KC_PROXY` (deprecated) | `KC_PROXY_HEADERS: xforwarded` |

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
FROM quay.io/keycloak/keycloak:26.0 AS builder
ENV KC_DB=postgres KC_HEALTH_ENABLED=true
RUN /opt/keycloak/bin/kc.sh build

FROM quay.io/keycloak/keycloak:26.0
COPY --from=builder /opt/keycloak/ /opt/keycloak/
ENTRYPOINT ["/opt/keycloak/bin/kc.sh", "start", "--optimized"]
```

## First start is slow

Production mode runs an implicit build, creates the schema, and then imports
the realm. Expect several minutes on the first start; subsequent starts are
quick. The installer waits up to 10 minutes and aborts rather than writing an
OAuth config that cannot work.

## Migrating an existing start-dev realm

`--import-realm` is a no-op once the realm exists in the target database, so it
will not overwrite live state. Two paths:

### If you never changed anything through the admin console

Nothing to migrate. `docker/keycloak-realm.json` is the source of truth, and it
is re-imported into the fresh Postgres database automatically. This is the
common case — the realm ships with one seeded user (`mcpuser`) and the
`mcp-open-discovery-3` client.

Bring the old H2-backed container down and start the new stack:

```bash
docker compose -f docker/compose.yml --profile oauth down
docker compose -f docker/compose.yml --profile oauth up -d postgres-keycloak keycloak
```

The old H2 data lived in the container layer, so `down` discards it. That is
intended here — you are rebuilding from the realm JSON.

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

# 3. Switch to the Postgres-backed stack.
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
with 401 on every request. Reconcile the two after importing.

## Passwords

The installer generates and stores both in `/etc/mcp-open-discovery/keycloak-admin.env`
(mode 0600):

- `KEYCLOAK_ADMIN_PASSWORD` — the bootstrap admin account.
- `KEYCLOAK_DB_PASSWORD` — the Postgres role.

**Back that file up.** Unlike the dev setup, the database now holds real state,
and without `KEYCLOAK_DB_PASSWORD` the volume cannot be opened. Re-running the
installer reuses both rather than rotating them, precisely because rotating the
database password would leave Keycloak unable to open the database it already
initialised.

## Remaining hardening

Production mode fixes the storage and hostname problems. It does not do these:

- [ ] Rotate the bootstrap admin password and create a named admin account.
- [ ] Back up the `keycloak_postgres_data` volume on a schedule.
- [ ] Restrict the admin console. Publishing Keycloak for token issuance also
      publishes `/admin`; scope the tunnel route or put an access policy in
      front of it.
- [ ] Consider Cloudflare Access in front of `/admin` specifically — it does not
      work as the token issuer for MCP clients, but it is a good fit for gating
      a human-only console path.
