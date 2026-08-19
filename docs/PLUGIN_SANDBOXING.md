# Plugin Sandboxing: What Is And Is Not Enforced

`SECURITY.md` states the position in one sentence: the plugin sandbox is advisory. This document
is the detail behind that sentence — per plugin, what a real sandbox could enforce, what it could
never enforce for three of them, and what the planned design gives up in exchange for being
affordable.

Read `SECURITY.md` first. It describes what runs today. **Everything under "Planned tiers" below is
design, not code.** Today all eleven built-in plugins are `require()`d into the server process and
the only checks are a static scan of the shipped bundle plus a `require()` guard that is installed
while the plugin registers and removed afterwards.

Sources of truth: `src/plugins/plugin-loader.ts`, each `plugins/src/<name>/mcp-plugin.json`,
`docker/Dockerfile`, `docker/compose.yml`.

The gaps in today's advisory checks are demonstrable rather than theoretical: `npm run
test:sandbox-escapes` installs inert hostile fixtures that each attempt one concrete escape and
reports which ones still work. It is opt-in and reports rather than fails, because every gap it
names is already known and written down in `SECURITY.md`.

## What Node's permission model can constrain

This is the entire flag surface, from `node --help` on both lines this repository targets — the
`^22.15.0 || >=24` range in `package.json` and the `node:24-alpine` image `docker/Dockerfile` pins.

| Flag                       | Node 22 | Node 24 | Constrains                                     |
| -------------------------- | ------- | ------- | ---------------------------------------------- |
| `--allow-fs-read=<paths>`  | yes     | yes     | which paths may be read                        |
| `--allow-fs-write=<paths>` | yes     | yes     | which paths may be written                     |
| `--allow-child-process`    | yes     | yes     | spawning external binaries (all or nothing)    |
| `--allow-addons`           | yes     | yes     | loading native `.node` addons (all or nothing) |
| `--allow-worker`           | yes     | yes     | `worker_threads`                               |
| `--allow-wasi`             | yes     | yes     | WASI                                           |
| `--allow-inspector`        | no      | yes     | the inspector protocol                         |

`--permission` turns the model on and is accepted on both lines; on 22 it is still spelled
`--experimental-permission` in the help text and carries the experimental caveat.

That table is the complete list. Anything not on it is not enforced by Node, at any version, for
any plugin.

### There is no network permission

Node has no network permission on either line, so `permissions.network` in a plugin manifest is
enforced by nothing — not today, and not under the planned design.

Measured on Node 22.22.1: a script run with `--permission` and a single `--allow-fs-read` of its own
directory still creates a listening socket and connects to it. There is no flag that would have
stopped it.

What `permissions.network` _does_ do today is widen the advisory guard's module allowlist so the
plugin may `require()` `net`, `dns`, `http`, `https` and `tls` while it registers. That is a
statement about imports, not about egress, and it lapses when registration ends. A plugin denied
those modules still reaches the network through any bundled dependency that has them.

**Egress is constrained by the container's network (or, on a bare-host install, by the host's
network position) and by your network. Nothing else constrains it.**

### `--allow-child-process` invalidates the rest of the model

Node says so itself. Running with the flag prints:

```
SecurityWarning: The flag --allow-child-process must be used with extreme caution.
It could invalidate the permission model.
```

Measured on Node 22.22.1, with `--permission --allow-fs-read=<dir> --allow-child-process`: the
process's own read of a file outside `<dir>` fails with `ERR_ACCESS_DENIED`, and
`execFileSync('/bin/cat', [that same file])` returns its contents. A child process does not inherit
the parent's permissions, and Node offers no way to restrict _which_ binary is spawned. Granting
child-process grants everything the service account can do.

## Measured: what each built-in plugin needs

Measured against the **shipped bundles** — `plugins/src/<name>/dist`, the tree that actually gets
loaded — not against the TypeScript sources.

| Plugin           | Declared `permissions`         | Tier              | Flags its bundle needs                  |
| ---------------- | ------------------------------ | ----------------- | --------------------------------------- |
| `credentials`    | `fsRead`, `fsWrite`            | self-contained    | read of its own directory               |
| `marketplace`    | `fsRead`                       | self-contained    | read of its own directory               |
| `openapi-bridge` | `network`, `fsRead`            | self-contained    | read of its own directory               |
| `prompts`        | none                           | self-contained    | read of its own directory               |
| `proxmox`        | `network`, `fsRead`, `fsWrite` | self-contained    | read of its own directory               |
| `registry-tools` | `fsRead`, `fsWrite`, `network` | self-contained    | read of its own directory               |
| `zabbix`         | `network`                      | self-contained    | read of its own directory               |
| `memory-cmdb`    | `fsRead`, `fsWrite`            | native addon      | the above **+ `--allow-addons`**        |
| `net-utils`      | `network`, `exec`              | external binaries | the above **+ `--allow-child-process`** |
| `nmap`           | `network`, `exec`              | external binaries | the above **+ `--allow-child-process`** |
| `snmp`           | `network`, `exec`, `fsRead`    | external binaries | the above **+ `--allow-child-process`** |

The declared column and the measured column answer different questions. Declared is what the author
said the plugin intends to do; measured is what the bundle actually required in order to load and
register. Where they differ, trust neither as a permission budget on its own — see the scope note.

### Scope of the measurement

The measurement covers **load and registration**, the point at which a plugin's imports are fixed.
It is not a complete runtime budget:

- `credentials` writes `mcp_creds_store.json` and `mcp_creds_key` under `DATA_DIR` when a tool runs
  (`plugins/src/credentials/src/creds-crypto.ts`), and `memory-cmdb` writes its SQLite database
  there. A real deployment therefore also grants `--allow-fs-write` scoped to `DATA_DIR`, which is
  a per-tier grant rather than a per-plugin one — anything sharing that process shares that write.
- **`snmp` probes `/.dockerenv` and `/proc/1/cgroup` at load time** to decide whether to run its
  binaries directly or `docker exec` them into the lab container
  (`plugins/src/snmp/src/tools.ts`). Under `--permission`, reads of both paths **throw**
  `ERR_ACCESS_DENIED` rather than returning "not there", so any future `--permission` rollout that
  covers `snmp` must add `--allow-fs-read=/.dockerenv --allow-fs-read=/proc/1/cgroup` to its grant
  set. Without those two reads the detection reports `indeterminate` and warns — it no longer
  silently misdetects "host" (that conflation is fixed and pinned by
  `testing/test_snmp_container_detection.js`), and `MCP_OD_SNMP_IN_CONTAINER=true|false` pins the
  verdict deterministically — but a grant table that omits the two paths is still shipping a
  warning on every boot and an execution mode chosen on no evidence.
- Nothing here bounds outbound network, because nothing can. See above.

### The seven self-contained plugins

Their bundles load and register under `--permission` with one `--allow-fs-read` of their own
directory: no child process, no addon, no worker. Together they serve 44 tools (`prompts`
contributes prompts rather than tools).

They are self-contained only because host modules are now handed to them rather than `require()`d
out of the build tree. `marketplace` and `registry-tools` previously reached into `dist-ts` at
tool-call time, which dragged `better-sqlite3` and the whole host build into their permission
budgets — an addon requirement they inherited rather than needed. See the injection comment in
`runCreatePluginWithRuntimeGuards` in `src/plugins/plugin-loader.ts`.

### The three that run external binaries: the container — or the systemd unit — is the boundary

`net-utils`, `nmap` and `snmp` exist to run `ping`, `nmap`, `snmpwalk` and friends. Running external
binaries is their entire purpose, so `--allow-child-process` is not a configuration choice for them;
without it they do nothing at all.

**For these three, the OS-level unit the server runs in is the security boundary, and no Node flag
changes that.** Node cannot constrain them — not their filesystem reach, not which binary they
spawn, not what that binary does once it is running. A process spawned from inside them is outside
the permission model entirely.

This project ships two deployment shapes, and the boundary is a different object in each. Do not
let the word "container" stand in for both: the bare-host install has no container, and pretending
otherwise describes a wall that is not there.

**In the docker/ lab, the boundary is the `mcp-server` container**, and `docker/compose.yml` sizes
it: non-root (`USER mcpuser` in the image), `read_only` root filesystem with tmpfs for the paths
that need writes, `cap_drop: ALL` plus exactly the three capabilities the file capabilities on
`/usr/bin/nmap` name, and the container runtime's default seccomp profile (a deliberate,
documented choice over a bespoke profile nobody would maintain). What remains inside that
boundary:

- every binary in the image is reachable, not only the ones these plugins intend to use —
  `nmap`, `net-snmp-tools`, `wget`, `curl`, `bash` are all installed by `docker/Dockerfile`;
- `/usr/bin/nmap` carries `cap_net_raw,cap_net_admin,cap_net_bind_service+eip` file capabilities,
  and `docker/compose.yml` grants the container `NET_RAW`, `NET_ADMIN` and `NET_BIND_SERVICE`, so a
  process that can spawn `nmap` can craft raw packets on every network the container is attached to;
- the container's mounts are reachable, including the data volume with the credential store;
- the container's network is reachable, and it is the only thing limiting where these tools reach.

**On a bare-host install, the boundary is the systemd unit** that `scripts/install_ubuntu.sh`
writes: the dedicated non-root `mcpod` account, `ProtectSystem=strict` with `DATA_DIR` as the only
writable path, `CapabilityBoundingSet` of exactly the three network capabilities (which caps any
elevation a child could attempt, setuid-root binaries included), `RestrictAddressFamilies`,
`PrivateTmp`, `PrivateDevices`, and the rest of the confinement commented line-by-line in the unit
template — including, with reasons, the options deliberately _not_ set (`NoNewPrivileges`,
`MemoryDenyWriteExecute`, `SystemCallFilter`), each of which would break either node itself or the
exec plugins' ability to spawn and use `nmap`/`snmpwalk`. What remains inside that boundary is
everything the `mcpod` account can read on the host, every binary it can execute, and every network
the host can reach — which on a discovery server is typically much more network than the lab
container joins. The unit file is the wall; treat edits to it as security changes.

The pairings that keep the exec three working inside those walls — file capabilities on nmap vs.
the container's `cap_add` vs. the unit's bounding set, and the address-family list vs. what
libpcap and getifaddrs actually open — are pinned by `testing/test_exec_boundary_parity.js`,
because each of them fails at tool-call time on a deployed host, not at commit time, when it
drifts.

So the operator controls that are real for these three are unit-level controls: which networks the
container joins (or which network position the host occupies), which volumes/paths are writable,
which capabilities the unit is granted, and whether these plugins are running at all. That last
one has a tool — see below.

#### The exec-broker alternative: costed, not built

There is a narrower design than "the unit is the boundary": remove `--allow-child-process` from
plugin code entirely and route every spawn through a host-side broker that validates the argv
against a per-plugin allowlist before executing it. Honest costing, so the option stays visible
without being oversold. It is only meaningful **after** the planned process split lands: today the
exec plugins share the server process, where any code can `require('child_process')` itself and no
wrapper is enforcement (the module-load guard is a review aid, not a control). Given the split, the
broker is an IPC endpoint plus validation. The validation is where the real cost lives: a
binary-name allowlist alone buys almost nothing, because the dangerous argv space is in the flags —
`nmap --script` is arbitrary code execution by design, `-oN`/`-iL` are file write/read anywhere the
account reaches, and `snmpwalk -m` loads attacker-chosen MIB files — so the broker must validate
per-flag argv shapes, which for the roughly two dozen tools across these three plugins amounts to
re-stating each tool's input schema at the spawn boundary and maintaining it as tools grow flags.
Estimate: two to four weeks to build properly against the existing tool set, plus a permanent tax
on every new exec-backed tool. What it buys over unit confinement: a compromised exec-tier plugin
could run only the blessed binaries with blessed argv shapes, instead of `bash` — real, because the
shell and every other binary are inside the unit boundary and the broker is the only control that
distinguishes them. What it does not buy: any limit on what the blessed invocations themselves can
do, and `nmap` with raw-socket capabilities on the deployment's networks is already most of the
crown jewels. Verdict: worth pricing into the process-split milestone; not worth building while the
plugins share the server process, where it would be theater.

### The one native addon: memory-cmdb

`memory-cmdb` requires `better-sqlite3` directly (`plugins/src/memory-cmdb/src/store.ts`), so its
bundle needs `--allow-addons`. Native code is machine code in the process; it is not subject to the
permission model and cannot be made subject to it. `--allow-addons` is also all-or-nothing: it does
not name an addon, so it admits every `.node` file any co-tenant can reach.

The advisory `PLUGIN_ALLOW_NATIVE` flag is a separate, weaker thing: it makes the load-time guard
refuse `.node` requires from plugin code. It is a review aid, not a confinement.

The SQLite database this addon writes is **plaintext at rest** — whether that stays the tier, and
what any encryption option would actually buy, is worked through in
[adr/ADR-memory-cmdb-encryption.md](adr/ADR-memory-cmdb-encryption.md).

## The mitigation that exists today: the per-capability gate

For the three exec plugins, and for any capability an operator does not want served, the real
control available right now is the per-capability gate:

- `mcp_od_registry_disable_capability` stops serving **one named** tool, resource or prompt while
  the rest of its plugin keeps running. The capability disappears from `tools/list`, calls to it are
  rejected on every connected session and on sessions that connect later, and the decision is
  persisted, so it survives a restart.
- `mcp_od_registry_enable_capability` reverses it.
- `mcp_od_registry_deactivate` goes further and stops the whole plugin.

This is a real reduction in what a client can reach — narrower than deactivating a plugin, and it
outlives the process. Treat it as the standing answer to "I want the discovery tooling but not
`mcp_od_nmap_tcp_syn_scan` on this deployment".

It is a control over what the **server serves to clients**. It is not a sandbox: it does not
constrain plugin code that is already loaded and running, and it does nothing about a plugin doing
something on its own initiative. For untrusted plugin code, the answer remains not installing it.

`SANDBOX_AVAILABLE` is not this control, and not any control. It is an operator assertion consumed
only by the `sandbox-required` dependency policy in `src/plugins/plugin-loader.ts`. Setting it
creates no sandbox, and no built-in plugin uses that policy.

## Planned tiers — design, not code

> The mechanism — the host/sandbox IPC contract, process lifecycle, and how capture/replay and the
> per-capability gate survive a process boundary — is specified separately in
> [PLUGIN_SANDBOX_DESIGN.md](./PLUGIN_SANDBOX_DESIGN.md). That document also records a decision that
> changes the numbers below: `marketplace` and `registry-tools` receive host objects **by reference**,
> which a child process cannot receive, so the first implementation of the shared tier covers **five**
> plugins rather than seven.

None of this is implemented. It is recorded here so the docs describe the same shape the code is
heading toward, and so the trade it makes is visible before it lands rather than after.

Measured cost, which is why the shape is what it is:

- the seven self-contained bundles in **one** process under `--permission`: **77.8 MB**, 44 tools;
- the same seven as **separate** processes: **460 MB**;
- roughly **87%** of each of those processes is a copy of the Node runtime, not plugin code.

Per-plugin isolation for the first-party set therefore costs about six times the memory for exactly
the same 44 tools. The planned split spends that money only where it buys something:

1. **Host process** — the server, transports, registry, plugin database.
2. **One shared sandbox process** for first-party constrainable built-ins, under `--permission` with
   a read of the plugin directory and a write scoped to `DATA_DIR`.
3. **One process per untrusted plugin** — anything third-party gets its own permission budget and
   its own heap, because the memory is worth it there.
4. **Container confinement** for `net-utils`, `nmap` and `snmp`. There is no Node-level tier for
   these; see above.

### Co-tenants in the shared tier are not isolated from each other

This is the part that is easy to miss and expensive to discover late.

The shared sandbox process is one process: one JS heap, one module registry, one set of built-in
prototypes. Any plugin in it can monkey-patch any other — replace a function on a shared module,
patch a prototype, wrap a callback, or read whatever a co-tenant left in memory, including a secret
the `credentials` plugin has just decrypted. The `--permission` flags apply to the process as a
whole, so every co-tenant also holds the union of the tier's grants, not its own.

That is **strictly weaker than one process per plugin**, and it is the price of the six-times memory
difference. It is defensible only for first-party plugins whose source is in this repository and
reviewable. A plugin you did not write does not belong in that tier, which is why the design gives
untrusted plugins their own process even though that is the expensive option.

## What none of this changes

Installing a plugin still means running its code as the server's user account. Process isolation,
once it exists, will change what a plugin reaches _after_ it is running; it will not make an
unreviewed plugin safe to install. `SECURITY.md` remains the statement of record on that.
