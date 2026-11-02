# Plugin Sandboxing: What Is And Is Not Enforced

This document is the detail behind `SECURITY.md`'s position — per plugin, what a real sandbox can
enforce, what it can never enforce for four of them, and what the shared-tier design gives up in
exchange for being affordable.

**The one-line state of play.** A containment layer for the shared tier is **built, measured and
routed for two of the eleven built-in plugins**. On a server that configures nothing, `prompts` and
`openapi-bridge` are activated inside a `node --permission` child and served to clients through a
host-side proxy; the other nine are still `require()`d into the server process, and the only checks
on that path are a static scan of the shipped bundle plus a `require()` guard installed while the
plugin registers and removed afterwards. **Both of those are advisory author-time lint, not security
controls** — this document does not describe them as boundaries anywhere, and neither should
anything else.

Of the three shared-tier plugins that are not routed, `credentials` and `proxmox` are refused by
code — not for want of a write grant, which would not unblock them; see "The tiers" below — and
`zabbix` is opt-in with unmeasured TLS behaviour under the child. `openapi-bridge`, routed by
default, shares that TLS caveat: the child gets neither the host's `--use-system-ca` nor
`NODE_EXTRA_CA_CERTS`/`SSL_CERT_FILE`/`SSL_CERT_DIR`. `MCPOD_SANDBOX_TIER=off` puts
all eleven back in-process.

Read `SECURITY.md` first: it states what a running server is doing. This document states what each
tier's boundary is, and — in the "Enforced today?" column of `SECURITY.md`'s table — which of them
are load-bearing right now.

Sources of truth: `src/sandbox/`, `src/plugins/plugin-loader.ts`, each
`plugins/src/<name>/mcp-plugin.json`, `docker/Dockerfile`, `docker/compose.yml`.

### The two measurements this document rests on

Neither is an argument; both are suites that run.

- **The in-process gaps are real.** `npm run test:sandbox-escapes` installs fifteen inert fixtures
  — three controls and twelve that each attempt one concrete escape — against an in-process plugin.
  **Eleven succeed**:
  dynamic `import()` of `fs`/`child_process` from a tool handler, a `worker_threads` isolate, six
  spellings of a specifier the scanner cannot match, an evaded specifier deferred past the load
  guard, and a payload in a `dist/p.dat` the scanner never opens. It is opt-in and reports rather
  than fails, because every gap it names is known and written down.
- **The shared sandbox refuses all eleven.** `testing/test_sandbox_escape_containment.js` runs the
  _same fixtures_ — shared source, not a second copy — inside the real supervisor's child under
  `--permission`. Every one is refused by Node at the syscall: `ERR_ACCESS_DENIED` for the
  filesystem cases, `Access to this API has been restricted` for exec and for worker creation. That
  suite is part of `npm run test:policy` and **fails the build** if any fixture stops being refused.

So the eleven gaps are no longer a standing disclosure with no owner. They are open on the
in-process path, closed on the sandbox path, and the closure is gated.

**And the sandbox path now has tenants.** `testing/test_sandbox_routing_end_to_end.js` is the third
measurement this document rests on: it activates a plugin through the real plugin manager and reads
back the pid of the process that ran the handler, so "routed" is a number the host cannot fake, and
it watches Node refuse that same handler a file the host reads successfully in the same run. It is
also part of `npm run test:policy` and fails the build.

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
enforced by nothing — not in-process, and not inside the shared sandbox that now exists. A plugin
in that sandbox has its filesystem contained and its egress entirely unbounded.

Measured on Node 22.22.1: a script run with `--permission` and a single `--allow-fs-read` of its own
directory still creates a listening socket and connects to it. There is no flag that would have
stopped it.

What `permissions.network` _does_ do today is widen the advisory guard's module allowlist so the
plugin may `require()` `net`, `dns`, `http`, `https` and `tls` while it registers. That is a
statement about imports, not about egress, and it lapses when registration ends. A plugin denied
those modules still reaches the network through any bundled dependency that has them.

**Egress is constrained by the container's network (or, on a bare-host install, by the host's
network position) and by your network. Nothing else constrains it.**

### A symlink inside a granted directory reads through it

`--allow-fs-read` matches the path a syscall asks for against the granted patterns **lexically**,
and resolves neither side. Measured on Node 22.22.1 with a granted directory `G` and an alias
`A -> G`:

| grant | read         | result                                        |
| ----- | ------------ | --------------------------------------------- |
| `G`   | `G/f`        | allowed                                       |
| `G`   | `A/f`        | **denied** — a grant is not followed inward   |
| `A`   | `G/f`        | **denied** — the grant itself is not resolved |
| `G`   | `G/link`→`/` | **allowed** — but it does leak outward        |

The last row is the one that matters. A symlink placed anywhere inside a granted subtree is a read
grant on its target. Under a grant of nothing but one bundle directory, a link named `hostfs -> /`
inside that bundle yields `/etc/passwd`, the plugin database, and `/proc/<ppid>/environ` — which
returns the host process's entire environment, and on a deployment that is every credential the
server was started with. The same files are refused at their real paths in the same child.

No grant computation prevents this, because the permission model never sees the link.

**What keeps it out of reach today is that nothing installable writes into a granted tree.** The
shared tier grants `dist-ts/src` and `plugins/src/<name>` — the compiled runtime and the builtin
bundle roots, both first-party — plus what the child needs out of `node_modules`, which is a package
manager's output rather than anyone's bundle, plus one file grant per local spec file
`OPENAPI_BRIDGE_CONFIG` names. No installed bundle's tree is granted at all: `resolvePluginTier`
(`src/plugins/plugin-tier.ts`) routes only builtins, and demotes a non-builtin to the host with the
reason _"installed bundles resolve outside the shared tier grant"_. So nothing a plugin author ships
gets to write into a directory this tier hands the child.

`testing/test_sandbox_grant_reachability.js` asserts the leak itself still works, rather than
describing it as closed, and carries the two tripwires that watch the granted trees. The first walks
the first-party trees, named from `SHARED_TIER_PLUGINS` so that it keeps watching them even if the
grant computation stops naming them. The second takes its walk roots from the grant set the
deployment actually computed and asserts the stronger property that **no** granted subtree holds a
symlink at all — with one exception it does not hardcode either: a subtree that had to be granted
whole because the per-package narrowing could not hold on that layout is a package manager's entire
output, carries twelve npm bin shims on a clean `npm ci`, and keeps the weaker property that no link
in it resolves out of the granted set. Both confirm with `lstat` rather than the
`readdir` dirent, because a dirent reports a real symlink as a regular file on any filesystem that
emulates links in a file (CIFS/SMB with `mfsymlinks`), and a tripwire that is blind on a developer's
own filesystem is not a tripwire.

**Installing a bundle refuses a symbolic link, and that is a different altitude.** `copyDirectory` in
`src/plugins/plugin-manager.ts` throws `Refusing to install plugin bundle: symbolic link at …`
rather than copying such an entry or, as it used to, silently dropping it; the kind is read with
`lstat` for the reason just given. An archive cannot smuggle one past extraction either — an entry
whose attributes say `S_IFLNK` is written out as a regular file holding the target text.
`testing/test_plugin_install_symlink_refusal.js` drives a real install over a staged tree with a
link in it and asserts the refusal, that no link is under the install root, and that the link
target's bytes are not there either. What that refusal is _for_: `src/plugins/manifest-identity.ts`
states it as a precondition of its containment guard today, and it is what would make granting an
installed tree as a subtree a safe change to make later. It is not holding a boundary that exists
now, because no tier grants that tree.

What none of it covers, said plainly: a plugin installed from a **directory** is never copied — its
own directory is what gets recorded — so a symlink an operator leaves in such a tree is never seen
by the refusal. That is local filesystem write access the operator already had, and it is the same
class as `host` tier itself.

This is a limit of granting a **directory**. A grant derived per **file** does not have it: the
integrity hash's file list (`computeDistHashDetailed`) skips anything that is not a regular file,
so a grant built from it is symlink-free by construction — on filesystems whose dirent reports
link type; on CIFS `mfsymlinks` it would need the tripwires' `lstat` confirmation. That is the direction for any tier whose
tenant is not first-party.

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

These are what each manifest DECLARES. There is one filesystem permission and `fsRead` is it: it
admits the whole `fs` module, writes included — see `SECURITY.md` and `docs/PLUGIN_AUTHORING.md`.
The retired `fsWrite` appears in no shipped manifest. The declared column is kept beside the
measured one because what a manifest says and what the runtime does are exactly the two things
this table exists to let you compare.

| Plugin           | Declared `permissions`      | Tier              | Flags its bundle needs                  |
| ---------------- | --------------------------- | ----------------- | --------------------------------------- |
| `credentials`    | `fsRead`                    | self-contained    | read of its own directory               |
| `marketplace`    | `fsRead`                    | self-contained    | read of its own directory               |
| `openapi-bridge` | `network`, `fsRead`         | self-contained    | read of its own directory               |
| `prompts`        | none                        | self-contained    | read of its own directory               |
| `proxmox`        | `network`, `fsRead`         | self-contained    | read of its own directory               |
| `registry-tools` | `fsRead`, `network`         | self-contained    | read of its own directory               |
| `zabbix`         | `network`                   | self-contained    | read of its own directory               |
| `memory-cmdb`    | `fsRead`                    | native addon      | the above **+ `--allow-addons`**        |
| `net-utils`      | `network`, `exec`           | external binaries | the above **+ `--allow-child-process`** |
| `nmap`           | `network`, `exec`           | external binaries | the above **+ `--allow-child-process`** |
| `snmp`           | `network`, `exec`, `fsRead` | external binaries | the above **+ `--allow-child-process`** |

The declared column and the measured column answer different questions. Declared is what the author
said the plugin intends to do; measured is what the bundle actually required in order to load and
register. Where they differ, trust neither as a permission budget on its own — see the scope note.

### Scope of the measurement

The measurement covers **load and registration**, the point at which a plugin's imports are fixed.
It is not a complete runtime budget:

- `credentials` writes `mcp_creds_store.json`, `mcp_creds_audit.log` and (when `MCP_CREDS_KEY` is
  unset) `mcp_creds_key` under `DATA_DIR` when a tool runs
  (`plugins/src/credentials/src/creds-crypto.ts`), and `memory-cmdb` writes its SQLite database
  there. The shipped configuration grants neither of them a write path, and both are refused from
  the tier by code — see the `datadir-refusal` block below for why a write grant is not what is
  missing. The reason a write path would not settle it is visible right here: the grant is per-tier,
  not per-plugin, so anything sharing that process would share that write.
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

### The seven self-contained plugins — of which five can actually be sandboxed

Their bundles load and register under `--permission` with one `--allow-fs-read` of their own
directory: no child process, no addon, no worker. Together they serve 46 tools, plus whatever spec
tools the operator's `OPENAPI_BRIDGE_CONFIG` makes `openapi-bridge` register (`prompts` contributes
prompts rather than tools).

**Self-contained is not the same as sandbox-able, and the difference is two plugins.**
`marketplace` and `registry-tools` receive the plugin manager and the plugin database as _live
object references_, and a live reference does not cross a process boundary. Proxying their
`install`/`activate` calls back into the host would be worse than not sandboxing them: a contained
plugin could then escape by installing an uncontained one. They stay in the host process with no
boundary at all, and their protection is that they are first-party and reviewable — nothing else.

The shared tier is therefore **five** plugins: `credentials`, `openapi-bridge`, `prompts`,
`proxmox`, `zabbix`. That list is `SHARED_TIER_PLUGINS` in `src/sandbox/grants.ts`, and
`testing/test_sandbox_grants.js` fails if it stops agreeing with the self-containment measurement
minus those two. Where this document says five it means five; seven is the measurement, not the
tier.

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

The advisory `PLUGIN_ALLOW_NATIVE` flag is a separate, weaker thing: unset or `false` — the
default — the load-time guard and static scan refuse `.node` requires from plugin code, and setting
it `true` lifts that refusal. It is a review aid, not a confinement.

The addon is the **host's**, not the bundle's. memory-cmdb's bundle declares better-sqlite3 in
`hostDependencies` and carries no compiled code. The host binds its `require()` to the copy
`plugin-db` already loaded (`src/plugins/host-dependencies.ts`). For an installed copy of the bundle,
`PLUGIN_ALLOW_NATIVE` is a real refusal at verify, not an advisory one. None of this changes the
containment picture above: whoever's copy it is, it is still machine code in the process. The
shared sandbox refuses a bundle that declares a host dependency, because the child has no binding
to offer it.

The SQLite database this addon writes is **plaintext at rest** — whether that stays the tier, and
what any encryption option would actually buy, is worked through in
[adr/ADR-memory-cmdb-encryption.md](adr/ADR-memory-cmdb-encryption.md).

## The mitigation that exists today: the per-capability gate

For the three exec plugins, and for any capability an operator does not want served, the real
control available right now is the per-capability gate:

- `mcp_od_registry_disable_capability` stops serving **one named** tool, prompt or fixed-URI
  resource while the rest of its plugin keeps running. A resource _template_ on an in-process
  plugin (every installed plugin) is the exception: the SDK's `disable()` leaves it listed and
  readable. No built-in registers one. The capability disappears from `tools/list`, calls to it are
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

## The tiers — what is built, and what is not

> The mechanism — the host/sandbox IPC contract, process lifecycle, and how capture/replay and the
> per-capability gate survive a process boundary — is specified separately in
> [PLUGIN_SANDBOX_DESIGN.md](./PLUGIN_SANDBOX_DESIGN.md).

**Built, in `src/sandbox/`:** the grant computation, the supervisor that spawns the child under
`--permission`, the child host, the schema bridge that lets a proxied registration describe itself,
the host-side per-capability gate, and the crash contract. Its containment is measured against the
escape suite on every gated run.

**Also built: the routing.** `prompts` and `openapi-bridge` are activated inside the child on a
server that configures nothing, `zabbix` is opt-in, and `credentials` and `proxmox` are refused by
code — for the reason below, which is not the one this paragraph used to give.

<!-- replicated-block: datadir-refusal -->

**`credentials` and `proxmox` are refused by code, and a missing write grant is not the reason.**
`buildNodeArgs` emits one `--allow-fs-write=` per computed write path (`src/sandbox/grants.ts:979`)
and `ComputeGrantsOptions.writePaths` is where a `$DATA_DIR` grant would go, so the write component
exists and is measured by `testing/test_sandbox_write_grant.js`. The criterion this refusal used to
carry — "when a write-grant component lands in `buildNodeArgs` and is measured" — has been MET, and
it unblocked neither plugin. Issuing a `$DATA_DIR` write path would not change the answer.

**Two properties of the tier block them, and neither is a flag.** The shared tier is ONE process
with no isolation between co-tenants (§9 of `docs/PLUGIN_SANDBOX_DESIGN.md`), so routing
`credentials` would put the decrypted credential store in the same heap as `openapi-bridge`, whose
job is parsing specifications somebody else wrote. And the child is never given `MCP_CREDS_KEY`:
`SANDBOX_ENV_WITHHELD` (`src/sandbox/grants.ts:473`) subtracts it from the whole union, for exactly
that reason — so a routed `credentials` could not decrypt a stored secret even with a write path,
and the only way to hand it the key is the thing the first property forbids.

**The remaining criterion is per-tenant isolation — the per-plugin process that is specified and not
built — and no grant, flag or env var inside the shared tier can stand in for it**
(`src/plugins/plugin-tier.ts:43-56`). Until then, naming either in `MCPOD_SANDBOX_TIER` throws a
named `SandboxTierUnsupportedError`, and `all` withholds both with a logged warning, rather than
defaulting them off, because a default-off flag still lets one
env-var typo take out credential storage on a live server. The measured outage is real and stands on
its own: under the shipped grant set a child returns `ERR_ACCESS_DENIED` for `mkdirSync`, for
`writeFileSync`, for reading `mcp_creds_store.json` and even for `existsSync($DATA_DIR)` — on node
v22.22.1 all four throw rather than returning a falsy answer — and both plugins touch that directory
on the CALL path, so it lands at first tool call rather than at a healthy-looking boot.

<!-- end replicated-block: datadir-refusal -->

Replicated verbatim from `docs/PLUGIN_SANDBOX_DESIGN.md` §4.1a, which is the binding contract for
the shared tier and declares this copy. Do not edit it here alone —
`testing/test_doc_replica_parity.js` compares the copies byte for byte and names the one that
moved.

**Not built:** the per-plugin process for untrusted plugins — tier 3 below. `resolvePluginTier`
demotes any non-builtin to the host outright, and `PluginTierName` is exactly
`'host' | 'shared-sandbox'`, so tier 3 is not merely absent from the code, it is unrepresentable in
the type. **A plugin installed from the marketplace runs in the host process with no boundary at
all** — every escape the shared tier refuses is open to it. Also outstanding for that tier: its
own list-changed reconciliation and shutdown ordering (the shared tier's landed with the routing —
`docs/PLUGIN_SANDBOX_DESIGN.md` §3.6, §4.4).

Read the table in `SECURITY.md` for which of the four boundaries below is actually holding a
deployment right now. Two are: container confinement for the exec three, and the shared sandbox for
the two routed plugins.

<!-- measured-figures: sandbox-rss -->

### Measured cost

**This table is the one place in the repository that states these numbers.** The two design
documents and the source comment in `src/plugins/plugin-tier-runtime.ts` point at it rather than
restating a figure, because restating is what let them go on quoting numbers that had already been
corrected here. `testing/test_sandbox_memory_figures_cited_once.js` fails the build if one of the
figures below reappears outside these markers in any `.md`, `.ts` or `.js` file it walks. That is
the scope, stated rather than rounded up to "anywhere": a figure restated in a `.env` sample, a JSON
file or a shell script is not caught, and the suite's own header lists what else it cannot see.

These are the **shipped** child — the same supervisor, grant computation and entry point production
spawns — not the synthetic fixture the design was first argued from. Node v22.22.1, 4-core box,
`VmRSS` sampled to a settled maximum. Reproduce with `node scripts/measure-sandbox-rss.js`.

| what                                                    | RSS          |
| ------------------------------------------------------- | ------------ |
| bare `node`, nothing loaded                             | **56.9 MB**  |
| `node --permission` under the real grant set            | **56.4 MB**  |
| shared sandbox, 2 tenants (`prompts`, `openapi-bridge`) | **87.0 MB**  |
| shared sandbox, 3 tenants (+ `zabbix`)                  | **87.6 MB**  |
| the same 3 tenants as **separate** children             | **261.1 MB** |

Three things follow. The first is arithmetic on the rows above; the second adds a method note about
the probe these figures replaced, and the third cites the source that fixes the tenant count. None
is a further measurement.

**The permission model itself is free.** 56.4 MB against 56.9 MB bare — the difference is noise.
Whatever the sandbox costs, it is not `--permission`.

**The shipped child costs more than the probe the design was first argued from, and so does the
per-process alternative it is weighed against.** That probe did not load the MCP SDK; the shipped
child must, because it runs a real MCP server over stdio and that is the entire IPC design. Both
halves of the old comparison were understated, but NOT by the same amount: the per-process side moved
about half again as far as the shared side (roughly 21 MB per cell against roughly 14 MB for the
shared child). That is why the conclusion did not merely survive the correction — the ratio the
decision rested on came out better than it went in.
The retired numbers are recorded once, in the header of `scripts/measure-sandbox-rss.js`, the
script that exists to stop that gap reopening. It reports process totals and does not break them
down by library.

**The marginal tenant is nearly free, so the conclusion is stronger than it was.** A third tenant
cost 0.6 MB (87.6 against 87.0). Practically all of 87.6 MB is runtime and SDK, paid once no matter
how many plugins share the process, so the measured ratio at three tenants is **2.98x**
(261.1 / 87.6). Separate children grow ~87.0 MB each (261.1 / 3) while the shared child stays flat.
Across the **five** plugins the tier actually holds — `SHARED_TIER_PLUGINS` in
`src/sandbox/grants.ts` is exactly `credentials`, `openapi-bridge`, `prompts`, `proxmox` and
`zabbix` — that projects to ~435 MB against 88.8 MB (87.6 plus 0.6 for each of two further
tenants), or roughly **4.9x**. Five, not the seven of the section above: seven can be _constrained_
by `--permission`, five can actually be moved into this child, and the two counts are not
interchangeable.

<!-- end measured-figures: sandbox-rss -->

The planned split spends that money only where it buys something:

1. **Host process** — the server, transports, registry, plugin database.
2. **One shared sandbox process** for first-party constrainable built-ins, under `--permission` with
   a read of each routed bundle root and no write grant — `ComputeGrantsOptions.writePaths` exists,
   but a `$DATA_DIR` write would not make `credentials` or `proxmox` servable here (see the
   `datadir-refusal` block).
3. **One process per untrusted plugin** — anything third-party gets its own permission budget and
   its own heap, because the memory is worth it there.
4. **Container confinement** for `net-utils`, `nmap` and `snmp`. There is no Node-level tier for
   these; see above.

### Co-tenants in the shared tier are not isolated from each other

This is the part that is easy to miss and expensive to discover late.

<!-- replicated-block: co-tenant-isolation -->

**Co-tenants in the shared sandbox are not isolated from each other.** They share one JS heap and
one union grant, so a plugin in that child can monkey-patch another tenant's functions, read
whatever a co-tenant left in memory — including a secret `credentials` has just decrypted — and
read the others' bundle directories.

That is strictly weaker than one process per plugin, and it is accepted only because every tenant
is a first-party built-in whose source is in this repository. **It is not acceptable for anything
installed from the marketplace — and nothing installed is in this tier, for a reason that is not a
defence.** `PluginTierName` is exactly `'host' | 'shared-sandbox'`
(`src/plugins/plugin-tier.ts:67`) and `resolvePluginTier` demotes every non-builtin to the host
(`:264`), so **a plugin you install runs in the host process with no boundary at all** — every
escape the shared tier refuses is open to it. The per-plugin process that would give an untrusted
plugin its own heap is specified, not built, and is unrepresentable in the type until it is.

**Measured, and pinned in the direction that matters.**
`testing/test_sandbox_escape_containment.js` activates two synthetic plugins in one sandbox and has
the first read a file out of the second's bundle. It succeeds, and the suite ASSERTS that it
succeeds. An accepted weakness nobody re-measures is how a document starts lying about itself; this
way, isolating co-tenants reddens the build and names the files that then have to change.

<!-- end replicated-block: co-tenant-isolation -->

Replicated verbatim from `docs/PLUGIN_SANDBOX_DESIGN.md` §9, which is the binding contract for the
shared tier and declares this copy. Do not edit it here alone —
`testing/test_doc_replica_parity.js` compares the three copies byte for byte and names the one that
moved.

Two things the shared block leaves to this document. The `--permission` flags apply to the process
as a whole, so every co-tenant also holds the **union** of the tier's grants rather than its own —
one module registry, one set of built-in prototypes, one grant set. And the price of the
alternative is the **Measured cost** table above rather than an adjective — three tenants in one
child against the same three as separate children, in the one place this repository states it.

### The child's environment is an allowlist, not the host's

The filesystem is the half of this that `--permission` covers. The environment is the half it never
did, and it is the half that needs no filesystem access to be worth anything to an attacker — so it
is narrowed in code rather than described as accepted.

`supervisor.ts` computes the child's environment with `selectChildEnv()` instead of handing over
`process.env`. What survives is the union of three sources: `SANDBOX_ENV_ALLOWLIST`, the four names
Node itself reads (`LANG`, `LC_ALL`, `NODE_TLS_REJECT_UNAUTHORIZED`, `TZ`) — the one hand-written
list, because no scan of this repository could discover what the runtime reads;
`SHARED_TIER_PLUGIN_ENV_READS`, scanned out of the shared-tier bundles; and
`deriveUpstreamAuthEnvVars`, the operator's own config. `SANDBOX_ENV_WITHHELD` is then subtracted
from all three, removing `MCP_CREDS_KEY`, `DATA_DIR`, `NODE_OPTIONS`, `NODE_V8_COVERAGE`,
`FORCE_COLOR`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and `SSL_CERT_DIR`.

Two of those subtractions carry the weight. `MCP_CREDS_KEY` is the AES-256 master key for the
credential store (`plugins/src/credentials/src/creds-crypto.ts:51`), so withholding it is what stops
a co-tenant decrypting the store with no filesystem access at all. `NODE_OPTIONS` is the boundary
itself: measured on node v22.22.1, a `--permission` child given
`NODE_OPTIONS=--allow-fs-write=/tmp/*` WROTE, while the same child with an empty environment got
`ERR_ACCESS_DENIED` — the environment could widen the very argv the grant computation produces.

The allowlist follows the tenancy rather than a fixed list, so opting `zabbix` in with
`MCPOD_SANDBOX_TIER` brings its names with it and a deployment that does not route it never carries
them. Underneath all of this, `StdioClientTransport` still spreads the six variables
`getDefaultEnvironment()` re-inherits (`HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, `USER`).

All of it is measured and pinned by `testing/test_sandbox_child_env.js`, which asserts the absences
against a real routed cell and pairs every absence with a presence — including that both plugins the
default routes still activate, and that zabbix still answers a real tool call. Narrowing an
environment fails quietly otherwise: withhold `OPENAPI_BRIDGE_CONFIG` and openapi-bridge activates,
serves its management tools, and registers none of the operator's spec tools.

This narrows the environment; it does not close every route to the parent's. A symlink to
`/proc/<ppid>/environ` inside a granted tree still reads what the server was started with, which is
the separate finding above.

## What none of this changes

Installing a plugin still means running its code as the server's user account. Process isolation
changes what a plugin reaches _after_ it is running; it does not make an unreviewed plugin safe to
install, and it does not bound egress in any tier. `SECURITY.md` remains the statement of record on
that.

And the containment described here protects only what is routed into it. Two of eleven built-in
plugins are, by default; nine are not, and a plugin you install yourself is not (an installed bundle
resolves outside the shared-tier grant, so the tier demotes it to the host rather than routing it
into a grant set that does not cover it). The suites prove the wall holds AND that two tenants stand
behind it. They prove nothing about the other nine, which is the point of saying so here.
