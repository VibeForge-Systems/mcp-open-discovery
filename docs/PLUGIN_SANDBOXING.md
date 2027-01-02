# Plugin Sandboxing: What Is And Is Not Enforced

This page states, for each built-in plugin, what Node's permission model can enforce, what the shared
sandbox child is granted, what stays open inside it, and what the child costs. It is for operators
choosing which plugins to route into the child and for reviewers checking that choice.
[SECURITY_MODEL.md](SECURITY_MODEL.md) holds the security model this page sits under, including
[where the boundary is for each plugin tier](SECURITY_MODEL.md#where-the-boundary-is-per-plugin-tier);
[PLUGIN_SANDBOX_DESIGN.md](PLUGIN_SANDBOX_DESIGN.md) describes how the child works; and
[the plugin reference](reference/PLUGINS.md) lists where each built-in plugin runs.

On a server that configures nothing, `prompts` and `openapi-bridge` (`DEFAULT_ROUTED` in
`src/plugins/plugin-tier.ts`) run inside one `node --permission` child and are served to clients
through a host-side proxy, and every other plugin runs in the server process, outside Node's
permission model. `MCPOD_SANDBOX_TIER` chooses which plugins are routed
([Sandbox tier](ENVIRONMENT_VARIABLES.md#sandbox-tier)).

Sources of truth: `src/sandbox/`, `src/plugins/plugin-tier.ts`, `src/plugins/plugin-loader.ts`, each
`plugins/src/<name>/mcp-plugin.json`, `docker/Dockerfile`, `docker/compose.yml` and the systemd unit
that `scripts/install_ubuntu.sh` writes.

## The measurements this page rests on

- **In the server process, eleven escapes succeed.** `npm run test:sandbox-escapes` installs fifteen
  inert fixtures, three controls and twelve escape attempts, against an in-process plugin, and
  eleven of the twelve succeed.
  [The `permissions` block is a declaration](SECURITY_MODEL.md#the-permissions-block-is-a-declaration)
  lists the gaps they use. The suite is opt-in, and it reports rather than fails.
- **In the child, Node refuses all eleven.** `testing/test_sandbox_escape_containment.js` runs the
  same fixtures inside the real supervisor's child under `--permission`. The suite is part of
  `npm run test:policy` and fails the build if any fixture stops being refused;
  [§8](PLUGIN_SANDBOX_DESIGN.md#8-what-the-tier-closes-in-the-escape-suite) says how each one is
  refused.
- **The routed plugins run in the child.** `testing/test_sandbox_routing_end_to_end.js` activates a
  plugin through the real plugin manager, reads back the pid of the process that ran its handler,
  and checks that Node refuses that handler a file the host reads in the same run. It is also part
  of `npm run test:policy`.

## What Node's permission model can constrain

This is every permission flag that `node --help` lists on Node.js 22.23.4 and 24.20.0. The
`engines` range in `package.json` is `^22.15.0 || >=24`, and `docker/Dockerfile` builds on
`node:24-alpine`.

| Flag                       | Node.js 22.23.4 | Node.js 24.20.0 | Constrains                                     |
| -------------------------- | --------------- | --------------- | ---------------------------------------------- |
| `--allow-fs-read=<paths>`  | yes             | yes             | which paths may be read                        |
| `--allow-fs-write=<paths>` | yes             | yes             | which paths may be written                     |
| `--allow-child-process`    | yes             | yes             | spawning external binaries (all or nothing)    |
| `--allow-addons`           | yes             | yes             | loading native `.node` addons (all or nothing) |
| `--allow-worker`           | yes             | yes             | `worker_threads`                               |
| `--allow-wasi`             | yes             | yes             | WASI                                           |
| `--allow-inspector`        | no              | yes             | the inspector protocol                         |

`--permission` turns the model on; Node.js 22.23.4 lists it under two names,
`--experimental-permission` and `--permission`. Node.js 24.20.0 also lists `--permission-audit`,
which its help describes as audit only. On those versions, nothing outside the table is constrained
by the permission model, for any plugin.

### Signals

The permission model has no rule for signals. The child runs as the server's account, so the operating
system delivers whatever signal it sends to the server or to any other process of that account.
Measured on Node.js 22.15.0, 22.24.0 and 24.24.0.

**It cannot open the server's debugger.** Node opens its debugger, on a loopback port, when it gets a
`SIGUSR1`, and `--disable-sigusr1` turns that off. The image, the systemd unit and the `npm run start*`
scripts pass the flag. A server that routes a plugin and was started without it ignores `SIGUSR1`
instead, from before the child is started, and logs a warning (`guardDebugSignal` in
`src/runtime/debug-signal.ts`). On Windows, which has no such signal to ignore, it refuses to start the
child with `ERR_DEBUG_SIGNAL_UNGUARDED`, and starts without the routed plugins. A debugger that an
operator opens with `--inspect` is reachable from the child, and the server warns about it.

**It can stop or suspend the server.** Code in the child can send `SIGTERM`, `SIGKILL` or `SIGSTOP`, and
nothing in the server prevents it: that takes a separate account or PID namespace for the child, which
an unprivileged server cannot set up for itself. The systemd unit starts the server again after a
`SIGKILL`; a server that was terminated or suspended stays that way.
`testing/test_debug_signal_guard.js` pins both halves.

### There is no network permission

The table has no network flag. [Network is not enforced](SECURITY_MODEL.md#network-is-not-enforced)
states what that means for every tier, and
[The `permissions` block is a declaration](SECURITY_MODEL.md#the-permissions-block-is-a-declaration)
what `permissions.network` does instead.

**The child cannot use the server it runs under.** The server's own port is on the network the child can
reach, and with `OAUTH_ENABLED=false` the server asks no caller for a token. So the HTTP transport asks
the kernel which process holds the other end of a connection, and answers `/mcp` with 403 when it is the
sandbox child (`refuseSandboxPeers` in `src/sandbox/loopback-guard.ts`). `/health` tells the child the
status alone, where any other process on the host reads the details. Other local clients need no token,
as before. `testing/test_sandbox_loopback_refused.js` pins all three.

- **This needs Linux**, for `/proc`. On another system, or when `/proc` cannot be read, code in the child
  can call every tool of a server that has OAuth off. The server warns about it at start-up. Set
  `OAUTH_ENABLED=true` there: the child holds no token. It reads the details of `/health` there either
  way.
- **It does not see through another process.** A request that the child sends to a reverse proxy, a tunnel
  or a published container port in front of the server arrives as that process's connection. With OAuth
  off, let such a proxy authenticate its callers, or keep it out of the child's reach.

### A symlink inside a granted directory reads through it

`--allow-fs-read` matches the path a call asks for against the granted patterns lexically, and
resolves neither side. Measured on Node.js 22.23.4 and 24.20.0, with a granted directory `G` and an
alias `A -> G`:

| grant | read         | result                                       |
| ----- | ------------ | -------------------------------------------- |
| `G`   | `G/f`        | allowed                                      |
| `G`   | `A/f`        | **denied**: a grant is not followed inward   |
| `A`   | `G/f`        | **denied**: the grant itself is not resolved |
| `G`   | `G/link`→`/` | **allowed**: the link leads out of the grant |

The last row is the one that matters. A symlink anywhere inside a granted subtree is a read grant on
its target, and the permission model never sees the link, so no grant computation prevents it. Under
a grant of one bundle directory, a link `hostfs -> /` inside that bundle reads `/etc/passwd`, the
plugin database and `/proc/<ppid>/environ`, which holds the server's whole environment and every
credential it was started with, while the same files are refused at their real paths.
`testing/test_sandbox_grant_reachability.js` asserts on every gated run that the leak still works.

**No install writes into a granted tree, and that is what keeps the leak out of reach.** Every read
grant is first-party, a package manager's output, or an exact `file:` spec the operator names
([Filesystem](#filesystem)), and no installed bundle's tree is granted. Code already running in the
server process can write wherever the service account can, but it already holds everything the
child is denied. `resolvePluginTier`
(`src/plugins/plugin-tier.ts`) returns `host` for every installed bundle, with one of the reasons
[§4.1a](PLUGIN_SANDBOX_DESIGN.md#41a-which-plugins-route) lists, and the server logs each decision
as `Plugin tier resolved`, with the tier and the reason.

The same suite carries two tripwires. One walks the first-party trees named from
`SHARED_TIER_PLUGINS` and the other every subtree the computed grant set names, and both assert that
no symlink is there. The one exception is a `node_modules` subtree that had to be granted whole
because the per-package grant could not hold on that layout (`runtimeAliasSubtrees`): it holds a
package manager's `.bin` links, and the tripwire asserts instead that no link in it resolves outside
the granted set. Both walks confirm each entry with `lstat`, because on a filesystem that emulates
links in a regular file (CIFS/SMB with `mfsymlinks`) the directory entry reports a symlink as a
regular file.

**The installer refuses a bundle that contains a symbolic link**
([What The Installer Refuses](PLUGIN_AUTHORING.md#what-the-installer-refuses)). `copyDirectory` in
`src/plugins/plugin-manager.ts` reads each entry's kind with `lstat` for the same reason. An
archive entry whose attributes mark it as a link is refused before anything is extracted
(`NOT_REGULAR_FILE`), and so is a link in a directory install.
`testing/test_plugin_install_symlink_refusal.js` drives a real install over a staged tree with a link
in it and asserts the refusal, that no link is under the install root, and that the target's bytes
are not there either. `assertContainedIn` in `src/plugins/manifest-identity.ts` depends on that
refusal. It is also what would make granting an installed tree as a subtree a safe change; it holds
no boundary, because no tier grants an installed tree.

A plugin that an earlier release installed from a directory was not copied: it runs from the operator's
own directory, so this refusal never saw it. The hash walk at activation refuses a link in its `dist/`
all the same, and it runs in the server process in any case. A grant of exact files does not have this limit;
[the installed-plugin containment ADR](adr/ADR-installed-plugin-containment.md#the-cell-grant)
proposes one for installed plugins.

### `--allow-child-process` invalidates the rest of the model

Node says so when the flag is given (Node.js 24.20.0 prefixes the line with `[PERM0002]`):

```
SecurityWarning: The flag --allow-child-process must be used with extreme caution. It could invalidate the permission model.
```

Measured on Node.js 22.23.4 and 24.20.0, with
`--permission --allow-fs-read=<dir>/* --allow-child-process`: the process's own read of a file outside `<dir>` fails with `ERR_ACCESS_DENIED`, and
`execFileSync('/bin/cat', [that file])` returns its contents. A spawned process is outside the
permission model, and Node offers no way to restrict which binary is spawned, so the flag grants
everything the service account can do. `testing/test_sandbox_escape_containment.js` asserts that a
child given the flag still runs its exec fixture.

## Measured: what each built-in plugin needs

Measured by `testing/test_bundle_self_containment.js`, which loads each shipped archive in
`plugins/builtin/` the way an operator installs one, not the TypeScript sources. The suite records
what each bundle may need and fails in both directions, when a bundle needs more and when it stops
needing something it is recorded as needing. The declared column is what each manifest says the
plugin intends; the last column is what the bundle needed in order to load and register under
`--permission`. Neither is a permission budget on its own: `fsRead`, for one, admits the whole `fs` module, writes included
([The `permissions` block is a declaration](SECURITY_MODEL.md#the-permissions-block-is-a-declaration)).

| Plugin           | Declared `permissions`      | Tier              | Flags its bundle needs                                                     |
| ---------------- | --------------------------- | ----------------- | -------------------------------------------------------------------------- |
| `credentials`    | `fsRead`                    | self-contained    | read of its own directory                                                  |
| `marketplace`    | `fsRead`                    | self-contained    | read of its own directory                                                  |
| `openapi-bridge` | `network`, `fsRead`         | self-contained    | read of its own directory                                                  |
| `prompts`        | none                        | self-contained    | read of its own directory                                                  |
| `proxmox`        | `network`, `fsRead`         | self-contained    | read of its own directory                                                  |
| `registry-tools` | `fsRead`, `network`         | self-contained    | read of its own directory                                                  |
| `zabbix`         | `network`                   | self-contained    | read of its own directory                                                  |
| `memory-cmdb`    | `fsRead`                    | native addon      | the above **+ `--allow-addons`** and a read of the host's `better-sqlite3` |
| `net-utils`      | `network`, `exec`           | external binaries | the above **+ `--allow-child-process`**                                    |
| `nmap`           | `network`, `exec`           | external binaries | the above **+ `--allow-child-process`**                                    |
| `snmp`           | `network`, `exec`, `fsRead` | external binaries | the above **+ `--allow-child-process`**                                    |

### Scope of the measurement

The measurement covers load and registration, which is where a plugin's imports are fixed. It is not
a complete runtime budget:

- `credentials` writes `mcp_creds_store.json`, `mcp_creds_audit.log` and, when `MCP_CREDS_KEY` is
  unset, `mcp_creds_key` under `DATA_DIR` when a tool runs
  (`plugins/src/credentials/src/creds-crypto.ts`), and `memory-cmdb` writes its SQLite database
  there. The shipped grant gives neither a write path, and one would not make `credentials` or
  `proxmox` servable from the child: the grant is per tier, not per plugin, so every co-tenant
  would share the write, and the `datadir-refusal` block below gives the reasons the tier refuses
  both.
- `snmp` reads `/.dockerenv` and `/proc/1/cgroup` when it loads, to choose between running its
  binaries directly and through `docker exec` (`detectContainerEnvironment` in
  `plugins/src/snmp/src/tools.ts`). Under `--permission` both reads are refused, and the plugin then
  reports its detection as indeterminate, warns, and runs the binaries directly, so a grant set for
  `snmp` would need a read of both paths. `MCP_OD_SNMP_IN_CONTAINER` sets the answer without the
  probes. `testing/test_snmp_container_detection.js` pins the behaviour.
- Nothing here bounds network reach, because nothing can
  ([There is no network permission](#there-is-no-network-permission)).

### The self-contained plugins

The bundles the table marks self-contained load and register under `--permission` with one
`--allow-fs-read` of their own directory: no child process, no addon, no worker.
[The plugin reference](reference/PLUGINS.md) lists what each one serves.

**`marketplace` and `registry-tools` cannot move into the child.** They receive the plugin manager
and the plugin database as live object references, so they stay in the server process
([decision A](PLUGIN_SANDBOX_DESIGN.md#7-host-services-stay-in-the-host-decision-a)). Being handed
those services (`hostServicesFor` in `src/plugins/plugin-loader.ts`), rather than `require()`ing
the host build, is also what keeps their bundles self-contained.

The shared tier is the rest of the self-contained set: `credentials`, `openapi-bridge`, `prompts`,
`proxmox` and `zabbix`, which is `SHARED_TIER_PLUGINS` in `src/sandbox/grants.ts`.
`testing/test_sandbox_grants.js` fails if that list stops agreeing with the self-contained set the
measurement records, minus `marketplace` and `registry-tools`. The list is what the child's grants
are computed for, not what may run there: `MCPOD_SANDBOX_TIER` can route `openapi-bridge`,
`prompts` and `zabbix`, and refuses `credentials` and `proxmox`
([The tiers](#the-tiers--what-is-built-and-what-is-not)).

### The plugins that run external binaries: the container — or the systemd unit — is the boundary

`net-utils`, `nmap` and `snmp` exist to run `ping`, `nmap`, `snmpwalk` and similar binaries, so
`--allow-child-process` is not optional for them, and the flag invalidates the model. Node
constrains nothing they do: not their filesystem reach, not which binary they spawn, not what that
binary does once it runs.

For these three, the boundary is the operating-system unit the server runs in, and it is a different
object in each shipped deployment: the `mcp-server` container that `docker/compose.yml` defines, and,
on a bare host, which has no container, the systemd unit that `scripts/install_ubuntu.sh` writes.
[The container and the systemd unit](SECURITY_MODEL.md#the-container-and-the-systemd-unit) lists what
each one sets, the unit's ambient capabilities included, and what stays reachable inside it. Treat an
edit to either file as a security change.

The pairings that keep these plugins working inside those walls, the file capabilities on the image's
`nmap` against the container's `cap_add`, the unit's ambient capabilities against its bounding set, and the unit's address-family list
against what libpcap and `getifaddrs` open, are pinned by `testing/test_exec_boundary_parity.js`.
Each one fails at tool-call time on a deployed host, not at commit time, when it drifts.

The controls that apply to these three are unit-level: which networks the container joins or the
host reaches, which paths are writable, which capabilities the unit holds, and whether the plugins
run at all. Inside the server, [the per-capability gate](SECURITY_MODEL.md#the-per-capability-gate)
turns a tool off, and the plugins limit what a tool call can ask of a binary
([The limits on external programs](SECURITY_MODEL.md#the-limits-on-external-programs)). Those limits
are checks in the plugins' own code, not confinement of the binary.

#### The exec-broker alternative: costed, not built

A narrower design takes `--allow-child-process` away from plugin code and routes every spawn through
a host-side broker that checks the argv against a per-plugin allowlist. It is enforcement only once
these plugins run outside the server process; while they share it, any of their code can load
`child_process` itself. The cost is in the validation, because the dangerous argv space is in the
flags: `nmap --script` runs arbitrary code, `-oN` and `-iL` write and read files anywhere the account
reaches, and `snmpwalk -m` loads MIB files the caller chooses. The broker would have to restate each
tool's input schema at the spawn boundary and keep it current as tools gain flags, a cost that
recurs with every new tool. It would confine a compromised exec plugin to approved binaries and argv
shapes instead of `bash`. It would not limit what the approved invocations do, and `nmap` with
raw-socket capabilities on the deployment's networks is most of the exposure.

### The one native addon: memory-cmdb

`memory-cmdb` requires `better-sqlite3` (`plugins/src/memory-cmdb/src/store.ts`), so its bundle needs
`--allow-addons`. Native code is machine code in the process and is outside the permission model,
and `--allow-addons` names no addon, so it admits every `.node` file any co-tenant can reach.

The addon is the host's, not the bundle's. The manifest declares `better-sqlite3` as a host
dependency and the host binds the plugin's `require()` to its own copy
([Native Addons Are Bound To The Host](PLUGIN_AUTHORING.md#native-addons-are-bound-to-the-host-never-vendored),
which also gives the rules the shared sandbox and `PLUGIN_ALLOW_NATIVE` apply), so the bundle also
reads the host's `better-sqlite3`, `bindings` and `file-uri-to-path` (`HOST_ADDON_READS` in
`testing/test_bundle_self_containment.js`). `PLUGIN_ALLOW_NATIVE` is a review aid, not
confinement.

The database this addon writes is plaintext at rest
([Credentials and data at rest](SECURITY_MODEL.md#credentials-and-data-at-rest)), and
[ADR-memory-cmdb-encryption.md](adr/ADR-memory-cmdb-encryption.md) weighs encrypting it.

## The tiers — what is built, and what is not

> The mechanism (the IPC contract between host and child, the process lifecycle, and how capture and
> replay and the per-capability gate work across the process boundary) is in
> [PLUGIN_SANDBOX_DESIGN.md](PLUGIN_SANDBOX_DESIGN.md).

**Built, in `src/sandbox/`:** the grant computation, the supervisor that spawns the child under
`--permission`, the child host, the schema bridge that lets a proxied registration describe itself,
the host-side per-capability gate, and the crash contract. The escape suite measures the child's
containment on every gated run.

**Routed:** `prompts` and `openapi-bridge` by default, `zabbix` on request, and never
`credentials` or `proxmox`, for the reasons below.
[Which plugins route](PLUGIN_SANDBOX_DESIGN.md#41a-which-plugins-route) gives the posture of each,
and [Sandbox tier](ENVIRONMENT_VARIABLES.md#sandbox-tier) defines `MCPOD_SANDBOX_TIER`.

<!-- replicated-block: datadir-refusal -->

**`credentials` and `proxmox` are refused by code, and a missing write grant is not the reason.**
The grant model has a write component: `buildNodeArgs` (`src/sandbox/grants.ts`) emits one
`--allow-fs-write=` per computed write path, `ComputeGrantsOptions.writePaths` is where a
`$DATA_DIR` grant would go, and `testing/test_sandbox_write_grant.js` measures it. A `$DATA_DIR`
write path would unblock neither plugin.

**Two properties of the tier block them, and neither is a flag.** The shared tier is one process
with no isolation between co-tenants (§9 of `docs/PLUGIN_SANDBOX_DESIGN.md`), so routing
`credentials` would put the decrypted credential store in the same heap as `openapi-bridge`, which
parses specifications other people write. And the child is never given `MCP_CREDS_KEY`:
`SANDBOX_ENV_WITHHELD` (`src/sandbox/grants.ts`) subtracts it from the whole allowlist for that
reason, so a routed `credentials` could not decrypt a stored secret even with a write path, and
handing it the key is what the first property forbids.

**The remaining criterion is per-tenant isolation, a per-plugin process that is proposed and not
built, and no grant, flag or environment variable inside the shared tier can stand in for it**
(`DATA_DIR_BLOCKED` in `src/plugins/plugin-tier.ts`). Until then, naming either plugin in
`MCPOD_SANDBOX_TIER` throws a named `SandboxTierUnsupportedError`, and `all` withholds both with a
logged warning. The refusal is not a default-off flag, because a default-off flag lets one mistyped
environment variable take out credential storage on a live server. The outage is measured: under
the shipped grant set a child gets `ERR_ACCESS_DENIED` for `mkdirSync`, for `writeFileSync`, for
reading `mcp_creds_store.json` and for `existsSync($DATA_DIR)` (on Node.js v22.22.1 all four throw
rather than return a falsy answer), and both plugins touch that directory when a tool runs, so the
outage appears at the first tool call, not at boot.

<!-- end replicated-block: datadir-refusal -->

Replicated verbatim from §4.1a of `docs/PLUGIN_SANDBOX_DESIGN.md`, which declares this copy. Edit the
source and every copy together: `testing/test_doc_replica_parity.js` compares them byte for byte and
names the one that differs.

**Not built:** a process per installed plugin. Every installed plugin runs in the server process
([the co-tenant block](#co-tenants-in-the-shared-tier-are-not-isolated-from-each-other) below says
why none reaches the child), and
[the installed-plugin containment ADR](adr/ADR-installed-plugin-containment.md) proposes the
per-plugin process.

### What the child is granted

`computeSharedTierGrants` (`src/sandbox/grants.ts`) computes the grant before the spawn, for exactly
the plugins the deployment routes, and `SandboxSupervisor.start` (`src/sandbox/supervisor.ts`) spawns
the child with it. Node cannot widen a running process's permissions, so any change to the grant
takes a new child ([§4.2](PLUGIN_SANDBOX_DESIGN.md#42-the-grant-set-fixed-at-spawn)).

#### Filesystem

`buildNodeArgs` emits `--permission`, one `--allow-fs-read` per read path and one `--allow-fs-write`
per write path.

- **Read:** `dist-ts/src`, the compiled host code that the child host is part of; one subtree under
  `node_modules` for each package in `CHILD_RUNTIME_PACKAGES`; the bundle root of each routed plugin,
  `plugins/src/<name>`; and, as an exact file, each local `file:` spec that `OPENAPI_BRIDGE_CONFIG`
  names. On some `node_modules` layouts the per-package grant cannot hold and a wider subtree is
  granted; [§4.2a](PLUGIN_SANDBOX_DESIGN.md#42a-the-runtime-grant) lists the measured layouts.
- **Write:** nothing. `ComputeGrantsOptions.writePaths` exists and nothing in production passes it,
  so the argv carries no `--allow-fs-write`.
- **Everything else is refused.** The argv carries no `--allow-child-process`, `--allow-worker`,
  `--allow-addons` or `--allow-wasi`, so the child cannot start a process or a worker or load a
  native addon, and a read outside the list fails with `ERR_ACCESS_DENIED`. No path in `DATA_DIR` is
  granted unless an operator's `file:` spec lies there.

#### The child's environment is an allowlist, not the host's

`--permission` does not cover `process.env`, so the child receives an allowlist rather than the
host's environment ([how it is built](PLUGIN_SANDBOX_DESIGN.md#the-childs-environment-is-an-allowlist)).
The allowlist is the names Node itself reads (`LANG`, `LC_ALL`, `NODE_TLS_REJECT_UNAUTHORIZED`,
`TZ`), the names the routed plugins' bundles read, and the variables the operator's `upstreamAuth`
and `specAuth` entries name. `SANDBOX_ENV_WITHHELD` is then removed from the whole list: `MCP_CREDS_KEY` and
`NODE_OPTIONS`, below; `DATA_DIR` and `NODE_V8_COVERAGE`, which name paths the grant does not
cover; `FORCE_COLOR`, since the child's stdout is a pipe; and `NODE_EXTRA_CA_CERTS`,
`SSL_CERT_FILE` and `SSL_CERT_DIR` ([TLS trust](#tls-trust)). Underneath that, on every platform but
Windows, the SDK's `StdioClientTransport` adds `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM` and
`USER` with the host's values, whatever the allowlist says.

Two of the withheld names carry the weight. `MCP_CREDS_KEY` is the credential store's master key
(`getCredsKey` in `plugins/src/credentials/src/creds-crypto.ts`), so withholding it stops a co-tenant
decrypting the store without touching the filesystem. `NODE_OPTIONS` can widen the permission model
itself: a `--permission` child given `NODE_OPTIONS=--allow-fs-write=<dir>/*` writes there, and the
same child without it is refused.

The allowlist follows the tenancy, so routing `zabbix` with `MCPOD_SANDBOX_TIER` brings its variables
with it, and a deployment that does not route it never carries them.
`testing/test_sandbox_child_env.js` pins all of this against a real routed child, re-measures the
`NODE_OPTIONS` widening, and pairs every absence with a presence: both default-routed plugins still
activate, and `zabbix` still answers a real tool call. A narrowed environment otherwise fails
quietly: without `OPENAPI_BRIDGE_CONFIG`, openapi-bridge activates, serves its management tools and
registers none of the operator's spec tools.

This narrows the environment without closing every route to the server's: a symlink to
`/proc/<ppid>/environ` inside a granted tree still reads it
([A symlink inside a granted directory](#a-symlink-inside-a-granted-directory-reads-through-it)).

#### Network

Nothing restricts it ([Network is not enforced](SECURITY_MODEL.md#network-is-not-enforced)).

#### TLS trust

The child trusts Node's built-in certificate store and nothing else: the host's `--use-system-ca`
and its CA variables do not reach it ([§4.2b](PLUGIN_SANDBOX_DESIGN.md#42b-tls-trust-in-the-child)
says why). Against an endpoint whose certificate chains to a CA that only the host trusts, a routed
`openapi-bridge` cannot load a `url:` spec (it writes `failed to load spec <apiId>` to stderr, which
reaches the server's log, and registers no tools for that spec) or call the upstream API, and a
routed `zabbix` cannot call its API.

Run such a plugin in the server process, where `--use-system-ca` and `NODE_EXTRA_CA_CERTS` apply, by
leaving it out of `MCPOD_SANDBOX_TIER`: for `openapi-bridge`, `MCPOD_SANDBOX_TIER=prompts`. The
alternatives are a certificate from a publicly trusted CA or, for the spec document alone, a
`file:` spec. `NODE_TLS_REJECT_UNAUTHORIZED` does reach the child, but it switches verification off,
in the server as well; it does not add a CA.

#### Which capabilities it may register

The child answers an activation with the plugin's capabilities, and the server registers only what it
already expected (`src/sandbox/advertisement-policy.ts`):

- a tool, resource or prompt that the plugin's verified manifest declares;
- for `openapi-bridge`, also a tool whose name starts with the `toolPrefix` or `apiId` of a
  specification in `OPENAPI_BRIDGE_CONFIG`, is no longer than its `nameCap`, is not one of the server's
  own `mcp_od` or `openapi_bridge` names, and is not declared by another installed plugin.

Any other name, a reserved one such as `__proto__`, and an answer for another plugin fail the activation
with `ERR_SANDBOX_ADVERTISEMENT_REFUSED`, and nothing of the answer is registered. After a restart of
the child the same rule applies.

The server runs none of the child's regular expressions. A `pattern` in an advertised schema is left out
of the server's copy, so `tools/list` does not show it for a routed tool; the child still applies it to
every call. A schema that is nested deeper than 32 levels or has more than 1000 nodes is accepted loosely
from there on, with a warning. A resource template is refused when its expressions are not separated by
slashes.

#### Limits on what the child sends

These are fixed (`src/sandbox/limits.ts`, `src/sandbox/stderr-relay.ts`). Each is above what the shipped
plugins send in ordinary use. A result of `openapi-bridge` holds the API's answer twice, as text and as
structured content.

| What                                          | Limit                                                 | Past it                                                                                                                   |
| --------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| One protocol message                          | 24 MiB                                                | The child is killed. Calls in flight report `ERR_SANDBOX_OUTCOME_UNKNOWN` with the cause `ERR_SANDBOX_MESSAGE_TOO_LARGE`. |
| One tool result, resource or prompt           | 20 MiB                                                | The answer is discarded and the call fails with `ERR_SANDBOX_RESULT_TOO_LARGE`. The call itself completed.                |
| Tools, resources and prompts of one plugin    | 8192, 1024 and 1024                                   | The activation is refused.                                                                                                |
| A name, title, description or URI             | 128, 1024, 32768 and 2048 characters                  | The activation is refused.                                                                                                |
| One schema, annotation or metadata object     | 1 MiB                                                 | The activation is refused.                                                                                                |
| Lines on stderr, which reach the server's log | 8 KiB for one line, and 500 lines in 10 seconds       | The rest of the line is discarded; further lines are counted, and the count is logged.                                    |
| Starting, activating a plugin, and clean-up   | 30 seconds, 60 seconds, and 5 seconds after a failure | The plugin is not served. A child that answers nothing so delays a start by at most 95 seconds for each routed plugin.    |

Text from the child reaches the log and the audit trail as single lines without control characters. An
activation error in the child's own words starts with `Reported by the sandbox child:`.
`structuredContent.sandbox` in a tool result is written by the server only, to say what became of a call;
a field of that name from a plugin is moved to `structuredContent.sandbox_from_plugin`. A
`structuredContent.denied` from a routed plugin is the child's account of a refusal, which the server
passes on and does not check.

#### Process limits

The child has no heap, CPU or memory limit of its own. It runs as the server's account in the
server's control group, so the server's memory limit counts the server and the child together. That is
`MemoryMax=1G` in the systemd unit, and `mem_limit` in `docker/compose.yml`, which is 1 GB unless
`MCP_MEM_LIMIT` sets another. Each request the host sends the child times out after 60 seconds
(`DEFAULT_REQUEST_TIMEOUT_MS` in `src/sandbox/supervisor.ts`), and the caller then receives an ordinary
error while the handler may still be running in the child
([§3.5](PLUGIN_SANDBOX_DESIGN.md#35-in-flight-calls-when-the-child-dies-and-calls-that-time-out)). A
caller that cancels a call cancels it in the child too.

A child that exits while no call is waiting for it is started again after a second, at most 3 times in
10 minutes. After an exit under a call, after the server ended it for breaking a limit, and past those 3
times it stays down: its plugins stay listed, and every call to them reports an unknown outcome until a
routed plugin is deactivated and activated again
([§4.3](PLUGIN_SANDBOX_DESIGN.md#43-crash-detection-and-restart)).

The child exits when its server is gone, also when the server was killed. Code that never returns to the
event loop keeps it from noticing; the systemd unit and the container end such a process with the server.

<!-- measured-figures: sandbox-rss -->

### Measured cost

**This table is the one place in the repository that states these figures**, and other pages and
source comments link here. `testing/test_sandbox_memory_figures_cited_once.js` fails the build if one
of them appears outside these markers in a `.md`, `.ts` or `.js` file it walks. It walks no other
file type, so a figure restated in a `.env` sample, a JSON file or a shell script is not caught, and
the suite's header lists what else it cannot see.

The figures are for the shipped child: the supervisor, grant computation and entry point production
spawns. Node v22.22.1, a 4-core machine, `VmRSS` sampled to a settled maximum. Reproduce them with
`node scripts/measure-sandbox-rss.js`, which reports process totals and does not break them down by
library.

| what                                                    | RSS          |
| ------------------------------------------------------- | ------------ |
| bare `node`, nothing loaded                             | **56.9 MB**  |
| `node --permission` under the real grant set            | **56.4 MB**  |
| shared sandbox, 2 tenants (`prompts`, `openapi-bridge`) | **87.0 MB**  |
| shared sandbox, 3 tenants (+ `zabbix`)                  | **87.6 MB**  |
| the same 3 tenants as **separate** children             | **261.1 MB** |

Two things follow, both arithmetic on the rows above rather than further measurements.

**The permission model itself costs nothing measurable.** 56.4 MB against 56.9 MB bare is noise.

**The runtime and the MCP SDK are the cost, and a shared child pays it once.** The child runs an MCP
server over stdio, so it loads the SDK, and a third tenant cost 0.6 MB (87.6 against 87.0). The
measured ratio at three tenants is therefore **2.98x** (261.1 / 87.6): separate children grow by
about 87.0 MB each (261.1 / 3), while the shared child stays flat. Across the five plugins of
`SHARED_TIER_PLUGINS` (`credentials`, `openapi-bridge`, `prompts`, `proxmox` and `zabbix`), that
projects to ~435 MB against 88.8 MB (87.6 plus 0.6 for each of two further tenants), roughly
**4.9x**. The projection uses the five shared-tier plugins, not every bundle that is
[self-contained](#the-self-contained-plugins).

<!-- end measured-figures: sandbox-rss -->

That ratio is why first-party built-ins share one child, and why a process per plugin is proposed
only for installed plugins, where a heap of its own is worth the memory
([the installed-plugin containment ADR](adr/ADR-installed-plugin-containment.md)).

### Co-tenants in the shared tier are not isolated from each other

<!-- replicated-block: co-tenant-isolation -->

**Co-tenants in the shared sandbox are not isolated from each other.** They share one JS heap and
one union grant, so a plugin in that child can patch another tenant's functions, read whatever a
co-tenant left in memory, including a secret `credentials` has just decrypted, and read the others'
bundle directories.

That is weaker than one process per plugin, and it is accepted only because every tenant is a
first-party built-in whose source is in this repository. **It is not acceptable for an installed
plugin, and no installed plugin is in this tier, but what keeps it out is not a boundary.**
`PluginTierName` (`src/plugins/plugin-tier.ts`) is exactly `'host' | 'shared-sandbox'`, and
`resolvePluginTier` places every plugin that is not built in on the host, so **a plugin you install
runs in the host process with no boundary at all**, and every escape the shared tier refuses is
open to it. The per-plugin process that would give an untrusted plugin its own heap is proposed,
not built, and the type cannot represent it until it is.

**Measured, and pinned in the direction that matters.**
`testing/test_sandbox_escape_containment.js` activates two synthetic plugins in one sandbox and has
the first read a file out of the second's bundle. The read succeeds, and the suite asserts that it
succeeds, so a change that isolates co-tenants fails the build and names the files that then have
to change.

<!-- end replicated-block: co-tenant-isolation -->

Replicated verbatim from §9 of `docs/PLUGIN_SANDBOX_DESIGN.md`, which declares this copy. Edit the
source and every copy together: `testing/test_doc_replica_parity.js` compares them byte for byte and
names the one that differs.

The block leaves two things to this page. The `--permission` flags apply to the process as a whole,
so every co-tenant also holds the union of the tier's grants rather than its own: one module
registry, one set of built-in prototypes, one grant set. And the price of the alternative is in the
[Measured cost](#measured-cost) table: three tenants in one child against the same three as separate
children.

## What none of this changes

Installing a plugin runs its code as the server's user account. The child changes what a routed
plugin reaches once it runs, not whether an unreviewed plugin is safe to install
([Plugin execution](SECURITY_MODEL.md#plugin-execution-what-the-permission-model-does-and-does-not-do)).

The child protects only what is routed into it: by default `prompts` and `openapi-bridge`, and
never an installed plugin. The suites above show that the child refuses what it should and that the
routed plugins run in it. They show nothing about the plugins that run in the server process.
