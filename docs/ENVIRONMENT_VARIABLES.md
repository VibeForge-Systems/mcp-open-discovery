# Environment Variables

This page defines every environment variable the server and its built-in plugins read. Each
variable is defined once, in the table for its area, with its default, what it does and the code
that reads it. Other pages say which variable to set and link its entry here.

Most settings are read by `createAppConfig` in `src/server.ts`. Every boolean is read through one
table in `src/runtime/boolean-env.ts`, under the rule in [Boolean values](#boolean-values). A
plugin's own variables are read in that plugin's source under `plugins/src/`, and
[the plugin reference](reference/PLUGINS.md) lists the variables each built-in plugin reads.

## How variables reach the server

The server reads its process environment and nothing else. Nothing in it loads an env file, so a
`.env` file at the repository root has no effect on any launcher. Each launcher fills the
environment its own way.

| Launcher                                                                        | Where a variable is set                                                                       | When a change applies                             |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| The systemd service that `scripts/install_ubuntu.sh` installs                   | `/etc/mcp-open-discovery/server.env`                                                          | `sudo systemctl restart mcp-open-discovery`       |
| `npm start`, the other `npm run start:*` scripts, or `node dist-ts/src/main.js` | The shell that runs the command                                                               | The next start                                    |
| An MCP client that launches the server over stdio                               | The `env` object of the client's server entry                                                 | The next time the client launches the server      |
| Docker Compose, `docker/compose.yml`                                            | `docker/.env` or the shell, for the names compose interpolates; an override file for the rest | When compose recreates the `mcp-server` container |

`.env.example` at the repository root is a starting point for `docker/.env` or for shell exports.
`scripts/server.env.template` is the template the systemd environment file is rendered from.

### The systemd service

The unit reads `/etc/mcp-open-discovery/server.env` through `EnvironmentFile=`. The installer
renders that file from `scripts/server.env.template`, and a re-run keeps every key the file already
sets, including keys the template does not list
([Running it again](INSTALL.md#running-it-again)). The format notes at the top of the template
apply: one `NAME=value` per line, no quotes around a value, no `export`, and no shell expansion.
Add a variable the template does not list as a line of its own.

The unit also sets `PLUGIN_STAGING_DIR` with an `Environment=` line. A value in `server.env` takes
precedence, because systemd lets an environment file override `Environment=`.

### A shell, for `npm start`

`npm start` and `node dist-ts/src/main.js` read the environment of the shell that runs them. Export
a variable first, or put it before one command, as in `HTTP_HOST=127.0.0.1 npm run start:http`. To
load a file in the format of `.env.example`, kept outside the checkout so git cannot pick it up,
export every line it sets:

```bash
set -a; . ~/mcp-open-discovery.env; set +a
```

`npm run start:stdio`, `start:http` and `start:amqp` set `TRANSPORT_MODE` themselves, to `stdio`,
`http` and `http,amqp`, whatever the shell exports. `start:http` and `start:amqp` also set
`HTTP_PORT` to `6270` when it is unset (`scripts` in `package.json`). [Windows](INSTALL.md#windows)
gives the forms other shells take.

### An MCP client that launches the server

The client starts the server with the environment its configuration gives it. Put each variable in
the `env` object of the server's entry; [stdio](CLIENTS.md#stdio) shows one.

### Docker Compose

Compose passes `mcp-server` the variables listed under its `environment:` in `docker/compose.yml`,
and no others. Most of them are `${NAME:-default}` slots, which compose fills from the shell that
runs it and from `docker/.env`, the file beside `docker/compose.yml`. The shell takes precedence,
and an unset or empty name takes the default after `:-`. A `.env` file in the working directory or
at the repository root is not read.

These are the slots for `mcp-server`, with the defaults compose gives them. Several differ from the
server's own defaults in the tables below.

| Variable                                                                                                                                          | Default in `docker/compose.yml`                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                                                                                                                        | `development`                                                                                                             |
| `TRANSPORT_MODE`                                                                                                                                  | `http`                                                                                                                    |
| `HTTP_PORT`                                                                                                                                       | `6270`                                                                                                                    |
| `HTTP_ALLOW_UNAUTHENTICATED`                                                                                                                      | `true`, because compose publishes the port on loopback                                                                    |
| `HTTP_ALLOWED_HOSTS`, `HTTP_ALLOWED_ORIGINS`, `TRUST_PROXY`, `HTTP_MAX_BODY_BYTES`, `HTTP_MAX_CONCURRENT_REQUESTS`, `HTTP_MAX_STATELESS_REQUESTS` | empty, which leaves the server's default                                                                                  |
| `LOG_LEVEL`                                                                                                                                       | `info`                                                                                                                    |
| `AMQP_ENABLED`                                                                                                                                    | `true`                                                                                                                    |
| `AMQP_URL`                                                                                                                                        | The `amqp` profile's broker, `rabbitmq:5672`, with its shipped login ([Profiles](INSTALL.md#profiles))                    |
| `AMQP_EXCHANGE`                                                                                                                                   | `mcp-open-discovery.notifications`                                                                                        |
| `AMQP_QUEUE_PREFIX`                                                                                                                               | `mcp-open-discovery.discovery`                                                                                            |
| `AMQP_PREFETCH_COUNT`                                                                                                                             | `1`                                                                                                                       |
| `AMQP_RECONNECT_DELAY`                                                                                                                            | `10000`                                                                                                                   |
| `AMQP_MAX_RETRY_ATTEMPTS`                                                                                                                         | `50`                                                                                                                      |
| `AMQP_MESSAGE_TTL`                                                                                                                                | `3600000`                                                                                                                 |
| `AMQP_QUEUE_TTL`                                                                                                                                  | `7200000`                                                                                                                 |
| `OAUTH_ENABLED`                                                                                                                                   | `false`                                                                                                                   |
| `OAUTH_REALM`                                                                                                                                     | `mcp-open-discovery`                                                                                                      |
| `OAUTH_INTROSPECTION_ENDPOINT`                                                                                                                    | `http://keycloak:8080/realms/mcp-open-discovery/protocol/openid-connect/token/introspect`, the `oauth` profile's Keycloak |
| `OAUTH_CLIENT_ID`                                                                                                                                 | `mcp-open-discovery`, the client in `docker/keycloak-realm.json`                                                          |
| `OAUTH_CLIENT_SECRET`                                                                                                                             | `change_me`; set it to the realm client's secret ([Profiles](INSTALL.md#profiles))                                        |
| `OAUTH_AUTHORIZATION_SERVER`, `OAUTH_AUDIENCE`                                                                                                    | empty; the server does not start with OAuth on until both are set                                                         |
| `OAUTH_RESOURCE_SERVER_URI`, `OAUTH_REQUIRE_HTTPS`, `OAUTH_VALIDATE_ISSUER`, `OAUTH_ALLOW_ANY_AUDIENCE`, `OAUTH_ALLOW_MISSING_ISSUER`             | empty, which leaves the server's default                                                                                  |
| `ZABBIX_BASE_URL`                                                                                                                                 | `http://zabbix-web:8080`, the `zabbix` profile's frontend                                                                 |
| `ZABBIX_USERNAME`, `ZABBIX_PASSWORD`                                                                                                              | The `zabbix` profile's shipped login ([Profiles](INSTALL.md#profiles))                                                    |

Four entries are literals, which `docker/.env` cannot change: `DOCKER_CONTAINER=true`,
`HTTP_HOST=0.0.0.0`, `DATA_DIR=/home/mcpuser/app/data` and `PLUGINS_ROOT=/home/mcpuser/plugins`. The
image (`docker/Dockerfile`) sets `DOCKER_CONTAINER`, `HTTP_PORT`, `HTTP_HOST`, `TRANSPORT_MODE`,
`PLUGINS_ROOT` and `SCHEMA_PATH` as well. Compose's entries replace the first five, and
`SCHEMA_PATH` keeps the image's value.

The host addresses compose publishes its ports on are its own settings, not the server's
([What the container runs](INSTALL.md#what-the-container-runs)).

Every other variable on this page, such as `MCP_CREDS_KEY` or `MARKETPLACE_URL`, reaches the container only from an override file's
`environment:` ([Overrides](INSTALL.md#overrides)). The lab services' own slots, their logins and
the network prefix, are listed under [Setting variables](INSTALL.md#setting-variables).
`scripts/install_ubuntu.sh --with-oauth` writes `docker/.env` for the Keycloak services, replacing
any file already there. A change to `docker/.env` applies when compose recreates the container,
which `docker compose -f docker/compose.yml up -d` does for a container whose configuration changed.

## Boolean values

Every boolean variable follows one rule:

| Value                                                    | Means                           |
| -------------------------------------------------------- | ------------------------------- |
| `1`, `true`, `yes`, `on`                                 | on                              |
| `0`, `false`, `no`, `off`                                | off                             |
| unset, or empty (`NAME=`)                                | the flag's own default          |
| anything else (`maybe`, `ture`, `enabled`, `{{NAME}}` …) | **the server refuses to start** |

Matching is case-insensitive and ignores leading and trailing whitespace, so `TRUE`, `Off` and
`Yes` are accepted, and so is a value with a stray space or trailing newline around it.

**An unrecognised value is refused, not defaulted.** `createAppConfig` checks every variable in the
table below before anything else happens, before a port is bound, the sandbox child is spawned or a
plugin is loaded (`assertBooleanEnvFlags` in `src/runtime/boolean-env.ts`). It exits with one
message naming each bad variable, its value, and whether it turns a protection on or relaxes one.
Plugin-owned flags are checked the same way: `MCP_ALLOW_RUNTIME_TRUST_ANCHOR=ture` stops the boot
rather than surfacing at the first trust-store call. For a flag that turns a protection on, a
default would silently leave the protection off, and for a flag that relaxes one, a typo must not
decide either way. The check also catches a hand-copied `scripts/server.env.template` whose
`{{PLACEHOLDER}}` was never filled in.

**Empty means the default, not off.** An env-file line `OAUTH_VALIDATE_ISSUER=` or a compose
`${VAR:-}` means "not set". Reading it as off would let an empty line disable a protection that
defaults on.

| Variable                            | The refusal says it   | Defined under                                                     |
| ----------------------------------- | --------------------- | ----------------------------------------------------------------- |
| `OAUTH_ENABLED`                     | turns a protection on | [HTTP and OAuth](#http-and-oauth)                                 |
| `OAUTH_VALIDATE_ISSUER`             | turns a protection on | [HTTP and OAuth](#http-and-oauth)                                 |
| `OAUTH_ALLOW_DEV_TOKENS`            | relaxes a protection  | [HTTP and OAuth](#http-and-oauth)                                 |
| `OAUTH_ALLOW_ANY_AUDIENCE`          | relaxes a protection  | [HTTP and OAuth](#http-and-oauth)                                 |
| `OAUTH_ALLOW_MISSING_ISSUER`        | relaxes a protection  | [HTTP and OAuth](#http-and-oauth)                                 |
| `OAUTH_REQUIRE_HTTPS`               | turns a protection on | [HTTP and OAuth](#http-and-oauth)                                 |
| `HTTP_ALLOW_UNAUTHENTICATED`        | relaxes a protection  | [Core runtime](#core-runtime)                                     |
| `AMQP_ALLOW_GUEST_LOGIN`            | relaxes a protection  | [AMQP transport](#amqp-transport)                                 |
| `REQUIRE_SIGNATURES`                | turns a protection on | [Plugin policy and packaging](#plugin-policy-and-packaging)       |
| `PLUGIN_REQUIRE_SIGNED`             | turns a protection on | [Plugin policy and packaging](#plugin-policy-and-packaging)       |
| `STRICT_CAPABILITIES`               | turns a protection on | [Plugin policy and packaging](#plugin-policy-and-packaging)       |
| `PLUGIN_STRICT_CAPABILITIES`        | turns a protection on | [Plugin policy and packaging](#plugin-policy-and-packaging)       |
| `STRICT_INTEGRITY`                  | turns a protection on | [Plugin policy and packaging](#plugin-policy-and-packaging)       |
| `PLUGIN_REVERIFY_AT_ACTIVATION`     | turns a protection on | [Plugin policy and packaging](#plugin-policy-and-packaging)       |
| `PLUGIN_ALLOW_UNSIGNED_NETWORK`     | relaxes a protection  | [Plugin policy and packaging](#plugin-policy-and-packaging)       |
| `PLUGIN_ALLOW_NETWORK_AUTOACTIVATE` | relaxes a protection  | [Plugin policy and packaging](#plugin-policy-and-packaging)       |
| `PLUGIN_ALLOW_INSECURE_DOWNLOAD`    | relaxes a protection  | [Where an install may read from](#where-an-install-may-read-from) |
| `PLUGIN_DOWNLOAD_USE_PROXY`         | relaxes a protection  | [Where an install may read from](#where-an-install-may-read-from) |
| `PLUGIN_ALLOW_RUNTIME_DEPS`         | relaxes a protection  | [Plugin policy and packaging](#plugin-policy-and-packaging)       |
| `PLUGIN_ALLOW_NATIVE`               | relaxes a protection  | [Plugin policy and packaging](#plugin-policy-and-packaging)       |
| `SANDBOX_AVAILABLE`                 | relaxes a protection  | [Plugin policy and packaging](#plugin-policy-and-packaging)       |
| `MCP_ALLOW_RUNTIME_TRUST_ANCHOR`    | relaxes a protection  | [Plugin policy and packaging](#plugin-policy-and-packaging)       |
| `MCP_CREDS_ALLOW_REVEAL`            | relaxes a protection  | [Credential & persistence paths](#credential--persistence-paths)  |
| `MCP_OD_NMAP_ALLOW_T5`              | relaxes a protection  | [Built-in plugin settings](#built-in-plugin-settings)             |
| `MCP_OD_FETCH_PUBLIC_ONLY`          | turns a protection on | [Built-in plugin settings](#built-in-plugin-settings)             |
| `CLAIMS_ENABLED`                    | relaxes a protection  | [Discovery claim export](#discovery-claim-export)                 |
| `CLAIMS_ALLOW_INSECURE_HTTP`        | relaxes a protection  | [Discovery claim export](#discovery-claim-export)                 |
| `CLAIMS_ALLOW_CALLER_SOURCES`       | relaxes a protection  | [Discovery claim export](#discovery-claim-export)                 |
| `MCP_TOOL_LEVELS`                   | turns a protection on | [Permission levels](#permission-levels)                           |
| `MEMORY_AUTO_SAVE`                  | operational           | [Credential & persistence paths](#credential--persistence-paths)  |
| `AMQP_ENABLED`                      | operational           | [AMQP transport](#amqp-transport)                                 |
| `AMQP_AUTO_RECOVERY`                | operational           | [AMQP transport](#amqp-transport)                                 |
| `AMQP_EXPONENTIAL_BACKOFF`          | operational           | [AMQP transport](#amqp-transport)                                 |

**Not booleans under this rule**, though some accept a word that looks like one:

- `TRUST_PROXY`: an Express trust value, and exactly `false` disables it.
- `MCPOD_SANDBOX_TIER`: `off` is one of its keywords.
- `TRANSPORT_MODE` and `NODE_ENV`.
- `STRICT_SBOM`: it has no effect and is not checked at boot.
- `MCP_OD_SNMP_IN_CONTAINER`: it takes the eight words above, but the boot does not check it. The
  snmp plugin ignores any other value with a warning.
- `DOCKER_CONTAINER`, which counts as set when it holds any non-empty value.

## Security-sensitive flags

These variables turn authentication, credential storage or plugin trust on or off, or bound what an
untrusted plugin archive may cost. Review each before a server is reachable from another machine.
This list is an index: each variable is defined in the section it links to.

| Variable                                                                                                                                             | What it decides                                                                                                        | Defined under                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `HTTP_HOST`, `HTTP_ALLOWED_HOSTS`, `HTTP_ALLOWED_ORIGINS`                                                                                            | Which interfaces the HTTP transport listens on, and which `Host` and `Origin` headers it serves                        | [Core runtime](#core-runtime)                                       |
| `HTTP_MAX_SESSIONS`, `HTTP_SESSION_IDLE_TIMEOUT_MS`, `HTTP_MAX_BODY_BYTES`, `HTTP_MAX_CONCURRENT_REQUESTS`, `HTTP_MAX_STATELESS_REQUESTS`            | How much memory clients can hold by opening HTTP sessions and sending requests                                         | [Core runtime](#core-runtime)                                       |
| `OAUTH_TOKEN_CACHE_TTL`, `OAUTH_INTROSPECTION_TIMEOUT_MS`                                                                                            | How long a revoked token can still be accepted, and how long a request waits for the authorization server              | [HTTP and OAuth](#http-and-oauth)                                   |
| `HTTP_ALLOW_UNAUTHENTICATED`, `AMQP_ALLOW_GUEST_LOGIN`                                                                                               | Whether a transport runs with no sign-in that keeps strangers out                                                      | [Core runtime](#core-runtime), [AMQP transport](#amqp-transport)    |
| `OAUTH_REQUIRE_HTTPS`, `TRUST_PROXY`                                                                                                                 | Whether OAuth requires HTTPS, and which proxy may vouch for it                                                         | [Core runtime](#core-runtime)                                       |
| `OAUTH_ENABLED`, `OAUTH_VALIDATE_ISSUER`, `OAUTH_ALLOW_MISSING_ISSUER`, `OAUTH_AUDIENCE`, `OAUTH_ALLOW_ANY_AUDIENCE`, `OAUTH_ALLOWED_CLIENT_IDS`     | Whether `/mcp` needs a token, and which tokens it accepts                                                              | [HTTP and OAuth](#http-and-oauth)                                   |
| `OAUTH_ALLOW_DEV_TOKENS`                                                                                                                             | Whether an unverified `mcp_` token is accepted                                                                         | [HTTP and OAuth](#http-and-oauth)                                   |
| `MCP_CREDS_KEY`                                                                                                                                      | The key that encrypts the credential store                                                                             | [Credential & persistence paths](#credential--persistence-paths)    |
| `MCP_CREDS_ALLOW_REVEAL`                                                                                                                             | Whether a tool returns stored secrets in plaintext                                                                     | [Credential & persistence paths](#credential--persistence-paths)    |
| `MEMORY_MAX_VALUE_BYTES`, `MEMORY_MAX_ITEMS`, `MEMORY_MAX_TOTAL_BYTES`                                                                               | How much a caller can store in the CMDB memory                                                                         | [Credential & persistence paths](#credential--persistence-paths)    |
| `MCP_OD_FETCH_PUBLIC_ONLY`                                                                                                                           | Whether `mcp_od_net_wget` can reach private and local addresses                                                        | [Built-in plugin settings](#built-in-plugin-settings)               |
| `MCP_OD_MAX_SCAN_ADDRESSES`, `MCP_OD_NMAP_ALLOW_T5`                                                                                                  | How large and how fast one nmap scan may be                                                                            | [Built-in plugin settings](#built-in-plugin-settings)               |
| `MCP_OD_MAX_SNMP_DISCOVERY_ADDRESSES`, `MCP_OD_MAX_RESULT_BYTES`                                                                                     | How much of a network one SNMP discovery may cover, and how large an nmap or SNMP result may be                        | [Built-in plugin settings](#built-in-plugin-settings)               |
| `REQUIRE_SIGNATURES`, `PLUGIN_REQUIRE_SIGNED`, `PLUGIN_ALLOW_UNSIGNED_NETWORK`, `PLUGIN_ALLOW_NETWORK_AUTOACTIVATE`, `PLUGIN_REVERIFY_AT_ACTIVATION` | Whether a URL install needs a signature, whether an unsigned plugin runs, and whether one signed by a revoked key does | [Plugin policy and packaging](#plugin-policy-and-packaging)         |
| `VIBEFORGE_PUBLIC_KEY_PEM`, `VIBEFORGE_PUBLIC_KEY_ID`, `PLUGIN_TRUST_SHIPPED_KEYS`                                                                   | Which publisher's signatures the server accepts                                                                        | [Plugin policy and packaging](#plugin-policy-and-packaging)         |
| `MCP_ALLOW_RUNTIME_TRUST_ANCHOR`                                                                                                                     | Whether an MCP caller may change the trust store                                                                       | [Plugin policy and packaging](#plugin-policy-and-packaging)         |
| `PLUGIN_ALLOW_RUNTIME_DEPS`, `PLUGIN_ALLOW_NATIVE`, `SANDBOX_AVAILABLE`                                                                              | Which dependencies the loader's advisory checks admit; not confinement                                                 | [Plugin policy and packaging](#plugin-policy-and-packaging)         |
| `MCPOD_SANDBOX_TIER`                                                                                                                                 | Which built-in plugins run behind the sandbox boundary                                                                 | [Sandbox tier](#sandbox-tier)                                       |
| `PLUGIN_ALLOW_INSECURE_DOWNLOAD`, `PLUGIN_DOWNLOAD_PRIVATE_HOSTS`, `PLUGIN_DOWNLOAD_USE_PROXY`, `PLUGIN_INSTALL_SOURCE_ROOTS`                        | Where a plugin install may read from                                                                                   | [Where an install may read from](#where-an-install-may-read-from)   |
| `PLUGIN_MAX_DOWNLOAD_BYTES`, `PLUGIN_MAX_ARCHIVE_FILE_BYTES`, the seven expansion limits, `PLUGIN_STAGING_DIR`                                       | What an untrusted archive may cost before its signature is checked                                                     | [Plugin archive expansion limits](#plugin-archive-expansion-limits) |
| `CLAIMS_ENABLED`, `CLAIMS_ALLOW_INSECURE_HTTP`, `CLAIMS_ALLOW_CALLER_SOURCES`                                                                        | Whether discovery findings leave the host, over what, and whether they may come from a server the caller named         | [Discovery claim export](#discovery-claim-export)                   |
| `MCP_TOOL_LEVELS`, `HTTP_UNAUTHENTICATED_LEVEL`, `AMQP_MAX_LEVEL`                                                                                    | What a caller may do once a transport accepts it                                                                       | [Permission levels](#permission-levels)                             |

## Core runtime

| Variable                       | Default                                | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Read at                                                                           |
| ------------------------------ | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `TRANSPORT_MODE`               | auto-detected                          | Comma-separated `stdio`, `http` and `amqp`, trimmed and case-insensitive. An unrecognised entry is dropped without a warning; if none is left, the server refuses to start with `No transports could be started`. Empty means auto-detect: `http,amqp` in a container (see [Container auto-detection](#container-auto-detection); `docker/compose.yml` passes `http` unless `TRANSPORT_MODE` is set, as [Docker Compose](#docker-compose) lists), and `stdio` everywhere else, with or without a terminal. Outside a container, HTTP runs only when this names it.                                                                                        | `src/server.ts` `detectDefaultTransportModes`                                     |
| `HTTP_PORT`                    | `6270`                                 | Port the HTTP transport listens on. A value that does not start with a number means `6270`. Under Docker, leave it at `6270`: the image's and compose's health checks probe `http://localhost:6270/health`, and compose publishes `6270:6270`, so another value leaves the container unhealthy and unreachable on the published port.                                                                                                                                                                                                                                                                                                                     | `src/server.ts` `createAppConfig`                                                 |
| `PORT`                         | unset                                  | Alias of `HTTP_PORT`, read only when `HTTP_PORT` is unset or empty.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `src/server.ts` `createAppConfig`                                                 |
| `HTTP_HOST`                    | `127.0.0.1`, or `0.0.0.0` in the image | Address the HTTP transport binds. Outside a container the default is loopback, and the [Host and Origin checks](#host-and-origin-checks) are on. In a container ([Container auto-detection](#container-auto-detection)) the default listens on every interface, as the image and compose set it anyway. On a bind wider than loopback with OAuth off, the server starts only with `HTTP_ALLOW_UNAUTHENTICATED` on ([Security Model and Operator Responsibilities](../SECURITY.md#security-model-and-operator-responsibilities)).                                                                                                                          | `src/server.ts` `createAppConfig`                                                 |
| `HTTP_ALLOW_UNAUTHENTICATED`   | off                                    | Boolean. With OAuth off, the server refuses to start on a bind wider than loopback unless this is on, because anyone who can reach the port could call its tools. Turn it on where something else limits who can reach the port: a firewall, or a container port published on loopback, which is why `docker/compose.yml` sets it. The image does not.                                                                                                                                                                                                                                                                                                    | `src/transports/core/exposure.ts` `assertHttpExposureAllowed`                     |
| `HTTP_ALLOWED_HOSTS`           | unset                                  | Comma-separated hostnames, without a scheme or port, that a request's `Host` header may name, such as `mcp.example.com`. Set, it replaces the loopback default on any bind address; `*` turns the Host check off. Unset or empty, the bind address decides ([Host and Origin checks](#host-and-origin-checks)). An entry with a scheme, a port or a wildcard, or a value of commas alone, stops the server from starting, with a message naming this variable.                                                                                                                                                                                            | `src/transports/core/http-request-validation.ts` `parseAllowedHosts`              |
| `HTTP_ALLOWED_ORIGINS`         | unset                                  | Comma-separated origins, `http` or `https` with an optional port, that a request's `Origin` header may carry, such as `https://app.example.com`. Set, it replaces the default on any bind address; `*` turns the Origin check off, and is the only value that makes CORS answer `*`. Unset or empty, a loopback bind accepts a loopback origin and any other bind refuses every request that carries an `Origin` header ([Host and Origin checks](#host-and-origin-checks)). A request without an `Origin` header is never refused by it. An entry that is not an origin or holds a wildcard, or a value of commas alone, stops the server from starting. | `src/transports/core/http-request-validation.ts` `parseAllowedOrigins`            |
| `HTTP_SESSION_IDLE_TIMEOUT_MS` | `3600000`                              | How long an HTTP session may go unused before the server closes it, in milliseconds. A session with a request running or a `GET` stream open is in use. `0` turns the timeout off ([Session limits](TRANSPORT_ARCHITECTURE.md#session-limits)). Anything but a whole number, `1h` included, stops the server from starting, with a message naming this variable.                                                                                                                                                                                                                                                                                          | `src/server.ts` `createAppConfig`                                                 |
| `HTTP_MAX_SESSIONS`            | `1000`                                 | The most HTTP sessions open at once, over all clients. One more ends the session unused for longest, or is answered `503` when every session is in use. `0` turns the cap off. Anything but a whole number stops the server from starting.                                                                                                                                                                                                                                                                                                                                                                                                                | `src/server.ts` `createAppConfig`                                                 |
| `HTTP_MAX_BODY_BYTES`          | `1048576`                              | The largest `POST /mcp` body the server reads, in bytes. A larger one is answered `413`. `0` turns the limit off. Anything but a whole number, `1mb` included, stops the server from starting.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `HTTP_MAX_CONCURRENT_REQUESTS` | `256`                                  | The most `POST /mcp` requests in progress at once, over all clients and sessions. One more is answered `503` with a `Retry-After` header. An open `GET` stream is not counted. With OAuth on, only a request with an accepted token is. `0` turns the limit off. Anything but a whole number stops the server from starting.                                                                                                                                                                                                                                                                                                                              |
| `HTTP_MAX_STATELESS_REQUESTS`  | `64`                                   | The most of those without a session, each of which builds a server of its own for as long as it runs ([One-shot clients](TRANSPORT_ARCHITECTURE.md#one-shot-clients)). `0` and anything but a whole number behave as above.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `TRUST_PROXY`                  | `loopback`                             | Which upstream hops Express trusts to set `X-Forwarded-Proto`, and so what `request.protocol` reports to the [`OAUTH_REQUIRE_HTTPS`](#http-and-oauth) check. A proxy's `X-Forwarded-Proto` counts only when this names the hop it connects from. Passed to Express as a string: a comma-separated list of IP addresses, CIDR ranges, or the names `loopback`, `linklocal` and `uniquelocal`. Exactly `false` disables it, and empty means `loopback`.                                                                                                                                                                                                     | `src/transports/core/streamable-http-transport.ts` `startStreamableHttpTransport` |
| `NODE_ENV`                     | `development`                          | Nothing in the server. Libraries it uses may read it. Whether OAuth requires HTTPS is `OAUTH_REQUIRE_HTTPS`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `src/server.ts` `createAppConfig`                                                 |
| `LOG_LEVEL`                    | `info`                                 | Lowest level of the MCP log notifications (`notifications/message`) sent to clients: `debug`, `info`, `notice`, `warning`, `error`, `critical`, `alert` or `emergency`, in lowercase. Any other value, `warn` included, means `info`. It does not filter the server's own standard-error log, which carries every level ([Logging](OPERATIONS.md#logging)). A client's `logging/setLevel` request changes what that client receives and nothing else ([Log notifications to clients](OPERATIONS.md#log-notifications-to-clients)).                                                                                                                        | `src/runtime/logging.ts` `defaultLevel`                                           |

`TRUST_PROXY` takes no hop count: `1` is read as the address `0.0.0.1` and trusts nothing, not even
loopback, and `true` makes the HTTP transport fail to start with `invalid IP address: true`. Set it
to `false` when nothing fronts the server, because trusting the header from a direct client would
let that client claim HTTPS it does not have. [`TRUST_PROXY`](OAUTH_DEPLOYMENT.md#trust_proxy) in
the OAuth deployment guide covers a TLS-terminating proxy in front of the server.

### Host and Origin checks

The HTTP transport refuses, with `403`, a request whose `Host` or `Origin` header names a host it
does not answer to. That is the protection against DNS rebinding, in which a web page the operator
opens points a hostname it controls at `127.0.0.1` and then calls the server from the browser.
Both checks run before every route, `/health` included, and before the request body is read
(`src/transports/core/http-request-validation.ts`).

| Bind address (`HTTP_HOST`)                        | `HTTP_ALLOWED_HOSTS` unset                                             | `HTTP_ALLOWED_ORIGINS` unset                                   |
| ------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------- |
| Loopback: the socket binds `127.0.0.0/8` or `::1` | `Host` must name `localhost`, `127.0.0.1`, `[::1]` or the bind address | `Origin`, when sent, must name one of those hosts, on any port |
| Anything else, such as `0.0.0.0`                  | not checked                                                            | a request that carries an `Origin` is refused                  |

Loopback is decided from the address the listening socket bound, not from how `HTTP_HOST` spells
it, so `localhost`, `127.1` and a machine name that `/etc/hosts` maps to `127.0.1.1` are all
checked. The default `Origin` check accepts a page served from a loopback name on any port, MCP
Inspector's included. That also admits any other local web server's pages, such as a development
server or `python -m http.server` over a downloads folder, which can call `/mcp` while OAuth is
off; set `HTTP_ALLOWED_ORIGINS` to the exact origins your browser clients use to narrow it.

Either variable, once set, replaces its default on any bind address, and an `HTTP_ALLOWED_HOSTS`
list is also what an unset `HTTP_ALLOWED_ORIGINS` checks against. `HTTP_ALLOWED_HOSTS=*` turns off the
Host check alone. So a loopback-bound server behind
a proxy on the same host, such as `cloudflared` in front of `HTTP_HOST=127.0.0.1`, which forwards
the public hostname in `Host`, needs that hostname in `HTTP_ALLOWED_HOSTS`, and a browser client
served from another origin needs that origin in `HTTP_ALLOWED_ORIGINS`. A list replaces the local names too, so keep `localhost` and `127.0.0.1` in it for callers on the same
host: the installer's `/health` check, and in a container the image's and compose's health checks,
which send `Host: localhost:6270`. The Ubuntu installer writes such a list into `server.env` when it
binds loopback with `--public-url` ([Install](OAUTH_DEPLOYMENT.md#install)). The refusal is logged
with the header it refused, and the startup line `HTTP transport listening` states the address
bound and both checks.

A server bound to every interface, as the image and compose run it, does not check `Host`, because it
is reached under names this process cannot know. It refuses every `Origin` not in
`HTTP_ALLOWED_ORIGINS`. Browsers send that header and other MCP clients do not, so only a client that
runs in a browser, such as MCP Inspector, needs its origin listed.

An allowed origin is echoed in `Access-Control-Allow-Origin`. The header is `*` only with
`HTTP_ALLOWED_ORIGINS=*`, and a refused request, or one without an `Origin`, carries none.

### Paths and the working directory

| Variable       | Default         | What it does                                                                                                                                                                                                                                                                      | Read at                                        |
| -------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `DATA_DIR`     | `<app>/data`    | Directory for the server's state: the plugin database, the credential store and its key file, the memory-cmdb database and plugin staging. [Credential & persistence paths](#credential--persistence-paths) lists each file. The server creates the directory when it is missing. | `src/runtime/app-root.ts` `resolveDataDir`     |
| `PLUGINS_ROOT` | `<app>/plugins` | Where installed (non-built-in) plugins are unpacked, under `<PLUGINS_ROOT>/.installed/`. Built-in plugins always load from `<app>/plugins/src`, whatever this is set to.                                                                                                          | `src/runtime/app-root.ts` `resolvePluginsRoot` |

`<app>` is the app root: the directory holding `dist-ts/`, which the build writes, `plugins/src/`
and `tools/`. The server finds it from the location of its own compiled modules (`deriveAppRoot` in
`src/runtime/app-root.ts`), not from the directory it is started in. An MCP client can therefore
launch `node --disable-sigusr1 /path/to/mcp-open-discovery/dist-ts/src/main.js` from any directory, with no `cwd`
setting and no `cd` wrapper.

- **Read from the app root, and not configurable:** the built-in plugin sources
  (`<app>/plugins/src`), the plugin database schema (`dist-ts/src/plugins/db/schema.sql`, or the
  copy under `src/` when the server runs from the source tree) and the dependency allowlist
  (`<app>/tools/plugins/allowlist-deps.json`). These ship with the server, and nothing writes to
  them.
- **A value you set is used as given.** A relative `DATA_DIR` or `PLUGINS_ROOT` is resolved against
  the working directory, like any other relative path.
- **An app tree the server cannot write needs both set.** When the user running the server cannot
  write the app tree, as with a root-owned checkout or a read-only image layer, set `DATA_DIR`, and
  `PLUGINS_ROOT` if you install plugins, to writable directories. The systemd environment file and
  `docker/compose.yml` set both.
- **The snmp plugin's container lookup** on a host takes its compose project from the working
  directory's name while `COMPOSE_PROJECT_NAME` is unset
  ([Built-in plugin settings](#built-in-plugin-settings)).
- **One answer for every reader.** Some built-in plugins compute their own `DATA_DIR` fallback. At
  startup the server writes the resolved `DATA_DIR` and `PLUGINS_ROOT` into its own environment when
  they are unset, so those plugins use the same directories as the server (`pinRuntimeRoots` in
  `src/runtime/app-root.ts`). The sandbox child receives neither, as
  [What the child is granted](PLUGIN_SANDBOXING.md#what-the-child-is-granted) sets out.
- **No built-in plugins means no server.** If `<app>/plugins/src` is missing, or holds no plugin
  with an `mcp-plugin.json`, the server refuses to start. It exits non-zero, logs at `ERROR`, and
  names the directory it searched, the app root and the working directory
  ([Troubleshooting](TROUBLESHOOTING.md#no-built-in-plugins-found-directory-does-not-exist)).
- The first startup log line, `Starting typed MCP Open Discovery runtime`, reports `appRoot`,
  `builtinSourceRoot`, `dataDir` and `pluginsRoot`, and lists under `defaulted` whichever of the
  last two were unset.

## Permission levels

Every tool needs one of three levels, `look`, `use` or `manage`, and a level includes the ones before it.
[Who can call tools](SECURITY_MODEL.md#who-can-call-tools) says what each allows and lists every tool. With
OAuth on, the token's scopes decide an HTTP caller's level: `mcp:read`, `mcp:tools` and `mcp:admin`. These
settings decide it for callers without a token. A word that is not a level stops the server from starting,
with a message that names the variable.

| Variable                     | Default | What it does                                                                                                                                                                                                                                                                                                                                        | Read at                                                |
| ---------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `MCP_TOOL_LEVELS`            | on      | Boolean. Off turns the levels off: every caller a transport accepts may call every tool, plugin installs and credential changes included. The log says so at start.                                                                                                                                                                                 | `src/tool-levels/caller.ts` `callerLevelSourceFor`     |
| `HTTP_UNAUTHENTICATED_LEVEL` | unset   | The level of every HTTP caller while OAuth is off. Unset, it is `use`, except that a caller on this host has `manage` when the server is bound to loopback. A request that carries a forwarding header came through a proxy and gets `use`. Set, it is the level of all of them, a caller on this host included. Read by nothing while OAuth is on. | `src/tool-levels/levels.ts` `unauthenticatedHttpLevel` |
| `AMQP_MAX_LEVEL`             | `use`   | The level of every caller on the AMQP transport, which checks no token.                                                                                                                                                                                                                                                                             | `src/tool-levels/caller.ts` `callerLevelSourceFor`     |

In a container the server is bound to `0.0.0.0`, so under Docker Compose without OAuth every caller has
`use`. To manage plugins and credentials there, set `HTTP_UNAUTHENTICATED_LEVEL=manage` in `docker/.env`
while the port is published on loopback only, or turn OAuth on. stdio always has `manage`.

## HTTP and OAuth

No variable changes the HTTP transport's paths; [HTTP](TRANSPORT_ARCHITECTURE.md#http) lists its
routes. With OAuth on, `/mcp` requires a bearer token that the introspection endpoint reports
active and that carries `mcp:read` (`startStreamableHttpTransport` in
`src/transports/core/streamable-http-transport.ts`, and `src/runtime/oauth.ts`).
[OAuth deployment](OAUTH_DEPLOYMENT.md) sets it up, and
[What the server is, and what it is not](OAUTH_DEPLOYMENT.md#what-the-server-is-and-what-it-is-not)
describes each check.

| Variable                         | Default                            | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Read at                                                                 |
| -------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `OAUTH_ENABLED`                  | off                                | Boolean. On requires a bearer token on `/mcp`. `GET /health` reports the effective value as `oauth.enabled`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `src/server.ts` `createAppConfig`                                       |
| `OAUTH_INTROSPECTION_ENDPOINT`   | unset                              | The RFC 7662 endpoint every bearer token is checked against. The server does no local JWT validation. With OAuth on and this unset, every request to `/mcp` is refused with `401`, unless `OAUTH_ALLOW_DEV_TOKENS` accepts it.                                                                                                                                                                                                                                                                                                                                                                                        | `src/runtime/token-introspection.ts` `introspectToken`                  |
| `OAUTH_CLIENT_ID`                | unset                              | With `OAUTH_CLIENT_SECRET`, the HTTP Basic credentials this server presents to the introspection endpoint. Sent only when both are set.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `src/runtime/token-introspection.ts` `introspectToken`                  |
| `OAUTH_CLIENT_SECRET`            | unset                              | The secret half of those credentials. It authenticates this server, not an end user.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `src/runtime/token-introspection.ts` `introspectToken`                  |
| `OAUTH_AUTHORIZATION_SERVER`     | unset                              | The issuer URL. It is advertised as `authorization_servers` in the protected-resource metadata, it is where `/.well-known/oauth-authorization-server` redirects (`404` while it is unset), and a token's `iss` must equal it exactly. It is not used to find the introspection endpoint.                                                                                                                                                                                                                                                                                                                              | `src/runtime/oauth.ts` `getProtectedResourceMetadata`, `validateIssuer` |
| `OAUTH_VALIDATE_ISSUER`          | on                                 | Boolean. Checks `iss` against `OAUTH_AUTHORIZATION_SERVER`, which has to be set: with OAuth and this on, the server does not start without it. A token with a different `iss`, or with none, is refused with `401` `Token issuer not accepted`. Off accepts any issuer the introspection endpoint vouches for.                                                                                                                                                                                                                                                                                                        | `src/runtime/oauth.ts` `validateIssuer`                                 |
| `OAUTH_ALLOW_MISSING_ISSUER`     | off                                | Boolean. On, a token whose introspection response has no `iss` is accepted. RFC 7662 makes the field optional, so this is for an authorization server that leaves it out; Keycloak sends it.                                                                                                                                                                                                                                                                                                                                                                                                                          | `src/runtime/oauth.ts` `validateIssuer`                                 |
| `OAUTH_AUDIENCE`                 | unset                              | The `aud` a token must carry. With OAuth on, the server does not start while this is unset, unless `OAUTH_ALLOW_ANY_AUDIENCE` is on. A token without this `aud`, or with no `aud` at all, is refused with `401` `Token audience not accepted`. It needs an audience mapper in Keycloak, which [OAuth deployment](OAUTH_DEPLOYMENT.md) covers.                                                                                                                                                                                                                                                                         | `src/runtime/oauth.ts` `validateAudience`                               |
| `OAUTH_ALLOW_ANY_AUDIENCE`       | off                                | Boolean. On, the server starts with OAuth on and `OAUTH_AUDIENCE` unset, accepts a token the same authorization server issued for any other resource, and logs a warning. While `OAUTH_AUDIENCE` is set it changes nothing.                                                                                                                                                                                                                                                                                                                                                                                           | `src/runtime/oauth.ts` `assertOAuthTokenChecks`                         |
| `OAUTH_REQUIRE_HTTPS`            | on, except on a loopback bind      | Boolean. On, a request whose `request.protocol` is not `https` is refused with `400` `HTTPS required for OAuth protected resources`, before its token is looked at. The server speaks plain HTTP itself, so this needs a TLS-terminating proxy that sends `X-Forwarded-Proto`, on a hop `TRUST_PROXY` names. On a loopback bind with this unset, plain HTTP is accepted, except a request that carries a proxy's forwarding header without `X-Forwarded-Proto: https`. Off accepts tokens in the clear and logs a warning at startup.                                                                                 | `src/runtime/oauth.ts` `httpsIsRequired`                                |
| `OAUTH_ALLOWED_CLIENT_IDS`       | unset                              | Comma-separated client ids. Set, a token is accepted only when the `client_id` in its introspection response is on the list; any other, or a response without `client_id`, is refused with `401` `Token client not accepted`. Unset or empty, a token issued to any client is accepted. A value that names no client, such as a lone comma, stops the server from starting. A client that registers itself gets a new id each time, so it cannot be listed ahead.                                                                                                                                                     | `src/runtime/oauth.ts` `validateClient`                                 |
| `OAUTH_RESOURCE_SERVER_URI`      | `http://localhost:<HTTP_PORT>`     | This server's public URL. It is advertised as `resource` in the protected-resource metadata. It is not used to validate a token; see `OAUTH_AUDIENCE`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `src/runtime/oauth.ts` `getProtectedResourceMetadata`                   |
| `OAUTH_TOKEN_CACHE_TTL`          | `300`                              | The longest an accepted token is served without asking the authorization server again, in seconds. A token whose `exp` comes sooner is asked about, or expires, then. It is also the longest a revoked token stays accepted, so lower it to notice a revocation sooner, at the cost of more introspection calls. `0` asks on every request.                                                                                                                                                                                                                                                                           | `src/runtime/token-introspection.ts` `activeTtlSeconds`                 |
| `OAUTH_INTROSPECTION_TIMEOUT_MS` | `5000`                             | How long one introspection call may take, in milliseconds, from 1 to 60000. A call that takes longer fails, and the request that needed it is answered `503`. Anything else stops the server from starting.                                                                                                                                                                                                                                                                                                                                                                                                           | `src/runtime/token-introspection.ts` `askAuthorizationServer`           |
| `OAUTH_ALLOW_DEV_TOKENS`         | off                                | Boolean. On, and with `OAUTH_INTROSPECTION_ENDPOINT` unset, any bearer token that starts with `mcp_` is accepted without verification, with the scopes in `OAUTH_SUPPORTED_SCOPES`. Each acceptance logs a warning. Never turn it on for a server anything else can reach.                                                                                                                                                                                                                                                                                                                                            | `src/runtime/token-introspection.ts` `introspectToken`                  |
| `OAUTH_REALM`                    | `mcp-open-discovery`               | Advertised only. It is the `realm` of every `WWW-Authenticate` challenge and `oauth.realm` in `GET /health`. It does not name or select a realm at the authorization server.                                                                                                                                                                                                                                                                                                                                                                                                                                          | `src/server.ts` `createAppConfig`                                       |
| `OAUTH_SUPPORTED_SCOPES`         | `mcp:read mcp:tools mcp:resources` | Advertised only. Space-separated, and published as `scopes_supported` in the protected-resource metadata and as the `scope` of an `insufficient_scope` challenge. It decides no access itself: the scopes in a token do. An app that registers itself asks for what this lists, so add `mcp:admin` once the authorization server defines it ([Advertising `mcp:admin`](KEYCLOAK_PRODUCTION.md#advertising-mcpadmin)), and not before: until then every such sign-in fails with `invalid_scope`. A development token is granted these scopes, so a list without `mcp:read` refuses every development token with `403`. | `src/server.ts` `createAppConfig`                                       |

The security policy's
[Security Model and Operator Responsibilities](../SECURITY.md#security-model-and-operator-responsibilities)
and [Known limitations](../SECURITY.md#known-limitations) say what these settings leave to the operator.

## AMQP transport

The AMQP transport runs only when `TRANSPORT_MODE` selects `amqp` and `AMQP_ENABLED` is on. Every
variable here is read by `createAppConfig` in `src/server.ts` and handed to the
`@vibeforge-systems/amqp-mcp-transport` package, which implements the transport. A URL that is not `amqp://` or `amqps://`, or a value below
a minimum stated here, makes the transport's configuration invalid: the transport does not start,
and recovery retries the same configuration, indefinitely by default.
[The AMQP transport contract](AMQP_SESSION_MODEL.md) describes the protocol and, in its
[operating notes](AMQP_SESSION_MODEL.md#8-operating-notes), every name on the broker, and
[AMQP](CLIENTS.md#amqp) connecting a client.

| Variable                           | Default                             | What it does                                                                                                                                                                                                              |
| ---------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AMQP_ENABLED`                     | on                                  | Boolean. Off disables the AMQP transport even when `TRANSPORT_MODE` selects it. On starts nothing by itself.                                                                                                              |
| `AMQP_URL`                         | `amqp://guest:guest@localhost:5672` | The broker URL, with the login the server connects with. The default, a `guest` login, or a URL without one stops the server unless `AMQP_ALLOW_GUEST_LOGIN` is on.                                                       |
| `AMQP_ALLOW_GUEST_LOGIN`           | off                                 | Boolean. Run AMQP on the broker's built-in `guest` account. Whoever can log in to the broker can call the server's tools, and that password is public, so turn it on only where nothing but this host reaches the broker. |
| `AMQP_EXCHANGE`                    | `mcp-open-discovery.notifications`  | Base name of the exchange. The topic exchange the server declares, and that clients publish to, is `<AMQP_EXCHANGE>.mcp.routing`.                                                                                         |
| `AMQP_QUEUE_PREFIX`                | `mcp-open-discovery.discovery`      | Prefix of the server's request queue, `<AMQP_QUEUE_PREFIX>.requests.<random UUID>`.                                                                                                                                       |
| `AMQP_PREFETCH_COUNT`              | `1`                                 | Unacknowledged messages the broker delivers at once. Minimum `1`.                                                                                                                                                         |
| `AMQP_RECONNECT_DELAY`             | `5000`                              | Milliseconds between reconnect attempts on the same transport after the broker connection drops. Minimum `1000`.                                                                                                          |
| `AMQP_MAX_RETRY_ATTEMPTS`          | `10`                                | Reconnect attempts on the same transport before it closes and recovery takes over with a new transport. Minimum `1`.                                                                                                      |
| `AMQP_MESSAGE_TTL`                 | `3600000`                           | Milliseconds. Applied as `x-message-ttl` on the request queue, and the age after which the reply route of an unanswered request is dropped.                                                                               |
| `AMQP_QUEUE_TTL`                   | `7200000`                           | Milliseconds. Applied as `x-expires` on the request queue.                                                                                                                                                                |
| `AMQP_AUTO_RECOVERY`               | on                                  | Boolean. On builds a new transport after one closes.                                                                                                                                                                      |
| `AMQP_RECOVERY_RETRY_INTERVAL`     | `30000`                             | Milliseconds before the first recovery attempt.                                                                                                                                                                           |
| `AMQP_RETRY_INTERVAL`              | unset                               | Alias of `AMQP_RECOVERY_RETRY_INTERVAL`, read only when that is unset or empty.                                                                                                                                           |
| `AMQP_RECOVERY_MAX_RETRIES`        | `-1`                                | Recovery attempts before recovery gives up. `-1` means no limit.                                                                                                                                                          |
| `AMQP_RECOVERY_BACKOFF_MULTIPLIER` | `1.5`                               | Factor the delay is multiplied by after each failed recovery attempt.                                                                                                                                                     |
| `AMQP_EXPONENTIAL_BACKOFF`         | on                                  | Boolean. Off fixes the multiplier at `1`, whatever `AMQP_RECOVERY_BACKOFF_MULTIPLIER` says.                                                                                                                               |
| `AMQP_RECOVERY_MAX_RETRY_INTERVAL` | `300000`                            | Milliseconds. The longest delay between recovery attempts.                                                                                                                                                                |
| `AMQP_MAX_RETRY_INTERVAL`          | unset                               | Alias of `AMQP_RECOVERY_MAX_RETRY_INTERVAL`, read only when that is unset or empty.                                                                                                                                       |

## Plugin policy and packaging

These decide which plugins the server installs and what their code may do.
[When an install needs a signature](SECURITY_MODEL.md#when-an-install-needs-a-signature) sets out
the signature rules these variables take part in, and [Plugin operations](PLUGIN_OPERATIONS.md) the
procedures.

| Variable                            | Default                | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Read at                                                                                                                                                         |
| ----------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REQUIRE_SIGNATURES`                | off                    | Boolean, for network (URL) installs, and for whether a plugin installed unsigned may activate. On overrides `PLUGIN_ALLOW_UNSIGNED_NETWORK`, so a URL install needs a verified signature even where that opt-out is on. With the opt-out off, the default, a URL install needs one already and this changes nothing. `mcp_od_store_security_report` reports the effective value, with its alias, as `REQUIRE_SIGNATURES`.                                      | `src/plugins/plugin-manager.ts` `performInstall`                                                                                                                |
| `PLUGIN_REQUIRE_SIGNED`             | off                    | Alias of `REQUIRE_SIGNATURES`. Either one on is enough.                                                                                                                                                                                                                                                                                                                                                                                                        | `src/plugins/plugin-manager.ts` `performInstall`                                                                                                                |
| `PLUGIN_ALLOW_UNSIGNED_NETWORK`     | off                    | Boolean. On lets a URL install proceed without a verified signature, unless `REQUIRE_SIGNATURES` or its alias is on. It is the only setting that admits an unsigned install, and it reaches URL sources only. An unsigned plugin that is installed already activates only while such an install would be allowed.                                                                                                                                              | `src/plugins/plugin-manager.ts` `performInstall`                                                                                                                |
| `PLUGIN_ALLOW_NETWORK_AUTOACTIVATE` | off                    | Boolean. On lets an unsigned URL install activate when it is installed. Off, it is installed inactive, for review.                                                                                                                                                                                                                                                                                                                                             | `src/plugins/plugin-manager.ts` `awaitsNetworkReview`                                                                                                           |
| `PLUGIN_REVERIFY_AT_ACTIVATION`     | off                    | Boolean. On checks the signature of every plugin that is not a built-in again each time it activates, at boot too, against the keys that are trusted then. A plugin whose key was revoked is refused, also where unsigned plugins are allowed. Off, the boot names such plugins in one warning and runs them.                                                                                                                                                  | `src/plugins/plugin-manager.ts` `assertSignatureAllowsActivation`                                                                                               |
| `PLUGIN_AUDIT_MAX_ROWS`             | `10000`                | Entries the plugin audit log keeps, at most `1000000`. A plain number, or the server does not start. Older entries are replaced by one `log_summarised` entry that counts them. Refused installs get a tenth of this.                                                                                                                                                                                                                                          | `src/plugins/integrity/archive-limits.ts` `auditMaxRows`                                                                                                        |
| `PLUGIN_TRUST_SHIPPED_KEYS`         | on                     | Boolean. On, the server trusts the keys it ships with, which sign VibeForge's own plugins only ([The keys the server ships with](SECURITY_MODEL.md#the-keys-the-server-ships-with)). Off, it trusts only the keys its operator added. Read at every check, and nothing is stored either way.                                                                                                                                                                   | `src/plugins/db/plugin-db.ts` `shippedKeysInForce`                                                                                                              |
| `VIBEFORGE_PUBLIC_KEY_PEM`          | unset                  | An Ed25519 public key, as PEM, added to the trust store when the plugin database opens, under the id `VIBEFORGE_PUBLIC_KEY_ID` gives. Literal `\n` escapes are decoded. A key that does not parse, is not Ed25519, or uses the id of a key the server ships with is logged and not stored.                                                                                                                                                                     | `src/plugins/db/plugin-db.ts` `seedBuiltinSigningKeys`                                                                                                          |
| `VIBEFORGE_PUBLIC_KEY_ID`           | `vibeforge-primary-v1` | The id that key is trusted under. A signature is checked only against the key whose id it names, so this must equal the publisher's key id; a marketplace serves its id at `GET /api/keys`. An id already in the trust store is never overwritten: rotate by setting a new id, and withdraw the old key with `scripts/revoke-signing-key.js`, as [Withdrawing Trust In A Key](PLUGIN_OPERATIONS.md#withdrawing-trust-in-a-key) describes.                      | `src/plugins/db/plugin-db.ts` `seedBuiltinSigningKeys`                                                                                                          |
| `MCP_ALLOW_RUNTIME_TRUST_ANCHOR`    | off                    | Boolean. On lets `mcp_od_registry_add_signing_key` add a trusted signing key and `mcp_od_registry_revoke_signing_key` withdraw one, for any caller with the `manage` level that can call tools. A caller who can withdraw the marketplace's key can make every marketplace install fail. Prefer the two variables above and `scripts/revoke-signing-key.js`, and leave this off.                                                                               | `plugins/src/registry-tools/src/index.ts` `runtimeTrustAnchorAllowed`                                                                                           |
| `PLUGIN_ALLOW_RUNTIME_DEPS`         | off                    | Boolean. On lets plugin code require a package that is neither a Node core module nor a relative path, and is required for `dependenciesPolicy` `external-allowed` and `external-allowlist`. Off, such a require fails the plugin's activation.                                                                                                                                                                                                                | `src/plugins/plugin-loader.ts` `validateDependencyPolicy`, `runCreatePluginWithRuntimeGuards`                                                                   |
| `PLUGIN_ALLOW_NATIVE`               | off                    | Boolean. On lets plugin code load a native (`.node`) addon, and lets an installed plugin declare `hostDependencies`, which binds it to the server's own native addon ([Native Addons Are Bound To The Host, Never Vendored](PLUGIN_AUTHORING.md#native-addons-are-bound-to-the-host-never-vendored)). The `hostDependencies` check runs before any plugin code loads; built-in plugins are exempt from it.                                                     | `src/plugins/plugin-loader.ts` `staticSecurityScan`, `runCreatePluginWithRuntimeGuards`; `src/plugins/host-dependencies.ts` `assertHostDependenciesSatisfiable` |
| `STRICT_CAPABILITIES`               | off                    | Boolean. On turns a difference between the tools, resources and prompts a manifest declares and those the plugin registers into an activation failure. Off, the difference is logged.                                                                                                                                                                                                                                                                          | `src/plugins/plugin-loader.ts` `reconcileCapabilities`                                                                                                          |
| `PLUGIN_STRICT_CAPABILITIES`        | off                    | Alias of `STRICT_CAPABILITIES`. Either one on is enough.                                                                                                                                                                                                                                                                                                                                                                                                       | `src/plugins/plugin-loader.ts` `reconcileCapabilities`                                                                                                          |
| `STRICT_INTEGRITY`                  | off                    | Boolean, with three effects. On, an `external-allowlist` plugin needs an `integrity` on every `externalDependencies` entry; a runtime dependency missing from `tools/plugins/allowlist-deps.json` is refused instead of logged; and `mcp_od_store_verify` reports the files a `coverage: all` manifest leaves without a checksum as an issue. That coverage check runs only in `mcp_od_store_verify`: installing and activating a plugin never check coverage. | `src/plugins/plugin-loader.ts` `validateDependencyPolicy`, `runCreatePluginWithRuntimeGuards`; `plugins/src/marketplace/src/index.ts` `mcp_od_store_verify`     |
| `STRICT_SBOM`                       | unset                  | No effect. Nothing enforces an SBOM; `mcp_od_store_list_policies` echoes the value, or `false` when it is unset. Because it does nothing, it is not parsed as a boolean and not checked at boot.                                                                                                                                                                                                                                                               | `plugins/src/marketplace/src/index.ts` `mcp_od_store_list_policies`                                                                                             |
| `SANDBOX_AVAILABLE`                 | off                    | Boolean. An operator's assertion, not a measurement: on lets a plugin that declares `dependenciesPolicy: sandbox-required` load, and does nothing else. It creates no sandbox, and it is unrelated to `MCPOD_SANDBOX_TIER`. No built-in plugin declares that policy.                                                                                                                                                                                           | `src/plugins/plugin-loader.ts` `validateDependencyPolicy`                                                                                                       |
| `SCHEMA_PATH`                       | unset                  | No effect on validation: nothing validates a manifest against it. `mcp_od_store_list_policies` echoes it, or `(default)` when it is unset. The image and the systemd environment file set it to the app tree's `docs/mcp-od-marketplace/specs/schemas/mcp-plugin.schema.v2.json`.                                                                                                                                                                              | `plugins/src/marketplace/src/index.ts` `mcp_od_store_list_policies`                                                                                             |

A local install, from a directory or an archive on the server's host, is signature-verified against
the trust store whatever these variables say, and no variable changes that
(`testing/test_local_install_requires_signature.js`). Built-in plugins are exempt on every path.

`DEBUG_REGISTRY` and `PLUGIN_TRUSTED_KEY_IDS` are reserved: nothing reads either one, and setting it
has no effect. `PLUGIN_TRUSTED_KEY_IDS` does not restrict which keys are trusted.

### Sandbox tier

| Variable             | Default                  | What it does                                                                                                                                                                                                                                                                                                                                                                    | Read at                                          |
| -------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `MCPOD_SANDBOX_TIER` | `prompts,openapi-bridge` | Which built-in plugins run inside the shared sandbox child, a `node --permission` process, instead of in the server process. A comma-separated list of plugin names, or one of three keywords, matched case-insensitively: `default`, the same as unset; `off`, which routes nothing; or `all`, every plugin the tier can serve, with a warning naming the plugins it withheld. | `src/plugins/plugin-tier.ts` `routedPluginNames` |

- **Which names it accepts.** [The plugin reference](reference/PLUGINS.md) marks each built-in
  plugin that runs in the sandbox child by default or can be routed there. Naming any other plugin
  stops the start with `SandboxTierUnsupportedError`, rather than running it in the server process.
  `credentials` and `proxmox` are refused by name, and `all` leaves them out: the tier is one
  process with no isolation between the plugins in it, and the credential key is withheld from it.
  [The tiers](PLUGIN_SANDBOXING.md#the-tiers--what-is-built-and-what-is-not) gives the full reason.
- **`off` is a reduction in enforcement**, not a tuning setting: it puts every built-in plugin back
  in the server process.
- **It applies at the next start.** The child's grant is fixed when the child starts, so a change
  never reaches a running child.
- **When the child cannot start.** The server starts without the plugins it routes, and never runs
  them in its own process instead. Setting `off` serves them while the cause is fixed, and removes the
  boundary while it is set, as
  [Troubleshooting](TROUBLESHOOTING.md#the-shared-plugin-sandbox-child-could-not-start-so-the-plugins-it-runs-are-not-served)
  describes.
- **TLS in the child.** A routed plugin trusts only Node's built-in certificate store, so an
  endpoint whose certificate authority only the host trusts fails at the first tool call.
  [TLS trust](PLUGIN_SANDBOXING.md#tls-trust) says how to run such a plugin.

### Where an install may read from

A URL install connects to the public internet, over `https`. Every redirect, up to five, is held to
the same rules before anything is sent to it, and the address that was checked is the one connected
to. A server that installs from a marketplace on its own network needs `PLUGIN_DOWNLOAD_PRIVATE_HOSTS`.

| Variable                         | Default | What it does                                                                                                                                                                                                                                                                                                                                                                                          | Read in                                                              |
| -------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `PLUGIN_DOWNLOAD_PRIVATE_HOSTS`  | unset   | Hosts a plugin may be downloaded from although their address is loopback, link-local, private or otherwise not public: a comma-separated list of `host` or `host:port`, such as `marketplace.example.com, 10.0.0.5:8443`. An IPv6 address goes in brackets. A redirect is checked too, so name every private host the download passes through. An entry that is not a host stops the server at start. | `src/plugins/marketplace/archive-download.ts` `privateDownloadHosts` |
| `PLUGIN_ALLOW_INSECURE_DOWNLOAD` | off     | Boolean. On also allows plain `http`, which nothing protects on the way. With `PLUGIN_ALLOW_UNSIGNED_NETWORK` on as well, whoever is on the network path chooses the code.                                                                                                                                                                                                                            | `src/plugins/marketplace/archive-download.ts` `parseHop`             |
| `PLUGIN_DOWNLOAD_USE_PROXY`      | off     | Boolean. On sends plugin downloads through the proxy in `HTTPS_PROXY` or `HTTP_PROXY`, except to the hosts in `NO_PROXY`. The proxy then resolves host names, so only an address written in the URL is still checked here, and the proxy decides what else can be reached. Off, a download connects directly.                                                                                         | `src/plugins/marketplace/archive-download.ts` `proxyFor`             |
| `PLUGIN_INSTALL_SOURCE_ROOTS`    | unset   | The directories a local install may read from: absolute paths, separated by `:` (`;` on Windows). A path outside them, or a link that leads outside, is refused. Unset, any path the server can read is accepted. Built-in plugins are not affected.                                                                                                                                                  | `src/plugins/marketplace/install-source.ts` `installSourceRoots`     |

### Plugin archive expansion limits

These bound what an untrusted plugin archive may cost, and they are enforced before its signature is
checked: a URL install downloads the archive, reads its manifest, checks its integrity and extracts
it before the signature is verified, so the party that chose the bytes may be unauthenticated.
`src/plugins/integrity/archive-limits.ts` (`parseLimit`) reads the seven expansion limits, and every
step that expands an archive enforces them: the manifest read, the integrity check and extraction.

| Variable                        | Default                                  | What it does                                                                                                                                                                                                                                                                                                           | Read at                                                         |
| ------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `PLUGIN_MAX_DOWNLOAD_BYTES`     | `52428800` (50 MiB)                      | Largest download a URL install accepts, checked while it arrives. At most `536870912` (512 MiB). It bounds the compressed archive only; the expansion limits below bound what it expands to.                                                                                                                           | `src/plugins/integrity/archive-limits.ts` `maxDownloadBytes`    |
| `PLUGIN_MAX_ARCHIVE_FILE_BYTES` | the value of `PLUGIN_MAX_DOWNLOAD_BYTES` | Largest archive file a local install reads. A larger one is refused before any of it is read. At most `536870912` (512 MiB).                                                                                                                                                                                           | `src/plugins/integrity/archive-limits.ts` `maxArchiveFileBytes` |
| `PLUGIN_DOWNLOAD_TIMEOUT_MS`    | `300000` (5 minutes)                     | Longest one plugin download may take, every redirect included. At most `3600000` (1 hour). A connection that sends nothing for 30 seconds is given up on sooner.                                                                                                                                                       | `src/plugins/integrity/archive-limits.ts` `downloadTimeoutMs`   |
| `PLUGIN_STAGING_DIR`            | `<DATA_DIR>/plugin-staging`              | Where an archive unpacks before it is copied to its install directory. It is not under `/tmp` on purpose: the systemd unit's `PrivateTmp=yes` makes `/tmp` a per-unit tmpfs, so staging there would consume memory that `df` does not show. The unit sets it. What a crash leaves behind is removed at the next start. | `src/plugins/marketplace/staging.ts` `stagingRoot`              |

The three limits are plain decimal integers of at least 1, like the expansion limits below. A value
with a suffix, `0`, a negative number or one above the maximum stops the server at start, with a
message that names the variable.

Each expansion limit is a plain decimal integer in its unit, with no suffix: `64MiB` is refused. A
value of `0`, or one above the maximum, is refused rather than clamped. These are security controls:
they may be tuned, not removed.

| Variable                           | Unit          | Default               | Maximum               | Bounds                                                                                                                                                    |
| ---------------------------------- | ------------- | --------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PLUGIN_MAX_ARCHIVE_ENTRY_BYTES`   | bytes         | `67108864` (64 MiB)   | `536870912` (512 MiB) | The largest single uncompressed entry. It is also the peak memory one inflate may reach, so it decides whether a hostile archive can exhaust the host.    |
| `PLUGIN_MAX_ARCHIVE_TOTAL_BYTES`   | bytes         | `268435456` (256 MiB) | `2147483648` (2 GiB)  | The largest total uncompressed payload per import. One budget spans the whole import and each entry is charged once, so it also bounds peak staging disk. |
| `PLUGIN_MAX_ARCHIVE_ENTRIES`       | entries       | `20000`               | `65535`               | The number of central-directory records, directories included. Checked before the entry list is built.                                                    |
| `PLUGIN_MAX_MANIFEST_BYTES`        | bytes         | `4194304` (4 MiB)     | `67108864` (64 MiB)   | The largest `mcp-plugin.json`. It is read before identity validation and before every other limit, so it carries its own bound.                           |
| `PLUGIN_MAX_ARCHIVE_PATH_DEPTH`    | segments      | `64`                  | `256`                 | The deepest single entry name, counted in `/`-separated segments.                                                                                         |
| `PLUGIN_MAX_ARCHIVE_PATH_PREFIXES` | entries       | `16384`               | `32768`               | Distinct directory prefixes across all entry names, which is the number of objects the zip library allocates, at roughly 10 KB each.                      |
| `PLUGIN_MAX_ARCHIVE_PATH_WORK`     | segment-bytes | `33554432` (2^25)     | `268435456` (2^28)    | The sum of depth times name length across entries, which bounds the CPU spent building those prefixes.                                                    |

- **Not only archives.** A plugin installed from a directory has its `mcp-plugin.json` read under
  `PLUGIN_MAX_MANIFEST_BYTES` and its `dist/` checked on disk against the per-entry, total and
  entry-count limits, and the `dist/` check runs again for every installed plugin each time it
  activates, and each time `mcp_od_store_verify` or `mcp_od_store_rescan` re-walks it. Lowering one
  of those three below an installed plugin's size stops that plugin activating at the next start,
  with a refusal that names the variable. Every built-in plugin fits within the defaults.
- **Memory follows the per-entry limit.** One entry is inflated at a time, so
  `PLUGIN_MAX_ARCHIVE_ENTRY_BYTES` decides peak memory, whatever the entry count. A maximum-budget
  hostile archive driven through the import path peaks at about 262 MB RSS at the default 64 MiB,
  about 195 MB at 30 MiB and about 121 MB at 10 MiB. The systemd unit and `docker/compose.yml` limit
  the server to 1 GB as a backstop ([Process limits](PLUGIN_SANDBOXING.md#process-limits) names both
  settings); raising the per-entry limit needs that raised to roughly 3.3 times the new limit plus
  60 MB, about 1.7 GB at the 512 MiB maximum. Each install pays this separately, and installs of
  different plugins can run at once ([Known limitations](../SECURITY.md#known-limitations)).
- **The three path limits** bound objects the zip library allocates per distinct directory prefix,
  which the entry count does not see, and each catches a shape the other two miss: one record
  thousands of segments deep, many records at an ordinary depth, or many entries sharing one deep
  chain. All three are checked before the entry list is built.
- **`PLUGIN_MAX_ARCHIVE_PATH_PREFIXES` is the one most likely to refuse a legitimate archive.** A
  source tree of 19,999 files at 9 files per directory needs about 6,300 prefixes and fits; the same
  file count at 2 files per directory needs about 21,900 and is refused. Raise it toward the maximum
  for such a plugin, with the memory to match.
- **`PLUGIN_MAX_ARCHIVE_ENTRIES` counts directory records.** An archive made with `zip -r`, Info-ZIP
  or most graphical zip tools has a record per directory, which roughly doubles its count; the
  built-in bundles carry none. Its maximum, `65535`, is the value a classic end-of-central-directory
  record holds when the real count is in a ZIP64 record, so a higher limit would let that marker
  through as a literal count.

## Plugin database and marketplace

| Variable            | Default                      | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Read at                                                        |
| ------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| `PLUGIN_DB_PATH`    | `<DATA_DIR>/plugin_store.db` | The plugin database: install records, the trust store and the per-capability gate, in an unencrypted SQLite file.                                                                                                                                                                                                                                                                                                                                                              | `src/plugins/db/plugin-db.ts` `getDb`                          |
| `MARKETPLACE_URL`   | unset                        | The marketplace's origin plus any mount prefix, without `/api`. The client appends `/api/listings` itself and resolves download paths against this value, so a prefix such as `/store` must be included and a trailing `/api` must not. Unset, `mcp_od_registry_list_available` reports the missing setting rather than an empty catalogue. A redirect is not followed, so set the address the marketplace answers at. A catalogue is read for at most two minutes and 64 MiB. | `src/plugins/plugin-manager.ts` `listAvailableFromMarketplace` |
| `MARKETPLACE_TOKEN` | unset                        | Sent as a bearer token on the catalogue requests `mcp_od_registry_list_available` makes. A URL install does not send it.                                                                                                                                                                                                                                                                                                                                                       | `src/plugins/plugin-manager.ts` `listAvailableFromMarketplace` |

## Credential & persistence paths

By default the server keeps everything it writes under `DATA_DIR`
([Paths and the working directory](#paths-and-the-working-directory)):

| Path under `DATA_DIR`  | Holds                                                                                             | Moved by                    |
| ---------------------- | ------------------------------------------------------------------------------------------------- | --------------------------- |
| `plugin_store.db`      | The plugin database                                                                               | `PLUGIN_DB_PATH`            |
| `mcp_creds_store.json` | The credential store, each secret encrypted                                                       | only `DATA_DIR`             |
| `mcp_creds_key`        | The credential store's key, created on first use with mode `0600`, while `MCP_CREDS_KEY` is unset | `MCP_CREDS_KEY` replaces it |
| `mcp_creds_audit.log`  | The credential audit log, and its rotated files `.1` to `.5`                                      | only `DATA_DIR`             |
| `mcp_memory.db`        | The memory-cmdb database                                                                          | `MEMORY_DB_PATH`            |
| `plugin-staging/`      | Archives being installed                                                                          | `PLUGIN_STAGING_DIR`        |

[Credentials and data at rest](SECURITY_MODEL.md#credentials-and-data-at-rest) says what is
encrypted and what is not, and
[Backup and restore](OPERATIONS.md#backup-and-restore) how to keep a copy.

| Variable                    | Default                    | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Read at                                                       |
| --------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| `MCP_CREDS_KEY`             | unset                      | Base64 of exactly 32 bytes, as `openssl rand -base64 32` prints: the key of the credential store, which the `credentials` and `proxmox` plugins share. Unset, the key is the file `<DATA_DIR>/mcp_creds_key`. White space around the value is ignored. With any other value, including the right key in quotes or with a comment after it, neither plugin starts, and the error names this variable. While it is set, `mcp_od_credentials_rotate_key` refuses to run. Without the key, the stored secrets cannot be decrypted. | `plugins/src/credentials/src/creds-crypto.ts` `getCredsKey`   |
| `MCP_CREDS_ALLOW_REVEAL`    | off                        | Boolean. On registers `mcp_od_credentials_reveal`, which returns a stored credential with its secrets decrypted, to any caller with the `manage` level. Off, no tool returns a secret. The manifest does not declare the tool, so with `STRICT_CAPABILITIES` on as well the `credentials` plugin does not start.                                                                                                                                                                                                               | `plugins/src/credentials/src/index.ts` `createPlugin`         |
| `MEMORY_DB_PATH`            | `<DATA_DIR>/mcp_memory.db` | The memory-cmdb SQLite database.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `plugins/src/memory-cmdb/src/store.ts` `MemoryDB`             |
| `MEMORY_AUTO_SAVE`          | on                         | Boolean. On, an interval writes to the database whatever is not in it yet. Each set and merge writes at once, so this matters only after a write that failed.                                                                                                                                                                                                                                                                                                                                                                  | `plugins/src/memory-cmdb/src/store.ts`, when the module loads |
| `MEMORY_AUTO_SAVE_INTERVAL` | `30000`                    | Milliseconds between automatic saves. A value below 1 or over 2147483647, or one that does not start with a number, means the default.                                                                                                                                                                                                                                                                                                                                                                                         | `plugins/src/memory-cmdb/src/store.ts`, when the module loads |
| `MEMORY_MAX_VALUE_BYTES`    | `262144`                   | The most bytes of JSON one item may be, after a merge. A stored item over it may shrink. A value other than a whole number from 1 to 999999999 makes every write fail with a message naming this variable.                                                                                                                                                                                                                                                                                                                     | `plugins/src/memory-cmdb/src/store.ts` `store`                |
| `MEMORY_MAX_ITEMS`          | `10000`                    | How many items memory-cmdb holds. Each server process counts the items it holds itself. A query reads every key, so its cost grows with this. Items that exist can still be changed. A value other than a whole number from 1 to 999999999 makes every write fail with a message naming this variable.                                                                                                                                                                                                                         | `plugins/src/memory-cmdb/src/store.ts` `store`                |
| `MEMORY_MAX_TOTAL_BYTES`    | `268435456`                | The most bytes all keys and items may be together. The server also holds them in memory, and each server process counts for itself. A value other than a whole number from 1 to 999999999 makes every write fail with a message naming this variable.                                                                                                                                                                                                                                                                          | `plugins/src/memory-cmdb/src/store.ts` `store`                |

## Discovery claim export

A probe tool can extract its findings as discovery claims and return a preview with its result;
`mcp_od_zabbix_host_discover` does. These variables decide whether `mcp_od_claims_assert` also
exports a staged batch, as OpenTelemetry log records, to a collector off this host. They are read by
`createAppConfig` in `src/server.ts`. With `CLAIMS_ENABLED` on, a value that cannot be used stops the
start (`readClaimsSettings` in `src/discovery-claims/collector-settings.ts`), with a message that
names the variable and does not repeat its value. With it off, the other values are not checked.

| Variable                      | Default | What it does                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CLAIMS_ENABLED`              | off     | Boolean. On lets `mcp_od_claims_assert` export. Extraction and the per-call preview happen either way; this decides only whether anything leaves the host.                                                                                                                                                                                                                                             |
| `CLAIMS_OTLP_ENDPOINT`        | unset   | The collector's OTLP/HTTP base URL, such as `https://collector.example.com:4318`. `v1/logs` is resolved relative to it, so a prefix such as `https://collector.example.com:4318/otlp` is kept.                                                                                                                                                                                                         |
| `CLAIMS_OTLP_LOGS_ENDPOINT`   | unset   | The logs endpoint itself, used as given. It takes precedence over `CLAIMS_OTLP_ENDPOINT`; set it when the collector serves logs somewhere other than `<base>/v1/logs`.                                                                                                                                                                                                                                 |
| `CLAIMS_ALLOW_INSECURE_HTTP`  | off     | Boolean. On accepts an `http` endpoint on a host other than loopback. Loopback is `localhost`, `127.0.0.0/8` and `[::1]`; another container, or a name for the container's host, is not. Off, such an endpoint stops the start. Anyone on the path can read what is sent over `http`, headers included.                                                                                                |
| `CLAIMS_OTLP_HEADERS`         | unset   | Headers for every export, such as `authorization=Bearer%20<token>`: `name=value` pairs separated by commas, with percent-encoded values. The values are secrets. They are never logged or returned, and a collector's answer that repeats one is shown with `***` in its place. A header the server sets itself, such as `content-type`, is refused.                                                   |
| `CLAIMS_EXPORT_TIMEOUT_MS`    | `10000` | Milliseconds one export may take before it is abandoned. A whole number from 100 to 300000.                                                                                                                                                                                                                                                                                                            |
| `CLAIMS_ALLOW_CALLER_SOURCES` | off     | Boolean. On keeps claims about data from a server the caller named, such as a `baseUrl` for `mcp_od_zabbix_host_discover` other than `ZABBIX_BASE_URL`. Each such claim carries that server's origin, and the exported record has `claim.source.origin` and `claim.source.configured` = `false`. Off, the tool returns its result without claims, and the server refuses such a claim from any plugin. |

An export goes to the configured endpoint and nowhere else: an answer that redirects is a failure,
and nothing is sent to the address it names. An endpoint with a user or password in its URL is refused
by `mcp_od_claims_assert` before any request, and the refusal does not echo it; use
`CLAIMS_OTLP_HEADERS` instead.

The server reads at most 64 KiB of the collector's answer. When an answer with a success status is longer,
or breaks off before its end, the outcome is `accepted-details-unread`: the batch counts as accepted,
claims the answer may reject are not counted, and the batch stays staged.

What the server keeps of a claim, and for how long, is fixed (`src/discovery-claims/validate.ts` and
`sink.ts`):

| Limit                         | Value                                                                                                                                                                                                 |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One claim, as JSON            | 65,536 bytes; a larger one is refused with a reason                                                                                                                                                   |
| All staged claims             | 8,192 claims and 16 MiB. The batches unused for longest make room, and `mcp_od_claims_pending` says how many were removed. A single batch that reaches a limit keeps what it has and refuses the rest |
| Open batches                  | 64                                                                                                                                                                                                    |
| Refusals described in a batch | The latest 50; `rejections_dropped` counts the earlier ones                                                                                                                                           |
| Times on a claim              | Within 60 seconds of the call that produced it, or the claim is refused                                                                                                                               |
| Confidence                    | At most 0.9, the most a claim from a scan may carry                                                                                                                                                   |

The server gives each claim its id, and records the plugin that produced it and who called the tool.
Both show in `mcp_od_claims_pending`, and neither is exported.

The semantic-convention version is fixed in `src/discovery-claims/tools.ts` and sent as `schemaUrl` on
every exported batch, so a consumer can tell which attribute names a batch was written for; no
variable changes it. MAC addresses are sent in the form the registry gives `host.mac`,
hyphen-separated octets in upper-case hexadecimal. Claims carry no tenant field: tenancy belongs to
the credential the collector accepts.

## Container auto-detection

A non-empty value in this variable makes the server default to the `http,amqp` transports when
`TRANSPORT_MODE` is unset (`detectDefaultTransportModes` in `src/server.ts`), and to `0.0.0.0` when
`HTTP_HOST` is unset (`createAppConfig`). Without it, the defaults are `stdio` and `127.0.0.1`. The
markers other containers set, such as `container` from Podman, are not read: a toolbox or distrobox
sets `container` too, and shares the host's network.

| Variable           | Set by                                       |
| ------------------ | -------------------------------------------- |
| `DOCKER_CONTAINER` | `docker/Dockerfile` and `docker/compose.yml` |

The image and `docker/compose.yml` set `TRANSPORT_MODE=http` and `HTTP_HOST=0.0.0.0`, so these
defaults do not apply to them; set `TRANSPORT_MODE=http,amqp` to run AMQP there.

## Built-in plugin settings

Variables that one built-in plugin reads, other than the paths and the key above.

| Variable                              | Default                      | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                        | Read at                                                                                          |
| ------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `OPENAPI_BRIDGE_CONFIG`               | unset                        | openapi-bridge's configuration, as inline JSON: `{"specs": [{"apiId": "...", "url": "..."}]}`, each spec naming a `url` or a `file`. Unset or empty means no specs. Malformed JSON, or a spec without `apiId` or a source, fails the plugin's activation with a message naming this variable. The other settings of a spec are [below](#openapi-bridge-specs).                                                                                      | `plugins/src/openapi-bridge/src/config.ts` `loadBridgeConfig`                                    |
| `ZABBIX_BASE_URL`                     | `http://localhost:8080`      | The Zabbix frontend, used when a tool call passes no `baseUrl`. It also pins `ZABBIX_USERNAME` and `ZABBIX_PASSWORD`: a call that uses either of them may only reach this URL, and a `baseUrl` that differs once normalised (another origin, path or query) is refused before anything is sent. Userinfo and a host ending in a dot are refused, and redirects are not followed.                                                                    | `plugins/src/zabbix/src/client.ts` `resolveZabbixConfig`                                         |
| `ZABBIX_USERNAME`                     | unset                        | The Zabbix API user, used when a tool call passes no `username`, and sent only to `ZABBIX_BASE_URL`. A call with neither fails with a message naming this variable.                                                                                                                                                                                                                                                                                 | `plugins/src/zabbix/src/client.ts` `resolveZabbixConfig`                                         |
| `ZABBIX_PASSWORD`                     | unset                        | That user's password, used when a tool call passes no `password`, and sent only to `ZABBIX_BASE_URL`. A call with neither fails with a message naming this variable.                                                                                                                                                                                                                                                                                | `plugins/src/zabbix/src/client.ts` `resolveZabbixConfig`                                         |
| `MCP_OD_FETCH_PUBLIC_ONLY`            | off                          | Boolean. On, `mcp_od_net_wget` connects only to public internet addresses. The address is checked when each connection is made, redirects included, so a name that resolves to a private, loopback, link-local or otherwise reserved address is refused. The other net-utils tools are not affected.                                                                                                                                                | `plugins/src/net-utils/src/tools.ts`, on every call                                              |
| `MCP_OD_MAX_SCAN_ADDRESSES`           | `4096`                       | How many addresses one nmap call may cover, over all its targets. A hostname counts as one. A value other than a whole number from 1 to 999999999 makes every nmap call fail with a message naming this variable.                                                                                                                                                                                                                                   | `plugins/src/nmap/src/tools.ts`, on every call                                                   |
| `MCP_OD_NMAP_ALLOW_T5`                | off                          | Boolean. On, the nmap tools accept `timing_template` 5, nmap's fastest template, which can overload a network and miss open ports.                                                                                                                                                                                                                                                                                                                  | `plugins/src/nmap/src/tools.ts`, on every call                                                   |
| `MCP_OD_MAX_SNMP_DISCOVERY_ADDRESSES` | `256`                        | How many addresses one call to `mcp_od_snmp_discover` or `mcp_od_snmp_network_topology` may cover, network and broadcast address included. 256 is a /24, and 4096, the most it can be set to, a /20. Any other value makes both tools fail with a message naming this variable. A large range of silent addresses can run into the 10 minutes one such call may take; it then fails.                                                                | `plugins/src/snmp/src/tools.ts`, on every call                                                   |
| `MCP_OD_MAX_RESULT_BYTES`             | `4194304`                    | The largest result, in bytes, that an nmap or SNMP tool returns, counted as it is sent. The json format carries its data twice. A result that would be larger is cut and says so. From 65536 to 67108864. Any other value makes every call to these tools fail with a message naming this variable, except creating and closing an SNMP session.                                                                                                    | `plugins/src/nmap/src/result-limit.ts` and `plugins/src/snmp/src/result-limit.ts`, on every call |
| `MCP_OD_SNMP_IN_CONTAINER`            | unset                        | Decides, once, when the snmp plugin loads, where it runs the Net-SNMP commands. `1`, `true`, `yes` or `on`: directly. `0`, `false`, `no` or `off`: as on a host, below. Case and surrounding whitespace are ignored. Unset or empty, the plugin probes `/.dockerenv` and `/proc/1/cgroup`, and runs the commands directly when either shows a container or either cannot be read. Any other value is ignored with a warning, and the probes decide. | `plugins/src/snmp/src/tools.ts` `detectContainerEnvironment`                                     |
| `MCP_OD_SNMP_DOCKER_CONTAINER`        | unset                        | On a host, the container in which the plugin runs each Net-SNMP command with `docker exec`, in place of the container the lookup below finds.                                                                                                                                                                                                                                                                                                       | `plugins/src/snmp/src/tools.ts` `resolveDockerContainerName`                                     |
| `SNMP_DOCKER_CONTAINER`               | unset                        | Alias of `MCP_OD_SNMP_DOCKER_CONTAINER`, which wins when both are set.                                                                                                                                                                                                                                                                                                                                                                              | `plugins/src/snmp/src/tools.ts` `resolveDockerContainerName`                                     |
| `MCP_OD_SNMP_DOCKER_SERVICE`          | `mcp-server`                 | The compose service the lookup searches for.                                                                                                                                                                                                                                                                                                                                                                                                        | `plugins/src/snmp/src/tools.ts`, when the module loads                                           |
| `COMPOSE_PROJECT_NAME`                | the working directory's name | The compose project the lookup searches, lowercased. Unset, it is the working directory's name, lowercased, with every character other than a letter, digit, `_` or `-` removed.                                                                                                                                                                                                                                                                    | `plugins/src/snmp/src/tools.ts` `resolveComposeProjectName`                                      |

#### Fixed limits of the network tools

These limits of the nmap, snmp and net-utils tools have no variable:

| What                                                      | Limit                                            |
| --------------------------------------------------------- | ------------------------------------------------ |
| Programs running at once, over the three plugins          | 32, and 1,024 more may wait                      |
| nmap scans running at once                                | 8; a ninth is refused                            |
| Time for one nmap scan                                    | 10 minutes                                       |
| Targets in one nmap call                                  | 32, in at most 4,096 characters                  |
| SNMP requests one discovery or topology call has running  | 16                                               |
| Time for one SNMP discovery or topology call              | 10 minutes                                       |
| Output kept from one program                              | 1 MiB; the program is then stopped               |
| Interfaces, services or processes reported for one device | 2,000                                            |
| OIDs in one SNMP call                                     | 100                                              |
| SNMP sessions open at once                                | 256, each forgotten after 10 minutes without use |
| Body returned by `mcp_od_net_wget`                        | 2 MiB                                            |

#### openapi-bridge specs

Each entry of `specs` in `OPENAPI_BRIDGE_CONFIG` takes these settings:

| Setting                      | What it does                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiId`                      | Required. Names the spec, and starts its tools' names unless `toolPrefix` is set.                                                                                                                                                                                                                                                                                 |
| `url` or `file`              | Required. The OpenAPI 3.x document, as JSON. With both, `url` is used. Redirects are not followed. The path in `file` may not contain `*`.                                                                                                                                                                                                                        |
| `baseUrl`                    | Where the tools send their requests. Required with `upstreamAuth`. Otherwise it comes from the document's first server, or from the origin of `url`.                                                                                                                                                                                                              |
| `upstreamAuth`               | The credential for the API: `{"type": "bearer", "tokenEnvVar": "..."}`, `{"type": "apikey", "headerName": "...", "keyEnvVar": "..."}` or `{"type": "basic", "usernameEnvVar": "...", "passwordEnvVar": "..."}`. It names variables and never holds the secret. The variables are read when the spec loads and on every call, and one that is not set is an error. |
| `specAuth`                   | The credential for fetching the document from `url`, in the same form. `upstreamAuth` is not sent there.                                                                                                                                                                                                                                                          |
| `allowHttp`                  | `true` allows `http` addresses for a spec with a credential. Without it they are refused, except on this host's loopback.                                                                                                                                                                                                                                         |
| `sha256`                     | The SHA-256 of the document, in hexadecimal. A document with another one is not loaded.                                                                                                                                                                                                                                                                           |
| `include`, `exclude`, `tags` | Lists that choose operations by `operationId` or tag. A path parameter that would address an operation left out is refused.                                                                                                                                                                                                                                       |
| `toolPrefix`                 | Starts the tools' names in place of `apiId`.                                                                                                                                                                                                                                                                                                                      |
| `nameCap`                    | The longest tool name, from 16 to 128. 64 by default.                                                                                                                                                                                                                                                                                                             |
| `requestTimeout`             | Milliseconds for one call, the whole answer included, from 1 to 600000. 30000 by default. In the sandbox child, where the bridge runs by default, every call ends after 60 seconds.                                                                                                                                                                               |
| `allowSlashInPathParams`     | `true` allows a slash in a path parameter, sent as `%2F`, for an API whose ids contain one.                                                                                                                                                                                                                                                                       |

A document may have at most 16 MiB and 2,000 operations after the filters, has to arrive within 20
seconds, and may not expand to more than 250,000 values, or nest
more than 100 levels, once its references are resolved. An API's
answer may have at most 8 MiB. A result holds the answer twice, as text and as structured content, and
may have at most 20 MiB from [the sandbox child](PLUGIN_SANDBOXING.md#limits-on-what-the-child-sends),
so a large answer made of many short values can be refused below 8 MiB. A spec that cannot be loaded does not stop the others, and
`openapi_bridge_status` lists it with the reason, along with every operation that got no tool.

openapi-bridge runs in the sandbox child by default, and the child receives `OPENAPI_BRIDGE_CONFIG`
and the variables its `upstreamAuth` and `specAuth` entries name
([What the child is granted](PLUGIN_SANDBOXING.md#what-the-child-is-granted)).

A Zabbix tool call, its login included, ends after 45 seconds, and an answer from Zabbix may have at
most 16 MiB. Lower `limit` or narrow the filter for a query that takes longer or returns more.

The nmap, snmp and net-utils plugins give the programs they run a short list of variables, not the
server's environment: `PATH`, `HOME`, the language and time zone settings, and on Windows the
variables a program needs to start. `docker` also gets Docker's own variables that choose the
daemon, and the Net-SNMP commands get the variables that say where their MIB files are. A variable
such as `NMAPDIR` set for the server does not reach nmap.

On a host, the snmp plugin runs each command with `docker exec` in the container
`MCP_OD_SNMP_DOCKER_CONTAINER` or `SNMP_DOCKER_CONTAINER` names, or else in the first running
container that `docker ps` finds with the compose labels for `COMPOSE_PROJECT_NAME` and
`MCP_OD_SNMP_DOCKER_SERVICE`, and with the host's own Net-SNMP binaries when there is no such
container. The plugin repeats the lookup at most once a minute for each command, so a container that starts or stops
is noticed within that time. The container needs `sh`, `env`, `kill` and `timeout`, which the image
has. They keep the container's own variables from the Net-SNMP command, and end it when its call is
cancelled or passes its deadline. The npm `docker:*` scripts run compose with the project name `docker`, so on a host,
set `COMPOSE_PROJECT_NAME=docker` for the lookup to find their `mcp-server`. With neither a
container nor the binaries, a command fails with `Unable to execute <command>`
([Troubleshooting](TROUBLESHOOTING.md#an-snmp-tool-fails-with-unable-to-execute-command)).
