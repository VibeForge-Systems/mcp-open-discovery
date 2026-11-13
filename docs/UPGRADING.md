# Upgrading

This page lists what a deployment has to change when a release renames something it depends on, or
changes a default it relies on.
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
| `$id` of `mcp-plugin.schema.v2.json`      | `https://mcp-open-discovery.io/schemas/mcp-plugin.schema.v2.json` | `https://www.mcp-open-discovery.com/schemas/mcp-plugin.schema.v2.json`  |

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
([Host and Origin checks](ENVIRONMENT_VARIABLES.md#host-and-origin-checks)). In a container nothing
changes, and neither does a deployment that sets `TRANSPORT_MODE` and an `HTTP_HOST` other than
loopback: the image, `docker/compose.yml`, and the installer with its default `--bind 0.0.0.0`.

| Deployment                                                                                                                                                            | What to change                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Started outside a container without `TRANSPORT_MODE`, and relying on the HTTP port it opened                                                                          | Set `TRANSPORT_MODE=stdio,http`, or `http`                                                                                                                         |
| Started outside a container without `HTTP_HOST`, and reached from another machine                                                                                     | Set `HTTP_HOST=0.0.0.0`, with OAuth on or a firewall                                                                                                               |
| Bound to loopback behind a proxy on the same host that forwards the public hostname in `Host`, such as an installer host with `--bind 127.0.0.1` behind `cloudflared` | Set `HTTP_ALLOWED_HOSTS` to that hostname plus `localhost,127.0.0.1`. Re-running the installer with `--public-url` writes it when `server.env` does not set it yet |
| Bound to loopback and used from a browser page served from another origin                                                                                             | Set `HTTP_ALLOWED_ORIGINS` to that origin                                                                                                                          |

The refusal is logged as `Refused an HTTP request whose Host header is not allowed`, or the same for
`Origin`, with the header it refused, and the client sees `403` `Invalid Host: <hostname>` or
`Invalid Origin: <origin>`.
