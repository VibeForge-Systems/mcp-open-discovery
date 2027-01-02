# Architecture

MCP Open Discovery is an MCP server that serves network and infrastructure discovery tools from
plugins. This page maps the running server and the source tree for a reader new to the codebase: the
parts that run, what each one does, and where it lives in `src/`. The tools and plugins themselves
are in the generated [tool reference](reference/TOOLS.md) and [plugin reference](reference/PLUGINS.md).

## Runtime diagram

```mermaid
flowchart TB
    Main["src/main.ts<br/>createAppConfig, runServerAsMain"]

    subgraph ServerTs["src/server.ts"]
        direction TB
        Start["startServer"]
        Template["template McpServer<br/>createMcpServer: plugins load once,<br/>never connected to a transport"]
        Factory["server factory<br/>createSessionServer, releaseSessionServer:<br/>one McpServer per connection"]
    end

    subgraph TransportsDir["src/transports/"]
        direction TB
        Manager["core/transport-manager.ts<br/>startConfiguredTransports"]
        Stdio["stdio<br/>SDK StdioServerTransport"]
        Http["streamable HTTP on Express<br/>core/streamable-http-transport.ts<br/>GET /, GET /health, /mcp, OAuth metadata"]
        OAuth["OAuth middleware on /mcp<br/>src/runtime/oauth.ts<br/>mounted only when OAuth is enabled"]
        Amqp["AMQP<br/>amqp/amqp-transport.ts, an adapter<br/>to @vibeforge-systems/amqp-mcp-transport"]
    end

    AuthServer(["authorization server"])
    Broker(["AMQP broker"])

    subgraph ClaimsDir["src/discovery-claims/"]
        Claims["discovery-claim tools and sink,<br/>registered by the host on each session server"]
    end

    Collector(["OTLP collector"])

    subgraph PluginsDir["src/plugins/"]
        direction TB
        Registry["plugin-registry.ts<br/>initialize, bootstrapBuiltinPlugins"]
        PM["plugin-manager.ts<br/>install, activate, captures each plugin's<br/>registrations once, replays them per connection"]
        Tier{"plugin-tier.ts<br/>resolvePluginTier"}
        Loader["host tier<br/>plugin-loader.ts loads the plugin<br/>into the server process"]
        Routed["shared-sandbox tier<br/>plugin-tier-runtime.ts"]
        Market["marketplace/<br/>catalogue client, local import, staging"]
        Verify["integrity/signature-verifier.ts<br/>verifySignatures"]
    end

    Catalogue(["marketplace service"])

    subgraph HostProcess["plugins in the server process"]
        direction TB
        Installed["every installed plugin"]
        StoreTools["marketplace, registry-tools<br/>through host services"]
        Memory["memory-cmdb"]
        Credentials["credentials"]
        OtherBuiltins["every other built-in<br/>that is not routed"]
    end

    subgraph SandboxDir["src/sandbox/"]
        direction TB
        Supervisor["supervisor.ts<br/>SandboxSupervisor"]
        Child["one shared child process<br/>node --permission, child-host.ts,<br/>grant set from grants.ts"]
        RoutedBuiltins["the built-ins this deployment routes<br/>DEFAULT_ROUTED, or MCPOD_SANDBOX_TIER"]
    end

    subgraph DataDir["DATA_DIR"]
        direction TB
        PluginDb[("plugin_store.db<br/>plugins, capability gates,<br/>trusted signing keys, audit log")]
        MemoryDb[("mcp_memory.db")]
        CredStore[("mcp_creds_store.json")]
    end

    Main --> Start
    Start --> Template
    Start -->|"hands the factory to"| Manager
    Manager --> Stdio
    Manager --> Http
    Manager --> Amqp
    Http --> OAuth
    OAuth -->|"token introspection"| AuthServer
    Amqp --> Broker
    Stdio -->|"create()"| Factory
    Http -->|"create() per session<br/>and per one-shot request"| Factory
    Amqp -->|"create() per transport attach"| Factory
    Factory -->|"attachSessionServer"| PM
    PM -->|"on each session server"| Claims
    Claims -->|"OTLP over HTTP,<br/>only when CLAIMS_ENABLED is on"| Collector
    Template -->|"initialize"| Registry
    Registry --> PM
    PM --> PluginDb
    PM --> Tier
    Tier -->|"installed plugins and<br/>built-ins not routed"| Loader
    Tier -->|"routed built-ins only"| Routed
    Loader --> HostProcess
    Routed --> Supervisor
    Supervisor -->|"MCP over stdio"| Child
    Child --> RoutedBuiltins
    PM -->|"install"| Market
    Market --> Catalogue
    PM -->|"install"| Verify
    Verify -->|"trusted keys"| PluginDb
    StoreTools -->|"host services"| PM
    Memory --> MemoryDb
    Credentials --> CredStore

    classDef core fill:#0f766e,stroke:#115e59,stroke-width:2px,color:#ffffff
    classDef transport fill:#0ea5e9,stroke:#0369a1,stroke-width:2px,color:#ffffff
    classDef plugins fill:#7c3aed,stroke:#5b21b6,stroke-width:2px,color:#ffffff
    classDef sandbox fill:#ca8a04,stroke:#a16207,stroke-width:2px,color:#111827
    classDef external fill:#475569,stroke:#334155,stroke-width:2px,color:#ffffff

    class Main,Start,Template,Factory,Claims core
    class Manager,Stdio,Http,OAuth,Amqp transport
    class Registry,PM,Tier,Loader,Routed,Market,Verify,Installed,StoreTools,Memory,Credentials,OtherBuiltins plugins
    class Supervisor,Child,RoutedBuiltins sandbox
    class AuthServer,Broker,Collector,Catalogue,PluginDb,MemoryDb,CredStore external
```

Read it from the top. `src/main.ts` builds the configuration and starts the server, which loads
every plugin once onto a template server and hands the transports a factory instead of a server.
Each connection gets its own server from that factory, and the plugin manager replays every plugin's
captured registrations onto it.

## Transports

`src/transports/` starts the transports `TRANSPORT_MODE` selects: stdio, streamable HTTP and AMQP
([Core Runtime](ENVIRONMENT_VARIABLES.md#core-runtime)). `startConfiguredTransports()` in
`src/transports/core/transport-manager.ts` gives each one the server factory, and each asks it for
an `McpServer` per connection: one for stdio, one per HTTP session and per one-shot request, and one
per AMQP transport attach. HTTP runs on Express
(`src/transports/core/streamable-http-transport.ts`), with the OAuth middleware from
`src/runtime/oauth.ts` on `/mcp` when OAuth is on. AMQP is the `@vibeforge-systems/amqp-mcp-transport` package behind
the adapter in `src/transports/amqp/amqp-transport.ts`.
[Transport architecture](TRANSPORT_ARCHITECTURE.md) covers each transport, what an HTTP client can
rely on, and when startup fails.

## The MCP server core

`src/server.ts` holds the lifecycle. `createAppConfig()` reads the environment into one config
object, after the boot gate in `src/runtime/boolean-env.ts` has checked every boolean variable.
`createMcpServer()` builds the template `McpServer` once: plugins load onto it, and it is never
connected to a transport. `createSessionServer()` builds a server for one connection and has the
plugin manager replay onto it, and `releaseSessionServer()` lets it go when the connection closes.
`installProcessHandlers()` and `stopServer()` stop the server in a fixed order
([Shutting down](OPERATIONS.md#shutting-down)). The services the core and the transports share,
such as logging, notifications and OAuth, are in `src/runtime/` ([Source layout](#source-layout)).

## The plugin manager and registry

`src/plugins/plugin-registry.ts` runs at boot: `initialize()` activates each plugin the plugin
database records as active, and `bootstrapBuiltinPlugins()` installs each built-in plugin under
`plugins/src/` that the database does not hold yet and activates any that is not active.
`src/plugins/plugin-manager.ts` owns each plugin's lifecycle (`install`, `activate`, `deactivate`,
`update`, `uninstall`) and the per-capability gate (`setCapabilityEnabled`). It keeps what each
plugin registered: `createPlugin(server)` runs once, against a capture proxy (`createCaptureProxy()`
in `src/plugins/plugin-loader.ts`), and the captured set is replayed onto every session server
(`attachSessionServer()`) and pushed onto the live ones when a plugin activates later
(`fanOutCaptured()`). An install from a path or a URL goes through `src/plugins/marketplace/` and
the checks in `src/plugins/integrity/`, among them signature verification against the trusted keys
in the plugin database (`verifySignatures()` in `src/plugins/integrity/signature-verifier.ts`) and
the archive expansion limits (`src/plugins/integrity/archive-limits.ts`). The `marketplace` and
`registry-tools` built-ins are the MCP face of this module: they reach the plugin manager through
host services (`hostServicesFor()` in `src/plugins/plugin-loader.ts`).
[Plugin operations](PLUGIN_OPERATIONS.md) covers running it, and
[Plugin authoring](PLUGIN_AUTHORING.md) writing a plugin for it.

## Plugin tiers

At each activation, `resolvePluginTier()` in `src/plugins/plugin-tier.ts` decides whether a plugin
runs in the host or in the shared sandbox, and the plugin manager logs the answer and its reason on
a `Plugin tier resolved` line. A host-tier plugin is loaded into the server process by
`src/plugins/plugin-loader.ts` and runs with the server's privileges. A shared-tier plugin runs in
one child process under Node's permission model: `src/plugins/plugin-tier-runtime.ts` hands it to
`SandboxSupervisor` (`src/sandbox/supervisor.ts`), which spawns `src/sandbox/child-host.ts` with the
grant set that `src/sandbox/grants.ts` computes and talks MCP to it over stdio. The host replays
what the child advertises like any other plugin's registrations, and forwards each call to the
child. Only built-ins are routed: those in `src/plugins/plugin-tier.ts` `DEFAULT_ROUTED`, unless
`MCPOD_SANDBOX_TIER` ([Sandbox tier](ENVIRONMENT_VARIABLES.md#sandbox-tier)) sets the list another
way. Every installed plugin runs in the host.
[Where the boundary is, per plugin tier](SECURITY_MODEL.md#where-the-boundary-is-per-plugin-tier)
says what each tier protects, [Shared sandbox runtime](PLUGIN_SANDBOX_DESIGN.md) how the child
works, and [the plugin reference](reference/PLUGINS.md) where each built-in runs.

## Stores under DATA_DIR

`DATA_DIR`
([Paths and the working directory](ENVIRONMENT_VARIABLES.md#paths-and-the-working-directory))
holds the server's state. Each store, and the module that owns it:

- `plugin_store.db`, the plugin database (`src/plugins/db/plugin-db.ts`, with its schema in
  `src/plugins/db/schema.sql`).
- `mcp_memory.db`, the `memory-cmdb` plugin's SQLite store (`MemoryDB` in
  `plugins/src/memory-cmdb/src/store.ts`).
- `mcp_creds_store.json`, with its key file `mcp_creds_key` and its audit log
  `mcp_creds_audit.log`: the encrypted credential store, written by the `credentials` plugin and
  used by each plugin the plugin reference marks _Credential store: used_.
- `plugin-staging/`, where an install unpacks before it is copied into place
  (`src/plugins/marketplace/staging.ts`).

Installed plugins live under `PLUGINS_ROOT`, not `DATA_DIR`
([Where An Installed Plugin Lives](PLUGIN_OPERATIONS.md#where-an-installed-plugin-lives)).
[Credential & persistence paths](ENVIRONMENT_VARIABLES.md#credential--persistence-paths) gives the
variable that moves each store, [Backup and restore](OPERATIONS.md#backup-and-restore) what to copy,
and
[Credentials and data at rest](SECURITY_MODEL.md#credentials-and-data-at-rest) what protects each
store.

## Source layout

- `src/main.ts`: the process entry point.
- `src/server.ts` and `src/config.ts`: the server core, and the types of the config object it
  builds.
- `src/index.ts`: what the package exports.
- `src/transports/`: the transport manager and the HTTP transport (`core/`), and the AMQP adapter
  (`amqp/`).
- `src/runtime/`: process-wide services. `app-root.ts` finds the app root and the data and plugin
  roots, `env-flag.ts` and `boolean-env.ts` hold the boolean rule and the boot gate, `logging.ts`
  the MCP log notifications and `logging/setLevel`, `notifications.ts` and `transport-state.ts`
  notification delivery to every running transport, `oauth.ts` the OAuth middleware and metadata,
  and `metadata.ts` the product name and version.
- `src/plugins/`: the registry, manager, loader, tier decision and tier runtime. `db/` is the plugin
  database, `integrity/` the integrity checks, and `marketplace/` the catalogue client, local import
  and staging. Beside them are the manifest name and version rules (`manifest-identity.ts`),
  host-provided dependencies (`host-dependencies.ts`), capability priming for new session servers
  (`capability-priming.ts`), and directory claims for the boot sweeps (`directory-claims.ts`).
- `src/sandbox/`: the host side of the shared sandbox (`supervisor.ts`), the child
  (`child-host.ts`), the grant set and the child's environment (`grants.ts`), the host-to-child
  messages (`protocol.ts`), and the JSON Schema to zod bridge for the tools the child serves
  (`schema-bridge.ts`).
- `src/discovery-claims/`: the discovery-claim tools the host registers on each session server, the
  staging sink, claim validation, and the OTLP export that `CLAIMS_ENABLED` turns on.
- `src/types/`: shared TypeScript types.
- `src/utils/`: the logger, which writes to stderr, a size-limited reader for HTTP answers, and pagination
  and response-format helpers.
- `src/validate-typed-plugin-manager.ts`: the script behind the `validate:typed-plugin-*` npm
  scripts. It installs a built-in plugin's bundle, signed with a throwaway key, into a throwaway
  database, and checks that what the plugin registers matches its manifest.

The README's [Repo layout](../README.md#repo-layout) covers the directories outside `src/`, and
[Source Layout](PLUGIN_AUTHORING.md#source-layout) in the authoring guide covers a plugin's own.
[Contributing](../CONTRIBUTING.md) covers building and testing.
