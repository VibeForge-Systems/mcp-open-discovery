# Documentation

The pages are grouped by reader. Each section lists, in reading order, the pages for one kind of
reader. The repo-local docs are the source of truth for the code in this repository.

## Start

For evaluating the server, installing it and connecting a client.

- [README](../README.md): what the server does, a quick start from a clone, the built-in plugins,
  adding plugins, how plugin code runs, and the deployment options.
- [Installing](INSTALL.md): the requirements (Node.js with full ICU, the native addon, system tools
  and network access), then installing from source, with the Docker Compose profiles, with the
  Ubuntu systemd installer, and on Windows.
- [Connecting a client](CLIENTS.md): configuring a stdio, HTTP or AMQP client, where a
  client-launched server keeps its state, connecting with OAuth on, and checking the connection.
- [Quick reference](QUICK_REFERENCE.md): the start, Docker and systemd commands on one page, the
  default port and endpoints, and `curl` checks for health and an MCP request.
- [Troubleshooting](TROUBLESHOOTING.md): symptoms and their fixes, found by the message, status code
  or log line that appears.

## Operate

For running a server: configuration, OAuth and the identity provider. Installing it, from source,
with Docker Compose or with the Ubuntu installer, is under Start.

- [Environment variables](ENVIRONMENT_VARIABLES.md): every variable the runtime reads, grouped by
  area, and the rule every boolean follows (an unrecognised value stops the boot).
- [OAuth deployment](OAUTH_DEPLOYMENT.md): enforcing OAuth on a systemd install behind a Cloudflare
  Tunnel: what the resource server checks, installing, getting a token, and a hardening checklist.
- [Keycloak in production mode](KEYCLOAK_PRODUCTION.md): the `oauth` compose profile's Keycloak on
  PostgreSQL, which the Ubuntu installer's `--with-oauth` also runs: first start, passwords,
  keeping `/admin` off the internet, and onboarding MCP clients.
- [ServiceNow as an OAuth client](SERVICENOW_OAUTH.md): registering a ServiceNow instance against
  the Keycloak realm, verifying the token path, and decoding failures.

## Secure

For reviewing what the server enforces and what it leaves to the operator.

- [Security policy](../SECURITY.md): supported versions, how to report a vulnerability, the
  security model and operator responsibilities, known limitations, and what the plugin permission
  model does and does not do.
- [Plugin sandboxing](PLUGIN_SANDBOXING.md): per built-in plugin, what Node's permission model can
  and cannot enforce, which plugins run in the sandbox child, the tiers, and their measured cost.
- [Shared sandbox runtime](PLUGIN_SANDBOX_DESIGN.md): how the shared sandbox is built: the
  host-to-child contract, grants, crash and restart, and shutdown. Its §9 states what the shared
  tier does not protect.
- [Contained cells for installed plugins](PLUGIN_SANDBOX_TIER3_DESIGN.md): a proposed design that
  gives every installed plugin its own supervised child process. It is not built; an installed
  plugin runs in the server process.

## Use and extend

For using the plugins and writing new ones. The README's "What's in the box" section lists each
built-in plugin and what it does.

- [Plugin authoring and packaging](PLUGIN_AUTHORING.md): writing a typed plugin: source layout, tool
  input schemas, where the plugin runs and its crash contract, bundle layout, what the installer
  refuses, and what the manifest `permissions` block means.
- [Plugin manifest schema](mcp-od-marketplace/specs/schemas/mcp-plugin.schema.v2.json): the JSON
  Schema for a plugin's `mcp-plugin.json` (manifest v2).
- [Plugin manifest reference](reference/PLUGIN_MANIFEST.md): every manifest field with its type,
  whether it is required, its constraints and its description, generated from the schema.
- [Tool reference](reference/TOOLS.md): every tool a freshly started server serves, grouped by
  plugin, with its description, annotations and input schema as served. Generated.
- [Plugin reference](reference/PLUGINS.md): each built-in plugin's version and purpose, where it
  runs, the programs it runs, the environment variables it reads, whether it uses the credential
  store, and its tools and prompts. Generated.
- [Plugin operations](PLUGIN_OPERATIONS.md): installing a signed plugin, where installed plugins
  live on disk, stopping, updating and rolling back, auditing, withdrawing trust in a signing key,
  what to do when an operation fails, and disk cleanup.

## Understand

For architects and integrators.

- [Transport architecture](TRANSPORT_ARCHITECTURE.md): the runtime diagram, startup, how each
  connection gets its own MCP server, the stdio, HTTP and AMQP transports, what an HTTP client can
  rely on, protocol versions, health, and OAuth integration.
- [AMQP session model](AMQP_SESSION_MODEL.md): how sessions and correlation work over AMQP. Its §6
  is the ratified extension-transport contract the code is held to, and §7 says which test pins
  each clause and which clauses no test reaches.
- [Architecture decision records](adr/README.md): each design decision, its status, and whether it
  is in effect.

## Contribute

For changing the code or the docs.

- [Contributing](../CONTRIBUTING.md): building and testing, making changes, the merge bar and its
  git hooks, changing a built-in plugin, dependency pins, tests that need a live service, pull
  requests, releasing, writing documentation, and the Developer Certificate of Origin.
- [Changelog](../CHANGELOG.md): what changed in each release.
- [Code of conduct](../CODE_OF_CONDUCT.md): the standards for taking part in the project.
