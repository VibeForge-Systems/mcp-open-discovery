# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security

- OAuth HTTP enforcement fixes: the middleware is no longer bypassed on `/mcp`, the
  unauthenticated `/health` endpoint no longer exposes OAuth client credentials, and the
  `mcp_` development-token shortcut is disabled unless `OAUTH_ALLOW_DEV_TOKENS=true`.
- Plugin integrity hardening: `manifest.entry` must resolve inside the hash-verified
  `dist/` directory, runtime signing-key insertion is no longer exposed as an MCP tool by
  default (gated behind `MCP_ALLOW_RUNTIME_TRUST_ANCHOR`), and zip dist-hash computation is
  prefix-aware and rejects an empty file set instead of returning the empty-set hash.
- Removed committed secrets and weak defaults from the Docker realm/compose files and
  `.env.example`; the privileged Zabbix lab agent no longer mounts the Docker socket or runs
  with `privileged`/`pid: host`.

### Fixed

- A clean clone now builds the built-in plugins (`npm run build` runs `build:plugins`), so
  the server no longer fails to start on missing plugin `dist/`.

### Changed

- `typescript` and `@types/node` are now declared devDependencies (previously resolved only
  transitively). Added `@types/express`, `@types/better-sqlite3`, `@types/adm-zip`.
- Strict TypeScript (`typecheck:strict`, with `exactOptionalPropertyTypes` +
  `noUncheckedIndexedAccess`) now passes with zero errors and blocks a push as the
  `typecheck-strict` check in the local merge bar. Hosted CI is not in the loop; see
  the NOT COVERED block at the top of `.vibeforge/gates.yaml`.
- GitHub Actions was disabled for this repository on 2026-08-01.
  `.github/workflows/ci.yml` is left in place but no longer runs; `.vibeforge/gate.sh`
  is the only bar that checks this code. The NOT COVERED block at the top of
  `.vibeforge/gates.yaml` says what that leaves open.
- The retired `fsWrite` permission is gone from the four first-party manifests that still
  declared it (credentials, memory-cmdb, proxmox, registry-tools), from their committed
  archives, and from the vendored manifest schema, which now refuses it. `fsRead` is the
  single filesystem permission and admits writes; no plugin lost an allowlist entry.

### Added

- ESLint + Prettier, a GitHub Actions CI workflow, issue/PR templates, and expanded test
  coverage (plugin tool-handler validation, OAuth scope enforcement, signature verifier,
  env-var doc parity, plugin shared-module sync).

## [3.0.0-alpha.1]

- Initial public alpha of the TypeScript-first MCP Open Discovery 3.0 server: typed runtime,
  typed built-in plugins, and stdio/HTTP/AMQP transports.
