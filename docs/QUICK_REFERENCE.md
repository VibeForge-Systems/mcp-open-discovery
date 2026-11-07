# Quick Reference

## Start Modes

Run `npm run build` once after cloning, and again after any change under `plugins/src/`. Every
`start*` script below runs only `build:ts`; the built-in plugins are compiled by `build:plugins`
into gitignored `plugins/src/*/dist`, and a boot without them fails with
`Error: dist directory missing for plugin credentials`.

- local typed runtime: `npm start`
- stdio only: `npm run start:stdio`
- HTTP only: `npm run start:http`
- HTTP plus AMQP: `npm run start:amqp`
- Docker, `mcp-server` container alone: `npm run docker:up`
- Docker, that container plus the AMQP, OAuth, SNMP, and Zabbix profiles: `npm run docker:up:lab` (the server stays HTTP-only with OAuth off unless you set `TRANSPORT_MODE=http,amqp` / `OAUTH_ENABLED=true`)
- Windows rebuild and redeploy: `npm run deploy:ps`

## Default Runtime Conventions

- HTTP port: `6270`
- health endpoint: `GET /health`
- MCP endpoint: `/mcp`
- root endpoint: `/`
- Docker build context: repo root via `docker/compose.yml`
- typed build output: `dist-ts/`

## Transport Selection

- explicit: `TRANSPORT_MODE=stdio,http,amqp`
- container default: `http` (`docker/Dockerfile` and `docker/compose.yml` set it); a container with `TRANSPORT_MODE` unset gets `http,amqp`
- interactive local shell default: `stdio`
- non-interactive host default: `stdio,http`

## Fast Checks

### Health

```bash
curl http://localhost:6270/health
```

### Root Metadata

```bash
curl http://localhost:6270/
```

### Stateless MCP POST

```bash
curl -X POST http://localhost:6270/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

### Session-Based Initialize

```bash
curl -i -X POST http://localhost:6270/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke","version":"1.0.0"}}}'
```

## Key Build And Validation Commands

- typecheck: `npm run typecheck`
- default test suite: `npm test`
- policy tests: `npm run test:policy`
- typed plugin manager validation: `npm run validate:typed-plugin-manager`
- blessed plugin packaging: `npm run build:plugins:blessed`

## Docs To Read First

Before installing a plugin or exposing a transport:

- `SECURITY.md` — installing a plugin runs its code as the server's user account. With
  `MCPOD_SANDBOX_TIER` unset, two built-ins are the only routed tenants; that variable changes
  which built-ins get routed, but never routes an installed plugin.
- `docs/PLUGIN_SANDBOXING.md` — what the tiers are, what the sandbox child is and is not denied

Then, for day-to-day work:

- `docs/ENVIRONMENT_VARIABLES.md`
- `docs/PLUGIN_OPERATIONS.md`
- `docs/TRANSPORT_ARCHITECTURE.md`
- `docs/PLUGIN_AUTHORING.md`

## Important Caveat

The HTTP transport has no session expiry, no `Last-Event-ID` resumability and no Origin validation, and it answers CORS with `Access-Control-Allow-Origin: *`. [HTTP Client Compatibility](TRANSPORT_ARCHITECTURE.md#http-client-compatibility) covers what a client does get; read the operator responsibilities in [SECURITY.md](../SECURITY.md#security-model-and-operator-responsibilities) before exposing the port.
