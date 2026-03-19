# MCP Open Discovery 3.0 Server

MCP Open Discovery 3.0 Server is the VibeForge Systems TypeScript-first release of MCP Open Discovery: a standalone Model Context Protocol server, typed plugin runtime, and multi-transport discovery platform built for real operational workflows.

VibeForge Systems will publish this repository as the canonical home for the 3.0 server.

- Website: https://vibeforgesystems.com/
- Planned source repository: https://github.com/vibeforgesystems/mcp-open-discovery-3.0

## Why 3.0

Version 3.0 is the point where MCP Open Discovery stops being a mixed migration workspace and becomes a clean standalone product surface.

The focus is straightforward:

- one typed runtime under `src/`
- one typed plugin platform under `plugins/src/`
- one repo-local Docker and deployment story
- one curated documentation set that matches the extracted runtime as it actually exists

## Product Pitch

MCP Open Discovery 3.0 Server gives teams a practical way to expose infrastructure discovery, CMDB-style memory, plugin-governed operational tooling, and multi-transport MCP access from a single runtime.

It is designed for environments that want more than a demo MCP server:

- typed server runtime with explicit transport control
- built-in plugin lifecycle management
- policy-aware packaged plugin loading
- HTTP, stdio, and AMQP transport options
- repo-local Docker lab workflows for validation and demos
- a packaging model that supports stronger integrity and governance over time

## Core Capabilities

- Typed MCP runtime under `src/`
- Streamable HTTP transport with health and root metadata endpoints
- stdio transport for local agent and CLI workflows
- AMQP transport for message-bus-based MCP flows
- Typed built-in plugins for credentials, memory/CMDB, networking, Nmap, SNMP, Proxmox, Zabbix, prompts, marketplace operations, and registry lifecycle actions
- Packaged plugin lifecycle validation and policy enforcement
- Repo-local Docker stack with optional AMQP, OAuth, SNMP, and Zabbix lab profiles

## Repo Layout

```text
docker/
docs/
plugins/
scripts/
src/
testing/
package.json
tsconfig.json
tsconfig.strict.json
README.md
LICENSE
.gitignore
```

## Quick Start

From the repository root:

```bash
npm install
npm run typecheck
npm start
```

Useful alternatives:

- `npm run start:stdio` for stdio-only runtime
- `npm run start:http` for HTTP-only runtime on port `6270`
- `npm run start:amqp` for HTTP plus AMQP
- `npm run docker:up` for the repo-local Docker stack
- `npm run deploy:ps` for the Windows rebuild and redeploy flow

## Testing And Validation

The default 3.0 test surface stays intentionally focused while extraction cleanup finishes.

Default suite:

- `npm test`
  - transport smoke coverage
  - HTTP integration coverage
  - typed policy enforcement coverage

Additional useful commands:

- `npm run test:sdk`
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
- `prompts`
- `proxmox`
- `registry-tools`
- `snmp`
- `zabbix`

These packages define the baseline runtime capability set for the standalone 3.0 server.

## Documentation Map

The repo-local docs are the source of truth for 3.0.

- [Environment Variables](docs/ENVIRONMENT_VARIABLES.md)
- [HTTP Client Compatibility](docs/BACKWARD_COMPATIBILITY.md)
- [Quick Reference](docs/QUICK_REFERENCE.md)
- [Transport Architecture](docs/TRANSPORT_ARCHITECTURE.md)
- [Plugin Authoring](docs/PLUGIN_AUTHORING.md)
- [Architecture Diagram Source](docs/open_mcp_architecture.mmd)
- [Extraction Checklist](docs/REPO_EXTRACTION_CHECKLIST.md)
- [Testing Migration Decision](docs/TESTING_MIGRATION_DECISION.md)
- [Legacy Asset Curation](docs/LEGACY_ASSET_CURATION.md)

## Positioning

MCP Open Discovery 3.0 Server is not meant to be a thin example wrapper around the MCP SDK. It is the operational VibeForge Systems server baseline for:

- infrastructure discovery workflows
- governed plugin distribution and activation
- transport-flexible MCP deployment
- local lab validation before wider publication or rollout

## Release Direction

The remaining work is mostly refinement, not architectural extraction.

Current priorities are:

- finishing naming and metadata cleanup across the extracted runtime
- continuing to reduce compatibility shims where typed-only paths are already authoritative
- keeping docs aligned to real behavior in the standalone repo
- tightening the publish-ready surface for the VibeForge Systems release