# Security Policy

## Supported Versions

MCP Open Discovery is in the 1.0 pre-release line. The current version is `1.0.0-beta.1`, the first
public release, and no stable 1.0.x has been released. Security fixes land on `main` and ship in the
next 1.0 pre-release. Earlier pre-releases are not patched.

| Version                  | Supported          |
| ------------------------ | ------------------ |
| 1.0 pre-release (latest) | :white_check_mark: |
| earlier pre-releases     | :x:                |

## Reporting a Vulnerability

Report security vulnerabilities **privately**. Do not open a public issue for a security problem.

Open a private report through GitHub Security Advisories at
https://github.com/VibeForge-Systems/mcp-open-discovery/security/advisories/new, or send it by email
to security@vibeforgesystems.com.

A report includes the vulnerability and its impact, the affected version or commit, steps to
reproduce (ideally a minimal proof of concept), and any suggested remediation.

### Response expectations

- The maintainers aim to acknowledge a report within **3 business days**.
- They aim to give an initial assessment and remediation plan within **10 business days**.
- They coordinate a disclosure timeline with the reporter, and credit the reporter in the release
  notes unless the reporter prefers to stay anonymous.

## Scope

In scope are the server under `src/`, the built-in plugins under `plugins/src/`, the plugin
install, signature and sandbox paths, the plugin manifest schema, and the deployment files this
repository ships: `docker/`, and `scripts/install_ubuntu.sh` with the systemd unit it writes. A way
for a caller to do more than [the security model](docs/SECURITY_MODEL.md) says that caller can, or
to pass a boundary it says holds, is a vulnerability.

Out of scope:

- A gap this page or the security model states as open, unless the report widens it or reaches it
  in a configuration the model says closes it.
- What an installed plugin does once it runs: it runs as the server's user account by design. A way
  to install one without the signature the model requires is in scope.
- The lab logins and ports under
  [Shipped default credentials](docs/SECURITY_MODEL.md#shipped-default-credentials).
- Plugins, marketplaces and identity providers this repository does not ship, and a dependency flaw
  with no path through this project. Report those to their maintainers.

## Security Model and Operator Responsibilities

**Installing a plugin is equivalent to running its code as the server's user account.** Treat it as
you would `npm install` of an unaudited package. The server exposes infrastructure-discovery tools
and a credential store, and [docs/SECURITY_MODEL.md](docs/SECURITY_MODEL.md) states what it
enforces. The operator takes on the rest:

- **Decide who can reach `/mcp` before the port leaves the host.** Outside a container the server
  serves stdio only unless `TRANSPORT_MODE` names `http`, and binds loopback unless `HTTP_HOST` says
  otherwise. With OAuth off it refuses to start on a wider bind until
  `HTTP_ALLOW_UNAUTHENTICATED` says that is intended. Turn it on only where a firewall, or a container
  port published on loopback, limits who can reach the port; otherwise enable OAuth. [Who can call tools](docs/SECURITY_MODEL.md#who-can-call-tools)
  states what the shipped defaults expose.
- **List only the browser origins you trust in `HTTP_ALLOWED_ORIGINS`.** By default a loopback bind
  serves pages from loopback origins only, and any other bind serves no web page. See
  [Browsers and the loopback address](docs/SECURITY_MODEL.md#browsers-and-the-loopback-address).
- **Give each account the lowest permission level it needs.** `mcp-viewer` looks, `mcp-access` uses the
  tools, and `mcp-admin` manages plugins, keys and credentials. See
  [Who can call tools](docs/SECURITY_MODEL.md#who-can-call-tools).
- **Treat the AMQP broker's accounts as the access control for that transport.** See
  [The AMQP transport](docs/SECURITY_MODEL.md#the-amqp-transport).
- **Provision signing keys out of band, and install only what you would run as the service
  account.** See [The trust store is a boundary](docs/SECURITY_MODEL.md#the-trust-store-is-a-boundary)
  and [What a signature covers](docs/SECURITY_MODEL.md#what-a-signature-covers).
- **Replace the `amqp` profile's broker login before the profile's first start, and the other lab
  logins before a profile holds anything you care about.** See
  [Shipped default credentials](docs/SECURITY_MODEL.md#shipped-default-credentials).
- **Keep secrets out of version control.** `.env`, `docker/.env` and `data/` are gitignored.
- **Keep the deployment wrapper**: the shipped container or systemd unit, or an equivalent of your
  own. See [The container and the systemd unit](docs/SECURITY_MODEL.md#the-container-and-the-systemd-unit).

## Known limitations

Each of these is a gap the server does not close, with what an operator does about it.

- **On a bind wider than loopback, `Host` is not checked unless `HTTP_ALLOWED_HOSTS` is set.** The
  server cannot know the names it is reached under. The `Origin` check is on there
  ([Browsers and the loopback address](docs/SECURITY_MODEL.md#browsers-and-the-loopback-address)).
- **On a loopback bind, a page from a loopback origin on any port is trusted.** Any local web
  server's pages can call `/mcp` while OAuth is off.
  [Browsers and the loopback address](docs/SECURITY_MODEL.md#browsers-and-the-loopback-address)
  says how `HTTP_ALLOWED_ORIGINS` pins exact origins.
- **Under Docker Compose, the published address decides who can reach the server, not `HTTP_HOST`.**
  Compose publishes on loopback and tells the server to run without a sign-in there. Publishing wider
  does not by itself turn that off
  ([Under Docker Compose](docs/SECURITY_MODEL.md#under-docker-compose)).
- **A container on the same compose network reaches the server without a sign-in.** Publishing on
  loopback limits the host's port, not the network the lab services share.
- **Whoever may manage can undo the per-capability gate**
  ([The per-capability gate](docs/SECURITY_MODEL.md#the-per-capability-gate)). Restrict who has the
  manage level, and read the audit log.
- **An app can do whatever the person who signed in to it can.** The permission level belongs to the
  account, and no setting gives one app less. Sign in to such an app with an account that has less
  ([Who can call tools](docs/SECURITY_MODEL.md#who-can-call-tools)).
- **On a bare-host install, every plugin holds `CAP_NET_RAW` and `CAP_NET_ADMIN`**
  ([The container and the systemd unit](docs/SECURITY_MODEL.md#the-container-and-the-systemd-unit)).
  Install only plugins you would trust with raw sockets and the host's network configuration.
- **No plugin's network access is bounded by the server.**
  [Network is not enforced](docs/SECURITY_MODEL.md#network-is-not-enforced) says what bounds it.
- **Installs of different plugins are not bounded as a group.** Each install is held to the
  [archive expansion limits](docs/ENVIRONMENT_VARIABLES.md#plugin-archive-expansion-limits), whose
  notes give its peak memory, but installs of different plugins run side by side. Restrict who can
  call `mcp_od_registry_install` and `mcp_od_store_install`, and keep a memory limit on the server.
- **The HTTP session cap is shared by every client.** `HTTP_MAX_SESSIONS` bounds how many sessions are
  open, not how many one client opens, so a client that holds enough of them open keeps new clients from
  opening a session. Requests without a session are still served. The limits
  on requests in progress are shared the same way. Enable OAuth, or put the port behind a proxy that
  limits connections per client. See [Session limits](docs/TRANSPORT_ARCHITECTURE.md#session-limits)
  and [Limits and errors](docs/TRANSPORT_ARCHITECTURE.md#limits-and-errors).
- **A revoked token is accepted for up to `OAUTH_TOKEN_CACHE_TTL` seconds**, 300 by default, and a tool
  call or notification stream that is already open is not ended by a revocation. See
  [Revocation and the verdict cache](docs/OAUTH_DEPLOYMENT.md#revocation-and-the-verdict-cache).

- **SNMP secrets are visible in the process table.** The snmp plugin passes community strings and
  SNMPv3 keys to the Net-SNMP commands as arguments, which a local user can read with `ps`. Run the
  server on a host without untrusted local users. `ProtectProc=invisible` or `hidepid` would hide
  them, and also the `/proc` entries the snmp and net-utils plugins read, so the unit does not set it.
- **Tool errors pass the underlying message through.** A failed command's stderr or an exception's
  message reaches the client as the tool error and the audit log as a failure reason, and can name
  paths and internal hosts. Give a tool error the trust you give a tool result.

## Two limits of the shared sandbox

These two statements are replicated verbatim from
[the shared sandbox runtime](docs/PLUGIN_SANDBOX_DESIGN.md), which owns them.
[The shared sandbox](docs/SECURITY_MODEL.md#the-shared-sandbox) says where they sit in the model.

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

`testing/test_doc_replica_parity.js` compares each copy with its source byte for byte. Edit the
source and every copy together.
