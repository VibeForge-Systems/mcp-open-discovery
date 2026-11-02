# MCP Open Discovery 3.0

**A Model Context Protocol server for infrastructure discovery — 81 tools and 6 prompts across 11 typed plugins, three transports, and a merge bar that runs on your machine instead of someone else's.**

Plus two host-registered tools, `mcp_od_claims_pending` and `mcp_od_claims_assert`, which belong to the server rather than to any plugin, and one tool per operation of each OpenAPI spec you give `openapi-bridge`.

[![License: MPL 2.0](https://img.shields.io/badge/License-MPL_2.0-brightgreen.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%5E22.15%20%7C%7C%20%3E%3D24-339933.svg)](package.json)
[![Version](https://img.shields.io/badge/version-3.0.0--alpha.1-orange.svg)](CHANGELOG.md)
[![Merge bar](https://img.shields.io/badge/merge%20bar-16%20checks%20per%20push-blue.svg)](.vibeforge/gates.yaml)

Point an MCP client at it and ask what is on the network. It scans, resolves, walks SNMP trees,
queries Proxmox and Zabbix, and stores what it finds in a CMDB-shaped memory that survives
restarts — as ordinary MCP tools, over HTTP, stdio, or AMQP.

> **Alpha.** The version says `3.0.0-alpha.1` and means it. The runtime, the plugin system and the
> transports are in daily use; the marketplace and the sandbox tiering are still moving. Read
> [How plugin code runs](#how-plugin-code-runs) before you install anything you did not write.

---

## Quick start

```bash
git clone https://github.com/VibeForge-Systems/mcp-open-discovery
cd mcp-open-discovery
npm install
npm run build      # not optional — see below
npm run start:http
```

**`npm run build` is not optional on a fresh clone.** Every `npm start*` script runs only
`build:ts`, which compiles into `dist-ts/` and does not produce `plugins/src/*/dist`. The built-in plugins compile
separately via `build:plugins` into `plugins/src/*/dist`, that output is gitignored, and the server
verifies each builtin bundle at boot — so a clone that never ran the full build dies at startup
with `Error: dist directory missing for plugin credentials`. Run `npm run build` once after
cloning and after any change under `plugins/src/`. In between, `npm run start:http` alone is enough.

Then confirm it is alive:

```bash
curl -s http://127.0.0.1:6270/health
```

### Pick a transport

| Command               | What you get                                                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `npm start`           | no `TRANSPORT_MODE`: stdio only from a terminal, stdio plus HTTP on `6270` when not attached to one, HTTP plus AMQP in a container |
| `npm run start:stdio` | stdio only — the shape most local agent clients want                                                                               |
| `npm run start:http`  | HTTP only                                                                                                                          |
| `npm run start:amqp`  | HTTP plus the AMQP message-bus transport                                                                                           |

### Or bring up the lab

```bash
npm run docker:up        # the mcp-server container alone
npm run docker:up:lab    # plus the AMQP, OAuth, SNMP and Zabbix profiles (the server stays
                         # HTTP-only with OAuth off unless you set TRANSPORT_MODE / OAUTH_ENABLED)
```

`mcp-server` is the only service in `docker/compose.yml` without a `profiles:` key, so nothing
else starts alongside it unless you ask.

---

## What it actually does

Every capability below is an MCP tool. A client lists them, calls them, and gets structured
results back — there is no separate API to learn.

**Discovery.** `mcp_od_nmap_ping_scan`, `mcp_od_nmap_tcp_syn_scan`, `mcp_od_net_arp`,
`mcp_od_net_nslookup`, `mcp_od_net_whois` and friends. Ask an agent to sweep `192.0.2.0/24` and it
comes back with hosts, ports and services rather than a wall of stdout.

**SNMP, in depth.** Not just `get` and `walk` — `mcp_od_snmp_device_inventory`,
`mcp_od_snmp_interface_discovery`, `mcp_od_snmp_network_topology` and `mcp_od_snmp_system_health`
turn a session into an answer.

**Virtualization and monitoring.** Proxmox cluster resources, node and VM detail, container
listings; Zabbix problems, triggers, events and inventory.

**Memory that outlives the session.** `mcp_od_memory_*` is a CMDB-shaped store with `ci:*` keys,
so what one discovery run learns is there for the next one — and for a different client.

**Credentials, encrypted at rest.** `mcp_od_credentials_*` keeps the secrets the other plugins
need, sealed with a key the server never logs and never hands to a sandboxed child.

**OpenAPI to MCP.** Point `openapi-bridge` at a spec and its operations become MCP tools.

**Findings as OpenTelemetry events.** A probe tool can extract what it found as _discovery
claims_ — provisional, timestamped assertions about an entity, keyed by registry-named alias keys —
and return a preview with its result. Today one tool does: `mcp_od_zabbix_host_discover`.
`mcp_od_claims_assert` exports a staged batch to any OTLP collector, so a host Zabbix reports
arrives carrying the same alias keys any other source uses for it.

Three things this layer deliberately does NOT do. It never resolves identity: no merging, no alias
table, no `same_as`. Claims about what is probably one host stay separate claims, each with its own
asserter and confidence, and a downstream reconciler decides. It never claims what it did not
observe: an unknown availability produces no claim rather than a confident wrong one. And it sends
nothing until `CLAIMS_ENABLED` is set — extraction and the preview are always local.

The 11 built-in plugins are `credentials`, `marketplace`, `memory-cmdb`, `net-utils`, `nmap`,
`openapi-bridge`, `prompts`, `proxmox`, `registry-tools`, `snmp` and `zabbix`.

---

## Security

### How plugin code runs

Read this before installing a plugin from anywhere. It is the one thing on this page you cannot
safely skim.

> **Installing a plugin is equivalent to running its code as the server's user account.**
>
> — [SECURITY.md](SECURITY.md), "Plugin execution: what the permission model does and does not do"

**A plugin you install runs in the host process, with no isolation boundary between it and the
server.** `src/plugins/plugin-tier.ts` has exactly two tiers — `PluginTierName` is
`'host' | 'shared-sandbox'` — and the tier decision demotes every non-builtin bundle to `host`
outright. There is no third tier and no per-install option that changes it. Code from an installed
bundle is `require()`d into the same process as the credential store, the plugin database, and
every transport.

The sandbox that does exist carries **two built-in plugins by default and nothing else**:
`DEFAULT_ROUTED` is `['prompts', 'openapi-bridge']`. `zabbix` can be routed in with
`MCPOD_SANDBOX_TIER`; `credentials` and `proxmox` are refused by the same file with a
`SandboxTierUnsupportedError`, because that tier is one process with no co-tenant isolation and
the credential master key is withheld from it.

**What does protect you: signatures.** Installing a bundle requires a signature from a key in the
server's own trust store. For a local path, no environment variable re-opens that. For a
marketplace URL the one exception is an operator setting `PLUGIN_ALLOW_UNSIGNED_NETWORK=true`
without `REQUIRE_SIGNATURES`, and such an install is left inactive for review unless
`PLUGIN_ALLOW_NETWORK_AUTOACTIVATE` is also set. A deployment that has seeded no trusted key, and
has not set that opt-out, refuses every third-party install outright. The built-in plugins are exempt, because they are compiled from
source in this repository.

The `permissions` block in a plugin's `mcp-plugin.json` is a **declaration by its author**, useful
for review. It is not a boundary, and a signature does not attest it — the signature covers the
`dist/` hash and nothing else. Do not infer the rest from this page:

- [SECURITY.md](SECURITY.md) — the threat model, the permission model's real reach, and what an
  operator takes on by installing third-party code.
- [docs/PLUGIN_SANDBOXING.md](docs/PLUGIN_SANDBOXING.md) — the tier model, what is routed, what the
  child process is and is not denied, and how to configure it.

---

## The merge bar

`.vibeforge/gates.yaml` declares 18 checks and
`.vibeforge/gate.sh` runs them from your git hooks: 10 at commit stage, 6 more at push — so a push
runs 16 — plus 2 held manual. Between them they cover typecheck, strict typecheck, lint, format,
the full suite tree, lockfile and toolchain sync, plugin integrity freshness, a gitleaks pass over
the working tree, and a dependency audit. Wherever GitHub Actions is enabled,
`.github/workflows/ci.yml` runs this same manifest, so a local green and a CI green mean the same
thing.

```bash
.vibeforge/gate.sh                 # the whole push-stage bar
.vibeforge/gate.sh --stage commit  # the faster commit-stage subset
```

Two properties are worth knowing, because they were both bought the hard way:

- **The bar may not write to the repository it is measuring.** A test fixture once leaked
  `GIT_DIR` into a live worktree and corrupted it. The git hooks now snapshot refs, status, config
  and the tracked diff around every hook-driven gate run and refuse if anything moved;
  `testing/test_gate_does_not_mutate_repo.js` pins that guard. A hand-run `.vibeforge/gate.sh` is
  not wrapped.
- **Deleting a suite is a deliberate act.** 131 suites are reachable from `test:ci`; 55 of them sit
  on a hand-maintained floor in `testing/test_suite_coverage.js` whose disappearance fails the
  build, because losing them would quietly reopen a class of failure rather than merely lose a test.

---

## Testing

```bash
npm test                 # transport smoke, HTTP integration, typed policy enforcement
npm run test:policy      # the five policy groups in testing/suites/*.txt
npm run test:ci          # full build plus every suite the merge bar runs (the bar: .vibeforge/gate.sh)
```

Suites are plain Node scripts with no framework. Each names what it pins and why, and the house
rule is that every assertion must be mutation-tested — an assertion that cannot be made to fail is
decoration, not coverage.

---

## Repo layout

```text
.github/            issue and PR templates, and a CI workflow that invokes the gate;
                    whether it runs is a repository setting (NOT COVERED in .vibeforge/gates.yaml)
.vibeforge/         the repo-owned merge bar: gates.yaml, gate.sh, git hooks
docker/             compose stack, Dockerfile, and lab profile assets
docs/               repo-local documentation (see the map below)
plugins/            builtin/ bundles, each pinned by a dist hash in its manifest; scripts/
                    packaging; src/ typed plugin sources
scripts/            build, deploy, and measurement scripts
src/                the typed server runtime, compiled to dist-ts/
testing/            the suites; the five policy groups are listed in testing/suites/*.txt
tools/              plugins/allowlist-deps.json — the global dependency allowlist the plugin
                    loader reads when loading a plugin
```

---

## Documentation

The repo-local docs are the source of truth. The first two are not optional reading before you
expose a transport or install a plugin.

| Document                                                         | What it covers                                                         |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------- |
| [SECURITY.md](SECURITY.md)                                       | Threat model, plugin execution, operator responsibilities, disclosure  |
| [docs/PLUGIN_SANDBOXING.md](docs/PLUGIN_SANDBOXING.md)           | Tier model, routing, what the child is denied                          |
| [docs/QUICK_REFERENCE.md](docs/QUICK_REFERENCE.md)               | Commands and day-to-day operation                                      |
| [docs/ENVIRONMENT_VARIABLES.md](docs/ENVIRONMENT_VARIABLES.md)   | Every variable the runtime reads                                       |
| [docs/TRANSPORT_ARCHITECTURE.md](docs/TRANSPORT_ARCHITECTURE.md) | HTTP and stdio internals, and the adapter to `amqp-mcp-transport`      |
| [docs/PLUGIN_AUTHORING.md](docs/PLUGIN_AUTHORING.md)             | Writing and packaging a typed plugin                                   |
| [docs/BACKWARD_COMPATIBILITY.md](docs/BACKWARD_COMPATIBILITY.md) | HTTP client compatibility                                              |
| [docs/OAUTH_DEPLOYMENT.md](docs/OAUTH_DEPLOYMENT.md)             | Putting an identity provider in front                                  |
| [docs/KEYCLOAK_PRODUCTION.md](docs/KEYCLOAK_PRODUCTION.md)       | Running the bundled Keycloak on Postgres, and keeping `/admin` private |
| [docs/SERVICENOW_OAUTH.md](docs/SERVICENOW_OAUTH.md)             | Registering a ServiceNow instance as an OAuth client                   |

The rest of `docs/` are dated records: the sandbox and tier-3 designs, the AMQP session model, the
ADRs in `docs/adr/`, the SDK upgrade spike, the OAuth scope record and the July 2026 launch audit.
Each carries its date or status and describes the code as it was then.

---

## Deployment

- Image: built locally from `docker/Dockerfile` by compose (`npm run docker:build`) and tagged
  `vibeforgesystems/mcp-open-discovery-3.0-server:alpha`; it is not published to a registry
- Compose: `docker/compose.yml`
- Deploy scripts: `scripts/rebuild_deploy.ps1` (Windows), `scripts/rebuild_redeploy.sh` (shell)

Optional compose profiles cover AMQP, OAuth, SNMP lab agents and Zabbix lab services, so a single
machine can stand up something representative enough to validate against.

---

## Contributing & security

- Start with [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- Release history is in [CHANGELOG.md](CHANGELOG.md).
- [SECURITY.md](SECURITY.md) is a real security document rather than a disclosure mailbox — threat
  model, plugin execution model, operator responsibilities, supported versions, and the reporting
  process. If you are deciding how much to trust this server, read it before you read anything else
  here.

Licensed under [MPL-2.0](LICENSE). Built by [VibeForge Systems](https://vibeforgesystems.com/).
