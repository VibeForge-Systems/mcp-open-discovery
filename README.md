# MCP Open Discovery

**Infrastructure discovery for AI agents: one MCP server with built-in discovery plugins, extended by signed plugins it verifies before it loads them.**

[![License: MPL 2.0](https://img.shields.io/badge/License-MPL_2.0-brightgreen.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%5E22.15%20%7C%7C%20%3E%3D24-339933.svg)](package.json)
[![Version](https://img.shields.io/badge/version-1.0.0--beta.1-blue.svg)](CHANGELOG.md)

Point an MCP client at it and ask what is on the network. It scans, resolves names, walks SNMP trees,
queries Proxmox and Zabbix, and gives the agent a CMDB-shaped memory that survives restarts — as
ordinary MCP tools, over HTTP, stdio or AMQP.

When the built-ins are not enough, install more plugins from an archive, a URL or a marketplace the
server is connected to. The server checks each plugin's signature against its own trust store before
it runs anything.

> **MCP Open Discovery is in beta.** Interfaces can still change before 1.0.0, and every change is
> recorded in the [CHANGELOG](CHANGELOG.md). Read [How plugin code runs](#how-plugin-code-runs)
> before you install anything you did not write.

---

## Why one host

- **One connection.** Your MCP client connects to Open Discovery (OD) once, over HTTP, stdio or AMQP, and every
  plugin's tools arrive on that connection. You do not need one server entry per capability in every
  client you use.
- **Signed before it runs.** By default, OD refuses a third-party package whose `dist/` signature
  does not verify against a key in its own trust store. A new server trusts one kind of key only, the
  one that signs VibeForge's own plugins, so nothing by anyone else loads until you decide whose key
  to trust.
- **One memory.** What an agent records with the `memory-cmdb` tools goes into a CMDB-shaped store that
  survives restarts, and every client of the same server reads it
  ([Where server state lives](docs/CLIENTS.md#where-server-state-lives)). The probe tools store
  nothing there themselves: the agent records what it wants kept.
- **One credential store.** Secrets saved with the `credentials` tools are encrypted at rest
  (AES-256-GCM) in one store, not scattered across a dozen servers' environments. The key that seals
  them is never logged and never handed to a sandboxed child. Unless `MCP_CREDS_KEY` is set, it is a
  file beside the store, so protect the data directory and its backups
  ([Credentials and data at rest](docs/SECURITY_MODEL.md#credentials-and-data-at-rest)).

---

## Quick start

You need Node.js `^22.15.0 || >=24`. [Requirements](docs/INSTALL.md#requirements) lists the rest.

```bash
git clone https://github.com/VibeForge-Systems/mcp-open-discovery
cd mcp-open-discovery
npm ci
npm run build
npm run start:http
```

Check that it is up. A running server answers with `"status":"healthy"`:

```bash
curl -s http://127.0.0.1:6270/health
```

- **`npm run build` compiles the runtime and the built-in plugins.**
  [From source](docs/INSTALL.md#from-source) says when to run it again.
- **The server listens on loopback.** Outside the image `HTTP_HOST` defaults to `127.0.0.1`, and
  the server refuses a request whose `Host` or `Origin` names another host. OAuth is off by
  default, and with it off the server does not start on a wider `HTTP_HOST` unless you say so; see
  [Deploying it](#deploying-it) first.
- **Port 6270 has to be free.** When another process holds it, `npm run start:http` logs that it is
  listening and then returns to the prompt; [From source](docs/INSTALL.md#from-source) says how to
  check the port and pick another.
- **On Windows**, a command these pages write as `VAR=value npm run …` is POSIX shell syntax;
  [Windows](docs/INSTALL.md#windows) gives the forms other shells take.

[From source](docs/INSTALL.md#from-source) has the full procedure, and
[Troubleshooting](docs/TROUBLESHOOTING.md) covers a server that does not start.

### Connect a client

**Over HTTP**, point the client at `http://127.0.0.1:6270/mcp`.

**Over stdio**, have the client launch the built server directly. It works from any working directory:

```json
{
  "mcpServers": {
    "open-discovery": {
      "command": "node",
      "args": ["--disable-sigusr1", "/path/to/mcp-open-discovery/dist-ts/src/main.js"],
      "env": { "TRANSPORT_MODE": "stdio" }
    }
  }
}
```

Outside a container, a server launched without `TRANSPORT_MODE` serves stdio only, so the `env` line
states the default; [stdio](docs/CLIENTS.md#stdio) says why it is worth keeping.
[Connecting a client](docs/CLIENTS.md) covers stdio, HTTP and AMQP clients and how to check the
connection.

### Pick a transport

The server speaks MCP over stdio, over HTTP (Streamable HTTP, plus stateless JSON-RPC POSTs) and over
AMQP. The [quick reference](docs/QUICK_REFERENCE.md#start-modes) lists the start command for each,
and [`TRANSPORT_MODE`](docs/ENVIRONMENT_VARIABLES.md#core-runtime) what `npm start` picks when the
variable is unset.

---

## What's in the box

Every capability is an MCP tool or prompt. A client lists them, calls them, and gets structured
results back. There is no separate API to learn.

| Plugin           | What it does                                                                                                                                              |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `net-utils`      | ping, wget, nslookup, netstat, telnet, route, ifconfig, arp, whois                                                                                        |
| `nmap`           | ping sweep, TCP SYN and connect scans, UDP scan, service-version detection                                                                                |
| `snmp`           | v1/v2c/v3 sessions, GET, GETNEXT, WALK and TABLE, agent discovery, device inventory, interface and service discovery, topology mapping, system health     |
| `proxmox`        | nodes, VMs, containers, storage, networks, metrics and cluster resources                                                                                  |
| `zabbix`         | host discovery, metrics, alerts, problems, events, triggers and inventory, from Zabbix 6.0 to 8.0                                                         |
| `memory-cmdb`    | CMDB-shaped memory keyed `ci:type:identifier`, persisted in SQLite. **Not encrypted at rest:** keep secrets out of it                                     |
| `credentials`    | an encrypted credential store with key rotation; the `proxmox` tools take their credentials from it                                                       |
| `openapi-bridge` | turns an OpenAPI 3.x spec into MCP tools, one per operation, with per-spec upstream auth                                                                  |
| `prompts`        | MCP prompts for CMDB classification, topology analysis, security assessment, capacity planning, incident response, Proxmox cluster validation             |
| `registry-tools` | plugin lifecycle: list, install, activate, deactivate and update plugins, turn single capabilities off and on, the audit log, the signing-key trust store |
| `marketplace`    | the local plugin store: list, search and inspect installed plugins, install and remove them, verify their files and signatures, a security report         |

Ask an agent to sweep `192.0.2.0/24`, and it comes back with hosts, ports and services rather than a
wall of stdout.

The `nmap`, `snmp` and `net-utils` tools run system binaries (`nmap`, Net-SNMP, `whois`, `ping`,
`net-tools` and `ip`). [Requirements](docs/INSTALL.md#requirements) says which install paths provide them.

[The tool reference](docs/reference/TOOLS.md) lists every tool with its description and input
schema, and [the plugin reference](docs/reference/PLUGINS.md) says where each plugin runs, which
programs it runs and which environment variables it reads. Both are generated.

### Findings as OpenTelemetry events

A probe tool can extract what it found as _discovery claims_ and return a preview alongside its
result. A claim is a provisional, timestamped assertion about an entity, keyed by registry-named
alias keys. One tool does this: `mcp_od_zabbix_host_discover`.

The server registers two tools of its own for claims, `mcp_od_claims_pending` and
`mcp_od_claims_assert`. `mcp_od_claims_assert` exports a staged batch to any OTLP collector. A host
that Zabbix reports therefore arrives carrying the same alias keys any other source uses for it.

The claims layer deliberately does three things less than you might expect:

- **It never resolves identity.** Claims about what is probably one host stay separate claims, each
  with its own asserter and confidence. A downstream reconciler decides whether they are the same
  thing.
- **It never claims what it did not observe.** An unknown availability produces no claim.
- **It sends nothing until `CLAIMS_ENABLED` is set.** Extraction and the preview are always local.
  [Discovery claim export](docs/ENVIRONMENT_VARIABLES.md#discovery-claim-export) has the settings.

---

## Adding plugins

A plugin is a package for an OD server. None is a standalone MCP server, and an MCP client cannot
load one by itself. Whatever the source, the server installs a plugin only when its signature
verifies against a key in the server's trust store, with the one opt-out
[How plugin code runs](#how-plugin-code-runs) describes.

### From an archive or a URL

From any MCP client connected to the server, `mcp_od_registry_install` installs a plugin from an
archive or a directory on the server's host, or from a URL, once the publisher's signing key is
trusted. [Installing A Plugin](docs/PLUGIN_OPERATIONS.md#installing-a-plugin) has the steps, and
the rest of [Plugin operations](docs/PLUGIN_OPERATIONS.md) covers updating, rolling back, stopping,
removing and auditing installed plugins, and withdrawing trust in a key.

### Connect a server

A server connected to a marketplace lists its catalogue and installs from it. The project's hosted
marketplace is at [www.mcp-open-discovery.com](https://www.mcp-open-discovery.com). To connect a server
to it, or to another marketplace:

1. **Point the server at it.** Set `MARKETPLACE_URL`, which is `https://www.mcp-open-discovery.com` for
   the hosted marketplace, and `MARKETPLACE_TOKEN` if the marketplace asks for one
   ([Plugin Database And Marketplace](docs/ENVIRONMENT_VARIABLES.md#plugin-database-and-marketplace)
   gives the exact shape).
2. **Trust its signing key.** VibeForge's own plugins need no step here
   ([The keys the server ships with](docs/SECURITY_MODEL.md#the-keys-the-server-ships-with)). For
   everything else, get the marketplace's signing key, and the key id its signatures name,
   from the marketplace's operator. Trust that key under exactly that id, as
   [Installing A Plugin](docs/PLUGIN_OPERATIONS.md#installing-a-plugin) describes.
3. **Install.** `mcp_od_registry_list_available` lists the catalogue as your server sees it, and
   `mcp_od_registry_install` takes a release's download URL as its `source`.

### Publish your own

Write a typed plugin with [docs/PLUGIN_AUTHORING.md](docs/PLUGIN_AUTHORING.md). A server installs it
only under a signature from a key in that server's trust store.

Bundles carry no compiled code. A plugin that needs a native addon declares it in
`hostDependencies` and binds to the server's own copy. An installed plugin may do that only on a
server that set `PLUGIN_ALLOW_NATIVE`.

The manifest schema is in this repository at
[`docs/mcp-od-marketplace/specs/schemas/mcp-plugin.schema.v2.json`](docs/mcp-od-marketplace/specs/schemas/mcp-plugin.schema.v2.json).
It is open, under the same MPL-2.0 license as the server.

---

## Security

### How plugin code runs

Read this section before installing a plugin from anywhere. It is the one thing on this page you
cannot safely skim.

> **Installing a plugin is equivalent to running its code as the server's user account.**
>
> — [SECURITY.md](SECURITY.md), "Security Model and Operator Responsibilities"

**A plugin you install runs in the host process, with no isolation boundary between it and the
server.**

- `src/plugins/plugin-tier.ts` has exactly two tiers: `PluginTierName` is
  `'host' | 'shared-sandbox'`.
- The tier decision demotes every non-builtin bundle to `host` outright. No per-install option
  changes that.
- An installed bundle is `require()`d into the same process as the credential store, the plugin
  database and every transport.

By default, the sandbox that does exist carries **only the built-in plugins that
`src/plugins/plugin-tier.ts` `DEFAULT_ROUTED` names**: `prompts` and `openapi-bridge`. The "Runs in"
column of [the plugin reference](docs/reference/PLUGINS.md) is generated from the tier lists.

- `zabbix` can be routed in with `MCPOD_SANDBOX_TIER`.
- `credentials` and `proxmox` are refused by the same file with a `SandboxTierUnsupportedError`. That
  tier is one process with no co-tenant isolation, and the credential master key is withheld from
  it.

**What does protect you is the signature.** Installing a bundle requires a signature from a key in
the server's own trust store.

- **Local path.** No environment variable re-opens that requirement.
- **Marketplace URL.** The one exception is an operator who sets `PLUGIN_ALLOW_UNSIGNED_NETWORK=true`
  without `REQUIRE_SIGNATURES` or its alias `PLUGIN_REQUIRE_SIGNED`
  ([Plugin policy and packaging](docs/ENVIRONMENT_VARIABLES.md#plugin-policy-and-packaging)). Such an
  install is left inactive for review, unless `PLUGIN_ALLOW_NETWORK_AUTOACTIVATE` is also set.
- **No key added, and no opt-out set.** The server installs VibeForge's own plugins and refuses every
  other one outright. `PLUGIN_TRUST_SHIPPED_KEYS=false` makes it refuse those too.
- **Built-in plugins.** They are exempt, because they are compiled from source in this repository.
- **The install tools.** Anyone who can call `mcp_od_registry_install` or `mcp_od_store_install` can
  install any bundle a trusted key signed
  ([When an install needs a signature](docs/SECURITY_MODEL.md#when-an-install-needs-a-signature)).

The `permissions` block in a plugin's `mcp-plugin.json` is a **declaration by its author**, useful
for review.

- It is not a boundary.
- A signature does not attest it. The signature covers the `dist/` hash and nothing else.
- Nothing bounds a plugin's network access, in any tier
  ([Network is not enforced](docs/SECURITY_MODEL.md#network-is-not-enforced)).

Review a package's declared permissions as its author's claim, apart from its signature. Do not
infer the rest from this page:

- [docs/SECURITY_MODEL.md](docs/SECURITY_MODEL.md) — the threat model, the permission model's real
  reach, and what an operator takes on by installing third-party code.
- [docs/PLUGIN_SANDBOXING.md](docs/PLUGIN_SANDBOXING.md) — the tier model, what is routed, what the
  child process is and is not denied, and how to configure it.

---

## Deploying it

- **From source**, as in the [Quick start](#quick-start).
  [From source](docs/INSTALL.md#from-source) has the full procedure.
- **The published image.** Each release has one on GitHub's container registry, signed, for 64-bit Intel
  and Arm. `docker/compose.release.yml` runs it without a checkout. It leaves Nmap out, and adding it takes
  one more file. See [The published image](docs/INSTALL.md#the-published-image).
- **Docker Compose.** `docker/compose.yml` builds the image locally. `npm run docker:up` starts the `mcp-server` container alone, and `npm run docker:up:lab`
  adds the AMQP, OAuth, SNMP and Zabbix lab profiles. See
  [Docker Compose](docs/INSTALL.md#docker-compose).
- **Ubuntu 26.04 LTS with systemd.** `sudo ./scripts/install_ubuntu.sh` sets up a dedicated
  unprivileged user, a systemd service and a local RabbitMQ broker. `--with-oauth` adds a local
  Keycloak and enforces OAuth on `/mcp`. See [Ubuntu with systemd](docs/INSTALL.md#ubuntu-with-systemd).
- **Windows.** `npm run deploy:ps` rebuilds and redeploys the compose stack from PowerShell. See
  [Windows](docs/INSTALL.md#windows).

Once it runs, [Operations](docs/OPERATIONS.md) covers health checks, the log, stopping, backing up
and upgrading.

**Before it leaves your desk:**

- **Exposure.** Compose publishes port `6270` on loopback, the installer binds loopback without
  `--with-oauth`, and so does `npm run start:http`. A bare `npm start` or stdio launch opens no HTTP
  port. With OAuth off, the server refuses to start on a wider bind until
  `HTTP_ALLOW_UNAUTHENTICATED` is set.
- **Who can reach it.** With OAuth off, anyone who reaches `/mcp` can scan and use your stored credentials,
  and a program on the server's own host can also install any plugin your trust store accepts.
- **Who may do what.** Every tool needs one of three permission levels: look, use or manage. With OAuth on,
  each account has its own. [Who can call tools](docs/SECURITY_MODEL.md#who-can-call-tools) lists the level
  of every tool.
- **Turn OAuth on.** Use [docs/OAUTH_DEPLOYMENT.md](docs/OAUTH_DEPLOYMENT.md), with
  [docs/KEYCLOAK_PRODUCTION.md](docs/KEYCLOAK_PRODUCTION.md) for the identity provider.
- **Otherwise, stay on loopback**, and read
  [Browsers and the loopback address](docs/SECURITY_MODEL.md#browsers-and-the-loopback-address) and
  [Under Docker Compose](docs/SECURITY_MODEL.md#under-docker-compose).

[Security Model and Operator Responsibilities](SECURITY.md#security-model-and-operator-responsibilities)
lists the rest of what an operator takes on.

---

## Support

**Community.** Report bugs and request features through
[GitHub issues](https://github.com/VibeForge-Systems/mcp-open-discovery/issues/new/choose). Use the
bug-report or feature-request template: blank issues are turned off.

**Commercial.** [VibeForge Systems](https://vibeforgesystems.com/) offers commercial support and
onboarding for MCP Open Discovery deployments. Get in touch through
[vibeforgesystems.com](https://vibeforgesystems.com/).

**Security.** Report vulnerabilities privately, through a
[GitHub security advisory](https://github.com/VibeForge-Systems/mcp-open-discovery/security/advisories/new),
never a public issue. [SECURITY.md](SECURITY.md) describes the process and the supported versions.

[SUPPORT.md](SUPPORT.md) gathers these channels with the support window and the versioning policy.

---

## Built to be checked

The merge bar runs on your machine: `.vibeforge/gate.sh` runs the checks that `.vibeforge/gates.yaml`
declares, from git hooks that `npm run hooks:install` arms. [The merge bar](CONTRIBUTING.md#the-merge-bar)
in CONTRIBUTING.md says what each stage runs and how to run it yourself.

---

## Documentation

The [documentation index](docs/README.md) lists every page, grouped by reader. The ones most readers
need first:

- [Installing MCP Open Discovery](docs/INSTALL.md): from source, Docker Compose, Ubuntu with systemd,
  and Windows.
- [Connecting a client](docs/CLIENTS.md): stdio, HTTP and AMQP client configuration.
- [Quick reference](docs/QUICK_REFERENCE.md): start commands, ports, endpoints and fast checks.
- [Environment variables](docs/ENVIRONMENT_VARIABLES.md): every variable the server reads.
- [Troubleshooting](docs/TROUBLESHOOTING.md): symptoms and their fixes.

### Repo layout

```text
.github/            issue and PR templates, and a CI workflow that invokes the gate;
                    whether it runs is a repository setting (NOT COVERED in .vibeforge/gates.yaml)
.vibeforge/         the repo-owned merge bar: gates.yaml, gate.sh, git hooks
docker/             compose stack, Dockerfile, and lab profile assets
docs/               repo-local documentation, the generated reference in docs/reference/, and the
                    vendored plugin manifest schema
plugins/            builtin/ bundles, each pinned by a dist hash in its manifest; scripts/
                    packaging; src/ typed plugin sources
scripts/            build, install, deploy, key-revocation and measurement scripts
src/                the typed server runtime, compiled to dist-ts/
testing/            the suites; the policy groups are listed in testing/suites/*.txt
tools/              plugins/allowlist-deps.json — the global dependency allowlist the plugin
                    loader reads when loading a plugin
```

---

## Versioning

MCP Open Discovery follows [Semantic Versioning](https://semver.org/). The current version is the
`version` field of `package.json`, which the Version badge above shows.
[Supported Versions](SECURITY.md#supported-versions) says which versions receive security fixes, and
[Releasing](CONTRIBUTING.md#releasing) how a release is cut.

Some names are part of the wire and configuration contract, because OAuth clients and AMQP bindings
are registered against them:

- the Keycloak realm and client `mcp-open-discovery`;
- the AMQP exchange `mcp-open-discovery.notifications` and queue prefix
  `mcp-open-discovery.discovery`;
- the package name `@vibeforge-systems/mcp-open-discovery`;
- the locally built image `vibeforgesystems/mcp-open-discovery`, tagged with the product version,
  such as `1.0.0-beta.1`.

Pre-release builds used older names with the suffix `-3`. [Upgrading](docs/UPGRADING.md) lists what
a deployment of one changes.

---

## Contributing and license

- Start with [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- Sign off every commit under the Developer Certificate of Origin (`git commit -s`), as
  [CONTRIBUTING.md](CONTRIBUTING.md#developer-certificate-of-origin) describes.
- Release history is in [CHANGELOG.md](CHANGELOG.md).

**What is open.** MCP Open Discovery is licensed under [MPL-2.0](LICENSE): the server, the built-in
plugins and the plugin manifest schema. [REUSE.toml](REUSE.toml) records the third-party licenses of
the dependencies that the built-in bundles vendor.

**What is not.** The project's hosted marketplace, `www.mcp-open-discovery.com`, is a separate
service operated by VibeForge Systems. It is not part of this repository or its license.

Built by [VibeForge Systems](https://vibeforgesystems.com/).
