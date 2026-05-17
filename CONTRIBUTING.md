# Contributing to MCP Open Discovery 3.0

Thank you for your interest in contributing! This document covers prerequisites,
development setup, testing, and the PR workflow.

## Prerequisites

- **Node.js >= 23** — the runtime version required by this project
- **Docker + Docker Compose** — required for AMQP, OAuth, SNMP, and Zabbix lab tests
- **npm** — package manager (comes with Node.js)

## Getting started

```bash
git clone https://github.com/vibeforgesystems/mcp-open-discovery-3.0.git
cd mcp-open-discovery-3.0
npm install
cp .env.example .env       # fill in credentials as needed
npm run build:ts           # compile TypeScript
npm run typecheck          # verify no type errors
```

## Running the server

```bash
npm start                  # HTTP + AMQP (reads .env)
npm run start:http         # HTTP only
npm run start:stdio        # stdio transport
```

## Running tests

```bash
npm test                   # build + smoke tests + policy tests
npm run test:smoke         # health, transport, AMQP, recovery
npm run test:policy        # typed policy enforcement
npm run test:sdk           # SDK compatibility
npm run validate:typed-plugin-manager   # validate all built-in plugins
```

Lab tests that require external services (Zabbix, RabbitMQ) need the Docker profiles running first:

```bash
npm run docker:up:lab      # starts amqp + oauth + snmp + zabbix profiles
```

## Code style

This project uses **ESLint** with `@typescript-eslint` and **TypeScript strict mode** for
new code.

```bash
npm run lint               # check for lint errors
npm run lint:fix           # auto-fix lint errors
npm run typecheck:strict   # strict type check (encouraged for new files)
```

The required CI checks (build, typecheck, lint, policy tests) must pass before a PR
can be merged. The strict type check (`typecheck:strict`) is advisory — it runs in CI
with `continue-on-error: true` and will not block a merge, but failures there are
worth addressing in follow-up.

## Plugin development

See [`docs/PLUGIN_AUTHORING.md`](docs/PLUGIN_AUTHORING.md) for a complete guide to
authoring typed plugins. Each plugin lives under `plugins/src/<name>/` with its own
`package.json` and `tsconfig.json`.

## Branch and commit conventions

- Branch names: `feat/<short-description>`, `fix/<short-description>`, `docs/<topic>`
- Commit messages: imperative mood, present tense ("Add", "Fix", "Remove")
- Keep commits focused — one logical change per commit

## Submitting a pull request

1. Fork the repo and create a branch off `main`
2. Make your changes and add/update tests as appropriate
3. Ensure `npm test`, `npm run typecheck`, and `npm run lint` all pass
4. Open a PR with a clear description of what and why
5. A maintainer will review; address any feedback and push updates to the same branch

## Reporting issues

Use the [GitHub issue tracker](https://github.com/vibeforgesystems/mcp-open-discovery-3.0/issues).
Include the Node.js version, OS, transport mode, and steps to reproduce.

## Security vulnerabilities

Please do **not** open a public issue for security vulnerabilities. Review
[SECURITY.md](SECURITY.md) for the responsible disclosure process.
