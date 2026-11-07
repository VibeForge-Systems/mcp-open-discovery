# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0-beta.1]

The first public release. The date is added when the release is tagged.

The public repository restarts the version at `1.0.0-beta.1`. Until this release the server
carried `3.0.0-alpha.1`, which was never published. Apart from the first two entries under
"Changed", what follows records that private development.

### Changed

- **The version is `1.0.0-beta.1`.**
  - **Where it is set:** `package.json` and `src/runtime/metadata.ts`, which feed `serverInfo.version`,
    `GET /` and `/health`, plus the image's version label.
  - **The display name drops "3.0".** It is now `MCP Open Discovery Server`, at `GET /`, in the image
    title, in the Keycloak client's display name and in the systemd unit description.
  - **Wire identifiers are unchanged.** These still carry the old generation name, because OAuth
    clients and AMQP bindings are registered against them:
    - the Keycloak realm and client `mcp-open-discovery-3`;
    - the AMQP exchange and queue prefix;
    - the package name;
    - the local image tag.
  - **Version lines moved.** `SECURITY.md`'s supported-versions table now covers the 1.0
    pre-release line.
- **The README is rewritten for the public release.**
  - **The marketplace leads.** It comes before the security model, with the four steps that connect
    a server to `https://www.mcp-open-discovery.com`.
  - **New sections:** a per-plugin inventory, a stdio client configuration, community and commercial
    support, and the licence boundary between this repository and the marketplace service.
  - **The stdio configuration launches the server from the repository directory.** Started from any
    other working directory, the server finds no built-in plugins and serves two tools.
- **Every boolean environment variable is parsed by one rule, and a value it cannot read stops the
  server from starting.** On is `1`, `true`, `yes` or `on`; off is `0`, `false`, `no` or `off`;
  case-insensitive and trimmed; unset or empty is the flag's default. Anything else is refused at
  boot with a message naming each bad variable and its value, before a port is bound or a plugin
  loaded. That includes plugin-owned flags (`MCP_ALLOW_RUNTIME_TRUST_ANCHOR`, `MEMORY_AUTO_SAVE`).
  See `docs/ENVIRONMENT_VARIABLES.md`, "Boolean values".
  - Four dialects used to coexist. The one that failed open: `OAUTH_ENABLED` was on only for the
    exact lowercase string `true`, so `1`, `yes`, `on` and `TRUE` left `/mcp` unauthenticated while
    `scripts/server.env.template` told operators booleans accepted them. **They now turn OAuth on.**
  - `yes` and `on` now also turn on `OAUTH_ALLOW_DEV_TOKENS`, `MCP_ALLOW_RUNTIME_TRUST_ANCHOR` and
    `CLAIMS_ENABLED`, which used to accept only `1`/`true`.
  - `0`, `no` and `off` now turn off `AMQP_ENABLED`, `AMQP_AUTO_RECOVERY`, `AMQP_EXPONENTIAL_BACKOFF`
    and `MEMORY_AUTO_SAVE`, which used to stay on for anything but the exact string `false`.
  - **Upgrade check:** a deployment whose env file holds any other value for one of these variables
    will not start until it is corrected. A hand-copied `server.env.template` with an unfilled
    `{{OAUTH_ENABLED}}` used to boot with OAuth off; it now refuses.
  - `mcp_od_store_security_report` reports `REQUIRE_SIGNATURES` as enforced: on when either it or
    `PLUGIN_REQUIRE_SIGNED` is on. It used to read `REQUIRE_SIGNATURES` alone, as `1`/`true` only.
    `STRICT_CAPABILITIES` likewise folds in `PLUGIN_STRICT_CAPABILITIES`, now documented.
  - `createAppConfig()` no longer copies `REQUIRE_SIGNATURES`, `PLUGIN_ALLOW_RUNTIME_DEPS`,
    `STRICT_CAPABILITIES` and `STRICT_INTEGRITY` into config fields nothing read.
- **Republished as [VibeForge-Systems/mcp-open-discovery](https://github.com/VibeForge-Systems/mcp-open-discovery), with
  rewritten history.** Burned credentials, a third party's tenant hostname, a lab address and
  internal-only documents were removed from every commit, superseded plugin bundles were stripped
  from history, and author identities were mapped to the project account. Every self-reference
  points at the new repository, and commit ids quoted inside files were remapped to the rewritten
  history (one is kept in a plugin source comment, whose bundle would otherwise need rebuilding).
- Licensing is declared for every file in `REUSE.toml` (REUSE 3.3, `reuse lint` clean), with the
  license texts in `LICENSES/`. `NOTICE` lists what the plugin bundles redistribute. The plugin
  manifest schema is published under MPL-2.0 as this project's plugin contract.
- `.github/workflows/ci.yml` pins actions to commit SHAs, runs with a read-only token and does not
  persist checkout credentials. Whether it runs is described as a repository setting. On the
  published repository it runs, and it is the first CI on Node 24.
- Outside contributions are taken under the Developer Certificate of Origin (`CONTRIBUTING.md`).
- The documentation was checked claim by claim against the code. The README quick start,
  transport, OAuth, Keycloak, environment-variable and transport-architecture references are
  corrected, and the counts are recounted (81 tools and 6 prompts; 131 suites reachable from
  `test:ci`). See Security below for the corrections that matter to an operator.

- The AMQP transport is now the `amqp-mcp-transport` package
  ([VibeForge-Systems/amqp-mcp-transport](https://github.com/VibeForge-Systems/amqp-mcp-transport) 1.2.0), installed by
  `npm ci` like any other dependency. That covers `scripts/install_ubuntu.sh`, the Docker build and a
  developer checkout, with no extra step. The embedded copy in `src/transports/amqp/` is removed.
  - The package is the same transport, ported out of this tree, so the wire format and every clause of
    `docs/AMQP_SESSION_MODEL.md` §6 are unchanged.
  - One stricter behaviour: a server-initiated request is now refused instead of being published onto
    the endpoint's own queue (§6.5).
  - `testing/test_amqp_*.js` now run against the installed package, including the cross-client
    leak guard and the §6 contract pins.
  - The dependency is pinned to the v1.2.0 GitHub Release tarball, not a git commit. npm records and
    checks its sha512, which it skips for git dependencies, and installing it runs no build. The
    tarball's hash is identical to the commit-pinned build it replaces.
- **Plugin bundles no longer carry compiled code. A native dependency is declared and bound to the
  host's own copy.**
  - Found by the first CI run on Node 24.
    `testing/test_blessed_build_is_content_addressed.js` reported `memory-cmdb@1.0.0.zip` changed
    on a plain rebuild. The committed bundle vendored better-sqlite3's `better_sqlite3.node`, which
    exports `node_register_module_v127` (Node 22's ABI only) and is a glibc build. The runner
    packed its ABI-137 binary. The suite was right: the marketplace imports and redistributes that
    zip, and installed from there memory-cmdb could not load on Node 24, on musl (`node:24-alpine`)
    or on arm64, all of which `engines.node` admits.
  - New manifest field `hostDependencies: [{ name, version }]`, added to the schema. memory-cmdb
    declares `better-sqlite3 ^12.8.0`.
  - The blessed builder never vendors a host-bound package. It refuses the build if the code and
    the declaration disagree, if this build host's own copy does not satisfy the range, or if the
    staged bundle contains any `.node` file.
  - The host (`src/plugins/host-dependencies.ts`) binds a declaring root's `require()` to the copy
    `plugin-db` already loaded, so there is one module instance. At verify, before any plugin code
    runs, it refuses an unknown name, an unsatisfied range and, for an installed plugin, any
    declaration without `PLUGIN_ALLOW_NATIVE=true`. Builtins are exempt from the flag. The shared
    sandbox refuses such bundles by name.
  - memory-cmdb's bundle goes from 4.6 MB to 0.8 MB. It is byte-identical when built on Node 22 and
    Node 24, so the content-addressing suite means the same thing on every runner. It also gains an
    explicit precondition check that no committed bundle carries a `.node` file.
  - `REUSE.toml`, `NOTICE` and `LICENSES/blessing.txt` no longer describe a redistributed
    better-sqlite3 or SQLite.
  - The memory-cmdb version is unchanged (1.0.0). An already-published marketplace release of it
    cannot be overwritten (409 `VERSION_EXISTS`), and a host older than this change would not bind
    the dependency.
  - Gated by `testing/test_host_dependencies.js`, which includes a signed install of the shipped
    zip into a `PLUGINS_ROOT` outside the application tree, driven over a real MCP client.
- **`testing/test_archive_entry_count.js`'s RSS backstop is relative to materialising, measured in
  the same run.**
  - It used to be `deltaKb < 8 MiB`. Node 24 read 12.4–12.7 MB on the runner with the spy clean,
    because the pre-flight is O(declared) and V8's heap sizing moved between majors.
  - The bound is now one eighth of what materialising the same archive costs on the same runtime,
    with a control that materialising still costs over 64 MiB. Measured headroom is 2.8 times on Node 24
    and nearly 5 times on Node 22. A pre-flight that materialises costs the full ceiling and fails;
    mutation-tested on both runtimes.

### Removed

- Internal-only and commercial documents: `docs/internal/`, the OpenAPI-to-MCP market landscape
  and enterprise plan, and the three extraction-era migration journals
  (`REPO_EXTRACTION_CHECKLIST.md`, `LEGACY_ASSET_CURATION.md`, `TESTING_MIGRATION_DECISION.md`).

### Fixed

- **The server starts correctly from any working directory, and refuses to start with no built-in
  plugins.** Launched from anywhere but the repository root (`cd / && node .../dist-ts/src/main.js`,
  which is how an MCP client with no `cwd` setting starts a stdio server), it used to complete
  `initialize` and serve only the two host-registered claim tools, with nothing above INFO in the
  log. The built-in plugin tree, `schema.sql` and the dependency allowlist are now resolved from the
  app root, which `src/runtime/app-root.ts` derives from its own location. An empty or missing
  `plugins/src` now stops the server with a non-zero exit and an ERROR that names the directory it
  searched. Regression suite: `testing/test_foreign_cwd_boot.js`.
  - **Upgrade check:** with `DATA_DIR` or `PLUGINS_ROOT` UNSET, the default is now `<app>/data` and
    `<app>/plugins` instead of `<cwd>/data` and `<cwd>/plugins`. This is the same directory for the
    container (its `WORKDIR` is the app root), for npm scripts, and for the systemd install, which
    sets both variables. A deployment that relied on launching from a different directory to put
    state elsewhere should set `DATA_DIR` (and `PLUGINS_ROOT`) explicitly. See
    `docs/ENVIRONMENT_VARIABLES.md`, "Paths and the working directory".

- **The container image did not build: the builder stage never copied `scripts/`.**
  - `npm run build` runs `node scripts/tsc-build.js`, so `docker/Dockerfile` failed at its first
    build step with `Cannot find module '/workspace/scripts/tsc-build.js'`.
  - It was latent on `main`. The `docker-build` job needs `merge-bar`, which was red, and the
    local `docker-image` gate is `stage: manual`.
  - Verified end to end: the image builds on `node:24-alpine`, the container is healthy with 11/11
    plugins active, and memory-cmdb persists through the host's musl-built better-sqlite3.
- **`mcp_od_registry_update` failed for every plugin whose new version kept its tool names.**
  - Measured on the live server, updating prometheus 1.0.0 to 1.0.1: `Tool prometheus_query is
already registered`. `update()` activated the new version while the old one was still
    registered, and a server holds each name once.
  - The failure left a half-swapped plugin: the old version `updating` but still serving, the new one
    `active` with nothing registered, and nothing reclaimed.
  - `update()` now installs the new version without activating it, withdraws the old version, then
    activates the new one. This order is the same on every tier. The capabilities are absent only
    between the withdrawal and the activation.
  - A failed update now changes nothing:
    - if the install fails, the old version goes back to its previous state;
    - if the new version fails to activate, the old version is re-activated and the new one is
      removed.
    - Both cases are audited as `hot_swap_failed`.
  - An unsigned network version that waits for review (`PLUGIN_ALLOW_NETWORK_AUTOACTIVATE` unset) is
    left installed for review, and the old version keeps serving. Before, the old version was
    withdrawn and nothing was activated.
  - `update()` now replaces the version that is serving, not the newest row of the name.
  - `install()` with auto-activation no longer leaves a row `active` when activation throws, or when
    the install waits for review. The row is recorded `installed`, and the failure is audited as
    `activation_failed`.
  - `testing/test_plugin_update_same_names.js` covers each case, against real MCP clients. It fails
    on the old `updateInner`, and eight mutants of the fix are each caught.
- **The second upgrade that changed a builtin crash-looped the server on boot.**
  - Boot failed in the builtin refresh in `bootstrapBuiltinPlugins` with
    `SqliteError: UNIQUE constraint failed: plugin_extractions.plugin_id, plugin_extractions.is_current`.
  - Cause: the table admits one superseded extraction per plugin. The first refresh of a builtin
    filled that slot, and the next one tried to demote a second row into it.
  - `saveExtractionRecord` now retires the older superseded row first, so a plugin keeps its current
    extraction and the one it replaced.
  - A refresh that fails for any other reason is now logged and left for `mcp_od_store_verify` to
    report, instead of stopping the server. The row is bookkeeping; activation reads the manifest
    from disk.
- **memory-cmdb's packaged bundle now passes the loader's checks.**
  - `npm run validate:typed-plugin:memory-cmdb` used to fail the static scan on `detect-libc`, `simple-get`
    and `tunnel-agent`.
  - Those came from `prebuild-install`, which `better-sqlite3` lists under `dependencies` but runs only
    from its install script. The blessed build followed every `dependencies` edge, so it vendored the
    whole install-time toolchain.
  - `build-blessed-plugins.js` now skips named install-time-only edges (`INSTALL_TIME_ONLY_DEPENDENCIES`).
    The build fails if the declaring package's own code ever loads a skipped package.
  - The bundle shrinks from 970 files to 671.
  - `testing/test_builtin_bundles_verify.js` now runs every shipped bundle through the loader's
    `verifyPluginBundle`, as an installed bundle is checked.
- On an upgraded deployment, `mcp_od_store_verify` reported `hash.match: false` for every builtin.
  - Cause: boot only installed a builtin when it had no database row, and builtins keep their version
    across releases. So the row kept the manifest and `dist_hash` from the first boot, while `dist/`
    on disk moved on.
  - Boot now refreshes a builtin's row when its manifest differs from the one shipped beside the code,
    and records a `builtin_refreshed` audit event with the old and new hash.
  - A non-builtin row is never rewritten.
  - The running code was never affected, because activation already reads a builtin's manifest from
    disk.
- `mcp_od_store_verify` now lists a `dist.hash` mismatch in `issues`, for any plugin. Before, it set
  `hash.match: false` and left `issues` empty.
- Builds now remove the compiled files of deleted modules.
  - `tsc` never cleans its output directory. A renamed or deleted module's `.js`, `.d.ts` and maps
    stayed in `dist-ts/` and in each builtin's `dist/` indefinitely.
  - `scripts/install_ubuntu.sh` builds in place over the deployed tree, so a host kept every one of
    them.
  - `build:ts` and every `build:plugin:*` script now run through `scripts/tsc-build.js`. It deletes
    only tsc-type files inside the project's `outDir` that the compile no longer emits.
  - It deletes nothing after a failed compile, and it refuses an `outDir` it cannot trust.
  - Copied assets such as `schema.sql` and symlinks are never touched. Pruning happens after the
    compile, so a server still running from the tree never loses a file it uses.

### Security

- `follow-redirects` 1.16.2 for GHSA-mrwp-f3q8-3g9p (high), reached through `axios`.
- Documentation that overstated a protection is corrected:
  - The HTTP transport binds `0.0.0.0` with OAuth off by default. OAuth guards HTTP `/mcp` only, and
    AMQP has no token check, so `--bind 127.0.0.1` does not close the LAN surface while AMQP is on.
  - `OAUTH_PROTECTED_ENDPOINTS` and `PLUGIN_TRUSTED_KEY_IDS` enforce nothing.
  - `TRUST_PROXY` does not accept a hop count: `1` trusts nothing, and `true` stops the HTTP
    transport starting.
  - `MCPOD_SANDBOX_TIER` is a replacement list, so the previously documented `=zabbix` opt-in took
    `prompts` and `openapi-bridge` out of the sandbox.
  - Unsigned URL installs are possible under `PLUGIN_ALLOW_UNSIGNED_NETWORK`. With
    `MCP_ALLOW_RUNTIME_TRUST_ANCHOR` set, a client can add a key and install a bundle it signed.
  - The per-capability gate does not cover resource templates on in-process plugins.
  - Rebuilding the Keycloak realm from its JSON loses the audience mapper and the registration
    policies.
- **Tool handlers could read the caller's OAuth bearer token.**
  - The MCP SDK copies every request header into each handler's `extra.requestInfo.headers`.
  - Host-tier plugins receive `extra` directly, and every installed marketplace bundle is host-tier.
    So a third-party plugin could read `authorization` and replay the token against this server.
  - The HTTP transport now withholds `Authorization`, `Proxy-Authorization` and `Cookie` from the
    MCP layer once the OAuth middleware has used them. It does this whether or not OAuth is enabled.
- **Tool handlers can now tell who called them, without the token.**
  - The OAuth middleware sets `request.auth`, which the SDK passes to handlers as `extra.authInfo`.
  - It carries `clientId`, `scopes`, `expiresAt` and `extra.sub` / `extra.iss` from introspection.
  - Its `token` is always the fixed marker `[redacted]`, never the bearer.
  - Until now `extra.authInfo` was always undefined.
- **The audit log now records who made each change.**
  - The registry and marketplace tools used to audit every install, activation, deactivation, update,
    capability gate and uninstall under the constant actor `agent`, and every added signing key under
    `operator`. They now record the caller:
    - `oauth:<sub>` for an OAuth caller with a subject;
    - `oauth-client:<clientId>` for one without;
    - `unauthenticated` over stdio, AMQP, or HTTP with OAuth off;
    - `unknown` when a handler is given no request context.
  - A key revocation now records who made it, in the new `trusted_signing_keys.revoked_by` column.
    `mcp_od_registry_revoke_signing_key` writes the caller. `scripts/revoke-signing-key.js` writes
    `host-script:<OS user>`. Both print it. An existing database gains the column on first start;
    keys revoked before then read as `null`.
  - Uninstall wrote two audit entries, the second always with the actor `operator`. It now writes one.
- **The trust store can now be read over MCP.** `mcp_od_registry_list_signing_keys` lists every
  trusted signing key.
  - Each entry has its type, algorithm, owner, and who added it and when. It also has its state.
  - A revoked key also shows when it was revoked, by whom and why.
  - The tool reports each key's fingerprint: sha256 over the key's SPKI DER, the same value
    `openssl pkey -pubin -outform DER | sha256sum` prints. The PEM itself is not returned.
  - Revoked keys are listed by default; `include_revoked: false` hides them, and the counts still
    include them.
  - The tool is read-only and is not gated by `MCP_ALLOW_RUNTIME_TRUST_ANCHOR`. Until now the only
    way to see the store was to open the SQLite file on the host.
  - Every stored string is shown JSON-escaped, so a control character in a row provisioned out of
    band cannot rewrite the reader's terminal.
- OAuth HTTP enforcement fixes: the middleware is no longer bypassed on `/mcp`, the
  unauthenticated `/health` endpoint no longer exposes OAuth client credentials, and the
  `mcp_` development-token shortcut is disabled unless `OAUTH_ALLOW_DEV_TOKENS=true`.
- Plugin integrity hardening: `manifest.entry` must resolve inside the hash-verified
  `dist/` directory, runtime signing-key insertion is no longer exposed as an MCP tool by
  default (gated behind `MCP_ALLOW_RUNTIME_TRUST_ANCHOR`), and zip dist-hash computation is
  prefix-aware and rejects an empty file set instead of returning the empty-set hash.
- **Plugin archives and installs are hardened against an untrusted bundle.** An install reads,
  hashes and extracts a bundle before its signature is checked, so each of those steps now bounds
  what the bundle can make it do:
  - Archive entry names that are empty, absolute, drive-prefixed, contain a backslash, climb out
    with `..`, or differ from another entry only in case are refused before extraction.
  - `manifest.name` and `manifest.version` must match the manifest schema's patterns before they
    build the install path, so a manifest cannot place an install outside the install root.
  - Decompression is bounded at the manifest read, the dist-hash pass and extraction, by limits this
    server hands to zlib, and the entry count and path shape are bounded before the entry list is
    built. adm-zip `^0.6.0` fixes GHSA-xcpc-8h2w-3j85 / CVE-2026-39244, allocation driven by a
    forged declared size, but still inflates an entry that declares size 0 without a cap, so the
    bound is this server's own. See `docs/ENVIRONMENT_VARIABLES.md`, "Plugin archive expansion
    limits".
  - A plugin installed from a directory, and every installed plugin at activation, is hashed under
    the same bounds.
  - Staging directories are released whatever the install's outcome and swept at boot. Uninstall and
    update reclaim the install directory they own and refuse to delete one they do not, and the
    install root is swept at boot.
  - A symbolic link in a staged bundle refuses the install.
  - `mcp_od_store_verify` refuses a checksum path outside the plugin's `dist/`, and the marketplace
    tools take signature status from the plugin database, never from a file inside the bundle.
  - The dist-hash path order is pinned to one collator, so the hash no longer depends on the host
    locale.
  - Deactivate and uninstall remove a plugin's tools, resources and prompts from every connected
    session.
  - Credential values are AES-256-GCM, and the key file and store are written with mode 0600. They
    were AES-256-CBC with no authentication; old values are still read, and are re-encrypted on the
    next write or key rotation.
- Removed committed secrets and weak defaults from the Docker realm/compose files and
  `.env.example`; the privileged Zabbix lab agent no longer mounts the Docker socket or runs
  with `privileged`/`pid: host`.
- Trust-anchor tool hardening:
  - **Revoke reasons are bounded.** A revoke reason must be at most 1024 characters, with no
    control characters. This is enforced at the database sink that both
    `mcp_od_registry_revoke_signing_key` and `scripts/revoke-signing-key.js` write through.
  - **Stored values are escaped when echoed.** A stored reason is echoed JSON-escaped, never raw,
    so an ESC sequence in an old reason cannot rewrite an operator's terminal.
  - **`key_id` is bounded.** Both trust-anchor tools accept 1–200 characters, with no control
    characters.
  - **Readouts show the signer key's current state.** `mcp_od_store_verify`, `mcp_od_store_show` and
    `mcp_od_store_security_report` report where a plugin's signer key stands now: `active`,
    `revoked`, `absent` or `unknown`. `store_verify` lists a revoked or unprovable signer as an
    issue. Before, they said `verified: true` for a plugin whose key had been withdrawn.
  - **`mcp_od_registry_add_signing_key` is annotated `openWorldHint: false`.** It writes one local
    row.

### Fixed

- A clean clone now builds the built-in plugins (`npm run build` runs `build:plugins`), so
  the server no longer fails to start on missing plugin `dist/`.

### Changed

- `typescript` and `@types/node` are now declared devDependencies (previously resolved only
  transitively). Added `@types/express`, `@types/better-sqlite3`, `@types/adm-zip`.
- Strict TypeScript (`typecheck:strict`, with `exactOptionalPropertyTypes` +
  `noUncheckedIndexedAccess`) now passes with zero errors and blocks a push as the
  `typecheck-strict` check in the local merge bar. Hosted CI is not in the loop; see
  the NOT COVERED block at the top of `.vibeforge/gates.yaml`.
- GitHub Actions was disabled for this repository on 2026-08-01.
  `.github/workflows/ci.yml` is left in place but no longer runs; `.vibeforge/gate.sh`
  is the only bar that checks this code. The NOT COVERED block at the top of
  `.vibeforge/gates.yaml` says what that leaves open.
- The retired `fsWrite` permission is gone from the four first-party manifests that still
  declared it (credentials, memory-cmdb, proxmox, registry-tools), from their committed
  archives, and from the vendored manifest schema, which now refuses it. `fsRead` is the
  single filesystem permission and admits writes; no plugin lost an allowlist entry.

### Added

- ESLint + Prettier, a GitHub Actions CI workflow, issue/PR templates, and expanded test
  coverage (plugin tool-handler validation, OAuth scope enforcement, signature verifier,
  env-var doc parity, plugin shared-module sync).

## [3.0.0-alpha.1]

- Initial alpha of the TypeScript-first server: typed runtime, typed built-in plugins, and
  stdio/HTTP/AMQP transports.
- **Built in a private repository and never published as a release.** The public line starts at
  `1.0.0-beta.1`.
