# MCP Open Discovery

**Infrastructure discovery for AI agents: one MCP server, 81 tools across 11 built-in plugins, and a marketplace of signed plugins it verifies before it loads a line of them.**

[![License: MPL 2.0](https://img.shields.io/badge/License-MPL_2.0-brightgreen.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%5E22.15%20%7C%7C%20%3E%3D24-339933.svg)](package.json)
[![Version](https://img.shields.io/badge/version-1.0.0--beta.1-blue.svg)](CHANGELOG.md)
[![Marketplace](https://img.shields.io/badge/marketplace-mcp--open--discovery.com-6f42c1.svg)](https://www.mcp-open-discovery.com)
[![Merge bar](https://img.shields.io/badge/merge%20bar-16%20checks%20per%20push-blue.svg)](.vibeforge/gates.yaml)

Point an MCP client at it and ask what is on the network. It scans, resolves names, walks SNMP trees,
queries Proxmox and Zabbix, and keeps what it finds in a CMDB-shaped memory that survives restarts —
as ordinary MCP tools, over HTTP, stdio or AMQP.

When the built-ins are not enough, add more from the
**[MCP Open Discovery Marketplace](https://www.mcp-open-discovery.com)**. Every package there is
signed by the marketplace, and your server checks that signature against its own trust store before
it runs anything.

> **1.0.0-beta.1 is the first public release.** The runtime, the eleven built-in plugins and the
> three transports are in daily use. It is a beta, so interfaces can still change before 1.0.0, and
> every change is recorded in the [CHANGELOG](CHANGELOG.md). Read
> [How plugin code runs](#how-plugin-code-runs) before you install anything you did not write.

---

## Why one host

- **One connection.** Your MCP client connects to Open Discovery (OD) once, over HTTP, stdio or AMQP, and every
  plugin's tools arrive on that connection. You do not need one server entry per capability in every
  client you use.
- **Signed before it runs.** OD refuses a third-party package whose `dist/` signature does not
  verify against a key in its own trust store. A new server trusts no key, so nothing from outside
  loads until you decide whose key to trust.
- **One memory.** Discovery results go into a CMDB-shaped store that survives restarts. What one run
  learns is there for the next run, and for a different client.
- **One credential store.** The secrets the plugins need are encrypted at rest (AES-256-GCM) in one
  store. The key that seals them is never logged and never handed to a sandboxed child. The secrets
  are not scattered across a dozen servers' environments.

---

## Quick start

You need Node.js `^22.15` or `>=24`, built with full ICU as official and distribution builds are;
plugin hashes depend on it (see [Bundle Layout](docs/PLUGIN_AUTHORING.md#bundle-layout)).

```bash
git clone https://github.com/VibeForge-Systems/mcp-open-discovery
cd mcp-open-discovery
npm install
npm run build
HTTP_HOST=127.0.0.1 npm run start:http
```

Check that it is up:

```bash
curl -s http://127.0.0.1:6270/health
```

A healthy server reports `"activePlugins":11` and `"activeTools":81`. The two host-registered tools
described below are served on top of those.

Two points from the quick start are worth knowing:

- **`npm run build` is required** once after cloning, and again after any change under
  `plugins/src/`.
  - The `start*` scripts compile only the runtime, into `dist-ts/`.
  - The built-in plugins compile separately into the gitignored `plugins/src/*/dist`.
  - The server verifies every built-in bundle at boot, so a clone that skipped the build stops with
    `Error: dist directory missing for plugin credentials`.
- **`HTTP_HOST=127.0.0.1` keeps the server on loopback.**
  - Without it, the HTTP transport binds every interface, and OAuth is off by default.
  - On a network you do not fully control, keep it on loopback or turn OAuth on. See
    [Deploying it](#deploying-it).

### Connect a client

**Over HTTP**, point the client at `http://127.0.0.1:6270/mcp`. The server speaks Streamable HTTP and
also answers stateless JSON-RPC POSTs.

**Over stdio**, have the client launch the built server directly. It works from any working directory:

```json
{
  "mcpServers": {
    "open-discovery": {
      "command": "node",
      "args": ["/path/to/mcp-open-discovery/dist-ts/src/main.js"],
      "env": { "TRANSPORT_MODE": "stdio" }
    }
  }
}
```

- **Set `TRANSPORT_MODE` explicitly.** A server started without a terminal otherwise also opens HTTP
  on port 6270.
- **State lives in the checkout** (`data/`, `plugins/.installed/`) unless `DATA_DIR` and
  `PLUGINS_ROOT` say otherwise. Set them if the client runs as a user who cannot write there. See
  [Paths and the working directory](docs/ENVIRONMENT_VARIABLES.md#paths-and-the-working-directory).
- If the client does not inherit your shell's `PATH` (common with version managers), give `command`
  the absolute path to `node`.

The newest MCP protocol version the server negotiates is `2025-11-25`; the full list is under
[Protocol Versions](docs/TRANSPORT_ARCHITECTURE.md#protocol-versions).

### Pick a transport

| Command               | What you get                                                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `npm start`           | no `TRANSPORT_MODE`: stdio only from a terminal, stdio plus HTTP on `6270` when not attached to one, HTTP plus AMQP in a container |
| `npm run start:stdio` | stdio only — the shape most local agent clients want                                                                               |
| `npm run start:http`  | HTTP only                                                                                                                          |
| `npm run start:amqp`  | HTTP plus the AMQP message-bus transport                                                                                           |

---

## What's in the box

Every capability is an MCP tool. A client lists the tools, calls them, and gets structured results
back. There is no separate API to learn.

| Plugin           | Serves             | What it does                                                                                                                  |
| ---------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `net-utils`      | 9 tools            | ping, wget, nslookup, netstat, telnet, route, ifconfig, arp, whois                                                            |
| `nmap`           | 5 tools            | ping sweep, TCP SYN and connect scans, UDP scan, service-version detection                                                    |
| `snmp`           | 12 tools           | v1/v2c/v3 sessions, GET/WALK/TABLE, device inventory, interface and service discovery, topology mapping, system health        |
| `proxmox`        | 10 tools           | nodes, VMs, containers, storage, networks, metrics and cluster resources                                                      |
| `zabbix`         | 7 tools            | host discovery, metrics, alerts, problems, events, triggers and inventory                                                     |
| `memory-cmdb`    | 9 tools            | CMDB-shaped memory keyed `ci:type:identifier`, persisted in SQLite. **Not encrypted at rest:** keep secrets out of it         |
| `credentials`    | 6 tools            | the encrypted credential store the other plugins draw on, with key rotation                                                   |
| `openapi-bridge` | 2 tools + 1 per op | turns an OpenAPI 3.x spec into MCP tools, one per operation, with per-spec upstream auth                                      |
| `prompts`        | 6 prompts          | CMDB classification, topology analysis, security assessment, capacity planning, incident response, Proxmox cluster validation |
| `registry-tools` | 12 tools           | the marketplace client: list, install, update, activate and audit plugins, and manage the signing-key trust store             |
| `marketplace`    | 9 tools            | the local plugin store: inventory, dist-hash and signature verification, a security report across everything installed        |

Ask an agent to sweep `192.0.2.0/24`, and it comes back with hosts, ports and services rather than a
wall of stdout.

Some tools shell out to system binaries:

- `nmap` for the nmap tools;
- Net-SNMP for the snmp tools;
- `whois`, `ping` and `net-tools` for the net-utils tools.

The Ubuntu installer installs all of them. The Docker image adds `nmap` and Net-SNMP to its Alpine
base, and grants `nmap` the raw-socket capability that SYN scans need.

### Findings as OpenTelemetry events

A probe tool can extract what it found as _discovery claims_ and return a preview alongside its
result. A claim is a provisional, timestamped assertion about an entity, keyed by registry-named
alias keys. Today one tool does this: `mcp_od_zabbix_host_discover`.

The server registers two tools of its own for claims, `mcp_od_claims_pending` and
`mcp_od_claims_assert`. `mcp_od_claims_assert` exports a staged batch to any OTLP collector. A host
that Zabbix reports therefore arrives carrying the same alias keys any other source uses for it.

The claims layer deliberately does three things less than you might expect:

- **It never resolves identity.** Claims about what is probably one host stay separate claims, each
  with its own asserter and confidence. A downstream reconciler decides whether they are the same
  thing.
- **It never claims what it did not observe.** An unknown availability produces no claim.
- **It sends nothing until `CLAIMS_ENABLED` is set.** Extraction and the preview are always local.

---

## The marketplace

**[www.mcp-open-discovery.com](https://www.mcp-open-discovery.com)** is the package registry for MCP
Open Discovery.

1. Authors build and submit plugins.
2. Moderators review each public release.
3. Approval signs the release's `dist/` hash with the marketplace's own Ed25519 key.

Your server installs only what verifies against a key you chose to trust. Every package in the
marketplace is a plugin for an OD server. None of them is a standalone MCP server, and an MCP client
cannot load one by itself.

### Connect a server

You do this once per server.

**1. Run an OD server.** Follow the [Quick start](#quick-start). The eleven built-ins are there from
the first boot.

**2. Point it at the marketplace.** Add this to the server's environment:

```bash
MARKETPLACE_URL=https://www.mcp-open-discovery.com
```

Leave `/api` off: OD appends `/api/listings` itself. `MARKETPLACE_TOKEN` is optional, and the public
catalogue needs none.

**3. Trust the marketplace's signing key.** The key is published at `GET /api/keys`. The
marketplace's [Open Discovery page](https://www.mcp-open-discovery.com/open-discovery#connect) prints
both lines ready to paste, with the key's fingerprint:

```bash
VIBEFORGE_PUBLIC_KEY_ID=<the key id the marketplace publishes>
VIBEFORGE_PUBLIC_KEY_PEM="-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"
```

Restart the server, then call `mcp_od_registry_list_signing_keys`. It should list that id as
`active`, with the same fingerprint the marketplace shows.

The id has to match exactly. OD looks a key up by the id that a signature names, so the right key
under the wrong id verifies nothing.

**4. Install.** From any MCP client connected to the server:

- **List.** `mcp_od_registry_list_available` lists the catalogue as your server sees it.
- **Install.** `mcp_od_registry_install` takes `{ "source": "<release download URL>", "auto_activate": true }`.
  Every package page on the marketplace carries that call with the URL filled in.

### Run what you installed

| To                         | Call                                                                                                |
| -------------------------- | --------------------------------------------------------------------------------------------------- |
| upgrade in place           | `mcp_od_registry_update` with `plugin_name` and the new release's `source`; it hot-swaps the plugin |
| check what is on disk      | `mcp_od_store_verify`: dist hash, per-file checksums, and where the signer's key stands now         |
| review the whole estate    | `mcp_od_store_security_report`                                                                      |
| see who did what, and when | `mcp_od_registry_audit_log`                                                                         |
| take a plugin out          | `mcp_od_registry_deactivate` to keep it installed, `mcp_od_store_remove` to uninstall it            |
| withdraw trust in a key    | `scripts/revoke-signing-key.js` on the host                                                         |

`mcp_od_store_verify` reports the signer key's current state: `active`, `revoked`, `absent` or
`unknown`. [docs/PLUGIN_OPERATIONS.md](docs/PLUGIN_OPERATIONS.md) covers what each of these calls
does on disk, how to roll back an update, and what to do when one fails.

One variable lets the trust store change at runtime, and it is off by default:

- With `MCP_ALLOW_RUNTIME_TRUST_ANCHOR=true`, the tools `mcp_od_registry_add_signing_key` and
  `mcp_od_registry_revoke_signing_key` can change the trust store.
- Leave it off in production, and provision keys out of band as in step 3.

### Publish your own

1. Write a typed plugin with [docs/PLUGIN_AUTHORING.md](docs/PLUGIN_AUTHORING.md).
2. Submit it as a public release on the marketplace.
3. A moderator approves it, and approval signs it.

From then on, every server that trusts the marketplace key can install it.

Bundles carry no compiled code. A plugin that needs a native addon declares it in
`hostDependencies` and binds to the server's own copy. An installed plugin may do that only on a
server that set `PLUGIN_ALLOW_NATIVE`.

The manifest schema is in this repository at
[`docs/mcp-od-marketplace/specs/schemas/mcp-plugin.schema.v2.json`](docs/mcp-od-marketplace/specs/schemas/mcp-plugin.schema.v2.json).
It is open, under the same MPL-2.0 licence as the server.

---

## Security

### How plugin code runs

Read this section before installing a plugin from anywhere. It is the one thing on this page you
cannot safely skim.

> **Installing a plugin is equivalent to running its code as the server's user account.**
>
> — [SECURITY.md](SECURITY.md), "Plugin execution: what the permission model does and does not do"

**A plugin you install runs in the host process, with no isolation boundary between it and the
server.**

- `src/plugins/plugin-tier.ts` has exactly two tiers: `PluginTierName` is
  `'host' | 'shared-sandbox'`.
- The tier decision demotes every non-builtin bundle to `host` outright. No per-install option
  changes that.
- An installed bundle is `require()`d into the same process as the credential store, the plugin
  database and every transport.

The sandbox that does exist carries **two built-in plugins by default and nothing else**.
`DEFAULT_ROUTED` is `['prompts', 'openapi-bridge']`.

- `zabbix` can be routed in with `MCPOD_SANDBOX_TIER`.
- `credentials` and `proxmox` are refused by the same file with a `SandboxTierUnsupportedError`. That
  tier is one process with no co-tenant isolation, and the credential master key is withheld from
  it.

**What does protect you is the signature.** Installing a bundle requires a signature from a key in
the server's own trust store.

- **Local path.** No environment variable re-opens that requirement.
- **Marketplace URL.** The one exception is an operator who sets `PLUGIN_ALLOW_UNSIGNED_NETWORK=true`
  without `REQUIRE_SIGNATURES`. Such an install is left inactive for review, unless
  `PLUGIN_ALLOW_NETWORK_AUTOACTIVATE` is also set.
- **No trusted key seeded, and no opt-out set.** The server refuses every third-party install
  outright.
- **Built-in plugins.** They are exempt, because they are compiled from source in this repository.

The `permissions` block in a plugin's `mcp-plugin.json` is a **declaration by its author**, useful
for review.

- It is not a boundary.
- A signature does not attest it. The signature covers the `dist/` hash and nothing else.

That is why the marketplace shows a package's declared permissions apart from its signature. Do not
infer the rest from this page:

- [SECURITY.md](SECURITY.md) — the threat model, the permission model's real reach, and what an
  operator takes on by installing third-party code.
- [docs/PLUGIN_SANDBOXING.md](docs/PLUGIN_SANDBOXING.md) — the tier model, what is routed, what the
  child process is and is not denied, and how to configure it.

---

## Deploying it

**Docker.** `docker/compose.yml` builds the image locally. No image is published to a registry.

```bash
npm run docker:up        # the mcp-server container alone
npm run docker:up:lab    # plus the AMQP, OAuth, SNMP and Zabbix profiles
```

- `mcp-server` is the only service in `docker/compose.yml` without a `profiles:` key, so nothing
  else starts unless you ask.
- The lab profiles can stand up something representative enough to validate against, on one
  machine.
- Even with the lab profiles, the server stays HTTP-only with OAuth off unless you set
  `TRANSPORT_MODE` and `OAUTH_ENABLED`.
- Building the image needs network access. The build downloads five SNMP MIB files from the
  LibreNMS repository's `master` branch, which is not pinned, so two builds of one commit can ship
  different MIB contents. When a download fails the build leaves an empty file and still succeeds,
  so an image built offline translates fewer SNMP names. The `snmp` profile's agents install Net-SNMP each time they start, so that
  profile needs network access too.

**Bare metal, Ubuntu 26.04 LTS.** `scripts/install_ubuntu.sh` sets up a dedicated unprivileged user,
a systemd service and a local RabbitMQ broker. `--with-oauth` adds a local Keycloak and enforces
OAuth on `/mcp`.

```bash
sudo ./scripts/install_ubuntu.sh --with-oauth
```

**Before it leaves your desk:**

- **Exposure.** Both paths publish port `6270` on every interface by default, with OAuth off, and the
  compose file maps `6270:6270`.
- **Who can reach it.** Anyone who reaches `/mcp` can run every tool on this page. That includes
  `mcp_od_credentials_get` with `reveal=true`, which decrypts stored secrets, and installing any
  plugin your trust store accepts.
- **Turn OAuth on.** Use [docs/OAUTH_DEPLOYMENT.md](docs/OAUTH_DEPLOYMENT.md), with
  [docs/KEYCLOAK_PRODUCTION.md](docs/KEYCLOAK_PRODUCTION.md) for the identity provider.
- **Otherwise, stay on loopback.**

[SECURITY.md](SECURITY.md) lists the rest of what an operator takes on.

---

## Support

**Community.** Report bugs and request features through
[GitHub issues](https://github.com/VibeForge-Systems/mcp-open-discovery/issues/new/choose). Use the
bug-report or feature-request template: blank issues are turned off.

**Commercial.** [VibeForge Systems](https://vibeforgesystems.com/) offers commercial support and
onboarding for MCP Open Discovery deployments and the marketplace. Get in touch through
[vibeforgesystems.com](https://vibeforgesystems.com/).

**Security.** Report vulnerabilities privately, through a
[GitHub security advisory](https://github.com/VibeForge-Systems/mcp-open-discovery/security/advisories/new),
never a public issue. [SECURITY.md](SECURITY.md) describes the process and the supported versions.

---

## Built to be checked

**The merge bar runs on your machine, not someone else's.**

- **What it declares.** `.vibeforge/gates.yaml` declares 18 checks.
- **Who runs it.** `.vibeforge/gate.sh` runs them from your git hooks, which `npm install` arms.
- **How they split.** 10 run at commit and 6 more at push, so a push runs 16, and 2 are held manual.
- **What they cover.** Typecheck and strict typecheck, lint and format, the full suite tree,
  lockfile and toolchain sync, plugin integrity freshness, a gitleaks pass over the working tree,
  and a dependency audit.
- **CI.** Wherever GitHub Actions is enabled, `.github/workflows/ci.yml` runs this same manifest, so
  a local green and a CI green mean the same thing.

```bash
.vibeforge/gate.sh                 # the whole push-stage bar
.vibeforge/gate.sh --stage commit  # the faster commit-stage subset
npm test                           # transport smoke, HTTP integration, typed policy enforcement
npm run test:ci                    # full build plus every suite the merge bar runs
```

**The bar may not write to the repository it is measuring.**

- The git hooks snapshot refs, status, config and the tracked diff around every hook-driven run, and
  refuse if anything moved.
- `testing/test_gate_does_not_mutate_repo.js` pins that guard.

**Deleting a suite is a deliberate act.**

- 131 suites are reachable from `test:ci`.
- 55 of them sit on a hand-maintained floor in `testing/test_suite_coverage.js`. If one of those
  disappears, the build fails.

**Every assertion must be mutation-tested.** Suites are plain Node scripts with no framework, and
each names what it pins and why. An assertion that cannot be made to fail is decoration, not
coverage.

---

## Documentation

The repo-local docs are the source of truth. The [documentation index](docs/README.md) lists every
page, grouped by reader. Read the first two in the table below before you expose a transport or
install a plugin.

| Document                                                         | What it covers                                                                  |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [SECURITY.md](SECURITY.md)                                       | Threat model, plugin execution, operator responsibilities, disclosure           |
| [docs/PLUGIN_SANDBOXING.md](docs/PLUGIN_SANDBOXING.md)           | Tier model, routing, what the child is denied                                   |
| [docs/QUICK_REFERENCE.md](docs/QUICK_REFERENCE.md)               | Commands and day-to-day operation                                               |
| [docs/ENVIRONMENT_VARIABLES.md](docs/ENVIRONMENT_VARIABLES.md)   | Every variable the runtime reads, the marketplace and trust-store ones included |
| [docs/PLUGIN_OPERATIONS.md](docs/PLUGIN_OPERATIONS.md)           | Updating, rolling back, removing and auditing installed plugins                 |
| [docs/PLUGIN_AUTHORING.md](docs/PLUGIN_AUTHORING.md)             | Writing and packaging a typed plugin for the marketplace                        |
| [docs/TRANSPORT_ARCHITECTURE.md](docs/TRANSPORT_ARCHITECTURE.md) | Runtime diagram, HTTP and stdio internals, HTTP clients, the AMQP adapter       |
| [docs/OAUTH_DEPLOYMENT.md](docs/OAUTH_DEPLOYMENT.md)             | Putting an identity provider in front                                           |
| [docs/KEYCLOAK_PRODUCTION.md](docs/KEYCLOAK_PRODUCTION.md)       | Running the bundled Keycloak on Postgres, and keeping `/admin` private          |
| [docs/SERVICENOW_OAUTH.md](docs/SERVICENOW_OAUTH.md)             | Registering a ServiceNow instance as an OAuth client                            |

Contracts and designs, each headed by a status line that says how far it binds:

- [docs/AMQP_SESSION_MODEL.md](docs/AMQP_SESSION_MODEL.md): the AMQP session model. Its §6 is the
  ratified extension-transport contract, and a suite on the merge bar holds the code to it.
- [docs/adr/](docs/adr/): decision records. The AMQP contract under MCP `2026-07-28` is ratified and
  takes effect with the move to SDK v2; memory-cmdb encryption at rest is proposed.
- [docs/PLUGIN_SANDBOX_DESIGN.md](docs/PLUGIN_SANDBOX_DESIGN.md): the shared sandbox as built. Its §9
  is the contract for the shared tier.
- [docs/PLUGIN_SANDBOX_TIER3_DESIGN.md](docs/PLUGIN_SANDBOX_TIER3_DESIGN.md): contained cells for
  installed plugins, designed and not built.

Historical records, kept for provenance and no longer maintained, are listed in the
[archive index](docs/archive/README.md), the pre-release launch audit among them.

### Repo layout

```text
.github/            issue and PR templates, and a CI workflow that invokes the gate;
                    whether it runs is a repository setting (NOT COVERED in .vibeforge/gates.yaml)
.vibeforge/         the repo-owned merge bar: gates.yaml, gate.sh, git hooks
docker/             compose stack, Dockerfile, and lab profile assets
docs/               repo-local documentation, and the vendored plugin manifest schema
plugins/            builtin/ bundles, each pinned by a dist hash in its manifest; scripts/
                    packaging; src/ typed plugin sources
scripts/            build, install, deploy, key-revocation and measurement scripts
src/                the typed server runtime, compiled to dist-ts/
testing/            the suites; the five policy groups are listed in testing/suites/*.txt
tools/              plugins/allowlist-deps.json — the global dependency allowlist the plugin
                    loader reads when loading a plugin
```

---

## Versioning

`1.0.0-beta.1` is the first public release, and the version follows [Semantic Versioning](https://semver.org/)
from here.

The server was built privately as the third generation of Open Discovery, and some wire and
configuration identifiers keep that name:

- the Keycloak realm and client `mcp-open-discovery-3`;
- the AMQP exchange `mcp-open-discovery-3.notifications` and queue prefix
  `mcp-open-discovery-3.discovery`;
- the package name `mcp-open-discovery-3`;
- the locally built image `vibeforgesystems/mcp-open-discovery-3.0-server:alpha`.

They are not renamed along with the version. OAuth clients and AMQP bindings are registered against
these names, and renaming them would break every existing deployment.

---

## Contributing and licence

- Start with [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Every
  commit carries a DCO sign-off.
- Release history is in [CHANGELOG.md](CHANGELOG.md).

**What is open.** MCP Open Discovery is licensed under [MPL-2.0](LICENSE): the server, the built-in
plugins and the plugin manifest schema. [REUSE.toml](REUSE.toml) records the third-party licences of
the dependencies that the built-in bundles vendor.

**What is not.** The marketplace at [www.mcp-open-discovery.com](https://www.mcp-open-discovery.com)
is a separate service operated by VibeForge Systems. It is not part of this repository or its licence.

Built by [VibeForge Systems](https://vibeforgesystems.com/).
