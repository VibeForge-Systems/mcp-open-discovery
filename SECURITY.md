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
  third-party plugins, and treat install-from-URL sources as untrusted.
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

Two mechanisms check it today. Both are **review aids, not security controls** — do not
count either as a boundary when deciding what to install:

- a **static scan** of the shipped JavaScript for imports of restricted core modules, and
- a **module-load guard** that intercepts `require()` while the plugin is being registered.

Known limitations, stated so you can weigh them rather than discover them:

- The load guard is active only while the plugin **registers**. Code inside a tool handler
  runs later, after the guard has been removed.
- Dynamic `import()` of a built-in module does not go through the guard at all.
- `worker_threads` is not on the restricted list, and a worker runs in an isolate the guard
  does not exist in.
- The static scan matches quoted specifiers in ordinary source. Comments, string
  concatenation, escapes, and some minified output are not matched.
- Only files with a `.js`/`.cjs`/`.mjs` extension are scanned, while `require()` will
  execute a file with any extension.

None of this is exploitable by an MCP client, and it does not affect a deployment running
only the built-in plugins shipped in this repository — their source is here and reviewable.
It matters the moment you install a plugin you did not write and do not trust.

### What to do about it

- Install only plugins you would be willing to run as the service account.
- Keep `REQUIRE_SIGNATURES=true` with your own trusted keys for anything third-party, and
  review `dist/` before installing from a URL.
- Run the server as an unprivileged, dedicated user with the narrowest filesystem and
  network reach the deployment allows. The bundled unit does this; keep it that way.

### Where the boundary is, per plugin tier

The eleven built-in plugins were measured against Node's `--permission` model to find out
what a non-advisory sandbox would actually be able to hold. The answer splits them into
three tiers with three different boundaries; the full per-plugin table, the measurements and
the planned design are in [docs/PLUGIN_SANDBOXING.md](docs/PLUGIN_SANDBOXING.md).

| Tier              | Plugins                                                                                          | The enforcement boundary                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Self-contained    | `credentials`, `marketplace`, `openapi-bridge`, `prompts`, `proxmox`, `registry-tools`, `zabbix` | Node's permission model **can** hold these (a `--allow-fs-read` of their own directory). Today that is planned, not built — see below. |
| Native addon      | `memory-cmdb`                                                                                    | Needs `--allow-addons`; native code is machine code in the process, outside the permission model. The process/OS is the boundary.      |
| External binaries | `net-utils`, `nmap`, `snmp`                                                                      | **No Node flag, ever.** The operating-system unit the server runs in is the boundary — see below for what that means per deployment.   |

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

**`permissions.network` is enforced by nothing, for any plugin.** Node has no network
permission on the 22 or 24 line, so no flag exists — for the constrainable tier either —
that would bound a plugin's egress. In the manifest, `network` only widens the load-time
guard's list of core modules the plugin may `require()` while it registers. Egress is
bounded by the container's networks or the host's network position, and by nothing else.

**The operator's real lever for the exec three is per-capability disable** — see the next
section. Node offers them nothing; not serving the tool is the control that exists.

The other seven built-ins are constrainable: their shipped bundles load and register under
`--permission` with a read of their own directory.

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

A redesign that makes the remaining guarantees real is planned and not built: a host
process, one shared sandbox process for first-party constrainable built-ins, one process per
untrusted plugin, and container confinement for the three above. Note that plugins sharing
the shared-sandbox process would **not** be isolated from each other — one JS heap means one
co-tenant can monkey-patch another, which is why untrusted plugins get their own process.
This section will be rewritten, not quietly deleted, when it lands.
