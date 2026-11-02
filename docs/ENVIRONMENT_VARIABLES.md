# Environment Variables

This reference lists the environment variables that matter for the extracted 3.0 runtime as it exists in this repository.

The source of truth for core runtime parsing is `src/server.ts`. Plugin and packaging policy flags are also consumed by the typed plugin loader and plugin manager under `src/plugins/`.

## Core Runtime

- `NODE_ENV`
  - Default: `development`
  - Used for runtime mode selection and OAuth HTTPS expectations.

- `TRANSPORT_MODE`
  - Default: auto-detected.
  - Values: comma-separated `stdio`, `http`, `amqp`.
  - Auto-detection:
    - container: `http,amqp`
    - interactive local shell: `stdio`
    - otherwise: `stdio,http`

- `HTTP_PORT`
- `PORT`
  - Default: `6270`
  - `HTTP_PORT` wins over `PORT`.

- `HTTP_HOST`
  - Default: `0.0.0.0`

- `TRUST_PROXY`
  - Default: `loopback`
  - Which upstream hops may set `X-Forwarded-Proto`. Express ignores that header
    unless this is configured, and OAuth's `requireHttps` check reads
    `request.protocol` — so behind a TLS-terminating proxy every request would
    otherwise fail with `400 HTTPS required for OAuth protected resources`.
  - Accepts any Express trust-proxy value (`loopback`, a CIDR, a hop count).
    Set to `false` to disable when nothing fronts the server: trusting the
    header from a direct client would let it claim HTTPS it does not have.
  - See the OAuth deployment guide under docs/ for the tunnel setup.

- `LOG_LEVEL`
  - Default: `info`

- `DATA_DIR`
  - Default: `data`
  - Used by the typed plugin database and other local state.

- `PLUGINS_ROOT`
  - Default: `plugins`
  - Runtime plugin root. In Docker this is typically mounted at `/home/mcpuser/plugins`.

## HTTP And OAuth

The extracted 3.0 HTTP transport exposes streamable MCP over `/mcp`, plus `/` and `/health`.

- `OAUTH_ENABLED`
  - Default: `false`

- `OAUTH_REALM`
  - Default: `mcp-open-discovery-3`

- `OAUTH_PROTECTED_ENDPOINTS`
  - Default: `/mcp`
  - Comma-separated list.

- `OAUTH_SUPPORTED_SCOPES`
  - Default: `mcp:read mcp:tools mcp:resources`
  - Space-separated list.

- `OAUTH_AUTHORIZATION_SERVER`
  - Default: unset

- `OAUTH_INTROSPECTION_ENDPOINT`
  - Default: unset

- `OAUTH_CLIENT_ID`
  - Default: unset

- `OAUTH_CLIENT_SECRET`
  - Default: unset

- `OAUTH_RESOURCE_SERVER_URI`
- `OAUTH_AUDIENCE` — expected `aud` on an access token. **Unset means the audience is not validated**, so any token the same authorization server issued for a different resource is accepted. Requires a Keycloak audience mapper; the installer provisions one and verifies it by read-back before setting this.
- `OAUTH_VALIDATE_ISSUER` — validate `iss` against `OAUTH_AUTHORIZATION_SERVER`. Default `true`; needs no upstream configuration.
  - Default: `http://localhost:<HTTP_PORT>`

- `OAUTH_TOKEN_CACHE_TTL`
  - Default: `300`
  - Seconds.

## AMQP Transport

- `AMQP_ENABLED`
  - Default: `true`
  - Set to `false` to disable the AMQP transport even when selected.

- `AMQP_URL`
  - Default: `amqp://guest:guest@localhost:5672`

- `AMQP_EXCHANGE`
  - Default: `mcp-open-discovery-3.notifications`

- `AMQP_QUEUE_PREFIX`
  - Default: `mcp-open-discovery-3.discovery`

- `AMQP_PREFETCH_COUNT`
  - Default: `1`

- `AMQP_RECONNECT_DELAY`
  - Default: `5000`
  - Milliseconds.

- `AMQP_MAX_RETRY_ATTEMPTS`
  - Default: `10`

- `AMQP_MESSAGE_TTL`
  - Default: `3600000`
  - Milliseconds.

- `AMQP_QUEUE_TTL`
  - Default: `7200000`
  - Milliseconds.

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
  - Default: enabled behavior.
  - Set to `false` to force a multiplier of `1`.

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
  - Built-in first-party plugins are exempt on every path. They are compiled from in-repo source
    and the eleven install unsigned at each boot; enforcement must not brick their bootstrap.
  - `PLUGIN_REQUIRE_SIGNED` is an alias read at the same place; either being truthy is enough.

- `PLUGIN_ALLOW_RUNTIME_DEPS`
  - Default: `false`

- `STRICT_CAPABILITIES`
  - Default: `false`

- `STRICT_INTEGRITY`
  - Default: `false`

- `STRICT_SBOM`
  - Default: `false`
  - This remains a policy flag for packaging workflows even though the extracted repo keeps the default suite narrow.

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
  - `zabbix` is accepted but **unmeasured**: the child does not inherit the host's
    `--use-system-ca`, so an internal CA the host trusts may be refused inside the child, and that
    also lands at first tool call rather than at activation.
  - Changing this changes the child's grant set, which is fixed at spawn, so it takes effect at
    the next start (or an explicit grant refresh) — never on a running child.
  - **If the child cannot start, the server does not start.** That is deliberate: a routed plugin
    silently falling back into the host process would turn a boundary failure into a silent
    downgrade. The host aborts with a `SandboxStartupError`, which quotes the child's own
    stderr — the actual cause, e.g. `Cannot find module .../child-host.js` for a partial build, or
    `Access to this API has been restricted` for a grant that does not cover the deployment's
    layout — and names `MCPOD_SANDBOX_TIER=off`. Setting `off` is the supported way to get booted
    while the cause is fixed; it is not a fix, because it disables the boundary.

- `PLUGIN_ALLOW_NATIVE`
  - Default: `false`
  - Allows native addon requires only when explicitly enabled.
  - Also required before an **installed** (non-builtin) plugin may declare `hostDependencies`, which
    binds it to the server's own native addon (today only `better-sqlite3`). That check runs in
    `verifyPluginBundle` before any plugin code loads, and it refuses the bundle naming this flag.
    Builtins are exempt. See the plugin authoring guide in this directory, section "Native Addons
    Are Bound To The Host, Never Vendored".

- `SCHEMA_PATH`
  - Optional override for manifest-schema resolution.
  - Default runtime path is the repo-local schema under `docs/mcp-od-marketplace/specs/schemas/`.

- `DEBUG_REGISTRY`
  - Default: off

- `PLUGIN_TRUSTED_KEY_IDS`
  - Optional list of trusted signing-key identifiers.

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

The extracted repo still includes built-in plugins that may rely on service-specific environment variables or credential-backed configuration. Keep those values repo-local and environment-specific.

Common examples used by the local Docker lab include:

- `ZABBIX_BASE_URL`
- `ZABBIX_USERNAME`
- `ZABBIX_PASSWORD`

Additional Proxmox, SNMP, or other integration-specific values should be treated as deployment-local settings, not repository defaults.

## Security-Sensitive Flags

These control authentication, credential storage, and plugin-trust behavior. Review them before any non-local deployment.

- `MCPOD_SANDBOX_TIER` — Documented in full under "Plugin Policy And Packaging" above. It is listed here because it decides which plugins run behind a boundary Node enforces and which run in the server process: `off` puts all eleven built-ins back in-process, which is a reduction in enforcement, not a tuning knob.
- `OAUTH_ALLOW_DEV_TOKENS` — Off by default. When `true`, any bearer token prefixed `mcp_` is accepted as a full-scope development token. NEVER enable this in an exposed or production environment (read at `src/runtime/oauth.ts`).
- `MCP_CREDS_KEY` — Base64-encoded 32-byte master key used to encrypt the credentials and Proxmox credential stores (AES-256-GCM). If unset, a key file is generated under the data directory. Read at `plugins/src/credentials/src/store.ts`.
- `REQUIRE_SIGNATURES` / `PLUGIN_REQUIRE_SIGNED` — **Network (URL) installs only.** Documented in full under "Plugin Policy And Packaging" above; this entry is a pointer, not a second definition. A truthy value overrides `PLUGIN_ALLOW_UNSIGNED_NETWORK`, so a network install requires a verified trusted-key signature even on a deployment that turned that opt-out on. It is NOT the control over local-path installs, and leaving it off does not accept them unsigned: a plugin installed from a directory or an archive on this host is signature-verified unconditionally, with these unset, `false`, or absent. Built-in first-party plugins are exempt on every path.
- `MCP_ALLOW_RUNTIME_TRUST_ANCHOR` — Off by default. When `true`, the `mcp_od_registry_add_signing_key` tool may insert a trusted signing key at runtime and `mcp_od_registry_revoke_signing_key` may withdraw one. Revoking is gated too: a caller who can withdraw the marketplace's key can make every marketplace install fail. Prefer provisioning and retiring trust anchors out of band — `scripts/revoke-signing-key.js` revokes on the host — and leave this off in production.
- `PLUGIN_ALLOW_UNSIGNED_NETWORK` — Off by default. When `true`, plugins installed from a URL are NOT required to be signature-verified (network installs are otherwise fail-closed).
- `PLUGIN_ALLOW_NETWORK_AUTOACTIVATE` — Off by default. When `true`, an unsigned plugin installed from a URL may be auto-activated; otherwise such installs are left inactive for manual review.
- `PLUGIN_MAX_DOWNLOAD_BYTES` — Maximum size (bytes) accepted for a plugin downloaded from a URL. Defaults to 50 MB. This bounds the **compressed** bundle only; the seven limits below bound what it is allowed to expand to.

### Plugin archive expansion limits

These seven bound decompression of an untrusted plugin archive. They are read at
`src/plugins/integrity/archive-limits.ts` and enforced at every sink that expands an archive: the
manifest read, the dist-hash pass, and extraction. All are enforced _pre-authentication_ — an
http(s) install reads the manifest, hashes and extracts strictly before signature verification, so
an unauthenticated remote party picks the bytes that drive the allocation.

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

- `DATA_DIR` — Base directory for runtime data (defaults to `data`). The memory-cmdb migration source and credential stores resolve under here.
- `PLUGIN_DB_PATH` — Override path for the plugin registry SQLite database.
- `MEMORY_DB_PATH` — Override path for the memory-cmdb SQLite database (read at `plugins/src/memory-cmdb/src/store.ts`).
- `MEMORY_AUTO_SAVE` / `MEMORY_AUTO_SAVE_INTERVAL` — Control automatic persistence of the memory-cmdb store.

## Discovery Claim Export

Probe tools extract their findings as discovery claims and return a preview on every call. These
variables control whether those claims are also EXPORTED, as OpenTelemetry events, to a collector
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

Presence of either of these (set automatically by the runtime environment) makes the server default to `http,amqp` transports when `TRANSPORT_MODE` is unset:

- `DOCKER_CONTAINER`
- `KUBERNETES_SERVICE_HOST`

## Plugin Integration Vars

- `MARKETPLACE_URL` / `MARKETPLACE_TOKEN` — Optional marketplace endpoint + token for plugin-manager marketplace operations. `MARKETPLACE_URL` is the marketplace origin plus any mount prefix, NOT including /api.
- `MCP_OD_SNMP_DOCKER_SERVICE` / `COMPOSE_PROJECT_NAME` — Used by the SNMP plugin to resolve the SNMP agent Docker service in the local lab.
- `SANDBOX_AVAILABLE` — Operator assertion that a sandbox exists, consumed only by the
  `sandbox-required` dependency policy. It enforces nothing on its own.
- `SCHEMA_PATH` — Path to the vendored plugin manifest v2 JSON schema. Nothing in OD validates a manifest against it; the marketplace plugin's status output only echoes the value.

> Reserved (declared historically but not read by the current runtime): `DEBUG_REGISTRY`, `PLUGIN_TRUSTED_KEY_IDS`. These have no effect and may be removed in a future release.

## Not Yet Carried Forward From Legacy Docs

The legacy top-level repo documented additional HTTP variables such as session TTL and Origin allowlists. Those are intentionally not listed here because the extracted 3.0 typed HTTP transport does not currently parse or enforce them as first-class runtime settings.

When that functionality is ported into `src/transports/core/streamable-http-transport.ts` and wired through `src/server.ts`, this reference should be expanded.
