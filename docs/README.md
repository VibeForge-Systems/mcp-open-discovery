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

For running a server: configuration, day-to-day operation, OAuth and the identity provider.
Installing it, from source, with Docker Compose or with the Ubuntu installer, is under Start.

- [Environment variables](ENVIRONMENT_VARIABLES.md): every variable the runtime reads, grouped by
  area: how variables reach the server under systemd, a shell, an MCP client and Docker Compose,
  and the rule every boolean follows (an unrecognised value stops the boot).
- [Operations](OPERATIONS.md): running an installed server: health checks, where the log goes and
  its format, the shutdown sequence, backing up and restoring the state under `DATA_DIR` and
  `PLUGINS_ROOT`, and upgrading from source, with Docker Compose or with the Ubuntu installer.
- [Upgrading](UPGRADING.md): what a deployment changes when a release renames a name it depends
  on: the AMQP exchange and queue prefix, the Keycloak realm and client, the issuer, and the
  redeploy scripts' Compose project.
- [OAuth deployment](OAUTH_DEPLOYMENT.md): enforcing OAuth on the systemd install or with Docker
  Compose: what the resource server checks, token revocation, installing, getting a token, a
  hardening checklist and an error decoder.
- [Keycloak in production mode](KEYCLOAK_PRODUCTION.md): the `oauth` compose profile's Keycloak on
  PostgreSQL, which the Ubuntu installer's `--with-oauth` also runs: what the shipped files
  configure, running the realm with compose alone, passwords, backup and restore, upgrading,
  keeping `/admin` off the internet, and onboarding MCP clients.
- [ServiceNow as an OAuth client](SERVICENOW_OAUTH.md): registering a ServiceNow instance against
  the Keycloak realm, verifying the token path, and decoding Keycloak-side failures.

## Secure

For reviewing what the server enforces and what it leaves to the operator.

- [Security policy](../SECURITY.md): supported versions, how to report a vulnerability, what is in
  scope, the operator's responsibilities, known limitations, and the two limits of the shared
  sandbox.
- [Security model](SECURITY_MODEL.md): who can call tools on each transport, how plugin code runs
  and what the permission model and a signature cover, the shared sandbox and the boundary for each
  plugin tier, the per-capability gate, credentials and data at rest, the shipped default logins,
  and the audit trail.
- [Plugin sandboxing](PLUGIN_SANDBOXING.md): per built-in plugin, what Node's permission model can
  and cannot enforce, what the sandbox child is granted, which plugins run in it, and its measured
  cost.
- [Shared sandbox runtime](PLUGIN_SANDBOX_DESIGN.md): the as-built reference for the sandbox child:
  the host-to-child contract, which plugins route, the grant, crash, restart and shutdown, capture
  and replay, and the per-capability gate across the process boundary. Its §9 states what the
  shared tier does not protect.

## Use and extend

For using the plugins and writing new ones. The README's "What's in the box" section lists each
built-in plugin and what it does.

- [Plugin authoring and packaging](PLUGIN_AUTHORING.md): writing a typed plugin: source layout, the
  `createPlugin` entry point, tool input schemas, where the plugin runs and its crash contract,
  packaging and bundle layout, what the installer refuses, signing a bundle, the policy flags that
  matter, and what the manifest `permissions` block means.
- [Signing a plugin](PLUGIN_SIGNING.md): signing a packaged plugin with a key in a cloud key service,
  Vault, OpenBao, an HSM or a protected file, or with a signature made elsewhere: which keys work, the
  settings for each, proving you hold a key, and adding a provider of your own.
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

- [Transport architecture](TRANSPORT_ARCHITECTURE.md): startup and when it fails, how each
  connection gets its own MCP server, the stdio, HTTP and AMQP transports, what an HTTP client can
  rely on and what it does not get, protocol versions, health, and OAuth integration.
- [AMQP transport contract](AMQP_SESSION_MODEL.md): what the AMQP transport promises. Its §6 is
  the ratified extension-transport contract the code is held to, §7 says which test pins each
  clause and which clauses no test reaches, and §8 has the operating notes for running and
  connecting to it.
- [Architecture decision records](adr/README.md): each design decision, its status, and whether it
  is in effect.

## Contribute

For changing the code or the docs.

- [Architecture](ARCHITECTURE.md): a map of the running server and the source tree for a reader new
  to the codebase: the runtime diagram, the transports, the server core, the plugin manager and
  registry, the plugin tiers, the stores under `DATA_DIR`, and what each `src/` directory holds.
- [Contributing](../CONTRIBUTING.md): building and testing, making changes, the merge bar and its
  git hooks, changing a built-in plugin, dependency pins, tests that need a live service, pull
  requests, releasing, writing documentation, and the Developer Certificate of Origin.
- [Changelog](../CHANGELOG.md): what changed in each release.
- [Code of conduct](../CODE_OF_CONDUCT.md): the standards for taking part in the project.
- [Support](../SUPPORT.md): where to ask for help, which versions are supported, and the versioning
  policy.
