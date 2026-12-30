# ADR: Contain each installed plugin in a sandbox child of its own

- **Status:** Proposed. The decision belongs to the maintainer. The tier it proposes is not built:
  an installed plugin runs in the server process. [Status by stage](#status-by-stage) lists the
  supporting parts that are built.
- **Date:** 2026-08-24 (proposed, as a design document); 2026-11-07 (recorded as this ADR)
- **Deciders:** maintainer
- **Related:**
  - [The archived design](../archive/PLUGIN_SANDBOX_TIER3_DESIGN.md), first committed as `db3e88d`:
    the long form, with the measurements this record rests on.
  - [PLUGIN_SANDBOX_DESIGN.md](../PLUGIN_SANDBOX_DESIGN.md): the shared tier, which this record
    leaves unchanged. Its §9 states that co-tenants of the shared tier are not isolated from each
    other.
  - [PLUGIN_SANDBOXING.md](../PLUGIN_SANDBOXING.md): what Node's permission model enforces.
  - [SECURITY_MODEL.md](../SECURITY_MODEL.md): the trust model, and what the server stores at rest.
  - `src/plugins/plugin-tier.ts`, `src/plugins/plugin-tier-runtime.ts`, `src/sandbox/supervisor.ts`,
    `src/sandbox/grants.ts`, `src/sandbox/schema-bridge.ts`, `src/plugins/plugin-loader.ts`

## The question

A plugin the operator installs runs in the server process, with the authority
[SECURITY_MODEL.md](../SECURITY_MODEL.md#where-the-boundary-is-per-plugin-tier) describes.
`resolvePluginTier` (`src/plugins/plugin-tier.ts`) places it in the host: its name is not in
`SHARED_TIER_PLUGINS` (`src/sandbox/grants.ts`), and a bundle that takes the name of a routed
shared-tier plugin is still placed there ("installed bundles resolve outside the shared tier
grant"). `PluginTierName` has two values, `'host'` and `'shared-sandbox'`. `MCPOD_SANDBOX_TIER` names only shared-tier plugins, and
`parseRouted` throws `SandboxTierUnsupportedError` for any other name, so an operator cannot ask
for an installed plugin to be contained.

Should each installed plugin run in a supervised child process of its own, under Node's permission
model? If so: what is the child granted, when is a plugin refused, how does a refusal surface, and
how does the host track more than one child?

## Options

| Option                                                        | Verdict                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Keep installed plugins in the host process                 | The status quo. It costs nothing, and installing a plugin stays equivalent to running its code as the server's user account.                                                                                                                                                                                                                                                            |
| B. Route installed plugins into the shared tier               | Rejected. The shared tier is one process with no co-tenant isolation, so a third-party bundle would share a heap with first-party tenants.                                                                                                                                                                                                                                              |
| C. A child per plugin, granted its bundle root as a directory | Rejected. Node matches a read grant against the path as written, so a symbolic link inside a granted directory grants its target ([PLUGIN_SANDBOXING.md](../PLUGIN_SANDBOXING.md#a-symlink-inside-a-granted-directory-reads-through-it)). A real-path check on the root covers one link of that class, and a link walk before the spawn leaves a window between the walk and the spawn. |
| D. A child per plugin, granted the exact files it verified    | Proposed. See [the proposed decision](#proposed-decision).                                                                                                                                                                                                                                                                                                                              |
| E. A grant read from the manifest                             | Rejected. The manifest is outside the signature ([SECURITY_MODEL.md](../SECURITY_MODEL.md#what-a-signature-covers)), and `PluginPermissions` (`src/types/manifest.types.ts`) is three booleans with no path list. The manifest is read only in the refusing direction.                                                                                                                  |
| F. A container or network namespace per plugin                | Stronger: it would bound egress and CPU. It needs a runtime the server can drive per plugin, which neither the Docker image nor the systemd install provides, so it cannot be the default.                                                                                                                                                                                              |
| G. Refuse installed plugins outright                          | Honest, and permanent. It survives as the outcome for every plugin whose grant cannot be derived.                                                                                                                                                                                                                                                                                       |
| H. Contain a named list of plugins and leave the rest         | Rejected. An uncontained plugin runs with the service account's filesystem access and can rewrite a contained plugin's bundle. The next activation detects that, because the bundle no longer verifies, but the mixed mode advertises a boundary its neighbour can edit.                                                                                                                |

Namespacing tool names across plugins is out of scope: it changes the client-visible surface.

## Proposed decision

### Cells

A cell is one supervised child with one grant set and one environment. There are two kinds:

- `shared`: the shared tier as built, unchanged, for first-party built-ins.
- `plugin:<pluginId>`: one per installed plugin, holding that plugin alone. `pluginId` is
  `name@version` (`pluginId` in `src/plugins/manifest-identity.ts`).

`SandboxSupervisor` (`src/sandbox/supervisor.ts`) holds no module-level state, so one host can run
several. The single-child state is module scope in `src/plugins/plugin-tier-runtime.ts`
(`supervisor`, `supervisorStartup`, `routedIds`, `stopEpoch`, `sandboxShutdown`, `grantRefresh`,
`lastStopOutcome`). It becomes the fields of a per-cell handle in a registry keyed by cell, and
`routedIds` becomes a map from plugin id to cell, converted in one change so that no lookup answers
"routed" while another still acts on the single handle. The shared tier is the one-cell case.

### The cell grant

- **Exact files, never a directory.** A plugin cell is granted its `mcp-plugin.json` and the files
  under `dist/`, one `--allow-fs-read` per file. The grant is computed after verification and is
  never wider than what was verified, and a bundle cannot widen it without failing verification
  before the spawn.
- **Its inputs.** The grant is a function of the install root, the plugin id and the verified
  bundle. No manifest field and no database column supplies a path.
- **Dependencies inside `dist/`.** A bundle outside the deployment tree resolves no host package,
  so it vendors what it loads under `dist/node_modules/`, as
  [Bundle Layout](../PLUGIN_AUTHORING.md#bundle-layout) already requires.
- **The runtime.** A plugin cell gets the shared child's runtime grant, the host build under
  `dist-ts/src` and the packages in `CHILD_RUNTIME_PACKAGES` (`src/sandbox/grants.ts`), with no
  per-cell variation.
- **Nothing else.** No derived read path, no write path and nothing under `DATA_DIR`, so a cell
  reads none of the stores [Credentials and data at rest](../SECURITY_MODEL.md#credentials-and-data-at-rest)
  lists. A read outside the list, any write and any process spawn fail with `ERR_ACCESS_DENIED` at
  first use; `buildNodeArgs` emits no child-process, worker or addon flag.
- **Argument size.** One flag per file means a bundle that vendors a large tree approaches the
  platform's argument-size limit.

### Anchors

A cell's plan names two roots: the runtime root, `getDeploymentRoot()`
(`src/plugins/plugin-manager.ts`), for `dist-ts/src` and `node_modules`; and the bundle anchor,
`EXTRACT_ROOT` (`<PLUGINS_ROOT>/.installed`), the root that `install()` extracts under. The shipped
deployments keep the two in different trees. The image runs from `/home/mcpuser/app` with its
plugins root on a separate volume (`docker/Dockerfile`, `docker/compose.yml`), and the Ubuntu
installer puts the application under `/opt/mcp-open-discovery` and the plugins root under
`/var/lib/mcp-open-discovery` (`scripts/install_ubuntu.sh`, `scripts/server.env.template`). So a
bundle is not required to sit inside the deployment root. A plugin cell's root is
`<EXTRACT_ROOT>/<pluginId>`, accepted only when `assertContainedIn`
(`src/plugins/manifest-identity.ts`) passes and its real path stays inside the real path of
`EXTRACT_ROOT`.

Two supporting fixes go with the anchors, and neither is built. One is a boot-time check that
refuses a configuration in which `EXTRACT_ROOT` and `BUILTIN_SOURCE_ROOT` contain one another,
because the operator sets the plugins root and not the built-in tree. The maintainer tracks the
other.

### Per-plugin refusal

`resolvePluginTier` stays total: it never throws, and its decision gains a `refused` outcome with a
reason and the code `ERR_PLUGIN_CONTAINMENT_REFUSED`. The one throw is in the refusing runtime's
`produce()`. `activatePluginCapabilities` (`src/plugins/plugin-manager.ts`) already catches a
`produce()` failure, removes the template claim and rethrows, so a refusal writes no state. An
operator's activation gets an error that names the plugin and the reason. At warm boot,
`initialize()` (`src/plugins/plugin-registry.ts`) records the plugin in `failed` and activates the
rest. A first boot on an empty plugin store never reaches the refusal, because
`bootstrapBuiltinPlugins` installs and activates only the built-ins under `plugins/src/`. On the
warm path `activateInner` leaves the row `active` when activation throws, so the refusal demotes
the row to `installed`, with the reason, before it rethrows.

A plugin is refused when:

1. its bundle root is not under `EXTRACT_ROOT`, or its real path escapes. That refuses a plugin
   which an earlier release installed from a directory, and which runs from there; a directory install
   is copied under `EXTRACT_ROOT` now;
2. its recorded extraction path disagrees with that root. The recorded path can refuse; it never
   supplies a path;
3. `resolvePluginRoot` fell through to `plugins/src/<name>` for a plugin that is not built-in;
4. the bundle fails integrity verification;
5. the manifest declares `exec`. The field is read only in the refusing direction: a bundle that
   declares it falsely is contained and fails later. `network` is not a refusal, because no tier
   enforces it;
6. its `dependenciesPolicy` is `sandbox-required` and no cell is available.

### `MCPOD_UNTRUSTED_PLUGINS`

A new variable with two values. It is proposed and not read by the code, so it is not in
[the environment variable reference](../ENVIRONMENT_VARIABLES.md).

- `host`: the default until the flip. It keeps the current placement, logs a warning on each such
  activation, and `mcp_od_store_security_report` lists the plugins running with host authority.
- `contain`: a cell when one can be derived, otherwise a refusal of that plugin.

It is independent of `MCPOD_SANDBOX_TIER`. The plugin-cell rule sits on the branch for plugins that
are not built-in and never reads the routed list, so `MCPOD_SANDBOX_TIER=off` turns off the shared
tier and leaves installed plugins alone. It is parsed once, in `createMcpServer` before
`initialize()`, so an illegal value fails boot on both the first and the warm path. No third value
names plugins; see option H.

### Environment

A plugin cell receives an allowlist: the names Node itself reads (`SANDBOX_ENV_ALLOWLIST`), less
`SANDBOX_ENV_WITHHELD`, and no plugin-specific name. An installed plugin that reads its
configuration from the environment finds it unset.

The shared cell does not receive `process.env` either. `selectChildEnv` builds its environment from
the allowlist `computeSharedTierGrants` returns, as
[PLUGIN_SANDBOXING.md](../PLUGIN_SANDBOXING.md#the-childs-environment-is-an-allowlist-not-the-hosts)
describes, so the two cell kinds differ only in which names their allowlists hold.

Under both, the MCP SDK's `StdioClientTransport` spreads `getDefaultEnvironment()` beneath the
environment it is handed, so `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM` and `USER` reach the child
with the host's values whenever the host has them: populated, not empty, as
`testing/test_sandbox_child_env.js` asserts. A cell that must not see the host's values passes its
own value for each name, which wins because the supervisor's environment is spread last; the name
is then present with that value, never absent.

Narrowing the environment is worth only as much as the filesystem grant: a link to
`/proc/<ppid>/environ` inside a granted directory reads the parent's environment, and the
exact-file grant leaves no such link to read through.

### Teardown

- When a plugin cell's last member is withdrawn, by deactivation, uninstall or update, its child is
  stopped and reaped and the cell is deleted. The cleanup of a failed activation, such as a
  tool-name collision on the template, reaps the same way.
- `update()` installs the new version without activating it, withdraws the old version, then
  activates the new one (`updateInner` in `src/plugins/plugin-manager.ts`, pinned by
  `testing/test_plugin_update_same_names.js`), so the old version's cell is gone before the new
  version's cell starts.
- One process-wide latch marks host shutdown, and only stopping every cell sets it. Each cell
  carries its own shutdown flag and epoch, so stopping one cell does not forbid starting another.
  Stopping every cell reaps them concurrently under one shared deadline (`SANDBOX_STOP_TIMEOUT_MS`
  in `src/plugins/plugin-tier-runtime.ts`), then joins any spawn still in flight, so the shutdown
  budget does not grow with the number of cells.

### Health and ordering

- **Health.** `SandboxHealth` (`src/types/health.types.ts`) gains one entry per cell, with its trust
  class, whether it runs, its pid and its active plugin count, and loses the top-level pid. Cell
  keys stay off `/health`, which is unauthenticated, because a key names a plugin and its version.
  They go in `mcp_od_store_security_report`.
- **Attribution.** Each child's argv ends with `--cell=<key>` after the child entry, which the child
  host never reads. Each supervisor is built with `name` set to its cell key, and
  `SandboxRestartResult` carries that name.
- **Grants are required.** `computeGrants` becomes a required option of `SandboxSupervisor`, so a
  cell built without one cannot fall back to the shared tier's grant set.
- **The capability gate.** The cell holding the plugin is resolved before the capability row is
  written, and the row, gate and handle updates in `setCapabilityEnabled` stay one synchronous
  region, so a failed lookup changes nothing.
- **Activation.** The plugin-to-cell mapping is set inside `produce()`, in the same synchronous turn
  as `routedIds.add`, before the template apply, so the cleanup of a failed activation finds it. The
  gate is seeded before `activeRegistrations.set` and `fanOutCaptured` make the plugin callable.
- **Concurrency.** Different cells spawn independently, and only callers of the same cell join one
  spawn. `ensureSupervisor` hands every concurrent caller the in-flight startup, which with more
  than one cell would place a plugin in another plugin's child.
- **Reconciliation.** Restart reconciliation (`reconcileChain`) stays one global queue, because the
  reconciler takes no lifecycle claim and mutates host-wide state. Each entry gains a deadline, so
  one wedged child cannot hold the queue for a whole request timeout.

### What this gives up

- **The network.** No tier enforces it
  ([Network is not enforced](../SECURITY_MODEL.md#network-is-not-enforced)), so a contained
  plugin reaches every host the server reaches. The boundary covers filesystem reads and process
  spawning, and nothing else.
- **Writes and outside reads.** Both fail at first tool call.
- **Authoring and install paths.** Plugin authors vendor dependencies into `dist/`, and a plugin
  that an earlier release installed in place from a directory cannot be contained.
- **Cost.** Each cell is one more Node process, and warm boot activates plugins one at a time
  (`initialize()`), so each cell adds its start-up time to boot. The archived design's
  [§5](../archive/PLUGIN_SANDBOX_TIER3_DESIGN.md#5-what-this-gives-up) records the per-cell
  measurements.
- **Limits.** A cell shares the host's user, network namespace, `/proc`, cgroup and resource limits.
  Nothing bounds CPU or memory inside it, and a request into it is bounded only by the supervisor's
  request timeout. A cell is not a container.

## Status by stage

| Stage                                  | Status       | Where                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Narrow the runtime grant            | Partly built | Built: the `dist-ts/src` grant and `CHILD_RUNTIME_PACKAGES` in `computeSharedTierGrants` (`src/sandbox/grants.ts`), with `testing/test_sandbox_runtime_packages.js` and the reachability probe in `testing/test_sandbox_grants.js`. Not built: `computeGrants` is still optional on `SandboxSupervisor`; `defaultPluginRootResolver` does not use `assertContainedIn`; `loadBridgeConfig` is not gated on openapi-bridge being a tenant. |
| 2. Withhold host services              | Built        | `hostServicesFor` (`src/plugins/plugin-loader.ts`), pinned by `testing/test_host_services_withholding.js`. Every built-in loaded in the server process from its built-in root receives the services; a routed built-in and every installed plugin receive none.                                                                                                                                                                          |
| 3. The cell registry, with one cell    | Not built    | The single-child state is still module scope in `src/plugins/plugin-tier-runtime.ts`. `SandboxRestartResult` carries no cell name, `SandboxHealth` has one pid, and no child carries `--cell=`.                                                                                                                                                                                                                                          |
| 4. Schema profiles                     | Built        | `SchemaProfile`, `SCHEMA_PROFILES`, `UNTRUSTED_MAX_DEPTH` and `UNTRUSTED_MAX_NODES` (`src/sandbox/schema-bridge.ts`), pinned by `testing/test_sandbox_schema_profiles.js`. No caller selects `untrusted`.                                                                                                                                                                                                                                |
| 5. The tier and the refusal, as `host` | Not built    | `PluginTierName` has no cell value; nothing reads `MCPOD_UNTRUSTED_PLUGINS`; no warm-path demotion; no anchor check and no root-disjointness check; the second supporting fix is not built and the maintainer tracks it; `mcp_od_store_security_report` reports no tier.                                                                                                                                                                 |
| 6. The flip to `contain`               | Not built    | Gated on the reachability suite, one real marketplace plugin run end to end in a cell, and the security pages stating what this gives up.                                                                                                                                                                                                                                                                                                |

Three related parts are built and stand on their own. An install refuses a staged bundle that holds
a symbolic link (`copyDirectory` in `src/plugins/plugin-manager.ts`, pinned by
`testing/test_plugin_install_symlink_refusal.js`). The shared child's environment is an allowlist
(`selectChildEnv`, `SANDBOX_ENV_ALLOWLIST` and `SANDBOX_ENV_WITHHELD` in `src/sandbox/grants.ts`,
pinned by `testing/test_sandbox_child_env.js`). `update()` withdraws the old version before it
activates the new one (`updateInner`, pinned by `testing/test_plugin_update_same_names.js`).

## Open questions

Each needs a maintainer call or a measurement; the archived design's
[§10](../archive/PLUGIN_SANDBOX_TIER3_DESIGN.md#10-what-could-not-be-settled-on-paper) holds the
long form.

1. Is containment still the plan for installed plugins, or does option A stand, stated plainly?
2. `SandboxSupervisor.restart` clears its active set before it respawns, so after a failed respawn
   `withholdReason` answers `deactivated` for plugins nobody disabled. Every extra cell is another
   chance to hit that, so is it fixed before stage 3?
3. The argument-size ceiling for a large vendored bundle, and the refusal message at it.
4. How a cell trusts an internal CA for outbound TLS. The child does not inherit the host's
   `--use-system-ca`, and `SANDBOX_ENV_WITHHELD` holds `NODE_EXTRA_CA_CERTS`. An exact-file grant
   for an operator-named CA file is the likely answer, and it is unmeasured.
5. How an installed plugin in a cell receives its configuration.
6. The ceiling on the number of cells: `activate()` spawns without admission control.
7. Tool-name squatting. `createMcpServer` (`src/server.ts`) runs `initialize()` before
   `bootstrapBuiltinPlugins()`, so an installed plugin that takes a built-in's tool name registers
   first. Containment does not touch this; ordering, namespacing or a reserved-name refusal would.
8. Whether `resolvePluginTier`'s built-in rule and `findBuiltinPluginRoot` should compare real
   paths, as the bundle anchor does, given that deployments symlink these trees.
