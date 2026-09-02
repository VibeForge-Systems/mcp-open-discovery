# MCP Open Discovery 3.0 Server

MCP Open Discovery 3.0 Server is the VibeForge Systems TypeScript-first release of MCP Open Discovery: a standalone Model Context Protocol server, typed plugin runtime, and multi-transport discovery platform built for real operational workflows.

This repository is the canonical home for the 3.0 server.

- Website: https://vibeforgesystems.com/
- Source repository: https://github.com/nagual69/mcp_open_discovery_3_0

## Why 3.0

Version 3.0 is the clean, standalone product surface for MCP Open Discovery.

The focus is straightforward:

- one typed runtime under `src/`
- one typed plugin platform under `plugins/src/`
- one repo-local Docker and deployment story
- one repo-local documentation set that matches the extracted runtime as it actually exists

## Product Pitch

MCP Open Discovery 3.0 Server gives teams a practical way to expose infrastructure discovery, CMDB-style memory, plugin-governed operational tooling, and multi-transport MCP access from a single runtime.

It is designed for environments that want more than a demo MCP server:

- typed server runtime with explicit transport control
- built-in plugin lifecycle management
- policy-aware packaged plugin loading — an integrity and review surface, not an isolation boundary; read [How plugin code runs](#how-plugin-code-runs) before installing anything
- HTTP, stdio, and AMQP transport options
- repo-local Docker lab workflows for validation and demos
- a packaging model that supports stronger integrity and governance over time

## Core Capabilities

- Typed MCP runtime under `src/`
- Streamable HTTP transport with health and root metadata endpoints
- stdio transport for local agent and CLI workflows
- AMQP transport for message-bus-based MCP flows
- Typed built-in plugins for credentials, memory/CMDB, networking, Nmap, SNMP, Proxmox, Zabbix, prompts, OpenAPI-to-MCP bridging, marketplace operations, and registry lifecycle actions
- Packaged plugin lifecycle validation and policy enforcement
- Repo-local Docker stack with optional AMQP, OAuth, SNMP, and Zabbix lab profiles

## Repo Layout

```text
.github/            issue templates and the CI workflow that invokes the merge bar
.vibeforge/         the repo-owned merge bar: gates.yaml, gate.sh, git hooks
docker/             compose stack, Dockerfile, and lab profile assets
docs/               repo-local documentation (see Documentation Map below)
plugins/            builtin/ bundles, each pinned by a dist hash in its manifest (an integrity
                    record, not a signature); scripts/ packaging; src/ typed plugin sources
scripts/            build, deploy, and measurement scripts
src/                the typed server runtime, compiled to dist-ts/
testing/            the suites. The five policy groups are listed in testing/suites/*.txt;
                    test:smoke names its suites inline in package.json
tools/              plugins/allowlist-deps.json, the one file here: the global dependency
                    allowlist src/plugins/plugin-loader.ts reads when loading a plugin
eslint.config.mjs
package.json
tsconfig.json
tsconfig.strict.json
CHANGELOG.md  CODE_OF_CONDUCT.md  CONTRIBUTING.md  LICENSE  NOTICE  README.md  SECURITY.md
```

## Quick Start

From the repository root:

```bash
npm install
npm run build
npm start
```

**`npm run build` is not optional on a fresh clone.** Every `npm start*` script runs only
`build:ts`, which compiles `src/` into `dist-ts/` and nothing else. The built-in plugins are
compiled separately by `build:plugins` into `plugins/src/*/dist`, that output is gitignored, and
the server verifies each builtin bundle at boot — so a clone that has never run the full build
dies during startup with `Error: dist directory missing for plugin credentials`. Run
`npm run build` once after cloning and after any change under `plugins/src/`; `npm start` alone is
enough in between.

Useful alternatives:

- `npm run start:stdio` for stdio-only runtime
- `npm run start:http` for HTTP-only runtime on port `6270`
- `npm run start:amqp` for HTTP plus AMQP
- `npm run docker:up` starts the `mcp-server` container alone. It is the only service in
  `docker/compose.yml` without a `profiles:` key, so nothing else comes up with it.
- `npm run docker:up:lab` starts that container plus the AMQP, OAuth, SNMP, and Zabbix profiles
- `npm run deploy:ps` for the Windows rebuild and redeploy flow

## Testing And Validation

The default 3.0 test surface is intentionally focused on transport and policy behavior.

Default suite:

- `npm test`
  - transport smoke coverage
  - HTTP integration coverage
  - typed policy enforcement coverage

Additional useful commands:

- `npm run test:policy`
- `npm run validate:typed-plugin-manager`
- `npm run build:plugins:blessed`

## Docker And Deployment

The 3.0 repo has its own Docker and deployment story.

- Docker image name: `vibeforgesystems/mcp-open-discovery-3.0-server:alpha`
- Compose entrypoint: `docker/compose.yml`
- Windows deploy script: `scripts/rebuild_deploy.ps1`
- Shell deploy script: `scripts/rebuild_redeploy.sh`

The Docker stack supports optional profiles for:

- AMQP
- OAuth
- SNMP lab agents
- Zabbix lab services

When `-WithZabbix` is enabled in the PowerShell deploy flow, the lab bootstrap seeds the expected agent-backed test hosts so repo-local Zabbix validation is more representative.

## Built-In Plugin Surface

The typed built-in plugin packages live under `plugins/src/`.

Current packages include:

- `credentials`
- `marketplace`
- `memory-cmdb`
- `net-utils`
- `nmap`
- `openapi-bridge`
- `prompts`
- `proxmox`
- `registry-tools`
- `snmp`
- `zabbix`

These packages define the baseline runtime capability set for the standalone 3.0 server.

### How plugin code runs

Read this before installing a plugin from anywhere.

> **Installing a plugin is equivalent to running its code as the server's user account.**
>
> — [SECURITY.md](SECURITY.md), "Plugin execution: what the permission model does and does not do"

**A plugin you install runs in the host process, with no isolation boundary between it and the
server.** `src/plugins/plugin-tier.ts` has exactly two tiers — `PluginTierName` is
`'host' | 'shared-sandbox'` — and the tier decision demotes every non-builtin bundle to `host`
outright (`if (!input.isBuiltin) ... 'installed bundles resolve outside the shared tier grant'`).
There is no third tier and no per-install option that changes this. Code from an installed bundle
is `require()`d into the same process as the credential store, the plugin database, and every
transport.

The sandbox that does exist today carries **two built-in plugins and nothing else**:
`DEFAULT_ROUTED` in `src/plugins/plugin-tier.ts` is `['prompts', 'openapi-bridge']`. `zabbix` can
be routed in by setting `MCPOD_SANDBOX_TIER`; `credentials` and `proxmox` are refused by the same
file with a `SandboxTierUnsupportedError`. Everything else — including every plugin you install —
resolves to `host`.

The `permissions` block in a plugin's `mcp-plugin.json` is a **declaration by its author**, useful
for review. It is not a boundary. What the two mechanisms that read it actually do, what the
sandbox tier does and does not contain, and what an operator can do about either, are documented
in full — do not infer them from this page:

- [SECURITY.md](SECURITY.md) — the threat model, the permission model's real reach, and the
  operator responsibilities that go with installing third-party code.
- [docs/PLUGIN_SANDBOXING.md](docs/PLUGIN_SANDBOXING.md) — the tier model, what is routed, what
  the child process is and is not denied, and how to configure it.

## Documentation Map

The repo-local docs are the source of truth for 3.0. Read the first two before you install a
plugin or expose a transport.

- [Security Policy and Plugin Threat Model](SECURITY.md)
- [Plugin Sandboxing](docs/PLUGIN_SANDBOXING.md)
- [Environment Variables](docs/ENVIRONMENT_VARIABLES.md)
- [HTTP Client Compatibility](docs/BACKWARD_COMPATIBILITY.md)
- [Quick Reference](docs/QUICK_REFERENCE.md)
- [Transport Architecture](docs/TRANSPORT_ARCHITECTURE.md)
- [Plugin Authoring](docs/PLUGIN_AUTHORING.md)
- [Architecture Diagram Source](docs/open_mcp_architecture.mmd)

## Positioning

MCP Open Discovery 3.0 Server is not meant to be a thin example wrapper around the MCP SDK. It is the operational VibeForge Systems server baseline for:

- infrastructure discovery workflows
- governed plugin distribution and activation — governance here means signing, integrity records,
  and a per-capability gate, all of which act on code that still runs in the host process; see
  [How plugin code runs](#how-plugin-code-runs)
- transport-flexible MCP deployment
- local lab validation

## Contributing & Security

- Contributions: see [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- Release history: see [CHANGELOG.md](CHANGELOG.md).
- Security: [SECURITY.md](SECURITY.md) is the security document, not just a disclosure mailbox. It
  carries the threat model, the plugin execution model, the operator responsibilities for an
  exposed deployment, and the supported-version and disclosure process.
