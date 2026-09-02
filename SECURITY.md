# Security Policy

## Supported Versions

MCP Open Discovery is in the 3.0 line. Security fixes are provided for the latest
released 3.0.x version.

| Version | Supported          |
| ------- | ------------------ |
| 3.0.x   | :white_check_mark: |
| < 3.0   | :x:                |

## Reporting a Vulnerability

Please report security vulnerabilities **privately** — do not open a public issue
for a security problem.

- Preferred: open a private report via GitHub Security Advisories at
  https://github.com/vibeforgesystems/mcp-open-discovery-3.0/security/advisories/new
- If you cannot use GitHub advisories, contact the maintainers privately through the
  security contact listed on https://vibeforgesystems.com/.

When reporting, please include:

- a description of the vulnerability and its impact,
- the affected version or commit,
- steps to reproduce (a minimal proof of concept is ideal),
- any suggested remediation if you have one.

### Response expectations

- We aim to acknowledge a report within **3 business days**.
- We aim to provide an initial assessment and remediation plan within **10 business days**.
- We will coordinate a disclosure timeline with you and credit you in the release notes
  unless you prefer to remain anonymous.

## Security Model and Operator Responsibilities

MCP Open Discovery exposes infrastructure-discovery tooling and a credentials store, so
deployment security is a shared responsibility. Operators should:

- Enable OAuth (`OAUTH_ENABLED=true`) and configure a real token introspection endpoint
  before exposing the HTTP transport beyond localhost. The `mcp_` development-token
  shortcut is disabled unless `OAUTH_ALLOW_DEV_TOKENS=true` is explicitly set — never set
  it in an exposed or production environment.
- Keep real secrets out of version control. `.env` and `data/` are gitignored; the
  committed `.env.example` and `docker/` files contain placeholders only.
- Provision plugin signing trust anchors out of band. Runtime trust-anchor insertion is
  not exposed as an MCP tool unless `MCP_ALLOW_RUNTIME_TRUST_ANCHOR=true` is set.
- Enable `REQUIRE_SIGNATURES=true` and configure trusted signing keys when installing
  third-party plugins, and treat install-from-URL sources as untrusted. Know what that
  buys, because it is narrower than it sounds: **a signature covers the `dist/` hash
  string and nothing else.** It attests the code bytes and attests nothing about the
  manifest sitting beside them, so `permissions`, `entry`, `capabilities`, `name` and
  `version` can all be rewritten on a genuinely signed, genuinely trusted plugin without
  invalidating the signature. See "a signature does not attest it" below.
- Run the Docker lab profiles (AMQP, OAuth, SNMP, Zabbix) on trusted networks only; the
  bundled realm/compose credentials are placeholders and must be replaced.

## Plugin execution: what the permission model does and does not do

**Installing a plugin is equivalent to running its code as the server's user account.**
Treat it exactly as you would `npm install` of an unaudited package, or a shell script
handed to you by its author.

A plugin's `dist/` is `require()`d into the **same process** as the server. It therefore
has, by construction, everything that process has: the data directory containing the
encrypted credential store, the plugin database, the network, and whatever the service
account (`User=mcpod` in the bundled systemd unit) can reach.

### `permissions` in the manifest is a DECLARATION, not a sandbox

The manifest's `permissions` block (`network`, `fsRead`, `fsWrite`, `exec`) is best
understood as **the author telling you what the plugin intends to do**. It is useful for
review. It is not enforced by a security boundary.

**And a signature does not attest it.** `verifySignature` verifies over
`Buffer.from(distHash, 'utf8')` and over nothing else
(`src/plugins/integrity/signature-verifier.ts:12`), where `distHash` is `computeDistHash`
walking the bundle's `dist/` tree and only that tree
(`src/plugins/integrity/hash-utils.ts:63-99`). `mcp-plugin.json` is a **sibling** of
`dist/`, not a member of it, so `permissions`, `entry`, `capabilities`, `name` and
`version` are outside the hash and therefore outside the signature. That is measured, not
inferred: flipping all four permission booleans leaves the dist hash byte-identical and
leaves the signature verifying, which is what
`testing/test_signature_covers_dist_hash_only.js` does on every gated run. A signature
tells you who vouched for the CODE. It tells you nothing about what the manifest beside
that code claims the code may do.

Two mechanisms look at it while a plugin loads in-process:

- a **static scan** of the shipped JavaScript for imports of restricted core modules, and
- a **module-load guard** that intercepts `require()` while the plugin is being registered.

**Both are advisory author-time lint. Neither is a security control, and this document does
not treat either as one.** They catch a careless import and say so early, which is worth
having; they do not stop a plugin that does not want to be stopped, and they are not on the
sandbox's activation path at all — the sandbox child `require()`s the bundle with no scan
and no load guard, because containment there is the operating system's job rather than a
regex's.

The limits are demonstrable rather than theoretical. `npm run test:sandbox-escapes` installs
inert hostile fixtures that each attempt one concrete escape, and **eleven of them succeed
against an in-process plugin**:

- The load guard is active only while the plugin **registers**. Code inside a tool handler
  runs later, after the guard has been removed.
- Dynamic `import()` of a built-in module does not go through the guard at all.
- `worker_threads` is not on the restricted list, and a worker runs in an isolate the guard
  does not exist in.
- The static scan matches quoted specifiers in ordinary source. Comments, string
  concatenation, escapes, and some minified output are not matched.
- Only files with a `.js`/`.cjs`/`.mjs` extension are scanned, while `require()` will
  execute a file with any extension.

**Whether an MCP client can reach any of this turns on one setting.**
`mcp_od_registry_install` is an ordinary MCP tool, and its `source` is documented as "a
marketplace URL or local file path" (`plugins/src/registry-tools/src/index.ts:225`). A URL
source is fail-closed — it must verify against a trusted key unless
`PLUGIN_ALLOW_UNSIGNED_NETWORK` is set — but a **local path** is signature-checked only when
`REQUIRE_SIGNATURES` or `PLUGIN_REQUIRE_SIGNED` is set
(`src/plugins/plugin-manager.ts:1063-1073`), and `.env.example:94` ships
`REQUIRE_SIGNATURES=false`. An installed bundle is then demoted to the host tier
(`src/plugins/plugin-tier.ts:230`). So the precondition is precise, and it is not "never": **a
client that can call the install tool with a path to a plugin bundle the server can read, on a
deployment that has not set `REQUIRE_SIGNATURES`, gets code execution in the host process.** The
path is not an arbitrary readable file — it has to be something `importPluginFromFile` accepts
(`src/plugins/plugin-manager.ts:860`, `:883`), which is a directory or a zip carrying a
`manifestVersion: '2'` `mcp-plugin.json` (`src/plugins/marketplace/local-import.ts:96-133`).
That is a constraint on the bundle's shape, not on its authorship. At that point the five
gaps listed above are beside the point: they are limits of an advisory check, and what an
installed plugin has already been given is the process itself.

Requiring signatures narrows that to whoever holds a trusted key, and no further — do not read
the correction as more reassuring than it is. The signature covers the `dist/` hash string, so
the manifest is unattested: a signed bundle's `permissions`, `entry` and `capabilities` can be
rewritten without invalidating it, as above. None of this affects a deployment running only the
built-in plugins shipped in this repository — their source is here and reviewable. It matters the
moment you install a plugin you did not write and do not trust.

### The sandbox: built, measured, and now on two plugins' path

A containment layer now exists in `src/sandbox/`: a child process spawned under Node's
`--permission` model with one `--allow-fs-read` per plugin bundle directory, hosting plugins
over an MCP-shaped IPC channel.

The child also has to be able to load _itself_, so it is granted the host build under
`dist-ts/src` and the **nine** packages its import graph was measured to contain — not the
whole of `node_modules`, which was 263 installed packages readable by every tenant until
`testing/test_sandbox_runtime_packages.js` started re-taking that measurement and diffing it
both ways. Every tenant of the shared tier can still read those nine and each other's bundle
directories; that is what "co-tenants are not isolated from each other" means below.

That narrowing is a property of how `node_modules` was **installed**, and it holds on the shape
this ships on — `npm ci`, and the Dockerfile. Where the packages are linked into a store
(**pnpm**, `npm link`) it does **not** hold: no grant derived from package names reaches what
the resolver opens there, so the grant falls back to the whole of `node_modules` and says so in
`SandboxGrantSet.runtimeAliasSubtrees`. An operator reading that field empty has a narrowed
child; reading it non-empty has the old wide grant, named.

**What it holds, measured rather than predicted.**
`testing/test_sandbox_escape_containment.js` runs the _same eleven hostile fixtures_ inside
that child and every one of them is refused **by Node, at the syscall** — `ERR_ACCESS_DENIED`
for the filesystem cases, `Access to this API has been restricted` for exec and for worker
creation. That suite is part of `npm run test:policy` and it **fails the build** if any
fixture stops being refused. The eleven are no longer a standing disclosure; they are a
gated assertion.

**What it now covers, and what it does not.** Activation is routed. On a server that
configures nothing, **`prompts` and `openapi-bridge` run inside that child** and the eleven
escapes are closed against them. The other nine built-ins — including the other three
shared-tier plugins — still load in-process exactly as described above, and the eleven
escapes are open against them and against any plugin you install.

Two of those three are refused by code rather than merely defaulted off: `credentials` and
`proxmox` read and write `$DATA_DIR` on the call path and the shared-tier grant issues no
write grant, so naming them would be a measured outage of credential storage rather than a
risk to weigh. `zabbix` is opt-in (`MCPOD_SANDBOX_TIER=zabbix`) and its TLS behaviour under
the child is **unmeasured**: the child does not inherit the host's `--use-system-ca`, so an
internal CA the host trusts may be refused, and that surfaces at first tool call.

`MCPOD_SANDBOX_TIER=off` restores the previous all-in-process behaviour.

Five things stay open even for a plugin that is routed through the sandbox. Each is asserted
to still be open by a suite on the merge bar, so this text cannot quietly drift away from the
code:

- **Co-tenants in the shared sandbox are not isolated from each other.** They share one JS
  heap and one union grant, so one plugin can monkey-patch another's functions and read the
  others' bundle directories. Measured, not assumed. See the note at the end of this
  section.
- **`--allow-child-process` invalidates the model.** A child holding that flag spawns
  processes the model does not constrain, which is why the exec three cannot be in this tier.
- **Network is enforced by no flag in any tier.** Node 22 has no network permission.
- **The child inherits the server's entire environment — the one item here that needs no
  filesystem access at all.** `supervisor.ts:354` is `this.env = options.env ?? process.env`
  and `:415` hands it to the child's transport; production constructs the supervisor with no
  `env` (`src/plugins/plugin-tier-runtime.ts:449-464`), so the child holds every variable the
  server holds — however many that is, the count being a property of the environment the
  server was started in rather than of the sandbox. One of those is `MCP_CREDS_KEY`, which
  `plugins/src/credentials/src/creds-crypto.ts:51` decodes as the AES-256 master key for the
  credential store. State the consequence rather than the mechanism: this is not "a routed
  plugin can read the environment", it is that **any co-tenant of the shared tier can decrypt
  every credential the store holds, without reading a single file.** The encrypted store is
  what the filesystem grant is there to protect, and its key is handed to the child in process
  state `--permission` does not look at. Omitting `env` would drop the child to the six
  variables `getDefaultEnvironment()` re-inherits regardless (`HOME`, `LOGNAME`, `PATH`,
  `SHELL`, `TERM`, `USER`) — measured at exactly six, against a supervisor handed an empty
  `env`. The tier keeps `process.env` because `credentials`, `proxmox` and `zabbix` are
  configured entirely through it, so narrowing it is a decision with its own outage rather
  than an oversight. `testing/test_sandbox_env_inheritance.js` reads a parent-set
  `MCP_CREDS_KEY` back out of a plugin running inside the real child and asserts that a
  narrowed child does not see it. Recorded in
  `docs/PLUGIN_SANDBOX_TIER3_DESIGN.md:437` and `:450`, whose `:452-453` instructed this file
  to carry it — an instruction that went unfollowed until now, which is why it is stated here
  as its own item rather than arriving inside the symlink bullet below.
- **A symlink inside a granted directory reads through it.** Node matches the path a syscall
  asks for against the grant _lexically_, and resolves neither side. A link placed inside a
  granted bundle is therefore a read grant on whatever it points at — `/etc/passwd`, the
  plugin database, or `/proc/<ppid>/environ` and with it every credential the server was
  started with — while those same files are refused at their real paths. Measured on
  v22.22.1. No grant computation can prevent it, because the permission model never sees the
  link. What keeps it out of reach of an installed plugin today is narrower than it sounds.
  Installing **refuses** an archive that carries a symlink at all: `copyDirectory` decides from
  `lstat` and throws `SYMLINK_IN_BUNDLE`, so a bundle carrying one is rejected outright rather
  than quietly installed with the entry dropped. And the trees the sandbox does grant are
  walked for links on every run — the first-party trees must hold no symlink at all, and
  neither must any other granted subtree, save a `node_modules` that had to be granted _whole_
  because the per-package narrowing could not hold on the layout. That one is a package
  manager's entire output and carries `.bin` shims by construction, so it is held to the weaker
  property instead: no link inside it leaves the granted set. The refusal is driven end to end
  by `testing/test_plugin_install_symlink_refusal.js`; the walks are in
  `testing/test_sandbox_grant_reachability.js`, which also asserts the leak itself still works
  rather than pretending it is closed. This is a limit of granting a _directory_; it is
  the main reason a grant derived per _file_ is the direction for anything not first-party.

### What to do about it

- Install only plugins you would be willing to run as the service account.
- Keep `REQUIRE_SIGNATURES=true` with your own trusted keys for anything third-party, and
  review `dist/` before installing from a URL.
- Run the server as an unprivileged, dedicated user with the narrowest filesystem and
  network reach the deployment allows. The bundled unit does this; keep it that way.

### Where the boundary is, per plugin tier

The eleven built-in plugins were measured against Node's `--permission` model to find out
what a non-advisory sandbox would actually be able to hold. The answer splits them into four
tiers with four different boundaries; the full per-plugin table, the measurements and the
design are in [docs/PLUGIN_SANDBOXING.md](docs/PLUGIN_SANDBOXING.md).

**Read the "Enforced today?" column before the others.** It is the difference between a
boundary that exists in this repository and a boundary that is holding your deployment.

| Tier                   | Plugins                                                         | The enforcement boundary                                                                                                                                                                                                                                                                                           | Enforced today?                                                                                                                     |
| ---------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Shared sandbox (5)     | `credentials`, `openapi-bridge`, `prompts`, `proxmox`, `zabbix` | One child under `--permission` with an `--allow-fs-read` per bundle root. Holds all eleven escape fixtures, at the syscall. Co-tenants are **not** isolated from each other, and a symlink inside a granted directory reads through to its target.                                                                 | **Two of five: `prompts` and `openapi-bridge`, by default.** `zabbix` opt-in; `credentials` and `proxmox` refused (no write grant). |
| Host, by necessity (2) | `marketplace`, `registry-tools`                                 | **None, by design.** They take the plugin manager and plugin database _by reference_, which cannot cross a process boundary, and proxying install/activate into a sandbox would let a contained plugin escape by installing an uncontained one. First-party and reviewable; that is the whole of their protection. | No, and no plan to. Never sandbox-able as written.                                                                                  |
| Native addon (1)       | `memory-cmdb`                                                   | Needs `--allow-addons`; native code is machine code in the process, outside the permission model. The process/OS is the boundary.                                                                                                                                                                                  | No. Not a sandbox candidate.                                                                                                        |
| External binaries (3)  | `net-utils`, `nmap`, `snmp`                                     | **No Node flag, ever.** `--allow-child-process` invalidates the model, so the OS unit the server runs in is the boundary — container or systemd, per deployment.                                                                                                                                                   | Yes — by the container or the unit, not by Node.                                                                                    |

The first row is the one to be careful about, and it is now the row that is half true rather
than the row that is aspirational. `testing/test_sandbox_escape_containment.js` proves on
every gated run that the child refuses all eleven escapes;
`testing/test_sandbox_routing_end_to_end.js` proves on every gated run that a routed plugin
actually executes in that child — it reads back the pid of the process that ran the handler
and watches Node refuse that handler a file the host can read. **Two of the five are in the
shared-sandbox tier in fact. Three are in it on paper only.** The honest summary of a
running server is therefore: nine plugins in one process with advisory checks, and two
plugins behind a boundary Node enforces.

**`net-utils`, `nmap` and `snmp` cannot be constrained by Node at all.** Running external
binaries is their entire purpose, so they need `--allow-child-process`, and a spawned child
does not inherit the parent's permissions — Node itself warns that the flag "could
invalidate the permission model". For these three the boundary is whatever the deployment
wraps the server process in, and this project ships two deployment shapes:

- **Docker lab (`docker/compose.yml`)**: the container is the boundary. The `mcp-server`
  service runs non-root with a read-only root filesystem, every capability dropped except
  the three the file capabilities on `/usr/bin/nmap` require, and the runtime's default
  seccomp profile. The boundary still contains every installed binary (`nmap`,
  `net-snmp-tools`, `wget`, `curl`, `bash`), the mounted data volume, and every network the
  container joins. Size the container's networks and mounts accordingly.
- **Bare-host install (`scripts/install_ubuntu.sh`)**: there is no container — the systemd
  unit is the boundary. It runs the dedicated `mcpod` account under `ProtectSystem=strict`
  (writes only to `DATA_DIR`), a capability bounding set of exactly the three network
  capabilities `nmap` needs, restricted address families, and the other unit-level
  confinement documented in the unit file itself. Everything the `mcpod` account and those
  three capabilities can reach is inside the boundary.

On a bare-metal deployment, do not read "the container is the boundary" as reassurance:
there is no container there, and the unit's settings are the entire wall.

**`permissions.network` is enforced by nothing, for any plugin, in any tier.** Node has no
network permission on the 22 or 24 line, so no flag exists — not for the shared sandbox
either — that would bound a plugin's egress. A sandboxed plugin's filesystem is contained
and its network is not. In the manifest, `network` only widens the load-time
guard's list of core modules the plugin may `require()` while it registers. Egress is
bounded by the container's networks or the host's network position, and by nothing else.

**The operator's real lever for the exec three is per-capability disable** — see the next
section. Node offers them nothing; not serving the tool is the control that exists.

Seven of the eleven bundles are _constrainable_ — they load and register under `--permission`
with a read of their own directory, which is what `testing/test_bundle_self_containment.js`
measures. Only **five** of those seven can actually be moved into the shared sandbox:
`marketplace` and `registry-tools` receive the plugin manager and plugin database by
reference, and a live object reference does not cross a process boundary. Where a number
appears in this document it is five, not seven, and the two are not interchangeable.

### The control that exists today: the per-capability gate

For the three exec plugins in particular, the operator's real mitigation right now is
`mcp_od_registry_disable_capability`. It stops serving one named tool, resource or prompt
while the rest of its plugin keeps running: the capability disappears from `tools/list`,
calls to it are rejected on already-connected and on later sessions, and the decision is
persisted across restarts. `mcp_od_registry_enable_capability` reverses it, and
`mcp_od_registry_deactivate` stops a whole plugin. Use it to serve the discovery tooling you
want without serving the scan tools you do not.

It reduces what a client can reach. It is not a sandbox: it does not constrain plugin code
that is already loaded, and it does nothing about a plugin acting on its own initiative.

A redesign that makes the remaining guarantees real is **partly built**: the shared sandbox
process exists, is spawned under `--permission`, demonstrably holds every escape the
in-process path lets through, and **has tenants** — `prompts` and `openapi-bridge` are routed
into it on a server that configures nothing. What does not exist yet is the per-plugin process
for untrusted plugins, and the list-changed reconciliation and shutdown work around it. So a
plugin installed from the marketplace still runs in the host with no boundary. Container
confinement for the exec three and the shared sandbox for those two routed plugins are the
parts of this picture currently defending a deployment.

<!-- replicated-block: co-tenant-isolation -->

**Co-tenants in the shared sandbox are not isolated from each other.** They share one JS heap and
one union grant, so a plugin in that child can monkey-patch another tenant's functions, read
whatever a co-tenant left in memory — including a secret `credentials` has just decrypted — and
read the others' bundle directories.

That is strictly weaker than one process per plugin, and it is accepted only because every tenant
is a first-party built-in whose source is in this repository. **It is not acceptable for anything
installed from the marketplace — and nothing installed is in this tier, for a reason that is not a
defence.** `PluginTierName` is exactly `'host' | 'shared-sandbox'`
(`src/plugins/plugin-tier.ts:47`) and `resolvePluginTier` demotes every non-builtin to the host
(`:230`), so **a plugin you install runs in the host process with no boundary at all** — every
escape the shared tier refuses is open to it. The per-plugin process that would give an untrusted
plugin its own heap is specified, not built, and is unrepresentable in the type until it is.

**Measured, and pinned in the direction that matters.**
`testing/test_sandbox_escape_containment.js` activates two synthetic plugins in one sandbox and has
the first read a file out of the second's bundle. It succeeds, and the suite ASSERTS that it
succeeds. An accepted weakness nobody re-measures is how a document starts lying about itself; this
way, isolating co-tenants reddens the build and names the files that then have to change.

<!-- end replicated-block: co-tenant-isolation -->

Replicated verbatim from `docs/PLUGIN_SANDBOX_DESIGN.md` §9, which is the binding contract for
the shared tier and declares this copy. Do not edit it here alone —
`testing/test_doc_replica_parity.js` compares the three copies byte for byte and names the one
that moved. Nothing you did not write belongs in that tier.

This section will be rewritten, not quietly deleted, as the remaining pieces land.
