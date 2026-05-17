# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [3.0.0-alpha.1] - 2026-05-16

### Added
- TypeScript-first runtime with strict type safety across all transports and plugin interfaces
- Typed plugin platform with schema-validated manifests (mcp-plugin.schema.v2)
- Multi-transport architecture: stdio, HTTP (Streamable HTTP), and AMQP
- OAuth 2.0 middleware for HTTP transport (Keycloak-ready, provider-agnostic)
- 10 built-in typed plugins: credentials, marketplace, memory-cmdb, net-utils, nmap, prompts,
  proxmox, registry-tools, snmp, zabbix
- Encrypted credentials store (`tools/credentials_manager.js`)
- Docker Compose lab profiles: amqp, oauth, snmp, zabbix
- Health endpoint (`GET /health`) with per-transport status
- Plugin policy enforcement (capabilities, integrity, SBOM, signatures)
- Smoke, transport integration, and policy enforcement test suites
- Comprehensive environment variable documentation (`docs/ENVIRONMENT_VARIABLES.md`)
- Plugin authoring guide (`docs/PLUGIN_AUTHORING.md`)
- Transport architecture documentation (`docs/TRANSPORT_ARCHITECTURE.md`)

### Changed
- Full rewrite from JavaScript to TypeScript (ES2022 target, CommonJS modules)
- Plugin loader migrated to typed manifest validation via Zod + AJV

### Security
- Credentials never stored in plaintext; encryption key loaded from env var or mounted key file
- `.env` and `data/` excluded from version control via `.gitignore`
- Docker lab files parameterized via environment variables; no production credentials committed

[Unreleased]: https://github.com/vibeforgesystems/mcp-open-discovery-3.0/compare/v3.0.0-alpha.1...HEAD
[3.0.0-alpha.1]: https://github.com/vibeforgesystems/mcp-open-discovery-3.0/releases/tag/v3.0.0-alpha.1
