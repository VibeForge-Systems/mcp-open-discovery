# Environment Variables

This reference lists the environment variables the runtime in this repository reads.

`src/server.ts` (`createAppConfig()`) is the source of truth for transport, HTTP, OAuth, AMQP and discovery-claim settings. Every boolean is read through one table, `src/runtime/boolean-env.ts`, described under [Boolean values](#boolean-values) below. Everything else is read where it is used, and those reads are authoritative: `TRUST_PROXY` in `src/transports/core/streamable-http-transport.ts`, `LOG_LEVEL` in `src/runtime/logging.ts`, `DATA_DIR` by each store that writes under it, and plugin-specific variables in that plugin's source under `plugins/src/`. `createAppConfig()` also copies `PLUGINS_ROOT`, `DATA_DIR` and `LOG_LEVEL` into its config object, but nothing reads those copies.

## Boolean values

Every boolean variable follows one rule:

| Value                                                    | Means                           |
| -------------------------------------------------------- | ------------------------------- |
| `1`, `true`, `yes`, `on`                                 | on                              |
| `0`, `false`, `no`, `off`                                | off                             |
| unset, or empty (`NAME=`)                                | the flag's own default          |
| anything else (`maybe`, `ture`, `enabled`, `{{NAME}}` …) | **the server refuses to start** |

Matching is case-insensitive and ignores leading and trailing whitespace, so `TRUE`, `Off` and `Yes` are accepted, and so is a value with a stray space or trailing newline around it.

**An unrecognised value is refused, not defaulted.** `createAppConfig()` checks every variable in the table below before anything else happens — before a port is bound, the sandbox child is spawned or a plugin is loaded — and exits with one message naming each bad variable, its value, and whether it turns a protection on or relaxes one. This applies to plugin-owned flags too: `MCP_ALLOW_RUNTIME_TRUST_ANCHOR=ture` stops the boot rather than surfacing at the first trust-store call. The refusal is deliberate in both directions. For a flag that enables a protection, a default would silently leave the protection off; for a flag that relaxes one, a typo must not decide either way. It also catches a hand-copied `server.env.template` whose `{{PLACEHOLDER}}` was never filled in, which used to boot with OAuth off.

**Empty means the default, not off.** An env-file line `OAUTH_VALIDATE_ISSUER=` or a compose `${VAR:-}` means "not set". Reading it as off would let an empty line disable a protection that defaults on.

| Variable                            | Default | Effect of on                                                      |
| ----------------------------------- | ------- | ----------------------------------------------------------------- |
| `OAUTH_ENABLED`                     | off     | turns a protection on: bearer tokens required on `/mcp`           |
| `OAUTH_VALIDATE_ISSUER`             | **on**  | turns a protection on: `iss` checked                              |
| `REQUIRE_SIGNATURES`                | off     | turns a protection on: network installs need a signature          |
| `PLUGIN_REQUIRE_SIGNED`             | off     | alias of `REQUIRE_SIGNATURES`; either on is enough                |
| `STRICT_CAPABILITIES`               | off     | turns a protection on: capability mismatch fails activation       |
| `PLUGIN_STRICT_CAPABILITIES`        | off     | alias of `STRICT_CAPABILITIES`; either on is enough               |
| `STRICT_INTEGRITY`                  | off     | turns a protection on: dependency and checksum coverage required  |
| `OAUTH_ALLOW_DEV_TOKENS`            | off     | relaxes a protection: unverified `mcp_` tokens accepted           |
| `PLUGIN_ALLOW_UNSIGNED_NETWORK`     | off     | relaxes a protection: unsigned URL installs allowed               |
| `PLUGIN_ALLOW_NETWORK_AUTOACTIVATE` | off     | relaxes a protection: unsigned URL installs auto-activate         |
| `PLUGIN_ALLOW_RUNTIME_DEPS`         | off     | relaxes a protection: plugins may require external modules        |
| `PLUGIN_ALLOW_NATIVE`               | off     | relaxes a protection: plugins may load or bind native addons      |
| `SANDBOX_AVAILABLE`                 | off     | relaxes a protection: `sandbox-required` plugins may load         |
| `MCP_ALLOW_RUNTIME_TRUST_ANCHOR`    | off     | relaxes a protection: MCP callers may add and revoke trusted keys |
| `CLAIMS_ENABLED`                    | off     | relaxes a protection: discovery claims may leave this host        |
| `AMQP_ENABLED`                      | **on**  | operational: AMQP transport available                             |
| `AMQP_AUTO_RECOVERY`                | **on**  | operational: AMQP transport is rebuilt after it closes            |
| `AMQP_EXPONENTIAL_BACKOFF`          | **on**  | operational: off pins `AMQP_RECOVERY_BACKOFF_MULTIPLIER` to `1`   |
| `MEMORY_AUTO_SAVE`                  | **on**  | operational: memory-cmdb persists on an interval                  |

**Not booleans under this rule**, though some accept a word that looks like one: `TRUST_PROXY` (an Express trust value; exactly `false` disables it), `MCPOD_SANDBOX_TIER` (`off` is a keyword), `TRANSPORT_MODE`, `NODE_ENV` (only `production` has an effect), `STRICT_SBOM` (has no effect and is not checked at boot), and the container-detection variables, which count as set when present at all.

**Upgrading from a release that parsed these differently:** a value that used to be silently read one way may now read the other way, or stop the boot.

- `OAUTH_ENABLED=1`, `yes`, `on` or `TRUE` now **turns OAuth on**. These used to leave `/mcp` unauthenticated. If the introspection endpoint is not configured, every `/mcp` request is then refused with `401`.
- `yes` and `on` now turn on the relaxation flags too, including `OAUTH_ALLOW_DEV_TOKENS`, `MCP_ALLOW_RUNTIME_TRUST_ANCHOR` and `CLAIMS_ENABLED`, which used to accept only `1`/`true`. An operator who wrote `yes` meant on; check that you did.
- `0`, `no` and `off` now turn off `AMQP_ENABLED`, `AMQP_AUTO_RECOVERY`, `AMQP_EXPONENTIAL_BACKOFF` and `MEMORY_AUTO_SAVE`, which used to stay on for anything but the exact string `false`.
- Any value outside the table above stops the boot. Before upgrading, check every boolean in your env file is one of the eight accepted words or empty.

## Core Runtime

- `NODE_ENV`
  - Default: `development`
  - Its only effect: exactly `production` makes OAuth refuse requests whose `request.protocol` is not `https`. See `TRUST_PROXY`.

- `TRANSPORT_MODE`
  - Default: auto-detected.
  - Values: comma-separated `stdio`, `http`, `amqp`.
  - Auto-detection:
    - container: `http,amqp`
    - interactive local shell: `stdio`
    - otherwise: `stdio,http`
  - Entries are trimmed and case-insensitive. Unrecognised entries are dropped without a warning; if none survives, the server refuses to start (`No transports could be started`).

- `HTTP_PORT`
- `PORT`
  - Default: `6270`
  - `HTTP_PORT` wins over `PORT`.
  - In a container, leave it at `6270` unless you change the health checks and the port mapping with it. The image's and `docker/compose.yml`'s health checks probe `http://localhost:6270/health`, and compose publishes `6270:6270`, so any other value leaves the container unhealthy and unreachable on the published port.

- `HTTP_HOST`
  - Default: `0.0.0.0`

- `TRUST_PROXY`
  - Default: `loopback` (also when set to an empty string).
  - Which upstream hops may set `X-Forwarded-Proto`. Express ignores that header
    unless this is configured, and with `NODE_ENV=production` OAuth's `requireHttps`
    check reads `request.protocol` — so behind a TLS-terminating proxy every request
    would otherwise fail with `400 HTTPS required for OAuth protected resources`.
  - The value reaches Express as a string: a comma-separated list of IP addresses,
    CIDR ranges, or the names `loopback`, `linklocal`, `uniquelocal`. A hop count is
    **not** supported — `1` is read as the address `0.0.0.1` and trusts nothing, not even
    loopback — and `true` is not a valid value: the HTTP transport fails to start with
    `invalid IP address: true`.
  - Set to exactly `false` to disable when nothing fronts the server: trusting the
    header from a direct client would let it claim HTTPS it does not have.
  - See the OAuth deployment guide under docs/ for the tunnel setup.

- `LOG_LEVEL`
  - Default: `info`
  - Values: `debug`, `info`, `notice`, `warning`, `error`, `critical`, `alert`, `emergency`. Anything else, including `warn`, is ignored and `info` is used.
  - Sets the minimum level of the MCP log notifications (`notifications/message`) sent to clients. It does not filter the server's own stderr log, which always carries every level. A client's `logging/setLevel` request replaces this default for the whole process.

- `DATA_DIR`
  - Default: `<app>/data`, where `<app>` is the app root (see [Paths and the working directory](#paths-and-the-working-directory)).
  - Used by the typed plugin database and other local state.

- `PLUGINS_ROOT`
  - Default: `<app>/plugins`
  - Where installed (non-built-in) plugins are unpacked, under `<PLUGINS_ROOT>/.installed/`. Built-in plugins always load from `<app>/plugins/src`, whatever this is set to. The Docker image sets it to `/home/mcpuser/plugins`, a named volume.

### Paths and the working directory

The server does not depend on the directory it is started from. It finds its own tree, the **app root** (the directory holding `dist-ts/`, `plugins/src/` and `tools/`), from the location of its compiled modules (`src/runtime/app-root.ts`). An MCP client can therefore launch `node /path/to/mcp-open-discovery/dist-ts/src/main.js` from any directory, with no `cwd` setting and no `cd` wrapper.

- **Read from the app root, never overridable:** the built-in plugin sources (`<app>/plugins/src`), the database schema (`dist-ts/src/plugins/db/schema.sql`, falling back to `<app>/src/...` when running the source tree) and the dependency allowlist (`<app>/tools/plugins/allowlist-deps.json`). These ship with the server, and nothing writes to them.
- **Defaults that follow the app root, overridable:** `DATA_DIR` (`<app>/data`) and `PLUGINS_ROOT` (`<app>/plugins`). Until this was changed they defaulted to `<cwd>/data` and `<cwd>/plugins`. For every launcher that runs from the app root (the container, whose `WORKDIR` is the app root, and npm scripts in a checkout) those are the same directories, so nothing moves. The systemd install sets both variables explicitly in its env file, so it is unaffected either way.
- **Why the defaults follow the install rather than the working directory.** A cwd default turns every client that launches the server from somewhere new into a new, empty state directory, and a client launching from `/` would have the server try to create `/data` and `/plugins`. State belongs to the installation. **The cost:** when the app tree is not writable by the user running the server (a root-owned `/opt` checkout, or a read-only image layer), set `DATA_DIR`, and `PLUGINS_ROOT` if you install marketplace plugins, to a writable directory. That is what the systemd unit already does.
- **Values you set are used as given.** A relative `DATA_DIR` or `PLUGINS_ROOT` is still resolved against the working directory, like any other relative path an operator supplies. Only the defaults moved.
- **One answer for every reader.** Several built-in plugins compute their own `DATA_DIR` fallback inside their bundles. At startup the server writes the resolved `DATA_DIR` and `PLUGINS_ROOT` into its own environment, only when they are unset, so those plugins land in the same place as the host. Sandboxed plugin processes are unaffected: `DATA_DIR` is withheld from them, and `PLUGINS_ROOT` is not passed.
- **No built-ins means no server.** If `<app>/plugins/src` is missing, or holds no plugin with an `mcp-plugin.json`, the server refuses to start. It exits non-zero, logs at `ERROR`, and names the directory it searched, the app root and the working directory. Before this change, it started and served only the two host-registered claim tools.
- The startup log line `Starting typed MCP Open Discovery runtime` reports `appRoot`, `builtinSourceRoot`, `dataDir` and `pluginsRoot`, and lists under `defaulted` whichever of the last two were unset.

## HTTP And OAuth

The HTTP transport exposes streamable MCP over `/mcp`, plus `/`, `/health`, and the OAuth discovery routes `/.well-known/oauth-protected-resource`, `/oauth-metadata` and `/.well-known/oauth-authorization-server`, which are served whether or not OAuth is enabled. None of these paths is configurable.

- `OAUTH_ENABLED`
  - Default: `false`
  - Boolean ([rule above](#boolean-values)): `1`, `true`, `yes` and `on` enable OAuth; an unrecognised value refuses the boot rather than leaving `/mcp` unauthenticated. `GET /health` reports the effective value under `oauth.enabled`.

- `OAUTH_REALM`
  - Default: `mcp-open-discovery-3`

- `OAUTH_PROTECTED_ENDPOINTS`
  - Default: `/mcp`
  - Comma-separated list.
  - **Advisory only; nothing enforces it.** It is reported in the `oauth` field of
    `GET /health` and has no other effect. What OAuth protects is fixed: the `/mcp`
    mount. Listing another path here does not protect it.

- `OAUTH_SUPPORTED_SCOPES`
  - Default: `mcp:read mcp:tools mcp:resources`
  - Space-separated list.

- `OAUTH_AUTHORIZATION_SERVER`
  - Default: unset
  - The issuer URL: advertised in the protected-resource metadata, the target of the `/.well-known/oauth-authorization-server` redirect (`404` when unset), and the value `iss` is checked against. It is not used to find the introspection endpoint.

- `OAUTH_INTROSPECTION_ENDPOINT`
  - Default: unset
  - RFC 7662 endpoint every bearer token is validated against; there is no local JWT validation. **With OAuth enabled and this unset, every request to `/mcp` is refused with `401`** (unless `OAUTH_ALLOW_DEV_TOKENS` is on).

- `OAUTH_CLIENT_ID`
- `OAUTH_CLIENT_SECRET`
  - Default: unset
  - Sent as HTTP Basic credentials to the introspection endpoint, only when both are set.

- `OAUTH_RESOURCE_SERVER_URI`
  - Default: `http://localhost:<HTTP_PORT>`
  - This server's public URL, advertised as `resource` in the protected-resource metadata. Not used to validate tokens; see `OAUTH_AUDIENCE`.

- `OAUTH_AUDIENCE`
  - Default: unset
  - Expected `aud` on an access token. **Unset means the audience is not validated**, so any token the same authorization server issued for a different resource is accepted. When set, a token with no `aud` is refused. Requires a Keycloak audience mapper; the installer provisions one and verifies it by read-back before setting this.

- `OAUTH_VALIDATE_ISSUER`
  - Default: `true`
  - Validates `iss` against `OAUTH_AUTHORIZATION_SERVER`; any off value (`0`, `false`, `no`, `off`) disables it, and an empty value keeps it on. Needs no upstream configuration, but checks nothing while `OAUTH_AUTHORIZATION_SERVER` is unset, and accepts a token whose introspection response omits `iss` (RFC 7662 makes it optional); a present-and-different `iss` is refused.

- `OAUTH_TOKEN_CACHE_TTL`
  - Default: `300`
  - Seconds. How long a successful introspection result is cached, **used only when the response carries no `exp`**. When it carries `exp` (Keycloak's does), the result is cached until the token expires, so lowering this does not shorten how long a revoked token stays accepted.

## AMQP Transport

A non-`amqp://`/`amqps://` URL, or a value below the minimums stated below, makes the transport constructor throw: the AMQP transport does not start, and the recovery loop (the `AMQP_RECOVERY_RETRY_INTERVAL` and `AMQP_RECOVERY_MAX_RETRIES` settings below) retries the same invalid configuration, indefinitely by default. `AMQP_ENABLED`, `AMQP_AUTO_RECOVERY` and `AMQP_EXPONENTIAL_BACKOFF` are booleans under the [one rule](#boolean-values).

- `AMQP_ENABLED`
  - Default: `true`
  - Set off (`false`, `0`, `no`, `off`) to disable the AMQP transport even when selected.
  - On starts nothing by itself: the transport runs only when `TRANSPORT_MODE` selects `amqp`.

- `AMQP_URL`
  - Default: `amqp://guest:guest@localhost:5672`

- `AMQP_EXCHANGE`
  - Default: `mcp-open-discovery-3.notifications`
  - Base name only: the topic exchange actually declared, and that clients publish to, is `<AMQP_EXCHANGE>.mcp.routing` (default `mcp-open-discovery-3.notifications.mcp.routing`). Server notifications go out on it under `mcp.server-notification.*`.

- `AMQP_QUEUE_PREFIX`
  - Default: `mcp-open-discovery-3.discovery`
  - The server consumes from one exclusive, auto-delete queue named `<AMQP_QUEUE_PREFIX>.requests.<random UUID>`, re-minted on every start and bound to `mcp.request.#` and `mcp.client-notification.#`.

- `AMQP_PREFETCH_COUNT`
  - Default: `1`
  - Minimum `1`.

- `AMQP_RECONNECT_DELAY`
  - Default: `5000`
  - Milliseconds. Fixed delay between in-place reconnect attempts after the broker connection drops. Minimum `1000`.

- `AMQP_MAX_RETRY_ATTEMPTS`
  - Default: `10`
  - In-place reconnect attempts before the transport closes and the recovery settings below take over with a fresh transport and server. Minimum `1`.

- `AMQP_MESSAGE_TTL`
  - Default: `3600000`
  - Milliseconds. Applied as `x-message-ttl` on the request queue, and as the age after which an unanswered request's reply route is dropped.

- `AMQP_QUEUE_TTL`
  - Default: `7200000`
  - Milliseconds. Applied as `x-expires` on the request queue.

- `AMQP_AUTO_RECOVERY`
  - Default: `true`

- `AMQP_RECOVERY_RETRY_INTERVAL`
- `AMQP_RETRY_INTERVAL`
  - Default: `30000`
  - `AMQP_RECOVERY_RETRY_INTERVAL` is preferred; `AMQP_RETRY_INTERVAL` is the fallback alias.

- `AMQP_RECOVERY_MAX_RETRIES`
  - Default: `-1`
  - `-1` means unlimited retries.

- `AMQP_RECOVERY_BACKOFF_MULTIPLIER`
  - Default: `1.5`

- `AMQP_EXPONENTIAL_BACKOFF`
  - Default: `true`
  - Set off to force a multiplier of `1`.

- `AMQP_RECOVERY_MAX_RETRY_INTERVAL`
- `AMQP_MAX_RETRY_INTERVAL`
  - Default: `300000`
  - `AMQP_RECOVERY_MAX_RETRY_INTERVAL` is preferred; `AMQP_MAX_RETRY_INTERVAL` is the fallback alias.

## Plugin Policy And Packaging

- `REQUIRE_SIGNATURES`
- `PLUGIN_REQUIRE_SIGNED`
  - Default: `false`
  - **Network (URL) installs only.** A plugin installed from a local path — a directory or an
    archive on this host — is signature-verified against the trusted-key store unconditionally:
    with these unset, set to `false`, or absent from the environment entirely. No environment
    variable re-opens that path. Enforced in `performInstall`
    (`src/plugins/plugin-manager.ts`) and pinned by
    `testing/test_local_install_requires_signature.js`.
  - What a truthy value (`1`, `true`, `yes`, `on`) does is override
    `PLUGIN_ALLOW_UNSIGNED_NETWORK`: a network install then requires a verified signature even on
    a deployment that turned that opt-out on. With `PLUGIN_ALLOW_UNSIGNED_NETWORK` off — the
    default — network installs already require one, so setting this changes nothing.
  - Built-in first-party plugins are exempt on every path. They are compiled from in-repo source,
    install unsigned at the first boot that finds them and activate at every boot; enforcement must
    not brick their bootstrap.
  - `PLUGIN_REQUIRE_SIGNED` is an alias read at the same place; either being truthy is enough.
    `mcp_od_store_security_report` reports the same effective value under `REQUIRE_SIGNATURES`.

- `PLUGIN_ALLOW_RUNTIME_DEPS`
  - Default: `false`
  - Truthy (`1`, `true`, `yes`, `on`) lets a plugin require a non-core, non-relative module, and is required for `dependenciesPolicy` `external-allowed` or `external-allowlist`. Off, any such `require` fails the plugin's activation.

- `STRICT_CAPABILITIES`
- `PLUGIN_STRICT_CAPABILITIES`
  - Default: `false`
  - Truthy (`1`, `true`, `yes`, `on`) turns a mismatch between the tools, resources and prompts a manifest declares and those the plugin actually registers into an activation failure; off, it is only logged.
  - `PLUGIN_STRICT_CAPABILITIES` is an alias read at the same place; either being truthy is enough.

- `STRICT_INTEGRITY`
  - Default: `false`
  - Truthy (`1`, `true`, `yes`, `on`) has three effects. It requires an `integrity` on every `externalDependencies` entry of an `external-allowlist` plugin. It refuses, instead of warning about, a runtime dependency missing from `tools/plugins/allowlist-deps.json`. And it makes `mcp_od_store_verify` report files a `coverage: all` manifest leaves without checksums.

- `STRICT_SBOM`
  - Default: `false`
  - **Has no effect.** Nothing enforces an SBOM; the value is only echoed by `mcp_od_store_list_policies`. Because it does nothing, it is not parsed as a boolean and not checked at boot.

- `SANDBOX_AVAILABLE`
  - Default: `false`
  - Required by `sandbox-required` dependency policy.
  - This is an operator assertion, not a measurement. Setting it creates no sandbox and changes
    no enforcement; it only lets a plugin declaring `dependenciesPolicy: sandbox-required` load.
    No built-in plugin uses that policy. See the plugin sandboxing guide under docs/ for what is
    actually enforced. **Not related to `MCPOD_SANDBOX_TIER` below**, which is the one that really
    spawns a contained process — the similar names are a trap and the two share no code.

- `MCPOD_SANDBOX_TIER`
  - Default: `prompts,openapi-bridge` — i.e. **routing is on for those two when this is unset.**
  - Which built-in plugins are activated inside the shared sandbox child (`node --permission`)
    instead of in the server process. Read at `src/plugins/plugin-tier.ts`.
  - Accepted values: a comma-separated list of shared-tier plugin names, or one of the words
    `default` (same as unset), `off` (nothing is routed; the previous all-in-process behaviour),
    or `all` (every shared-tier plugin that can be served, which today means everything except
    `credentials` and `proxmox` — and a warning naming what was withheld).
  - The shared tier is `credentials`, `openapi-bridge`, `prompts`, `proxmox`, `zabbix`. Naming
    anything else **throws at activation** rather than silently falling back to in-process: a
    plugin an operator asked to contain, that cannot be contained, must be visibly refused.
  - `credentials` and `proxmox` are refused by name, and **not because a write grant is missing** —
    issuing one would not unblock them. The shared tier is one process with no isolation between
    co-tenants, and `MCP_CREDS_KEY` is withheld from the child, so a routed `credentials` could not
    decrypt a stored secret even with a write path; both also read and write `$DATA_DIR` on the call
    path, which the shipped grant does not cover, so routing either is an outage of credential
    storage that surfaces at first tool call. The plugin sandboxing guide under docs/ carries the
    full reason and the measurement behind it.
  - `zabbix` is accepted. The child trusts only Node's built-in CA store, so an endpoint whose CA
    only the host trusts fails at the first tool call; "TLS trust" in the plugin sandboxing guide
    under docs/ says how to run such a plugin.
  - Changing this changes the child's grant set, which is fixed at spawn, so it takes effect at
    the next start (or an explicit grant refresh) — never on a running child.
  - **If the child cannot start, a server starting for the first time does not start.** That is deliberate: a routed plugin
    silently falling back into the host process would turn a boundary failure into a silent
    downgrade. The host aborts with a `SandboxStartupError`, which quotes the child's own
    stderr — the actual cause, e.g. `Cannot find module .../child-host.js` for a partial build, or
    `Access to this API has been restricted` for a grant that does not cover the deployment's
    layout — and names `MCPOD_SANDBOX_TIER=off`. Setting `off` is the supported way to get booted
    while the cause is fixed; it is not a fix, because it disables the boundary. A server whose
    routed plugins were active when it last ran starts without them instead, as
    [Troubleshooting](TROUBLESHOOTING.md#the-shared-plugin-sandbox-child-could-not-start-so-the-server-cannot-come-up)
    describes.

- `PLUGIN_ALLOW_NATIVE`
  - Default: `false`
  - Truthy (`1`, `true`, `yes`, `on`) allows a plugin to load native (`.node`) addons.
  - Also required before an **installed** (non-builtin) plugin may declare `hostDependencies`, which
    binds it to the server's own native addon (today only `better-sqlite3`). That check runs in
    `verifyPluginBundle` before any plugin code loads, and it refuses the bundle naming this flag.
    Builtins are exempt. See the plugin authoring guide in this directory, section "Native Addons
    Are Bound To The Host, Never Vendored".

- `SCHEMA_PATH`
  - **Has no effect on validation.** Nothing in OD validates a manifest against it; `mcp_od_store_list_policies` only echoes the value (`(default)` when unset). The Docker image sets it to the vendored schema under `docs/mcp-od-marketplace/specs/schemas/`.

- `DEBUG_REGISTRY`, `PLUGIN_TRUSTED_KEY_IDS`
  - **Reserved; not read.** Setting `PLUGIN_TRUSTED_KEY_IDS` does not restrict which
    signing keys are trusted — the trust store is managed through
    `VIBEFORGE_PUBLIC_KEY_PEM`/`VIBEFORGE_PUBLIC_KEY_ID` and `scripts/revoke-signing-key.js`.

- `VIBEFORGE_PUBLIC_KEY_PEM`
  - Optional Ed25519 public key seeded into the trusted-key store at startup, under
    `VIBEFORGE_PUBLIC_KEY_ID`. Literal `\n` escapes are decoded. A key that does not parse, or is not
    Ed25519, is logged and not stored.

- `VIBEFORGE_PUBLIC_KEY_ID`
  - Default: `vibeforge-primary-v1`
  - The id the key above is trusted under. A signature is checked only against the key whose id it
    names, so this must equal the publisher's key id — for the marketplace, the `id` served at
    `GET /api/keys` (for example `vibeforge-2026-09`). The right key under the wrong id verifies
    nothing.
  - An id already in the trust store is never overwritten. Rotate by setting a new id: the old key
    stays trusted alongside it until `scripts/revoke-signing-key.js` withdraws it.

## Plugin Database And Marketplace

- `PLUGIN_DB_PATH`
  - Default: `<DATA_DIR>/plugin_store.db`
  - Often used by validation or isolated test runs.

- `MARKETPLACE_URL`
  - Default: unset
  - Used by marketplace-related plugin manager operations.
  - Shape: the marketplace origin plus any mount prefix, NOT including /api. The client appends `/api/listings` itself, and resolves download paths
    relative to this value, so a mount prefix such as `/store` must be included and a trailing
    `/api` must not.
  - Unset is not "no packages": `mcp_od_registry_list_available` reports the misconfiguration
    rather than answering with an empty catalogue.

- `MARKETPLACE_TOKEN`
  - Default: unset

## Local Service Integration Variables

Some built-in plugins rely on service-specific environment variables or credential-backed configuration. Keep those values environment-specific.

Common examples used by the local Docker lab include:

- `ZABBIX_BASE_URL`
- `ZABBIX_USERNAME`
- `ZABBIX_PASSWORD`

`ZABBIX_BASE_URL` defaults to `http://localhost:8080`; `ZABBIX_USERNAME` and `ZABBIX_PASSWORD` are required unless a tool call passes `username`/`password`.

Additional Proxmox, SNMP, or other integration-specific values should be treated as deployment-local settings, not repository defaults.

## Security-Sensitive Flags

These control authentication, credential storage, and plugin-trust behavior. Review them before any non-local deployment.

- `MCPOD_SANDBOX_TIER` — Documented in full under "Plugin Policy And Packaging" above. It is listed here because it decides which plugins run behind a boundary Node enforces and which run in the server process: `off` puts every built-in back in-process, which is a reduction in enforcement, not a tuning knob.
- `OAUTH_ALLOW_DEV_TOKENS` — Off by default. When on **and `OAUTH_INTROSPECTION_ENDPOINT` is unset**, any bearer token prefixed `mcp_` is accepted as a full-scope development token. NEVER enable this in an exposed or production environment (read at `src/runtime/oauth.ts`).
- `MCP_CREDS_KEY` — Base64-encoded 32-byte master key used to encrypt the credentials and Proxmox credential stores (AES-256-GCM). If unset, a key file is generated at `<DATA_DIR>/mcp_creds_key` (mode 0600). When set it must decode to exactly 32 bytes, and `mcp_od_credentials_rotate_key` refuses to run. Values stored by older releases in AES-256-CBC are still read, and are re-encrypted as GCM when written again or when `mcp_od_credentials_rotate_key` rotates the key file. Read at `plugins/src/credentials/src/creds-crypto.ts` (and its copy `plugins/src/proxmox/src/creds-crypto.ts`).
- `REQUIRE_SIGNATURES` / `PLUGIN_REQUIRE_SIGNED` — **Network (URL) installs only.** Documented in full under "Plugin Policy And Packaging" above; this entry is a pointer, not a second definition. A truthy value overrides `PLUGIN_ALLOW_UNSIGNED_NETWORK`, so a network install requires a verified trusted-key signature even on a deployment that turned that opt-out on. It is NOT the control over local-path installs, and leaving it off does not accept them unsigned: a plugin installed from a directory or an archive on this host is signature-verified unconditionally, with these unset, `false`, or absent. Built-in first-party plugins are exempt on every path.
- `MCP_ALLOW_RUNTIME_TRUST_ANCHOR` — Off by default. When on, the `mcp_od_registry_add_signing_key` tool may insert a trusted signing key at runtime and `mcp_od_registry_revoke_signing_key` may withdraw one. Revoking is gated too: a caller who can withdraw the marketplace's key can make every marketplace install fail. Prefer provisioning and retiring trust anchors out of band — `scripts/revoke-signing-key.js` revokes on the host — and leave this off in production.
- `PLUGIN_ALLOW_UNSIGNED_NETWORK` — Off by default. When on, plugins installed from a URL are NOT required to be signature-verified (network installs are otherwise fail-closed).
- `PLUGIN_ALLOW_NETWORK_AUTOACTIVATE` — Off by default. When on, an unsigned plugin installed from a URL may be auto-activated; otherwise such installs are left inactive for manual review.
- `PLUGIN_MAX_DOWNLOAD_BYTES` — Maximum size, in bytes, accepted for a plugin downloaded from a URL. Default `52428800` (50 MiB). A plain decimal integer: unlike the archive limits below it is parsed leniently, so a suffix is silently dropped (`64MiB` becomes 64 bytes and every download fails), and `0` or a non-number falls back to the default. This bounds the **compressed** bundle only; the seven limits below bound what it is allowed to expand to.

### Plugin archive expansion limits

These seven bound decompression of an untrusted plugin archive. They are read at
`src/plugins/integrity/archive-limits.ts` and enforced at every sink that expands an archive: the
manifest read, the dist-hash pass, and extraction. All are enforced _pre-authentication_ — an
http(s) install reads the manifest, hashes and extracts strictly before signature verification, so
an unauthenticated remote party picks the bytes that drive the allocation.

They are not archive-only. A plugin installed from a directory has its `dist/` hashed on disk under
the same per-file, total and file-count bounds (`PLUGIN_MAX_ARCHIVE_ENTRY_BYTES`,
`PLUGIN_MAX_ARCHIVE_TOTAL_BYTES`, `PLUGIN_MAX_ARCHIVE_ENTRIES`), and so is every installed plugin's
`dist/` each time it activates. Lowering one of those three below an installed plugin's size
therefore stops that plugin activating at the next boot, with a refusal that names the variable
rather than a hash mismatch.

Every value is a **plain decimal integer, in the stated unit, with no suffix**. `64MiB` is not
accepted (it used to parse as 64 _bytes_ and brick installs with a message naming neither the
variable nor the unit). A value outside the accepted range is refused rather than clamped: these
are security controls and may be tuned, not removed.

| Variable                           | Unit          | Default               | Maximum               | Bounds                                                                                                                                                                                       |
| ---------------------------------- | ------------- | --------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PLUGIN_MAX_ARCHIVE_ENTRY_BYTES`   | bytes         | `67108864` (64 MiB)   | `536870912` (512 MiB) | Largest single uncompressed entry. Also the peak memory one inflate may reach, so it is the number that decides whether a hostile archive can exhaust the host.                              |
| `PLUGIN_MAX_ARCHIVE_TOTAL_BYTES`   | bytes         | `268435456` (256 MiB) | `2147483648` (2 GiB)  | Largest total uncompressed payload **per import**. One budget spans the whole import and each entry is charged once, so this is also the ceiling on peak transient staging disk.             |
| `PLUGIN_MAX_ARCHIVE_ENTRIES`       | entries       | `20000`               | `65535`               | Central-directory record count, **directories included**. Checked before the entry list is materialised.                                                                                     |
| `PLUGIN_MAX_MANIFEST_BYTES`        | bytes         | `4194304` (4 MiB)     | `67108864` (64 MiB)   | Largest `mcp-plugin.json`. Read before identity validation and before every other limit, so it carries its own bound.                                                                        |
| `PLUGIN_MAX_ARCHIVE_PATH_DEPTH`    | segments      | `64`                  | `256`                 | Deepest single entry name, counted in `/`-separated segments. adm-zip synthesises one hidden entry object per segment prefix, so a deep name costs far more than the one record it declares. |
| `PLUGIN_MAX_ARCHIVE_PATH_PREFIXES` | entries       | `16384`               | `32768`               | Distinct directory prefixes across all entry names — the real object count adm-zip allocates, at roughly 10 KB each. Reported by neither `getEntryCount()` nor `getEntries().length`.        |
| `PLUGIN_MAX_ARCHIVE_PATH_WORK`     | segment-bytes | `33554432` (2^25)     | `268435456` (2^28)    | Sum of depth × entry-name length. Bounds the CPU spent building those prefixes, which is paid per entry even when the prefixes are shared.                                                   |

Headroom against real content, measured across the 11 committed built-ins on 2026-11-02: largest
single entry 140,924 B (476x under the per-entry default), largest archive total 3,214,509 B (83x
under), largest entry count 539 (37x under the entry-count default), deepest path 5 segments (12x
under), most distinct prefixes 14 (1,170x under), most prefix-building work 101,859 (329x under).
These maxima used to be memory-cmdb's: it vendored better-sqlite3, and its largest entry was
`deps/sqlite3/sqlite3.c` at 9.5 MB. It now binds better-sqlite3 to the host instead (see the plugin
authoring guide in this directory, "Native Addons Are Bound To The Host, Never Vendored"). The
maxima are now set by zod, which every bundle vendors, and by openapi-bridge. A third-party plugin
is likely to be larger than any of these, which is why the defaults are sized well above them.

Notes an operator tuning these needs:

- **Memory follows the per-entry cap.** One entry is inflated at a time, so
  `PLUGIN_MAX_ARCHIVE_ENTRY_BYTES` decides peak memory, whatever the entry count. Driving a
  maximum-budget hostile archive through the import path peaked at about 262 MB RSS at the default
  64 MiB, about 195 MB at 30 MiB and about 121 MB at 10 MiB. The systemd unit
  `scripts/install_ubuntu.sh` writes sets `MemoryMax=1G` as a backstop; if you raise the per-entry
  cap, raise it to roughly 3.3 times the new cap plus 60 MB (about 1.7 GB at the 512 MiB ceiling).
  `docker/compose.yml` sets no memory limit, so a container has no such backstop unless you add
  one. Each install pays this separately, and installs of different plugins can run at once (see
  [Known limitations](../SECURITY.md#known-limitations)).
- The last three exist because the entry **count** bound is bypassable from inside adm-zip.
  `readEntries()` calls `makeTemporaryFolders()` _after_ its bounded loop, which allocates one
  further entry object per distinct path prefix and then hides them from `getEntries()`. Measured:
  62 declared records carrying 194-segment paths — a 270,322-byte archive declaring 372
  uncompressed bytes — produced 12,090 objects and 158.8 MB; the same shape at 500 × 200 aborted
  the process on a V8 heap OOM under a 1 GiB cap. All three bounds are checked _before_ the entry
  list is materialised, in the same pre-flight as the entry count.
- All three catch shapes the other two miss, which is why none of them is redundant. Depth catches
  a single record 29,000 segments deep — one entry, 116 KB, and a central directory smaller than
  every built-in's. Prefixes catches 10,000 records at depth 4, which looks entirely ordinary.
  Work catches many entries sharing one deep chain, where the prefix set stays tiny and the CPU
  cost stays quadratic in depth.
- `PLUGIN_MAX_ARCHIVE_PATH_PREFIXES` is the one most likely to refuse a legitimate archive. A
  normal source tree of 19,999 files at 9 files per directory needs ~6,300 prefixes and fits
  comfortably; the same file count at 2 files per directory needs ~21,900 and is refused, because
  it would cost adm-zip roughly 420 MB of hidden objects. Raise it toward the ceiling if you have
  such a plugin and the memory to match.

- `PLUGIN_MAX_ARCHIVE_ENTRIES` counts **directory** records as well as files. An archive produced
  by `zip -r`, Info-ZIP or most GUI zip tools emits a record per directory and so roughly doubles
  its counted entries; the built-ins carry zero directory records because the producer uses
  `addLocalFile`. If you have tuned this close to your actual usage, a previously-working
  third-party plugin may start failing.
- `65535` is the maximum for `PLUGIN_MAX_ARCHIVE_ENTRIES` for a specific reason: it is the value a
  classic end-of-central-directory record holds when the real count lives in a ZIP64 record. A
  limit above it would let that escape sentinel through the pre-flight as though it were a literal
  count.
- `PLUGIN_STAGING_DIR` — Where a plugin archive unpacks before it is copied to its install
  directory. Defaults to `<DATA_DIR>/plugin-staging`. It is deliberately **not** under `/tmp`: the
  systemd unit sets `PrivateTmp=yes`, so `/tmp` is a per-unit tmpfs and staging there consumes RAM
  invisible to `df`. Orphans left by a crash are swept at startup.
- `VIBEFORGE_PUBLIC_KEY_PEM` / `VIBEFORGE_PUBLIC_KEY_ID` — The out-of-band trust anchor: an Ed25519 public key seeded into the trusted-key store at startup, and the id it is trusted under (default `vibeforge-primary-v1`). Documented in full under "Plugin Policy And Packaging" above. Together they decide which publisher's signatures this server accepts, which is why they are listed here; this is the provisioning path to prefer over `MCP_ALLOW_RUNTIME_TRUST_ANCHOR`.

## Credential & Persistence Paths

- `DATA_DIR` — Base directory for runtime data (defaults to `<app>/data`; see [Paths and the working directory](#paths-and-the-working-directory)). The memory-cmdb migration source and credential stores resolve under here.
- `PLUGIN_DB_PATH` — Override path for the plugin registry SQLite database.
- `MEMORY_DB_PATH` — Override path for the memory-cmdb SQLite database. Default `<DATA_DIR>/mcp_memory.db` (read at `plugins/src/memory-cmdb/src/store.ts`).
- `MEMORY_AUTO_SAVE` / `MEMORY_AUTO_SAVE_INTERVAL` — Automatic persistence of the memory-cmdb store: on unless `MEMORY_AUTO_SAVE` is off; interval in milliseconds, default `30000`.

## Discovery Claim Export

A probe tool can extract its findings as discovery claims and return a preview with its result;
today one tool does, `mcp_od_zabbix_host_discover`. These variables control whether those claims are also EXPORTED, as OpenTelemetry events, to a collector
off this host.

- `CLAIMS_ENABLED` — Allow `mcp_od_claims_assert` to export staged claims.
  - Default: unset (off). Extraction and the per-call preview happen regardless; this flag governs
    only whether anything leaves the host. It is off by default because enabling it grants a
    capability rather than tuning one.
- `CLAIMS_OTLP_ENDPOINT` — OTLP/HTTP base endpoint of the collector, for example
  `http://collector.internal:4318`.
  - Default: unset. `v1/logs` is resolved RELATIVE to this value, so a mount prefix such as
    `http://host:4318/otlp` is preserved rather than discarded.
- `CLAIMS_OTLP_LOGS_ENDPOINT` — A per-signal logs endpoint, used VERBATIM.
  - Default: unset. Takes precedence over `CLAIMS_OTLP_ENDPOINT`. Set this when your collector
    exposes the logs signal somewhere other than `<base>/v1/logs`.
- `CLAIMS_EXPORT_TIMEOUT_MS` — Bound on one awaited export.
  - Default: `10000`. There is no implicit timeout for an outbound request, so against an
    unresponsive collector an unbounded export would never settle and would leak its socket.

The semantic-convention version is deliberately NOT an environment variable. It is pinned in code,
because two deployments running different conventions would split one entity across them on any
attribute rename — a knob whose only effect is to break identity joins is not worth exposing. The
current pin is the version constant in `src/discovery-claims/tools.ts`, and it is emitted as
`schemaUrl` on every exported `ResourceLogs` and `ScopeLogs` so a consumer can tell which
conventions a batch was written against.

Note what that pin does and does not promise. The `host.*` alias keys the identity join depends on
(`host.id`, `host.name`, `host.mac`) are **development**-status attributes upstream, not stable
ones, so a future conventions release may rename them. The pin does not prevent that; it makes it
visible, because the `schemaUrl` a batch declares is the version its attribute names were chosen
for. MAC addresses are normalised to the IEEE RA form the registry requires for `host.mac` —
hyphen-separated octets in upper-case hex — since two spellings of one address are two entities to
anything joining on it.

Claims carry no tenant field. Tenancy belongs to the credential the collector accepts, so a claim
cannot assert which tenant it belongs to and cannot be replayed into another one.

## Container Auto-Detection

A non-empty value in any of these makes the server default to `http,amqp` transports when `TRANSPORT_MODE` is unset:

- `DOCKER_CONTAINER`
- `KUBERNETES_SERVICE_HOST`
- `container` (lowercase; set by Podman and systemd-nspawn, for example)

The shipped image (`docker/Dockerfile`) and `docker/compose.yml` set `TRANSPORT_MODE=http` explicitly, so this default does not apply to them; set `TRANSPORT_MODE=http,amqp` to run AMQP there.

## Plugin Integration Vars

- `MARKETPLACE_URL` / `MARKETPLACE_TOKEN` — Optional marketplace endpoint + token for plugin-manager marketplace operations. `MARKETPLACE_URL` is the marketplace origin plus any mount prefix, NOT including /api.
- `OPENAPI_BRIDGE_CONFIG` — JSON configuration for the openapi-bridge plugin: `{"specs": [{"apiId": "...", "url": "..."}]}`, each spec naming a `url` or a `file`. Unset or empty means no specs; malformed JSON, or a spec without `apiId` or a source, fails the plugin's activation with a message naming this variable. A spec's `upstreamAuth` names further environment variables (`tokenEnvVar`, `keyEnvVar`, `usernameEnvVar`/`passwordEnvVar`) that the bridge reads on every upstream call (read at `plugins/src/openapi-bridge/src/config.ts`).
- `MCP_OD_SNMP_DOCKER_SERVICE` / `COMPOSE_PROJECT_NAME` — Used by the SNMP plugin to resolve the SNMP agent Docker service in the local lab. `MCP_OD_SNMP_DOCKER_SERVICE` defaults to `mcp-server`; `COMPOSE_PROJECT_NAME` defaults to the working directory's name.
- `MCP_OD_SNMP_DOCKER_CONTAINER` / `SNMP_DOCKER_CONTAINER` — Name of the container in which the SNMP plugin runs each Net-SNMP command with `docker exec`, in place of the compose container it otherwise looks up. When both are set, `MCP_OD_SNMP_DOCKER_CONTAINER` wins. Read only when the plugin does not run the commands directly (see `MCP_OD_SNMP_IN_CONTAINER`); when set, the plugin uses `docker exec` even on a host that has the Net-SNMP binaries. Default: unset (read at `plugins/src/snmp/src/tools.ts`, `resolveDockerContainerName`).
- `MCP_OD_SNMP_IN_CONTAINER` — Overrides the SNMP plugin's container detection, which it does once, when it loads. `1`, `true`, `yes` or `on` makes it run the Net-SNMP commands directly. `0`, `false`, `no` or `off` makes it treat the server as running on a host: it runs each command with `docker exec` in the container named by `MCP_OD_SNMP_DOCKER_CONTAINER` or `SNMP_DOCKER_CONTAINER`, or found by the lookup, and otherwise with the host's binaries. Case and surrounding whitespace are ignored. Default: unset, in which case the plugin probes `/.dockerenv` and `/proc/1/cgroup` and runs the commands directly when either shows a container or either cannot be read. Any other value is ignored with a warning, and the probes decide (read at `plugins/src/snmp/src/tools.ts`, `detectContainerEnvironment`).
- `SANDBOX_AVAILABLE` — Operator assertion that a sandbox exists, consumed only by the
  `sandbox-required` dependency policy. It enforces nothing on its own.
- `SCHEMA_PATH` — Path to the vendored plugin manifest v2 JSON schema. Nothing in OD validates a manifest against it; the marketplace plugin's status output only echoes the value.

> Reserved (declared historically but not read by the current runtime): `DEBUG_REGISTRY`, `PLUGIN_TRUSTED_KEY_IDS`. These have no effect and may be removed in a future release.

## Not Implemented

There are no environment variables for an HTTP session TTL or an Origin allowlist: the HTTP transport implements neither, and answers CORS with `Access-Control-Allow-Origin: *`. When that functionality lands in `src/transports/core/streamable-http-transport.ts` and is wired through `src/server.ts`, this reference will list it.
