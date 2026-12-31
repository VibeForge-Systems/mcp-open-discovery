# Quick Reference

## Start Modes

The `start*` scripts below compile only the runtime; [From source](INSTALL.md#from-source) says when
to run `npm run build`.

- local typed runtime: `npm start` (no `TRANSPORT_MODE`; see [Transport Selection](#transport-selection))
- stdio only: `npm run start:stdio`
- HTTP only: `npm run start:http`
- HTTP plus AMQP: `npm run start:amqp`

[Connecting a client](CLIENTS.md) covers the client side.

## Docker

- the published image of a release, without a checkout: [The published image](INSTALL.md#the-published-image)
- build the image: `npm run docker:build`
- `mcp-server` container alone: `npm run docker:up`
- that container plus one profile: `npm run docker:up:amqp`, `npm run docker:up:oauth`; a profile leaves the server HTTP-only with OAuth off, so start AMQP with `TRANSPORT_MODE=http,amqp npm run docker:up:amqp`, and set `OAUTH_ENABLED=true` for OAuth ([Profiles](INSTALL.md#profiles))
- that container plus the AMQP, OAuth, SNMP, and Zabbix profiles: `npm run docker:up:lab`
- rebuild and restart only the server: `npm run docker:rebuild:server`
- server logs: `docker compose -f docker/compose.yml logs -f mcp-server`
- stop `mcp-server`: `npm run docker:down`
- stop a lab stack: `docker compose -f docker/compose.yml --profile amqp --profile oauth --profile snmp --profile zabbix down --remove-orphans`
- rebuild and redeploy: `npm run deploy:sh` from bash, `npm run deploy:ps` from PowerShell

[Docker Compose](INSTALL.md#docker-compose) covers the profiles and what each needs, why
`docker:down` stops only `mcp-server`, and the separate Compose project the redeploy scripts use
([The redeploy scripts](INSTALL.md#the-redeploy-scripts)).

## Ubuntu With systemd

- install: `sudo ./scripts/install_ubuntu.sh`; add `--with-oauth` and `--keycloak-public-url` for a local Keycloak with OAuth enforced ([OAuth deployment](OAUTH_DEPLOYMENT.md#install)); without it the server binds loopback; `--help` lists every option
- service: `systemctl status mcp-open-discovery`
- logs: `journalctl -u mcp-open-discovery -f`
- configuration: `/etc/mcp-open-discovery/server.env`, which the installer writes

[Ubuntu with systemd](INSTALL.md#ubuntu-with-systemd) covers the installer in full.

## Default Runtime Conventions

- HTTP port: `6270`
- health endpoint: `GET /health`
- MCP endpoint: `/mcp`
- root endpoint: `/`
- Docker build context: repo root via `docker/compose.yml`
- typed build output: `dist-ts/`

## Transport Selection

- explicit: `TRANSPORT_MODE=stdio,http,amqp`, or any subset
- unset: the server picks from where it runs; [`TRANSPORT_MODE`](ENVIRONMENT_VARIABLES.md#core-runtime) lists the rules
- containers: `http`, which `docker/Dockerfile` and `docker/compose.yml` set ([What the container runs](INSTALL.md#what-the-container-runs))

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

The answer is a server-sent event, with the JSON on its `data:` line
([Responses are server-sent events](TRANSPORT_ARCHITECTURE.md#responses-are-server-sent-events)).

### Session-Based Initialize

```bash
curl -i -X POST http://localhost:6270/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"smoke","version":"1.0.0"}}}'
```

`2025-11-25` is the newest protocol version the server negotiates;
[Protocol Versions](TRANSPORT_ARCHITECTURE.md#protocol-versions) lists the others.

## Building And Testing

Typechecking, the test suites, plugin rebuilds and the merge bar are contributor commands, in
[CONTRIBUTING.md](../CONTRIBUTING.md).

## Docs To Read First

Before installing a plugin or exposing a transport:

- [SECURITY.md](../SECURITY.md) — installing a plugin runs its code as the server's user account.
  With `MCPOD_SANDBOX_TIER` unset, the built-ins that `src/plugins/plugin-tier.ts` `DEFAULT_ROUTED`
  names are the only routed tenants; that variable changes which built-ins get routed, but never
  routes an installed plugin.
- [PLUGIN_SANDBOXING.md](PLUGIN_SANDBOXING.md) — what the tiers are, what the sandbox child is and
  is not denied

Then, for day-to-day work:

- [INSTALL.md](INSTALL.md)
- [CLIENTS.md](CLIENTS.md)
- [TROUBLESHOOTING.md](TROUBLESHOOTING.md)
- [ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md)
- [OPERATIONS.md](OPERATIONS.md)
- [PLUGIN_OPERATIONS.md](PLUGIN_OPERATIONS.md)
- [TRANSPORT_ARCHITECTURE.md](TRANSPORT_ARCHITECTURE.md)
- [PLUGIN_AUTHORING.md](PLUGIN_AUTHORING.md)

## Important Caveat

The HTTP transport closes a session unused for an hour, and answers `404` to a request that still carries its id. It has no `Last-Event-ID` resumability. A browser client needs its origin in `HTTP_ALLOWED_ORIGINS`, unless client and server are both on loopback. [HTTP Client Compatibility](TRANSPORT_ARCHITECTURE.md#http-client-compatibility) covers what a client does get; read the operator responsibilities in [SECURITY.md](../SECURITY.md#security-model-and-operator-responsibilities) before exposing the port.
