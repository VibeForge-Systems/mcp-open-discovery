# Upgrading

This page lists what a deployment has to change when a release renames or retires something it
depends on, or changes a default it relies on.
[Operations](OPERATIONS.md#upgrading) covers the upgrade itself: the backup, then the steps for a
source checkout, Docker Compose and the Ubuntu installer.

## The names without the `-3` suffix

Earlier builds gave the server's wire and configuration names the internal suffix `-3`, and the
image the suffix `-3.0-server:alpha`. Both are gone, and the plugin manifest schema's `$id` has moved
to the project's one public domain. [CHANGELOG.md](../CHANGELOG.md) lists the change under Breaking
changes.

| Name                                      | Before                                                            | After                                                                   |
| ----------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------- |
| AMQP exchange, `AMQP_EXCHANGE`            | `mcp-open-discovery-3.notifications`                              | `mcp-open-discovery.notifications`                                      |
| AMQP queue prefix, `AMQP_QUEUE_PREFIX`    | `mcp-open-discovery-3.discovery`                                  | `mcp-open-discovery.discovery`                                          |
| Keycloak realm, and `OAUTH_REALM`         | `mcp-open-discovery-3`                                            | `mcp-open-discovery`                                                    |
| Keycloak client, `OAUTH_CLIENT_ID`        | `mcp-open-discovery-3`                                            | `mcp-open-discovery`                                                    |
| `serverInfo.name` and the MCP logger name | `mcp-open-discovery-3`                                            | `mcp-open-discovery`                                                    |
| Compose project of the redeploy scripts   | `mcp-open-discovery-3`                                            | `mcp-open-discovery`                                                    |
| npm package                               | `mcp-open-discovery-3`                                            | `@vibeforge-systems/mcp-open-discovery`                                 |
| Image that `docker/compose.yml` builds    | `vibeforgesystems/mcp-open-discovery-3.0-server:alpha`            | `vibeforgesystems/mcp-open-discovery:<version>`, such as `1.0.0-beta.1` |
| `$id` of `mcp-plugin.schema.v2.json`      | `https://mcp-open-discovery.io/schemas/mcp-plugin.schema.v2.json` | `https://www.mcp-open-discovery.org/schemas/mcp-plugin.schema.v2.json`  |

Only the defaults changed. A variable your deployment sets keeps its value. The Ubuntu installer
keeps every key already in `/etc/mcp-open-discovery/server.env` when it is re-run
([Re-running it](OAUTH_DEPLOYMENT.md#re-running-it)), so a host it installed keeps the old AMQP
names, realm and client until you change them there. Change the AMQP names and the realm in one
maintenance window, together with the clients that use them.

### AMQP

The server declares the topic exchange `<AMQP_EXCHANGE>.mcp.routing`, so the exchange clients
publish to moves from `mcp-open-discovery-3.notifications.mcp.routing` to
`mcp-open-discovery.notifications.mcp.routing`
([AMQP transport contract](AMQP_SESSION_MODEL.md)).

1. Set `AMQP_EXCHANGE` and `AMQP_QUEUE_PREFIX` to the new names, or remove them to take the new
   defaults: in `server.env` on an installer host, and in `docker/.env` or an override file under
   Compose ([Setting variables](INSTALL.md#setting-variables)). Restart the server.
2. Give every AMQP client the same two values, as its `exchangeName` and `serverQueuePrefix`
   ([AMQP](CLIENTS.md#amqp)). A request published on the old exchange reaches no server and is
   never answered.
3. A broker account whose permissions name the old exchange needs them widened to the new one. The
   installer grants its account `.*`, which needs no change.
4. The old exchange stays on the broker. Delete it once no client publishes to it.

A deployment that cannot move every client in that window can keep the old names instead: set
`AMQP_EXCHANGE=mcp-open-discovery-3.notifications` and
`AMQP_QUEUE_PREFIX=mcp-open-discovery-3.discovery` explicitly. They are configuration, and the
server runs on any names.

### The Keycloak realm and its client

The issuer is `<Keycloak public URL>/realms/<realm>`. Renaming the realm changes the issuer, every
endpoint URL under it, and the `iss` of every token it mints.

Take a backup of the Keycloak database first
([Backup and restore](KEYCLOAK_PRODUCTION.md#backup-and-restore)), and rename the realm before
Keycloak starts from the new `docker/keycloak-realm.json`, then deploy the new release straight
away. `--import-realm` skips a realm that already exists, so a renamed realm is left alone. When
Keycloak starts with only the old realm in its database, it imports the shipped file as a second,
fresh realm `mcp-open-discovery`, with none of the old realm's users, clients, registrations or
settings, and leaves the old realm beside it. A Keycloak that restarts on the old file between the
rename and the deploy likewise imports a fresh `mcp-open-discovery-3`.

Rename it one of two ways:

- **In place.** The realm keeps its users, clients, secrets, scopes and mappers. With an admin token
  from step 3 of
  [Running the realm with compose alone](KEYCLOAK_PRODUCTION.md#running-the-realm-with-compose-alone),
  rename the realm, then its client, whose Client ID a realm rename does not change:

  ```bash
  curl -s -o /dev/null -w '%{http_code}\n' -X PUT "$kc/admin/realms/mcp-open-discovery-3" \
    -H "Authorization: Bearer $admin_token" -H 'Content-Type: application/json' \
    -d '{"realm":"mcp-open-discovery"}'
  api=$kc/admin/realms/mcp-open-discovery
  client=$(curl -s "$api/clients?clientId=mcp-open-discovery-3" -H "Authorization: Bearer $admin_token" \
    | jq -r '.[0].id')
  curl -s -o /dev/null -w '%{http_code}\n' -X PUT "$api/clients/$client" \
    -H "Authorization: Bearer $admin_token" -H 'Content-Type: application/json' \
    -d '{"clientId":"mcp-open-discovery"}'
  ```

  Each call prints `204` when it succeeds. To keep the old Client ID instead, skip the second call
  and set `OAUTH_CLIENT_ID=mcp-open-discovery-3` on the server.

- **Export and import under the new name.** Stop Keycloak, export the old realm with its users
  (`kc.sh export --realm mcp-open-discovery-3 --users realm_file`), and change the export's `realm`
  field and its client's `clientId` to `mcp-open-discovery`. The export keeps the old realm's
  internal ids, so delete the old realm before you import the file (`kc.sh import`). Keycloak's
  import and export guide gives the commands, and requires the server to be stopped while they
  run. The export holds client secrets and password hashes; store it as you store the backup.

Then point the server at the new realm and restart it, which also empties its verdict cache:

- `OAUTH_AUTHORIZATION_SERVER`: `<Keycloak public URL>/realms/mcp-open-discovery`. A token's `iss`
  must equal it exactly
  ([Changing a public URL or the authorization server](OAUTH_DEPLOYMENT.md#changing-a-public-url-or-the-authorization-server)).
- `OAUTH_INTROSPECTION_ENDPOINT`: the address the server reaches Keycloak on today, with
  `/realms/mcp-open-discovery` in place of `/realms/mcp-open-discovery-3`.
- `OAUTH_CLIENT_ID`: `mcp-open-discovery`, unless you kept the old Client ID.
- `OAUTH_REALM`: `mcp-open-discovery`. It is a label in challenges and `/health`, and selects
  nothing.

A tunnel or reverse proxy that routes `/realms/mcp-open-discovery-3` needs its routes moved to
`/realms/mcp-open-discovery`
([Keeping `/admin` off the internet](KEYCLOAK_PRODUCTION.md#keeping-admin-off-the-internet)).

### OAuth clients

Every token the old realm minted carries the old issuer, and the server refuses it with
`401 Token issuer not accepted`. Clients request new tokens from the new realm's endpoints.

OAuth clients registered against the old realm must be re-registered against the new one. That
covers clients that registered themselves, which under the MCP specification must not reuse a
registration once the authorization server changes, and clients configured by hand with the old
authorization, token and introspection URLs, such as a ServiceNow instance
([ServiceNow as an OAuth client](SERVICENOW_OAUTH.md)). Machine clients that use the shipped
client also change the `client_id` they send, unless you kept the old Client ID.

### The redeploy scripts' Compose project

`npm run deploy:sh` and `npm run deploy:ps` name the Compose project `mcp-open-discovery` unless
`COMPOSE_PROJECT_NAME` is set ([The redeploy scripts](INSTALL.md#the-redeploy-scripts)). Compose
prefixes every volume with the project name, so a stack they started before keeps its state in the
`mcp-open-discovery-3_*` volumes: `mcp_data`, `mcp_plugins` and `keycloak_postgres_data` among
them. Under the new name the scripts start a second stack, on empty volumes, which fails to start
while the old one holds port `6270` and the network's subnet.

To keep the existing stack and its volumes, keep its project name on every run:
`COMPOSE_PROJECT_NAME=mcp-open-discovery-3 npm run deploy:sh`, `--project-name` for the bash script
or `-ProjectName` for the PowerShell one.

To move to the new name, stop the old stack without removing its volumes, copy each volume into one
named for the new project, and deploy:

```bash
docker compose -p mcp-open-discovery-3 -f docker/compose.yml --profile amqp --profile oauth --profile snmp --profile zabbix down
for volume in mcp_data mcp_plugins keycloak_postgres_data; do
  docker volume create --label com.docker.compose.project=mcp-open-discovery \
    --label com.docker.compose.volume="$volume" "mcp-open-discovery_$volume"
  docker run --rm -v "mcp-open-discovery-3_$volume:/from:ro" -v "mcp-open-discovery_$volume:/to" \
    alpine cp -a /from/. /to/
done
```

Add the volumes of the other profiles you run to the loop; `docker volume ls` lists them. Remove
the old volumes only once the new stack is healthy. The installer and the `npm run docker:*` scripts
use the project `docker`, which is unchanged.

### The npm package, the image and the schema `$id`

- **npm package.** The package is now `@vibeforge-systems/mcp-open-discovery`. npm prints that name
  in its script banner, `> @vibeforge-systems/mcp-open-discovery@<version> start:stdio`.
- **Image.** `docker/compose.yml` tags the image it builds with the product version, so each
  release builds a new tag instead of overwriting `:alpha`. Remove the old
  `vibeforgesystems/mcp-open-discovery-3.0-server:alpha` image when you no longer need it.
- **Schema `$id`.** Nothing in the server validates a manifest against the schema or looks the
  schema up by its `$id`. The schema allows any extra top-level key, so a manifest whose `$schema`
  names the old URL validates as before. A tool of your own that loads the schema and resolves it
  by the old `$id` has to use the new one.

## The bare-launch defaults and the Host and Origin checks

Outside a container, a server started without `TRANSPORT_MODE` serves stdio only, and `HTTP_HOST`
defaults to `127.0.0.1`. On a loopback bind the HTTP transport refuses, with `403`, a request whose
`Host` or `Origin` names a host other than `localhost`, `127.0.0.1` or `[::1]`
([Host and Origin checks](ENVIRONMENT_VARIABLES.md#host-and-origin-checks)). A server bound wider than
loopback is under [Who can reach the server, and how a token arrives](#who-can-reach-the-server-and-how-a-token-arrives).

| Deployment                                                                                                                                                            | What to change                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Started outside a container without `TRANSPORT_MODE`, and relying on the HTTP port it opened                                                                          | Set `TRANSPORT_MODE=stdio,http`, or `http`                                                                                                                         |
| Started outside a container without `HTTP_HOST`, and reached from another machine                                                                                     | Set `HTTP_HOST=0.0.0.0`, with OAuth on or a firewall                                                                                                               |
| Bound to loopback behind a proxy on the same host that forwards the public hostname in `Host`, such as an installer host with `--bind 127.0.0.1` behind `cloudflared` | Set `HTTP_ALLOWED_HOSTS` to that hostname plus `localhost,127.0.0.1`. Re-running the installer with `--public-url` writes it when `server.env` does not set it yet |
| Bound to loopback and used from a browser page served from another origin                                                                                             | Set `HTTP_ALLOWED_ORIGINS` to that origin                                                                                                                          |

The refusal is logged as `Refused an HTTP request whose Host header is not allowed`, or the same for
`Origin`, with the header it refused, and the client sees `403` `Invalid Host: <hostname>` or
`Invalid Origin: <origin>`.

## Who can reach the server, and how a token arrives

The server no longer starts in a configuration that leaves it open, or leaves a token check off, unless
a setting says that is intended. When it refuses, the error in its log names the setting. On a host
that deploys with `od-deploy`, a release that refuses is rolled back, so change `server.env` first.

| Deployment                                                                                                                     | What happens now                                                                                                       | What to change                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OAuth off and `HTTP_HOST` wider than loopback, such as an installer host with the old default bind                             | The server does not start                                                                                              | Turn OAuth on, or set `HTTP_HOST=127.0.0.1`. `HTTP_ALLOW_UNAUTHENTICATED=true` restores the old behaviour. Re-running the installer writes it for a host that already has such a bind |
| The image started with `docker run`, or in a pod, without OAuth                                                                | The server does not start                                                                                              | The same. `HTTP_HOST` has to stay `0.0.0.0` there, so publish the port on loopback with `-p 127.0.0.1:6270:6270`                                                                      |
| `docker/compose.yml`, reached from another machine                                                                             | Ports `6270` and `5672` are published on `127.0.0.1`                                                                   | `MCP_PUBLISH_ADDRESS=0.0.0.0` and `AMQP_PUBLISH_ADDRESS=0.0.0.0` in `docker/.env` restore the old behaviour. Turn OAuth on, and replace the broker's login, first                     |
| OAuth on and `OAUTH_AUDIENCE` unset or empty                                                                                   | The server does not start                                                                                              | Set it to the audience the realm emits. `OAUTH_ALLOW_ANY_AUDIENCE=true` restores the old behaviour                                                                                    |
| OAuth on and `OAUTH_AUTHORIZATION_SERVER` unset                                                                                | The server does not start                                                                                              | Set it to the issuer. `OAUTH_VALIDATE_ISSUER=false` restores the old behaviour                                                                                                        |
| An authorization server whose introspection response has no `iss`                                                              | Tokens are refused with `401` `Token issuer not accepted`                                                              | `OAUTH_ALLOW_MISSING_ISSUER=true` restores the old behaviour. Keycloak sends `iss`                                                                                                    |
| OAuth on, a bind wider than loopback, and clients that reach the port over plain HTTP, with `NODE_ENV` other than `production` | Requests to `/mcp` are refused with `400` `HTTPS required for OAuth protected resources`                               | Put a TLS-terminating proxy in front and name its hop in `TRUST_PROXY`. `OAUTH_REQUIRE_HTTPS=false` restores the old behaviour                                                        |
| OAuth on, a loopback bind, and `NODE_ENV=production`                                                                           | Plain HTTP from this host is accepted. A request a proxy passed on without `X-Forwarded-Proto: https` is still refused | `OAUTH_REQUIRE_HTTPS=true` restores the old behaviour                                                                                                                                 |
| A browser client, such as MCP Inspector, of a server bound wider than loopback, or of one with `HTTP_ALLOWED_HOSTS=*`          | Requests are refused with `403` `Invalid Origin: <origin>`                                                             | List its origin in `HTTP_ALLOWED_ORIGINS`. `*` restores the old behaviour. Clients that are not browsers send no `Origin` and see no change                                           |
| AMQP with `AMQP_URL` unset, or with the broker's `guest` login                                                                 | The server does not start                                                                                              | Give the server a broker account of its own. `AMQP_ALLOW_GUEST_LOGIN=true` restores the old behaviour                                                                                 |
| Podman, toolbox, distrobox or Kubernetes without this project's image, and `TRANSPORT_MODE` unset                              | The server serves stdio only, and `HTTP_HOST` defaults to `127.0.0.1`                                                  | Set `TRANSPORT_MODE=http,amqp` and `HTTP_HOST=0.0.0.0` to restore the old behaviour                                                                                                   |
| `OAUTH_PROTECTED_ENDPOINTS` set                                                                                                | The variable is gone. It never protected a path                                                                        | Remove it. OAuth protects `/mcp`, and `/health` reports that while OAuth is on                                                                                                        |

A host installed with `--with-oauth --public-url` has the audience, the issuer and a proxy already, and
starts as it is. A fresh install without `--with-oauth` binds `127.0.0.1` (was `0.0.0.0`), and a re-run
keeps the bind `server.env` has.

## Limits on requests, tokens and sessions

No setting has to change for the server to start. These clients and monitors see a difference:

| Who                                                                                        | What happens now                                                                                                                                           | What to change                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A monitor on another host, or behind a proxy, that reads more than `status` from `/health` | It is sent `{"status":"healthy"}` alone                                                                                                                    | Run it on the server's host, or inside the container, or send a token with `mcp:read` ([Who sees what](OPERATIONS.md#who-sees-what)). `od-deploy` runs on the host and needs no change |
| Anything that parses `amqp.error` or `amqp.recovery.lastError`                             | Each is one of a fixed set of words                                                                                                                        | Read the server's log for the text                                                                                                                                                     |
| A client that sends a body over 1 MiB                                                      | `413`                                                                                                                                                      | `HTTP_MAX_BODY_BYTES=10485760` restores the old limit                                                                                                                                  |
| Clients with more than 256 `POST /mcp` requests running at once, or 64 without a session   | `503` with `Retry-After` for the excess                                                                                                                    | `HTTP_MAX_CONCURRENT_REQUESTS=0` and `HTTP_MAX_STATELESS_REQUESTS=0` turn the limits off                                                                                               |
| OAuth on, and an authorization server that is down or slow                                 | `503` instead of `401`, after at most 5 seconds. Tokens accepted in the last `OAUTH_TOKEN_CACHE_TTL` seconds keep working                                  | `OAUTH_INTROSPECTION_TIMEOUT_MS` gives a slow server longer                                                                                                                            |
| OAuth on, and `OAUTH_TOKEN_CACHE_TTL`                                                      | It now limits how long every accepted token goes unchecked, so each token is asked about every 300 seconds. It used to apply only to a token without `exp` | A higher value means fewer calls, and a revocation noticed later                                                                                                                       |
| OAuth on, and clients that share one session between users or OAuth clients                | `404` for all but the one that opened it                                                                                                                   | Open a session per caller                                                                                                                                                              |

## Moving to mcpod-dist-v2

A plugin's `dist.hash` moves from `sha256:<64 hex digits>` to `mcpod-dist-v2:<64 hex digits>`
([How `dist.hash` is computed](PLUGIN_AUTHORING.md#how-disthash-is-computed)). The server accepts
only the new format, everywhere, with no transition window: an install, an activation and a
signature check each refuse the old one with `DIST_HASH_V1`. The signed payload is still the
`dist.hash` string, so every signature made before the change is over a value the server now
refuses, and every plugin that is not a built-in has to be re-hashed and re-signed by its publisher
and installed again. [CHANGELOG.md](../CHANGELOG.md) lists the change under Breaking changes.

| What                                    | Under mcpod-dist-v2                               |
| --------------------------------------- | ------------------------------------------------- |
| `dist.hash`                             | `mcpod-dist-v2:<hex>`, compared exactly           |
| Files beside `dist/` in a bundle        | refused, `ENTRY_OUTSIDE_DIST`                     |
| Names under `dist/` that start with `.` | refused, `PATH_DOT_SEGMENT`                       |
| Names outside `[A-Za-z0-9._@+-]`        | refused, `PATH_CHARSET`                           |
| Symbolic links and empty directories    | refused, `NOT_REGULAR_FILE` and `EMPTY_DIRECTORY` |
| Installed file mode                     | `0644` files, `0755` directories, under the umask |
| A row installed under the old format    | refused at activation, listed once at boot        |

Built-in plugins need nothing: their manifests and bundles in this repository carry the new format,
and the first boot rewrites each built-in's stored row from them, audited as `builtin_refreshed`.

### Before the upgrade

1. List the installed plugins that are not built-ins, with `mcp_od_registry_list_plugins`, and
   note each one's name, version and where you installed it from.
2. For each of them, get the release its publisher re-signed under the new format: its
   `mcp-plugin.json` has a `dist.hash` that starts with `mcpod-dist-v2:`. A release that was not
   re-signed cannot be installed after the upgrade, so decide now whether to go without it.
3. Take a backup ([Taking a consistent copy](OPERATIONS.md#taking-a-consistent-copy)). It has to
   hold the plugin database and `<PLUGINS_ROOT>/.installed/`, and it is the way back.

### The upgrade

1. Remove each plugin from step 1 with `mcp_od_store_remove`. A row blocks an install under the
   same `name@version`, and a re-signed release usually keeps both, so it cannot be installed over
   the old row. Removing a plugin after the upgrade works too, but until then it is refused at
   every start.
2. Upgrade the server ([Operations](OPERATIONS.md#upgrading)). If any plugin that is not a built-in
   is still installed under the old format, the boot logs one `WARN`,
   `<n> installed plugin(s) carry a retired v1 dist hash ...`, listing each one. Each of them is
   then refused at activation, logged at `ERROR` with `DIST_HASH_V1`, and listed as `error`; its row
   is otherwise unchanged. Remove each one it lists.
3. Install each re-signed release with `mcp_od_store_install` or `mcp_od_registry_install`, from
   the same kind of source as before.
4. Check each one. `mcp_od_registry_list_plugins` shows it active, and `mcp_od_store_verify`
   reports `hash.match: true`, the signature verified and no `issues`.

An install refused with `ENTRY_OUTSIDE_DIST`, `PATH_DOT_SEGMENT` or another layout code is a
bundle that does not follow [Bundle Layout](PLUGIN_AUTHORING.md#bundle-layout). Only its publisher
can fix it.

### Going back

An earlier release cannot install a bundle in the new format, and this release cannot install one
in the old format. To go back, restore the backup from step 3 of
[Before the upgrade](#before-the-upgrade) together with the earlier release's tree or image, as
[Operations](OPERATIONS.md#upgrading) describes, so the database, the installed plugins and the
server all date from before the upgrade.

### For plugin publishers

Rebuild each release with the current packager (`npm run build:plugins:blessed`), which writes the
new `dist.hash`, then sign that value ([Signing A Bundle](PLUGIN_AUTHORING.md#signing-a-bundle)).
Move everything the plugin needs under `dist/`, and rename anything there that breaks the
[naming rules](PLUGIN_AUTHORING.md#bundle-layout). The packager removes dot-entries and empty
directories from its staging copy and prints a `[PRUNE]` line for each, so read its output. A tree
that hashed under the old format can be refused under the new one, and the error names the entry.

## Stored credentials and the Proxmox tools

The credential store keeps its format, and every record in it can still be read, updated and
removed, whatever its id. What changes is what the tools accept and what they return.

| If you                                                                                            | Then                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| read secrets back with `mcp_od_credentials_get` and `reveal=true`                                 | set [`MCP_CREDS_ALLOW_REVEAL`](ENVIRONMENT_VARIABLES.md#credential--persistence-paths) and call `mcp_od_credentials_reveal`. Without the flag that tool does not exist              |
| store more than one Proxmox credential                                                            | pass `creds_id` to every Proxmox tool. Without it the call is refused, and the error lists the ids                                                                                  |
| store a Proxmox credential that names neither port 8006 nor the word `proxmox` in its id or notes | name port 8006 in its `url`, or name the port it uses there and put `proxmox` in its notes. Where that changes the port the secret is sent to, pass the secret in the same call     |
| move a credential to another host, or turn its `verify_ssl` off                                   | pass every secret the record holds in the same `mcp_od_credentials_update` call, or an empty string for one to remove                                                               |
| wrote `realm:<name>` or `verify_ssl:false` in a credential's notes                                | nothing: the record gets the real fields. Look at the Realm and Verify TLS columns of `mcp_od_credentials_list`, because a credential with verification off now shows it            |
| read `mcp_creds_audit.log`                                                                        | expect new fields, an `outcome` on an operation that did not happen, a `use` action, and the rotated files `mcp_creds_audit.log.1` to `.5` ([Audit logs](OPERATIONS.md#audit-logs)) |
| set `STRICT_CAPABILITIES` or `PLUGIN_STRICT_CAPABILITIES`                                         | leave `MCP_CREDS_ALLOW_REVEAL` off. The manifest does not declare the reveal tool, so with both on the `credentials` plugin does not start                                          |

An older server reads a store this version has written. It takes `verify_ssl:false` from the notes
only where the field is unset, as before.

## The credential store

The `credentials` and `proxmox` plugins read one store. An update does not change its format: the
updated plugins write the format they find, so the two can be updated in any order, and one can stay on
an older version.

[Migrating the store](OPERATIONS.md#protecting-the-credential-store-against-changes-on-disk) to the format
that shows changes made on disk is a separate step. It is safe once both plugins are up to date on every
server that uses the store: the built-in ones by updating the server, and any you installed from an
archive by updating that copy. On a migrated store an older plugin fails and changes nothing. Before you
go back to an older server or plugin, put the backup of the store back, as the same page describes.

Two values that used to be accepted are not:

| If                                                                                        | Then                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the `credentials` and `proxmox` plugins do not start, with an error about `MCP_CREDS_KEY` | write the key alone, as 44 characters of base64. The characters that were ignored before, such as quotes or a comment, have to go; the key stays the same. No setting accepts the old value |
| a credential fails with `the format of an early version`                                  | run the migration, which reads that format and converts it, or enter the secret again with `mcp_od_credentials_update`. No setting reads the format in the server                           |

## The network tools

The nmap, snmp and net-utils tools check their input before they run anything, and limit what one call
can do ([The limits on external programs](SECURITY_MODEL.md#the-limits-on-external-programs)).

| If you                                                                  | Then                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| scan more than 4,096 addresses in one nmap call                         | split the scan, or raise [`MCP_OD_MAX_SCAN_ADDRESSES`](ENVIRONMENT_VARIABLES.md#built-in-plugin-settings)                                                                                                                                                                                                          |
| use `timing_template` 5                                                 | use 4, or turn on [`MCP_OD_NMAP_ALLOW_T5`](ENVIRONMENT_VARIABLES.md#built-in-plugin-settings)                                                                                                                                                                                                                      |
| pass nmap ports by protocol or service name, such as `T:80` or `http`   | pass numbers and ranges from 1 to 65535                                                                                                                                                                                                                                                                            |
| read names such as `IF-MIB::ifDescr.1` or `up(1)` in SNMP results       | read the numeric OID and value, such as `.1.3.6.1.2.1.2.2.1.2.1` and `1`. They no longer depend on the MIBs installed, except in `mcp_od_snmp_table`. A request may still use a name whose MIB is installed                                                                                                        |
| read text in the results of the SNMP session tools                      | expect it without quotes and escapes. Text with characters outside ASCII comes as hexadecimal bytes (`Hex-STRING`) from the session tools, and as text in the device, interface, service and topology tools                                                                                                        |
| give nmap targets as `192.168.1.*` or `192.168.1.1,2`                   | write a range, such as `192.168.1.0/24` or `192.168.1.1-2`. A comma now separates targets                                                                                                                                                                                                                          |
| write an SNMP OID with a leading zero, such as `1.3.06`                 | leave the zero out                                                                                                                                                                                                                                                                                                 |
| read a MAC address in SNMP results                                      | expect hexadecimal bytes (`Hex-STRING`)                                                                                                                                                                                                                                                                            |
| discover more than a /24 over SNMP                                      | make one call for each /24, or raise [`MCP_OD_MAX_SNMP_DISCOVERY_ADDRESSES`](ENVIRONMENT_VARIABLES.md#built-in-plugin-settings), to 4,096 addresses at most. A larger range used to be cut to its first 254 hosts, and is now refused                                                                              |
| need nmap or SNMP results longer than 4 MiB                             | raise [`MCP_OD_MAX_RESULT_BYTES`](ENVIRONMENT_VARIABLES.md#built-in-plugin-settings), or ask for less. A result that was cut says so                                                                                                                                                                               |
| use SNMPv3                                                              | give a user, a key together with its protocol, and authentication wherever there is privacy. The security level follows from them, or set `securityLevel`. `mcp_od_snmp_discover`, `mcp_od_snmp_device_inventory` and the other tools that take a host or range instead of a session accept versions 1 and 2c only |
| keep an SNMP session unused for more than 10 minutes                    | create a new one                                                                                                                                                                                                                                                                                                   |
| fetch more than 2 MiB with `mcp_od_net_wget`                            | use another program. The body is cut off, and `truncated` is `true`                                                                                                                                                                                                                                                |
| set variables for nmap, Net-SNMP or `whois` in the server's environment | use the program's configuration file. The programs get [a short list of variables](ENVIRONMENT_VARIABLES.md#built-in-plugin-settings)                                                                                                                                                                              |

## The OpenAPI bridge and the Zabbix tools

openapi-bridge checks each spec's settings and document before it makes tools from it, and the Zabbix
tools refuse input they used to ignore. A spec that no longer loads does not stop the server:
`openapi_bridge_status` says why.

| If you                                                                                             | Then                                                                                                                                            |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| set `upstreamAuth` on a spec                                                                       | set `baseUrl` too. The credential goes only to an address you configure ([openapi-bridge specs](ENVIRONMENT_VARIABLES.md#openapi-bridge-specs)) |
| use `upstreamAuth` with an `http` address that is not on this host's loopback                      | use `https`, or set `allowHttp`                                                                                                                 |
| load a document that names no server from a `file`                                                 | set `baseUrl`                                                                                                                                   |
| pass ids that contain a slash as path parameters                                                   | set `allowSlashInPathParams`                                                                                                                    |
| rely on the bridge following a redirect                                                            | call the address it names. The answer to a redirect is now the redirect itself                                                                  |
| configure an API that needs no value in a credential's variable                                    | remove `upstreamAuth`. A variable that is not set is now an error                                                                               |
| use tool names that the bridge generated, with names over the length cap or the same `apiId` twice | check them in `openapi_bridge_status`. Names that collide get `_1`, `_2` and so on, over all specs                                              |
| pass `timeFrom` or `timeTill` to `mcp_od_zabbix_get_metrics`                                       | leave them out. They never had an effect, and are now refused                                                                                   |
| pass times to `mcp_od_zabbix_get_events` in another form than its description gives                | use an ISO 8601 date, Unix seconds, `now`, or an age such as `6h`. Any other text is now an error                                               |
| filter Zabbix events or triggers by a host that may not exist                                      | expect an error. The filter used to be left out                                                                                                 |
| treat a Zabbix host's `unavailable` as a fault                                                     | expect `unknown` for a host that Zabbix has not checked. It used to say `unavailable`                                                           |
| pass `hostFilter` with `eventType` `discovery` or `autoregistration`                               | leave it out. These events belong to no host, and the call is now an error                                                                      |
| read `value` of a Zabbix event that is not about a trigger                                         | expect `UP`, `DOWN`, `DISCOVERED` or `LOST` for `discovery`, `NORMAL` or `UNKNOWN` for `internal`, and `null` for `autoregistration`            |
| run Zabbix queries that take longer than 45 seconds                                                | lower `limit` or narrow the filter. A call now ends then                                                                                        |
| pass a Zabbix `limit` over 10,000, or not a whole number                                           | use 1 to 10,000                                                                                                                                 |
| read `structuredContent` of a Zabbix list                                                          | expect a `query` next to `items`, with the hosts, window and limit used, and `limitReached`                                                     |

## Discovery claims

These apply with `CLAIMS_ENABLED` on, except the last two.
[Discovery claim export](ENVIRONMENT_VARIABLES.md#discovery-claim-export) has every setting and limit.

| If you                                                                               | Then                                                                                                                                                        |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| export to a collector on another host over `http`                                    | use `https`, or set `CLAIMS_ALLOW_INSECURE_HTTP=true`. The server does not start otherwise                                                                  |
| have a `CLAIMS_EXPORT_TIMEOUT_MS` that is not a whole number from 100 to 300000      | correct it. The server does not start otherwise. A value that is not a number used to mean the default                                                      |
| have a collector endpoint that redirects                                             | set the endpoint to the address it redirects to                                                                                                             |
| keep a token for the collector in a proxy because the endpoint cannot carry one      | you can set `CLAIMS_OTLP_HEADERS` instead                                                                                                                   |
| match exported claims by `claim.id` with ones from before the upgrade                | expect a different id for the same content. The server computes it now                                                                                      |
| stage claims from a Zabbix server named with `baseUrl` that is not `ZABBIX_BASE_URL` | set `CLAIMS_ALLOW_CALLER_SOURCES=true`. The claims then carry that server's origin. This needs the `zabbix` plugin of this release                          |
| run a plugin that makes claims                                                       | see that it stamps them with the time of the call, and stays inside the size limits. Its claims are refused otherwise, and `mcp_od_claims_pending` says why |

## The CMDB memory

memory-cmdb now limits what it stores. What the database holds already is kept and stays readable,
whatever its size.

| If you                                                                                | Then                                                                                                                                         |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| store items over 256 KiB of JSON, more than 10,000 items, or more than 256 MiB in all | raise [`MEMORY_MAX_VALUE_BYTES`, `MEMORY_MAX_ITEMS` or `MEMORY_MAX_TOTAL_BYTES`](ENVIRONMENT_VARIABLES.md#credential--persistence-paths)     |
| read more than 100 items with one `mcp_od_memory_query`                               | pass `limit`, up to 1,000, and repeat the call with `offset` set to `nextOffset` until the answer has none. `count` is still every match     |
| pass `oldDataPath` to `mcp_od_memory_migrate_from_filesystem`                         | copy the file to `memory_data.json` in `DATA_DIR`, and pass nothing. One item that breaks a limit or is not an object stops the whole import |
| read `savedCount` in the answer of set, merge or save                                 | expect the number of items this call wrote. In the answer of save, `count` is still every item                                               |
| read `memory_audit` in the database                                                   | copy it before the upgrade if you want to keep it. The first use of memory-cmdb removes all but the newest 10,000 rows                       |
| read the database from another account                                                | give that account's group read access to the database file. Access for all other accounts is removed                                         |
| run two servers under different accounts on one database file                         | run them under the same account. Write access for the file's group is removed                                                                |
| merge into an item that is over 256 KiB already                                       | raise `MEMORY_MAX_VALUE_BYTES`. Until then such an item can only stay as large as it is, or shrink                                           |

## What a plugin install reads and accepts

Installing and updating plugins has tighter defaults. Plugins that are installed already keep working,
and nothing has to be reinstalled.

| If you                                                          | Then                                                                                                                                                                                                                      |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| install from a marketplace or web server on your own network    | name its host in [`PLUGIN_DOWNLOAD_PRIVATE_HOSTS`](ENVIRONMENT_VARIABLES.md#where-an-install-may-read-from), and every private host it redirects to. A download from a loopback, link-local or private address is refused |
| install over plain `http`                                       | move the download to `https`, or set `PLUGIN_ALLOW_INSECURE_DOWNLOAD=true`                                                                                                                                                |
| reach the internet only through a proxy                         | set `PLUGIN_DOWNLOAD_USE_PROXY=true`. Without it, a plugin download ignores `HTTPS_PROXY` and connects directly                                                                                                           |
| set `PLUGIN_MAX_DOWNLOAD_BYTES`                                 | write a plain number of bytes, from 1 to `536870912`. The server does not start with a suffix, `0`, a negative or a larger number                                                                                         |
| install archives over 50 MiB from a local path                  | raise `PLUGIN_MAX_ARCHIVE_FILE_BYTES`, or `PLUGIN_MAX_DOWNLOAD_BYTES` for both                                                                                                                                            |
| download plugins that take longer than five minutes             | raise `PLUGIN_DOWNLOAD_TIMEOUT_MS`                                                                                                                                                                                        |
| download more than three plugins at once                        | start the next one when one has finished. It is refused with `DOWNLOAD_BUSY` until then. No setting changes the number                                                                                                    |
| edit a plugin in the directory it was installed from            | update it instead. A directory is copied when it is installed, and later changes to it have no effect                                                                                                                     |
| publish plugins                                                 | keep every manifest field within the [schema's](reference/PLUGIN_MANIFEST.md) types, lengths and counts. An install is refused with `MANIFEST_INVALID` and the field's name. No setting turns this off                    |
| pass `checksum` to `mcp_od_store_install`                       | use `sha256` or `sha512`. No other algorithm is accepted                                                                                                                                                                  |
| point `MARKETPLACE_URL` at an address that redirects            | set it to the address the marketplace answers at. The catalogue client does not follow a redirect                                                                                                                         |
| run your own packaged copy of `registry-tools` or `marketplace` | use the copy that ships with the server. A copy installed over it is not given access to the plugin manager, and its tools now say so                                                                                     |

**Plugins installed from a directory by an earlier release** run from that directory, and still do
after the upgrade. `dist/` is hashed again at every activation, so a changed file stops the plugin at
the next start, as before. Removing such a plugin leaves your directory in place. To move one onto a
copy of its own, so that nothing outside the server's store can change it, remove the plugin with
`mcp_od_store_remove` and install it again from the same directory.

## What an installed plugin may do

| If you                                                | Then                                                                                                                                                                                                                                                        |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| run a plugin that was installed without a signature   | keep `PLUGIN_ALLOW_UNSIGNED_NETWORK=true`, with `REQUIRE_SIGNATURES` and `PLUGIN_REQUIRE_SIGNED` off, or install a signed release. Otherwise it no longer activates: the first start lists it as `error` with `PLUGIN_UNSIGNED`. Built-ins are not affected |
| need more than 10,000 entries of the plugin audit log | set [`PLUGIN_AUDIT_MAX_ROWS`](ENVIRONMENT_VARIABLES.md#plugin-policy-and-packaging) before the first start, up to 1,000,000. The first entry the new version writes replaces the older ones with a count                                                    |
| pass a source to `mcp_od_registry_update`             | make sure it is a release of the plugin you name. A bundle of another plugin is refused                                                                                                                                                                     |
| revoked a key and set the same key in the environment | set a new key. A revoked key is not trusted again under another id, and each start logs an error that says so                                                                                                                                               |
| read the plugin database yourself                     | do not expect the archive in `plugins.bundle_blob`. It is empty for a plugin installed from now on                                                                                                                                                          |
| want a revoked key to stop the plugins it signed      | set `PLUGIN_REVERIFY_AT_ACTIVATION=true`. Off, each start warns and names them                                                                                                                                                                              |

Before you upgrade, `mcp_od_store_security_report` shows which plugins are unsigned: those with
`signatureVerified: false` that are not built-ins.

## The key the server ships with

The server now trusts one kind of key without being told to: the one that signs VibeForge's own plugins
([The keys the server ships with](SECURITY_MODEL.md#the-keys-the-server-ships-with)). The upgrade
installs nothing by itself, and every key you added keeps working as it did.

| If you                                                    | Then                                                                                                                 |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| want the server to trust only keys you added              | set `PLUGIN_TRUST_SHIPPED_KEYS=false` before the first start of the new version                                      |
| compare the output of `mcp_od_registry_list_signing_keys` | expect one more key, added by `shipped with the server`, and a new field on each key, `signature_covers`             |
| go back to an older version                               | expect it to trust only the keys in its database. If you revoked the shipped key, its row is there and stays revoked |

## The `mcp-access` role

A Keycloak realm set up by this project now issues the `mcp:` scopes, and the audience that comes with
them, only to users and service accounts that hold the realm role `mcp-access`
([Who gets access](KEYCLOAK_PRODUCTION.md#who-gets-access)). A new release of the server does not
change a realm that exists, so every host installed with `--with-oauth`, and every Compose stack whose
realm was provisioned by hand, has to run this once. Do it as soon as you can, before the rest of the
upgrade if need be: the script needs only Node.js and works with any earlier server.

1. From a checkout of this release, on an installer host as root, provision the realm:

   ```bash
   export KEYCLOAK_ADMIN_PASSWORD="$(sed -n 's/^KEYCLOAK_ADMIN_PASSWORD=//p' /etc/mcp-open-discovery/keycloak-admin.env)"
   node scripts/keycloak-realm.js provision
   ```

   Under Compose alone, read the password from `docker/.env`. Without further options this changes
   neither the audience mapper nor which hosts may register clients. A realm that still has the old
   name needs `--realm mcp-open-discovery-3 --client-id mcp-open-discovery-3` on this command and the
   next. Re-running the installer with the
   flags you installed with does the same, and step 3.

2. Read what it reports. `mcpuser` and the `mcp-open-discovery` client get the role; **everyone else is
   without access from now on**. Give it to the people and services on the list that need it, with
   `--grant-user NAME` and `--grant-client ID`. A client made by hand, such as one for ServiceNow, is
   among them. Delete clients nobody recognises.

3. Check the result. It has to exit `0`:

   ```bash
   OAUTH_CLIENT_SECRET="$(sed -n 's/^MCP_OAUTH_CLIENT_SECRET=//p' /etc/mcp-open-discovery/keycloak-admin.env)" \
     node scripts/keycloak-realm.js verify --mcp-url http://127.0.0.1:6270/mcp
   ```

4. **Tokens issued before step 1 keep working until they expire**, and restarting the server does not
   end them. That is the realm's access token lifespan, five minutes unless you raised it. To end them
   at once, stop the server for that long, or set the realm's not-before time to now, which
   ends every session and token in the realm, and then restart the server.

Users who were given the role sign in again, or let their client refresh its token, to get a token
that carries the scopes.

### Naming the person in the audit trail

A realm provisioned before this release issues access tokens without the user's ID, so the audit
trail names only the client a person used, as `oauth-client:<clientId>`. Step 1 above adds a mapper
for it, `mcp-subject`, on the `mcp:read` scope. If you have already set up the role with an earlier
copy of the script, run step 1 once more. It changes nobody's access.

Entries read `oauth:<user ID>` from each connection's next token on, with no new sign-in. Entries
written before keep the client's ID. Anything you match on `oauth-client:` for a person has to match
`oauth:` as well.

## Permission levels

Every tool call now needs a permission level: look, use or manage
([Who can call tools](SECURITY_MODEL.md#who-can-call-tools)). Until now every accepted caller could call
every tool. `MCP_TOOL_LEVELS=off` restores that, for all transports at once.

| If callers connect                                                                        | What stops working after the upgrade                                                                                    | What to do                                                                                                                                  |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| with OAuth and this project's realm                                                       | Managing plugins, signing keys and stored credentials, and clearing the CMDB, for everybody. Looking and scanning go on | Provision the realm once, as below                                                                                                          |
| with OAuth and another authorization server                                               | The same                                                                                                                | Have it issue `mcp:admin` to the accounts that manage ([the scopes](OAUTH_DEPLOYMENT.md#scopes-to-issue-from-another-authorization-server)) |
| with OAuth and tokens that carry `mcp:read` but not `mcp:tools`                           | Scans and every other `use` tool as well                                                                                | Issue `mcp:tools` to the accounts that use the tools                                                                                        |
| over AMQP                                                                                 | Managing                                                                                                                | `AMQP_MAX_LEVEL=manage` restores it, for everyone who can publish to the broker                                                             |
| over HTTP without OAuth, to a server bound to loopback, from the same host                | Nothing                                                                                                                 | Nothing                                                                                                                                     |
| over HTTP without OAuth in any other way, such as Docker Compose, a wider bind or a proxy | Managing                                                                                                                | `HTTP_UNAUTHENTICATED_LEVEL=manage` restores it, for everyone who can reach the port. Under Compose, set it in `docker/.env`                |
| over stdio                                                                                | Nothing                                                                                                                 | Nothing                                                                                                                                     |

### Provision the realm once

Upgrade the server and run this in either order. A server that is upgraded first serves look and use to
everyone who has access now, and its refusals name this command. A realm that is provisioned first works
with the earlier server.

1. From a checkout of this release, on an installer host as root:

   ```bash
   export KEYCLOAK_ADMIN_PASSWORD="$(sed -n 's/^KEYCLOAK_ADMIN_PASSWORD=//p' /etc/mcp-open-discovery/keycloak-admin.env)"
   node scripts/keycloak-realm.js provision
   ```

   Under Compose alone, read the password from `docker/.env`. This creates the roles `mcp-viewer` and
   `mcp-admin` beside `mcp-access`, which keeps look and use, and the scope `mcp:admin`. It gives
   **`mcp-admin` to `mcpuser` alone**. If your own account has another name, add `--grant-admin NAME`, and
   `mcpuser` does not get it. Add `--grant-admin-client ID` for a service that manages. Re-running the
   installer does the same, for `mcpuser`.

2. Have the server advertise the scope: set
   `OAUTH_SUPPORTED_SCOPES=mcp:read mcp:tools mcp:resources mcp:admin` in
   `/etc/mcp-open-discovery/server.env`, where the installer leaves a value it finds, or the same in quotes
   in `docker/.env`, and restart the server. Do this after step 1, never before it. Without it, apps that
   connect from now on do not register for the scope
   ([Advertising `mcp:admin`](KEYCLOAK_PRODUCTION.md#advertising-mcpadmin)).

3. See who has which level:

   ```bash
   node scripts/keycloak-realm.js verify
   ```

**Connections that exist need no new sign-in.** An app that a person with `mcp-admin` has connected can
manage from its next token refresh on, within five minutes unless you raised the access token lifespan.

**Every app a person signs in to has that person's level.** The consent page does not list `mcp:admin`; the
text for `mcp:tools` says that it covers management when the account may manage. To give an app less, make an
account for it with `mcp-access` or `mcp-viewer` only.

## Keycloak 26.8

`docker/compose.yml` runs Keycloak 26.8.4 (was 26.3.2). Compose recreates the container on the next `up`,
and the installer on its next run. Keycloak then migrates its database, which the older release cannot use
afterwards, so [back it up](KEYCLOAK_PRODUCTION.md#backup-and-restore) first.

**Provision the realm once, before the new Keycloak starts.** Keycloak 26.6.2 and later let the server ask
about a token only when the token names the server's own client. A realm set up earlier does not have that
yet, and with the new Keycloak every request is then refused with `401 Token is invalid or expired`. The
command is the one under [Permission levels](#provision-the-realm-once), and one run covers both. The
installer runs it for you, right after it has started Keycloak.

| If you                                                 | Then                                                                                                                                                    |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| run a Keycloak of your own, at any release             | run `provision` before you upgrade it to 26.6.2 or later ([Upgrading Keycloak](KEYCLOAK_PRODUCTION.md#upgrading-keycloak))                              |
| set the realm up by hand                               | add an Audience mapper to the scope `mcp:read`, with **Included Client Audience** set to the client in `OAUTH_CLIENT_ID` and **Add to access token** on |
| read `aud` in the realm's tokens in a program of yours | expect a list of two, the client and the public URL, where there was one text                                                                           |
| keep Keycloak 26.3.2 for now                           | name that image in an [override file](INSTALL.md#overrides). The server works with both                                                                 |

## The lab services

The Compose profiles for a lab run RabbitMQ 4.3 (was 3.13), Zabbix 8.0 (was 6.4) and Alpine 3.25.

| If you                                                       | Then                                                                                                                                 |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| added users or queues to the `amqp` profile's broker         | export the definitions first and import them after. A recreated broker container starts empty, whatever its release                  |
| keep a RabbitMQ of your own                                  | follow its upgrade guide: 4.3 takes over the data of 4.2 only. The server works with 3.13 and 4.x                                    |
| want to keep the `zabbix` profile's data                     | back up the volume `zabbix_postgres_data` first. Zabbix migrates its database when it first starts, and 6.4 cannot use it afterwards |
| lower memory limits of `postgres-zabbix` in an override file | give it 1.5 GB, at least for the first start. Zabbix 8.0 loads its schema in one step that 512 MB is too little for                  |

## The `--disable-sigusr1` flag

The server is started with `--disable-sigusr1`, so that a plugin in the sandbox child cannot open its
debugger ([Signals](PLUGIN_SANDBOXING.md#signals)). The image and the `npm run start*` scripts carry
the flag, and a rerun of `scripts/install_ubuntu.sh` writes it into the systemd unit.

A start command of your own needs the flag in front of the path, for example in the entry of a client
that starts the server:

```json
"args": ["--disable-sigusr1", "/path/to/mcp-open-discovery/dist-ts/src/main.js"]
```

On Linux and macOS a server without the flag still serves every plugin, and logs a warning that names
it. **On Windows it starts without the plugins it would run in the sandbox**, `prompts` and
`openapi-bridge` by default, until the flag is there.

## The Ubuntu installer and push to deploy

On an Ubuntu host, `/opt/mcp-open-discovery` belongs to root and the `mcpod` account only reads it.
[Run the installer again](OPERATIONS.md#ubuntu-with-systemd) from a checkout of your own to move an
existing host over: a release that arrives by `git push` alone does not. The run keeps `server.env`,
the state and the broker, and ends by checking that `mcpod` can write nothing that root runs.

On a host with [push to deploy](OPERATIONS.md#push-to-deploy), run
`sudo ./scripts/deploy/setup-push-deploy.sh` from the same checkout as well. Until then the installed
`od-deploy` keeps working, and gives the tree of each release it deploys back to `mcpod`.

| If you                                                                     | Then                                                                                                                                                                                          |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| change files in `/opt/mcp-open-discovery` as `mcpod`                       | make the change in the checkout and run the installer                                                                                                                                         |
| install a file git does not track in your checkout                         | `git add` it; it need not be committed. The server's settings belong in `server.env`, and its data in `DATA_DIR`                                                                              |
| run the installer from `/opt/mcp-open-discovery`, or from a copy of it     | clone the repository somewhere else, as your own account or root, and run it there                                                                                                            |
| rely on npm settings in root's environment or `~/.npmrc` during an install | put them in npm's global configuration file, the path `npm config get globalconfig` prints. `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and `NODE_EXTRA_CA_CERTS` still come from the environment |
| set `OD_*` variables for `od-deploy`                                       | put the same lines in [`/etc/mcp-open-discovery/od-deploy.conf`](OPERATIONS.md#push-to-deploy)                                                                                                |
| deploy a tree that tracks symbolic links                                   | replace them with files; `od-deploy` refuses the tag, and no setting allows it                                                                                                                |
| use the host's Net-SNMP tools with the MIB names the installer set up      | nothing at first: what an earlier installer wrote stays, and the run says how to go back to Ubuntu's `/etc/snmp/snmp.conf`. A new host needs `mibs +ALL` and the MIB files of its own         |
| pull the compose images through a mirror                                   | the mirror has to serve the digests `docker/compose.yml` names. An [override file](INSTALL.md#overrides) can name other images                                                                |

## Host and compose hardening

Running the Ubuntu installer again gives a host the new unit and takes back the capabilities on
`/usr/bin/nmap`. It leaves the broker's listener and accounts, and a realm that exists, as they are,
and warns about a broker other machines can reach. A release that arrives by `git push` alone changes
none of these.

| If you                                                                                   | Then                                                                                                                                         |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| install a new host whose AMQP clients are on other machines                              | pass [`--amqp-bind`](INSTALL.md#amqp-clients-on-other-machines), with a certificate. `--amqp-bind 0.0.0.0` alone is the old behaviour        |
| have a host whose broker only that host uses                                             | run the installer with `--amqp-bind 127.0.0.1`, and `sudo rabbitmqctl delete_user guest`                                                     |
| run raw nmap scans on the host as another account                                        | use `sudo nmap`, or `sudo setcap cap_net_raw,cap_net_admin+eip /usr/bin/nmap`. The next installer run warns about that grant and leaves it   |
| have a plugin that starts a setuid program or needs more than 512 tasks                  | set `NoNewPrivileges=no` or `TasksMax=` in a drop-in, `sudo systemctl edit mcp-open-discovery`                                               |
| read files the server writes from another account                                        | set `UMask=0022` in the same drop-in                                                                                                         |
| need more memory or processes for the server under compose                               | set `MCP_MEM_LIMIT` or `MCP_PIDS_LIMIT` in `docker/.env`. An [override file](INSTALL.md#overrides) changes the other services                |
| start the `oauth` profile without `MCP_OAUTH_CLIENT_SECRET` or `MCP_REALM_USER_PASSWORD` | set both in `docker/.env`. No setting allows an empty one                                                                                    |
| create a new realm and sign people in through the `mcp-open-discovery` client            | turn on Standard flow, or Direct access grants, for that client, and add its redirect URI. Clients that register themselves are not affected |
| have a realm already                                                                     | nothing changes by itself. [Before real use](KEYCLOAK_PRODUCTION.md#before-real-use) gives the commands                                      |
| contribute from a new clone                                                              | run `npm run hooks:install` once. A clone whose hooks are armed keeps them                                                                   |
