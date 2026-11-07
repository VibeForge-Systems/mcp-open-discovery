# Migrating an existing start-dev realm

> **Archived 2026-11-07.** Historical record, not maintained; it may not describe the current code.
> It was the "Migrating an existing start-dev realm" section of
> [KEYCLOAK_PRODUCTION.md](../KEYCLOAK_PRODUCTION.md), for a realm created while the `oauth`
> profile ran Keycloak with `start-dev`. Its export step runs `kc.sh export` against a running
> server, which Keycloak's import and export guide does not support. Backing up and restoring the
> current realm is under [Backup and restore](../KEYCLOAK_PRODUCTION.md#backup-and-restore). See the
> [archive index](README.md).

`--import-realm` is a no-op once the realm exists in the target database, so it
will not overwrite live state. Two paths:

## If you never changed anything through the admin console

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

## If you added users, clients, or rotated secrets in the console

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
