# Security Model

This page states what MCP Open Discovery enforces and what it leaves to the deployment: who can
call its tools, where each boundary is, how plugin code runs and what limits it, and how
credentials are kept. It is for operators deciding how to expose a server and which plugins to
install, and for reviewers checking those decisions. [SECURITY.md](../SECURITY.md) holds the
reporting policy, the operator's checklist and the known limitations, and
[PLUGIN_SANDBOXING.md](PLUGIN_SANDBOXING.md) holds the per-plugin sandbox detail and its measured
cost.

## Who can call tools

Two things decide it: which callers a transport accepts, and which **permission level** each of them has.
Every tool needs one of three levels, and a level includes the ones before it.

| Level  | Scope       | What it allows                                                                                                                        |
| ------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| look   | `mcp:read`  | Read what the server has stored and its own status. Prompts and resources need no more                                                |
| use    | `mcp:tools` | Everything that touches the network or another system, or that writes discovery data. A scan is here although it changes nothing      |
| manage | `mcp:admin` | Install, update, remove and switch plugins and capabilities, change signing keys and stored credentials, and wipe or migrate the CMDB |

| Caller                                                          | Level                                                                                                                                           |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP with OAuth on                                              | The highest of the three scopes in the token of **this request**. A refreshed token counts from the next call on, in the same session           |
| HTTP with OAuth off                                             | use, or what `HTTP_UNAUTHENTICATED_LEVEL` says                                                                                                  |
| HTTP with OAuth off, a loopback bind, and a caller on this host | manage, unless `HTTP_UNAUTHENTICATED_LEVEL` is set. A request with a forwarding header came through a proxy, so it is not a caller on this host |
| AMQP                                                            | use, or what `AMQP_MAX_LEVEL` says                                                                                                              |
| stdio                                                           | manage: it is the person who started the server                                                                                                 |

[Permission levels](ENVIRONMENT_VARIABLES.md#permission-levels) defines the settings, `MCP_TOOL_LEVELS=off`
among them, which turns the levels off.

**A refused call is a tool error.** It has `isError: true`, a text that names the missing permission and
who can give it, and `structuredContent` with `code: "insufficient_scope"`, `required_level`,
`required_scope` and `caller_level`. It is not an HTTP `403` with a challenge: a client answers one of
those with a new sign-in, which cannot add a permission that belongs to the account. The plugin audit log
records it as `tool_call_refused`, with who called which tool and what was missing, never the arguments.
`tools/list` shows every tool to everyone.

**An app has the level of the person who signed in to it.** Every app that a person signs in to can do
all that the person can, plugin installs included if the account may manage, and the consent page does not
list `mcp:admin` by name. To give an app less, sign in to it with an account that has less
([Who gets access](KEYCLOAK_PRODUCTION.md#who-gets-access)).

### The level of each tool

The table is in the host, `src/tool-levels/table.ts`. A tool's own annotations describe it to a client and
never decide its level. `host` stands for the two tools the server registers itself.

| Plugin           | Look                                                                                                                                                                        | Use                                                                                                                                                                                                                                                                                                                                    | Manage                                                                                                                                                                                                                                                            |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `credentials`    | `mcp_od_credentials_list`, `mcp_od_credentials_get`                                                                                                                         | none                                                                                                                                                                                                                                                                                                                                   | `mcp_od_credentials_add`, `mcp_od_credentials_update`, `mcp_od_credentials_remove`, `mcp_od_credentials_rotate_key`, `mcp_od_credentials_reveal`                                                                                                                  |
| `marketplace`    | `mcp_od_store_list`, `mcp_od_store_list_policies`, `mcp_od_store_search`, `mcp_od_store_show`, `mcp_od_store_verify`, `mcp_od_store_rescan`, `mcp_od_store_security_report` | none                                                                                                                                                                                                                                                                                                                                   | `mcp_od_store_install`, `mcp_od_store_remove`                                                                                                                                                                                                                     |
| `memory-cmdb`    | `mcp_od_memory_get`, `mcp_od_memory_query`, `mcp_od_memory_stats`                                                                                                           | `mcp_od_memory_set`, `mcp_od_memory_merge`, `mcp_od_memory_save`                                                                                                                                                                                                                                                                       | `mcp_od_memory_clear`, `mcp_od_memory_rotate_key`, `mcp_od_memory_migrate_from_filesystem`                                                                                                                                                                        |
| `net-utils`      | none                                                                                                                                                                        | `mcp_od_net_arp`, `mcp_od_net_ifconfig`, `mcp_od_net_netstat`, `mcp_od_net_nslookup`, `mcp_od_net_ping`, `mcp_od_net_route`, `mcp_od_net_telnet`, `mcp_od_net_wget`, `mcp_od_net_whois`                                                                                                                                                | none                                                                                                                                                                                                                                                              |
| `nmap`           | none                                                                                                                                                                        | `mcp_od_nmap_ping_scan`, `mcp_od_nmap_tcp_connect_scan`, `mcp_od_nmap_tcp_syn_scan`, `mcp_od_nmap_udp_scan`, `mcp_od_nmap_version_scan`                                                                                                                                                                                                | none                                                                                                                                                                                                                                                              |
| `openapi-bridge` | `openapi_bridge_list_specs`, `openapi_bridge_status`                                                                                                                        | none                                                                                                                                                                                                                                                                                                                                   | none                                                                                                                                                                                                                                                              |
| `proxmox`        | none                                                                                                                                                                        | `mcp_od_proxmox_cluster_resources`, `mcp_od_proxmox_get_container_details`, `mcp_od_proxmox_get_metrics`, `mcp_od_proxmox_get_node_details`, `mcp_od_proxmox_get_vm_details`, `mcp_od_proxmox_list_containers`, `mcp_od_proxmox_list_networks`, `mcp_od_proxmox_list_nodes`, `mcp_od_proxmox_list_storage`, `mcp_od_proxmox_list_vms`  | none                                                                                                                                                                                                                                                              |
| `registry-tools` | `mcp_od_registry_list_plugins`, `mcp_od_registry_list_signing_keys`, `mcp_od_registry_audit_log`                                                                            | `mcp_od_registry_list_available`                                                                                                                                                                                                                                                                                                       | `mcp_od_registry_install`, `mcp_od_registry_update`, `mcp_od_registry_activate`, `mcp_od_registry_deactivate`, `mcp_od_registry_enable_capability`, `mcp_od_registry_disable_capability`, `mcp_od_registry_add_signing_key`, `mcp_od_registry_revoke_signing_key` |
| `snmp`           | none                                                                                                                                                                        | `mcp_od_snmp_close_session`, `mcp_od_snmp_create_session`, `mcp_od_snmp_device_inventory`, `mcp_od_snmp_discover`, `mcp_od_snmp_get`, `mcp_od_snmp_get_next`, `mcp_od_snmp_interface_discovery`, `mcp_od_snmp_network_topology`, `mcp_od_snmp_service_discovery`, `mcp_od_snmp_system_health`, `mcp_od_snmp_table`, `mcp_od_snmp_walk` | none                                                                                                                                                                                                                                                              |
| `zabbix`         | none                                                                                                                                                                        | `mcp_od_zabbix_get_alerts`, `mcp_od_zabbix_get_events`, `mcp_od_zabbix_get_inventory`, `mcp_od_zabbix_get_metrics`, `mcp_od_zabbix_get_problems`, `mcp_od_zabbix_get_triggers`, `mcp_od_zabbix_host_discover`                                                                                                                          | none                                                                                                                                                                                                                                                              |
| `host`           | `mcp_od_claims_pending`                                                                                                                                                     | `mcp_od_claims_assert`                                                                                                                                                                                                                                                                                                                 | none                                                                                                                                                                                                                                                              |

- `mcp_od_credentials_get` returns masked values. The secret comes only from `mcp_od_credentials_reveal`,
  which exists with `MCP_CREDS_ALLOW_REVEAL` on. An argument named `reveal` on the first would need manage
  too; it takes none now.
- A tool that `openapi-bridge` makes from an operation in your API description needs use, whatever its HTTP
  method. Leave operations out of the description, or `exclude` them, to keep them from people with use.
- A built-in tool that has no row needs manage, and `testing/test_tool_levels.js` fails for it.

### The tools of an installed plugin

Every tool of a plugin that is not built in needs use. `toolLevels` in its manifest can raise one to manage
([Raising a tool to manage](PLUGIN_AUTHORING.md#raising-a-tool-to-manage)). It cannot lower one: `look` is
ignored and logged. A tool that takes the name of a built-in tool needs at least what the built-in needs,
so an updated copy of a built-in plugin does not open anything.

The field is as well protected as the rest of the manifest. A signature by
[a key the server ships with](#the-keys-the-server-ships-with) covers it. A signature by a key you added
covers `dist.hash` alone, so whoever can alter such a bundle on its way to you can remove the raise, and the
tool then needs use. That plugin's code runs with the server's privileges in either case
([Plugin execution](#plugin-execution-what-the-permission-model-does-and-does-not-do)).

### The HTTP transport

`HTTP_HOST` defaults to `127.0.0.1`, and to `0.0.0.0` in the image (`createAppConfig` in
`src/server.ts`). `docker/compose.yml` sets `0.0.0.0` too and publishes the port on the host's
loopback. `scripts/install_ubuntu.sh` binds loopback, or `0.0.0.0` with `--with-oauth`, unless
`--bind` names another address. OAuth is off unless `OAUTH_ENABLED` turns it on.

With OAuth off, `/mcp` serves anyone who can reach the port, so on a bind wider than
loopback the server refuses to start unless `HTTP_ALLOW_UNAUTHENTICATED` is on
(`src/transports/core/exposure.ts`). What decides is the address the socket bound. Compose sets the
variable, because its published port is on loopback, and the installer writes it for an explicit
`--bind` and for a host that already had an open bind. The image alone does not set it, so
`docker run` without OAuth stops with an error that names it.

With OAuth on, `/mcp` requires a bearer token that carries `mcp:read`
(`startStreamableHttpTransport` in `src/transports/core/streamable-http-transport.ts`), and the token's
scopes decide the level. The token's issuer and audience are checked,
and the server does not start until both are configured or their opt-outs are set. On every bind but
loopback a request that did not arrive over HTTPS is refused before its token is read
(`OAUTH_REQUIRE_HTTPS`).
[What the server is, and what it is not](OAUTH_DEPLOYMENT.md#what-the-server-is-and-what-it-is-not)
lists every check and what turns it on. In the installer's realm MCP clients register themselves, and
a token carries `mcp:read` only when the user or service account behind it holds one of the roles
`mcp-viewer`, `mcp-access` and `mcp-admin`
([Who gets access](KEYCLOAK_PRODUCTION.md#who-gets-access)). Never set
`OAUTH_ALLOW_DEV_TOKENS` on a server anything
else can reach: [HTTP and OAuth](ENVIRONMENT_VARIABLES.md#http-and-oauth) says what it accepts
and defines the other variables.

### Browsers and the loopback address

On a loopback bind the HTTP transport checks the `Host` and `Origin` headers and answers `403` to a
request that names any host other than `localhost`, `127.0.0.1`, `[::1]` or the bind address
(`src/transports/core/http-request-validation.ts`). That stops DNS rebinding, in which a web page
open in a browser on the same host points a hostname it controls at `127.0.0.1` and calls `/mcp`.
`HTTP_ALLOWED_HOSTS` and `HTTP_ALLOWED_ORIGINS` replace those lists, on any bind address
([Host and Origin checks](ENVIRONMENT_VARIABLES.md#host-and-origin-checks)). Loopback means the
address the socket bound, however `HTTP_HOST` spells it.

The default `Origin` check trusts a page from a loopback origin on any port. Any page another local
web server serves, such as a development server, a notebook, or `python -m http.server` over a
downloads folder, can therefore call `/mcp` while OAuth is off. Set `HTTP_ALLOWED_ORIGINS` to the
exact origins your browser clients use, or turn OAuth on, where such pages may be untrusted.

On any other bind, such as `0.0.0.0` in a container, `Host` is not checked unless
`HTTP_ALLOWED_HOSTS` is set, and a request that carries an `Origin` header is refused with `403`,
preflight included, unless `HTTP_ALLOWED_ORIGINS` lists that origin. Browsers send the header on
cross-origin requests and on every `POST`; other MCP clients send none and are served as before. An
allowed origin is echoed in `Access-Control-Allow-Origin`, which is `*` only when
`HTTP_ALLOWED_ORIGINS` is (`setupCors` in `src/transports/core/streamable-http-transport.ts`). With
that value and OAuth off, any web page open in a browser that can reach the port can call tools and
read the results.
[Not provided](TRANSPORT_ARCHITECTURE.md#not-provided) lists what else the transport does not
check.

### Which transports start

With `TRANSPORT_MODE` unset, the server picks its transports from its environment
([Core Runtime](ENVIRONMENT_VARIABLES.md#core-runtime)): `http,amqp` in this project's image, which
sets `DOCKER_CONTAINER`, and `stdio` everywhere else, a toolbox or distrobox included. An MCP client that launches the server over stdio therefore gets its stdio session
and nothing else; the server opens no HTTP port unless `TRANSPORT_MODE` names `http`. Setting
`TRANSPORT_MODE=stdio` in the client's server entry, as [Connecting a client](CLIENTS.md#stdio)
shows, states the same choice explicitly.

### Under Docker Compose

`docker/compose.yml`, `docker/compose.release.yml` and `docker/compose.amqp-smoke.yml` set
`HTTP_HOST: 0.0.0.0` as a literal, with no `${...}` slot, because a published port reaches nothing
else. What limits who can reach the server is the address the port is published on, which is the
host's `127.0.0.1`. That is why all three set `HTTP_ALLOW_UNAUTHENTICATED`.

`MCP_PUBLISH_ADDRESS=0.0.0.0` in the `.env` file beside the compose file publishes the port of the
first two to the network. Set `HTTP_ALLOW_UNAUTHENTICATED=false` with it, and the server then starts only with OAuth on
([Docker Compose](OAUTH_DEPLOYMENT.md#docker-compose)). Other containers on the compose network reach
the server whatever address is published.

### The AMQP transport

OAuth covers the HTTP `/mcp` route only. The AMQP transport (`src/transports/amqp/amqp-transport.ts`)
checks no token, so anyone who can publish to the broker the server consumes from is a caller, with the
level `AMQP_MAX_LEVEL` gives all of them. The broker's accounts and its network reach are the access control, so the server does not start
AMQP on the broker's built-in `guest` login unless `AMQP_ALLOW_GUEST_LOGIN` is on. The `amqp` compose
profile's are under [Shipped default credentials](#shipped-default-credentials), and the Ubuntu
installer's broker, which listens on loopback unless it is told otherwise, is under
[AMQP clients on other machines](INSTALL.md#amqp-clients-on-other-machines).

## Where the boundary is, per plugin tier

Read the "Holding a deployment?" column first: it separates a boundary this repository contains
from one that is holding a running server. [PLUGIN_SANDBOXING.md](PLUGIN_SANDBOXING.md) measures each
built-in plugin against the permission model.

| Tier                             | Plugins                                                        | The enforcement boundary                                                                                                                                                 | Holding a deployment?                                                                                                                                               |
| -------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Installed                        | every plugin installed from a path or URL                      | **None.** The plugin runs in the server process with the server's privileges.                                                                                            | No. No tier exists for it.                                                                                                                                          |
| Shared sandbox                   | `prompts` and `openapi-bridge` by default, `zabbix` on request | One child under `--permission` with a read grant per bundle root. Co-tenants are not isolated from each other.                                                           | **Yes, for each plugin routed into it.** [Which plugins route](PLUGIN_SANDBOX_DESIGN.md#41a-which-plugins-route) gives the posture of each.                         |
| Host, refused by the shared tier | `credentials`, `proxmox`                                       | **None.** The shared tier refuses them, so they run in the server process ([Two limits of the shared sandbox](../SECURITY.md#two-limits-of-the-shared-sandbox)).         | No. Their protection is that they are first-party and reviewable.                                                                                                   |
| Host, by necessity               | `marketplace`, `registry-tools`                                | **None, by design.** They hold the plugin manager and plugin database by reference ([decision A](PLUGIN_SANDBOX_DESIGN.md#7-host-services-stay-in-the-host-decision-a)). | No. Their protection is that they are first-party and reviewable.                                                                                                   |
| Native addon                     | `memory-cmdb`                                                  | Needs `--allow-addons`, and native code is outside the permission model. The process and the OS are the boundary.                                                        | No. Not a sandbox candidate.                                                                                                                                        |
| External binaries                | `net-utils`, `nmap`, `snmp`                                    | **No Node flag.** `--allow-child-process` invalidates the model, so the OS unit the server runs in is the boundary.                                                      | Only inside the compose container or the installer's systemd unit, or an equivalent wrapper of your own. Run any other way, the boundary is the account it runs as. |

On a server that configures nothing, only the plugins in `DEFAULT_ROUTED`
(`src/plugins/plugin-tier.ts`) run behind a boundary Node enforces. Every other built-in and every
installed plugin runs in the server process with advisory checks;
[the plugin reference](reference/PLUGINS.md) lists where each built-in runs.

### The limits on external programs

The three plugins hold every program they run to the same rules. The rules are checks in the plugins'
code, inside the boundary the next section describes.

- **Arguments.** No shell is involved. A host, scan target, interface name or OID is accepted only in
  its own format and is refused otherwise, never rewritten. Where the program supports it, the option
  list is closed with `--` before the first such value.
- **Environment.** A program gets a short list of variables
  ([Built-in plugin settings](ENVIRONMENT_VARIABLES.md#built-in-plugin-settings)), so the server's
  keys and passwords are not in it.
- **Time.** Every program has a deadline, and is ended when the client cancels the call. A Net-SNMP
  command that runs in a container is ended there too.
- **Output.** At most 1 MiB of output is kept, and an nmap or SNMP result is at most
  `MCP_OD_MAX_RESULT_BYTES` long. The result says when it was cut off.
- **Number.** At most 32 programs run at once over the three plugins; further ones wait, up to
  1,024 of them. At most 8 are
  nmap scans, and a ninth is refused.
- **Range.** One nmap call covers at most `MCP_OD_MAX_SCAN_ADDRESSES` addresses, and one SNMP discovery
  at most `MCP_OD_MAX_SNMP_DISCOVERY_ADDRESSES`, a /24 unless the operator raises it.

`mcp_od_net_wget` runs no program. It fetches at most 2 MiB, counted after decompression, within its
`timeout`, and follows at most `max_redirect` redirects. By default it reaches any address the server
can, private ones included, because looking at internal services is its purpose. Set
`MCP_OD_FETCH_PUBLIC_ONLY` where it should not.

SNMP results are read from numeric, quoted output, so text a device returns stays one value. A value
that a device sends without being asked for it is left out, and the result counts those as
`droppedVarbinds`. SNMP sessions, and the community strings and keys in them, are forgotten when the
plugin is deactivated or the server stops.

### The container and the systemd unit

For `net-utils`, `nmap` and `snmp`, and for everything else in the server process, the deployment
wrapper is the outer boundary. `testing/test_exec_boundary_parity.js` pins the capability lists,
`cap_drop`, `read_only` and the unit's address families against the files.

- **The `mcp-server` container (`docker/compose.yml`)** runs as the non-root `mcpuser`, with a
  read-only root filesystem, every capability dropped except `NET_RAW`, `NET_ADMIN` and
  `NET_BIND_SERVICE`, which the file capabilities on `/usr/bin/nmap` name, and the runtime's default
  seccomp profile. Memory and the number of processes are limited, as in every compose service. It is
  the one service without `no-new-privileges`, which turns file capabilities off. Docker grants no ambient capabilities, so the server process holds none of the
  three, and `nmap` gains them through its file capabilities. Inside the boundary are every binary
  in the image (`nmap`, `net-snmp-tools`, `wget`, `curl`, `bash`), the mounted data volume with the
  credential store, and every network the container joins.
- **The published image (`docker/compose.release.yml`)** runs the same way, with every capability
  dropped and `no-new-privileges` on. It has no `nmap`; `docker/compose.nmap.yml` adds it, and gives back
  the three capabilities and the use of file capabilities.
- **The systemd unit (`scripts/install_ubuntu.sh`)** runs the dedicated `mcpod` account under
  `ProtectSystem=strict`, which leaves `DATA_DIR` and the unit's private `/tmp` writable, with
  `CapabilityBoundingSet=CAP_NET_RAW CAP_NET_ADMIN`, `NoNewPrivileges`, limits on memory and
  processes, restricted address families and the further confinement the unit file comments. The host's
  `nmap` has no file capabilities, so no other account gets raw sockets from it. The unit also sets
  **`AmbientCapabilities=CAP_NET_RAW CAP_NET_ADMIN`**. The server process holds both capabilities,
  and every process it starts inherits them, so on a bare-host install every plugin in the server
  process, installed plugins included, can open raw sockets and administer the host's network
  (interfaces, routes and firewall rules), as can any binary a plugin starts. Inside the boundary
  are everything the `mcpod` account can read, every binary it can run, and every network the host
  reaches.

## Plugin execution: what the permission model does and does not do

An installed plugin's `dist/` is `require()`d into the server process, so it has everything that
process has: the data directory with the encrypted credential store and, unless `MCP_CREDS_KEY`
supplies the key, the `mcp_creds_key` file that decrypts it; `MCP_CREDS_KEY` itself when it is set,
because it is in the process environment; the plugin database, trust store included; the network;
and whatever the service account can reach (`mcpod` under the bundled systemd unit, `mcpuser` in
the image). That is why [SECURITY.md](../SECURITY.md#security-model-and-operator-responsibilities)
treats an install as running the plugin's code as the server's user account.

### The `permissions` block is a declaration

The manifest's `permissions` block (`network`, `fsRead`, `exec`) is the author's statement of what
the plugin intends to do. It is useful for review, and no security boundary enforces it.

- **`fsRead` admits the whole `fs` module**, which carries `writeFileSync`, `appendFileSync`,
  `mkdirSync` and `rmSync`. A plugin that declares it can write, into the data directory holding the
  credential store included. There is no write permission to declare: the manifest schema refuses
  `fsWrite`, and no runtime code reads it (`testing/test_plugin_fs_permission_semantics.js`).
- **`network` gates imports, not egress.** It admits the network core modules while the plugin
  registers ([the modules each field admits](PLUGIN_AUTHORING.md#what-the-manifest-permissions-block-means)).
  Global `fetch` is not a module and works with `network` unset; the shipped `zabbix` plugin
  declares `network`, imports none of those modules, and reaches its API through `fetch`.
- **No field admits `dgram`.** It is on `RESTRICTED_MODULES` in `src/plugins/plugin-loader.ts`, and
  with every field set a plugin that requires it while registering is refused.

Two checks read the block: the static scan and the load-time module guard.
[The Load-Time Module Guard Does Not Run In A Routed Tier](PLUGIN_AUTHORING.md#the-load-time-module-guard-does-not-run-in-a-routed-tier)
says where each one runs. **Both are advisory author-time lint, not security controls.** Against an
in-process plugin, escape fixtures succeed
([the measurements](PLUGIN_SANDBOXING.md#the-measurements-this-page-rests-on)) through these gaps:

- The load guard is active only while the plugin registers. A tool handler runs after it is
  removed.
- Dynamic `import()` of a built-in module does not go through the guard.
- `worker_threads` is not on the restricted list, and a worker runs in an isolate the guard does
  not exist in.
- The static scan matches quoted specifiers in ordinary source. Comments, string concatenation,
  escapes and some minified output are not matched.
- Only files ending in `.js`, `.cjs` or `.mjs` are scanned, while `require()` executes a file with
  any extension.

### What a signature covers

A signature by a key an operator added is over the exact UTF-8 bytes of the manifest's `dist.hash`
string and nothing else (`verifySignature` in `src/plugins/integrity/signature-verifier.ts`). A
signature by [a key the server ships with](#the-keys-the-server-ships-with) covers the whole manifest
as well. The rest of this section is about the first kind. The `dist.hash` string is an
`mcpod-dist-v2` value: the SHA-256 of a canonical list of every regular file under the bundle's
`dist/`, each with its own SHA-256, its size and its path, one line per file in byte order of path
([How `dist.hash` is computed](PLUGIN_AUTHORING.md#how-disthash-is-computed)). The list cannot be
read two ways, so two different `dist/` trees never share a value unless SHA-256 collides. The
retired `sha256:` format is refused before any key is consulted, so no signature made over one
verifies anything.

`dist.hash` covers the `dist/` tree only. Nothing else may sit beside it: an archive, a directory
install and an installed root may hold `mcp-plugin.json` and `dist/` and nothing more, and a name
under `dist/` that the hash could not cover faithfully (outside a small ASCII set, starting with a
dot, differing from another only in case) refuses the whole bundle. So the signed bytes are all the
code an installed plugin carries. `mcp-plugin.json` is the one file outside the hash, so
`permissions`, `entry`, `capabilities`, `name` and `version` can all be rewritten on a signed bundle
without invalidating its signature; only `entry` is checked against the signed tree, because it
must name a file in it. `testing/test_signature_covers_dist_hash_only.js` flips every permission
boolean on every gated run and asserts that the signature still verifies. A signature says who
vouched for the code under `dist/`. It says nothing about what the manifest beside it claims the
code may do.

### When an install needs a signature

`performInstall` in `src/plugins/plugin-manager.ts` requires a signature that verifies against
[the trust store](#the-trust-store-is-a-boundary) for every install except two:

- **Built-in plugins**, which the boot sequence installs from this repository's own source
  (`src/plugins/plugin-registry.ts`). They install unsigned the first time the boot sequence finds
  them, and activate unsigned on every boot. The exemption follows the directory: `install()`
  refuses an install marked built-in unless its source is `<app>/plugins/src/<name>` and the
  manifest there is named `<name>`.
- **A URL install on a deployment that set `PLUGIN_ALLOW_UNSIGNED_NETWORK`** and set neither
  `REQUIRE_SIGNATURES` nor `PLUGIN_REQUIRE_SIGNED`. Such an install needs no signature at all.

The same rule holds when a plugin activates, at boot too: one that was installed unsigned and is not a
built-in runs only while the server would allow that install. The signature of a signed plugin is not
checked again, unless `PLUGIN_REVERIFY_AT_ACTIVATION` is on. Its files are: activation hashes `dist/`
every time.

A local directory or `.zip` is verified whatever the environment says
(`testing/test_local_install_requires_signature.js`).
[Plugin Policy And Packaging](ENVIRONMENT_VARIABLES.md#plugin-policy-and-packaging) defines
`REQUIRE_SIGNATURES` and the opt-outs it interacts with.

`mcp_od_registry_install` and `mcp_od_store_install` are ordinary tools, and their `source` is any
bundle path this process can read, or any `https` URL on the public internet. An operator can narrow
the first and widen the second
([Where an install may read from](ENVIRONMENT_VARIABLES.md#where-an-install-may-read-from)). A caller that can reach either gets code execution
in the server process:

- with a URL, on a deployment that turned `PLUGIN_ALLOW_UNSIGNED_NETWORK` on. The install is left
  inactive for review unless `PLUGIN_ALLOW_NETWORK_AUTOACTIVATE` is on, and the same caller can
  call `mcp_od_registry_activate`;
- with any bundle signed by a key active in the trust store;
- on a deployment that set `MCP_ALLOW_RUNTIME_TRUST_ANCHOR`, by adding its own key with
  `mcp_od_registry_add_signing_key` and installing a bundle it signed.

Every installed bundle runs in the server process, whichever way it arrived
([the tiers](#where-the-boundary-is-per-plugin-tier)). A deployment that runs only the built-in
plugins is not affected; their source is in this repository.

### The trust store is a boundary

The trust store is the table of trusted signing keys in the plugin database
(`getTrustedSigningKey` in `src/plugins/db/plugin-db.ts`). `verifySignatures` accepts a signature only
under a key that is present and active there or is
[shipped with the server](#the-keys-the-server-ships-with). With neither, every install that needs a
signature is refused, and whoever can add a key decides what installs.

- `mcp_od_registry_add_signing_key` and `mcp_od_registry_revoke_signing_key` are always listed and
  refuse to act unless `MCP_ALLOW_RUNTIME_TRUST_ANCHOR` is on. Leave it off and provision keys out
  of band, as [Installing A Plugin](PLUGIN_OPERATIONS.md#installing-a-plugin) describes.
- A key that was revoked is not accepted again under another id.
- `scripts/revoke-signing-key.js` withdraws a key on the host without it, and the read-only
  `mcp_od_registry_list_signing_keys` shows every key the store holds, revoked ones included.
- Write access to the plugin database file is the same power as adding a key, and every plugin in
  the server process has it.

### The keys the server ships with

A new server can install VibeForge's own plugins without being told whose key to trust, because their
public key is part of the server (`src/plugins/integrity/shipped-signing-keys.ts`). That key signs
those plugins and nothing else. It is not the key the marketplace signs every approved release with,
which vouches for other authors' work and stays the operator's decision.

- **It covers the whole manifest.** The signed value is `mcpod-manifest-v1:` and the SHA-256 of the
  manifest without its `signatures`, written as canonical JSON (RFC 8785;
  `src/plugins/integrity/manifest-hash.ts`). `dist.hash` is a field of the manifest, so the code is
  covered too. Changing the name, the version, the entry, a permission or a byte under `dist/` breaks
  the signature. A signature by this key over the `dist.hash` string alone is refused.
- **The rule goes with the key, not with the bundle.** A bundle cannot ask for the weaker check, and
  adding the same key by hand under another id does not change what it has to sign.
- **`PLUGIN_TRUST_SHIPPED_KEYS=false` turns it off.** The server then trusts only the keys its operator
  added.
- **Revoking it lasts.** It is revoked like any other key
  ([Withdrawing Trust In A Key](PLUGIN_OPERATIONS.md#withdrawing-trust-in-a-key)), and neither a
  restart nor an upgrade that still ships it brings it back.
- **It is not stored.** The database holds a shipped key only once it is revoked, so a key that a later
  release drops is no longer trusted there.

A bundle needs one valid signature. On a server that also trusts a key covering the code alone, a
plugin signed by both is accepted on either signature, so for that plugin the second key still vouches
only for the code.

### Before the signature is checked

An archive install classifies every entry, reads the manifest the classifier located, validates
the plugin's name and version, checks that `dist.hash` is an `mcpod-dist-v2` value and that every
other field has its type and size, and then
extracts and hashes `dist/` in one pass, all before it verifies the signature
(`importPluginFromBuffer` in `src/plugins/marketplace/local-import.ts`). An archive that breaks a
layout rule is therefore refused for that before its `dist.hash` is read. A directory install of a
plugin that is not a built-in checks the root layout first, then reads the manifest, validates the
name, the version, `dist.hash` and the other fields the same way, and then walks `dist/`. It does this
once on the operator's directory and again on a private copy, which is what is installed. Those steps run on
bytes nobody has vouched for yet, chosen by whoever can reach an install tool, so each one is
bounded: on both paths the manifest is read under `PLUGIN_MAX_MANIFEST_BYTES`, and a directory's
manifest is read without following a symlink. A retired or malformed `dist.hash` is refused before
anything is staged. The archive
and manifest checks are listed under
[What The Installer Refuses](PLUGIN_AUTHORING.md#what-the-installer-refuses), and the
decompression bounds under
[Plugin archive expansion limits](ENVIRONMENT_VARIABLES.md#plugin-archive-expansion-limits). The
suites that pin them are in `testing/suites/integrity.txt`, which the merge bar runs.

## The shared sandbox

The built-in plugins `MCPOD_SANDBOX_TIER` names, `prompts` and `openapi-bridge` by default
(`DEFAULT_ROUTED` in `src/plugins/plugin-tier.ts`), run in one child process under Node's
`--permission` model. The child holds read grants and no write, child-process or worker grant
([What the child is granted](PLUGIN_SANDBOXING.md#what-the-child-is-granted)). Node refuses, in that
child, each escape fixture that succeeds in the server process, and a routed handler is refused a
file the host can read
([the measurements](PLUGIN_SANDBOXING.md#the-measurements-this-page-rests-on)).

Every other plugin runs in the server process, every installed plugin included
([the tiers](#where-the-boundary-is-per-plugin-tier)); a per-plugin process for installed plugins
is proposed in [the installed-plugin containment ADR](adr/ADR-installed-plugin-containment.md) and
not built. `credentials` and `proxmox` cannot be routed, for the reasons in
[Two limits of the shared sandbox](../SECURITY.md#two-limits-of-the-shared-sandbox).
`MCPOD_SANDBOX_TIER=off` runs every plugin in the server process.

The child's environment is an allowlist that leaves out the credential master key and
`NODE_OPTIONS` ([The child's environment](PLUGIN_SANDBOXING.md#the-childs-environment-is-an-allowlist-not-the-hosts)).

The server takes nothing the child sends on trust: a routed plugin can register only what its manifest
declares or, for `openapi-bridge`, what the operator's configuration can generate
([Which capabilities it may register](PLUGIN_SANDBOXING.md#which-capabilities-it-may-register)), and
the size, number and wording of what it sends are bounded
([Limits on what the child sends](PLUGIN_SANDBOXING.md#limits-on-what-the-child-sends)).

### What stays open inside the sandbox

- **Co-tenants are not isolated from each other**
  ([Two limits of the shared sandbox](../SECURITY.md#two-limits-of-the-shared-sandbox)).
- **`--allow-child-process` invalidates the model**, so `net-utils`, `nmap` and `snmp`, which run
  external binaries, cannot be in this tier
  ([`--allow-child-process`](PLUGIN_SANDBOXING.md#--allow-child-process-invalidates-the-rest-of-the-model)).
- **A symlink inside a granted directory reads through to its target**, and the permission model
  never sees the link. No installed tree is granted, and the installer refuses a symbolic link in a
  bundle it copies
  ([A symlink inside a granted directory](PLUGIN_SANDBOXING.md#a-symlink-inside-a-granted-directory-reads-through-it)).
- **Signals are not constrained.** The child runs as the server's account, so code in it can stop or
  suspend the server. It cannot open the server's debugger that way
  ([Signals](PLUGIN_SANDBOXING.md#signals)).
- **Network is not enforced**, as the next section states. The server refuses the child on its own `/mcp`,
  which works on Linux and not through a proxy
  ([There is no network permission](PLUGIN_SANDBOXING.md#there-is-no-network-permission)).

## Network is not enforced

`permissions.network` is enforced by nothing, for any plugin, in any tier. On Node.js 22 and 24, the
lines this repository targets, the permission model has no network permission:
[the flag table](PLUGIN_SANDBOXING.md#what-nodes-permission-model-can-constrain) lists none, and on
the two versions it was read from a process under `--permission` with a single read grant still
opens a listening socket and connects to it. A sandboxed plugin's filesystem is contained and its
network is not. `package.json` `engines` also admits Node.js lines after 24, which this repository
has not measured. Egress is bounded by the container's networks or the host's network position, and
by nothing else.

## The per-capability gate

`mcp_od_registry_disable_capability` stops serving one named tool, prompt or fixed-URI resource
while the rest of its plugin keeps running. The capability leaves the lists, calls to it are
rejected on connected sessions and on later ones, and the decision persists across restarts, for
built-in plugins too, and also while the plugin does not register that capability. `mcp_od_registry_enable_capability` reverses it, and
`mcp_od_registry_deactivate` stops a whole plugin. For `net-utils`, `nmap` and `snmp`, which run
external binaries, it is the one control the server itself offers over whether a tool can run
([why](PLUGIN_SANDBOXING.md#the-plugins-that-run-external-binaries-the-container--or-the-systemd-unit--is-the-boundary)).

- **A disabled resource template stays listed, and on an in-process plugin it stays readable**,
  because the SDK's own gate does not cover templates. For a routed plugin the sandbox supervisor's
  gate refuses the read ([How the gate is wired](PLUGIN_SANDBOX_DESIGN.md#61-how-the-gate-is-wired)).
  Every installed plugin is in-process, and no built-in plugin registers a template.
- **It is not an access control.** Every caller with the manage level can serve again what an operator
  disabled. The gate decides what is served, not who may change that. The audit log records each change under the caller's actor
  ([the audit trail](#the-audit-trail)).
- **It covers registry-tools' own tools too.** With `mcp_od_registry_enable_capability` disabled, no
  caller can serve a disabled capability again over MCP, across restarts as well. The decision is
  stored in the plugin database, so undoing it means changing that database with the server
  stopped.
- **It is not a sandbox.** It does not constrain plugin code that is already loaded, and does
  nothing about a plugin acting on its own initiative.

## Credentials and data at rest

- **The credential store** is `mcp_creds_store.json` in `DATA_DIR`, with each secret encrypted with
  AES-256-GCM. The secrets are the `password`, `apiKey`, `sshKey`, `oauthToken` and `certificate`
  fields (`SECRET_FIELDS` in `plugins/src/credentials/src/store.ts`); a credential's id, type,
  `username`, `url`, `notes`, `realm` and `verify_ssl` are stored in plaintext beside them. The
  key is `MCP_CREDS_KEY` when it is set, and otherwise `mcp_creds_key` in the same
  directory, generated on first use; the key file and the store are written with mode `0600`
  (`getCredsKey` in `plugins/src/credentials/src/creds-crypto.ts` for the key file,
  `saveCredsStore` in `plugins/src/credentials/src/store.ts` for the store). The encryption
  protects a copy of the store that leaves without its key. It does not protect the store from
  anything that can read the data directory while the key file is there, or from code in the
  server process, which holds the key.
- **No tool returns a secret unless the operator allows it.** `mcp_od_credentials_get` masks every
  secret. `mcp_od_credentials_reveal` returns them, to any caller with the manage level, and is
  registered only with `MCP_CREDS_ALLOW_REVEAL` on.
- **A secret stays with the destination it was stored for.** Changing the scheme, host or port a
  credential is sent to, or turning `verify_ssl` off, needs every secret the record holds in the same
  call. That includes notes that add the word `proxmox` where the `url` names no port, because a
  Proxmox credential then uses port 8006. The Proxmox tools send a secret only to the host and port in the record, follow no redirect,
  and do not choose between several Proxmox credentials. The rule covers what the tools do. A
  change to a record's `url` made in the file itself is noticed only once the store is
  [migrated](OPERATIONS.md#protecting-the-credential-store-against-changes-on-disk): a record that does
  not verify is then not used. This holds against someone who can write the file and does not have the
  key, so not while the key file is in the same directory.
- **Every use is audited first.** A reveal is written to `mcp_creds_audit.log` as `get-reveal`, and
  each Proxmox call as `use` with its destination, both with the caller's actor
  ([the audit trail](#the-audit-trail)). One whose line cannot be written is refused.
- **A Proxmox answer is redacted.** The password or token, the login ticket and their common
  encodings are removed from errors and data (`plugins/src/proxmox/src/redact.ts`). This covers a
  server or proxy that repeats a request. A server that sets out to disguise a secret it was sent can
  still do so.
- **The sandbox child never receives the key**; see
  [Two limits of the shared sandbox](../SECURITY.md#two-limits-of-the-shared-sandbox).
- **memory-cmdb stores its data as plaintext** in a SQLite database, in `DATA_DIR` by default, and
  `mcp_od_memory_rotate_key` refuses rather than claim a rotation. The database is created with mode
  `0600`, and one that other accounts could open is closed to them when memory-cmdb opens it. Its
  group keeps read access and loses write access. [Three variables](ENVIRONMENT_VARIABLES.md#credential--persistence-paths)
  limit how much a caller can store.
  [ADR-memory-cmdb-encryption.md](adr/ADR-memory-cmdb-encryption.md) weighs encrypting it.
- **The plugin database** (`src/plugins/db/plugin-db.ts`), which holds the install records and the
  trust store, is an unencrypted SQLite file in `DATA_DIR` unless `PLUGIN_DB_PATH` moves it.

Confidentiality of `DATA_DIR` at rest is therefore a property of the deployment: its filesystem
permissions, volume or disk encryption, and backups.

## Shipped default credentials

The files this repository ships set working logins, not placeholders.
[Profiles](INSTALL.md#profiles) lists each one and where to set it. One is reachable from the network as
shipped:

- **The `snmp` profile's agents** answer the read-only community `public`, and `snmp-agent-3` also
  `testcommunity`, on UDP `1161`, `2161` and `3161` on every host interface.

The other logins listen on loopback or on no published port, so the host itself and every container on
the compose network can use them. The `amqp` profile's broker accepts `mcp` / `discovery`
(`RABBITMQ_DEFAULT_USER` and `RABBITMQ_DEFAULT_PASS`), and once the server runs its AMQP transport
against it, whoever logs in can scan with it and use the stored credentials. Replace that login before the first start, and always
before setting `AMQP_PUBLISH_ADDRESS`. The rest are Keycloak's bootstrap admin `admin` / `admin`, the
Zabbix frontend's `Admin` / `zabbix`, the RabbitMQ management UI's `mcp` / `discovery`, and the
database passwords `change_me_dev_only`. Replace each before a profile holds anything you care
about.

## The audit trail

Tool calls refused for the caller's level, plugin installs, refused ones included, activations, deactivations, updates, capability gates and
uninstalls, and every change to the trust store, are recorded under the caller's actor. The plugin audit
log keeps the newest 10,000 entries and a count of the older ones.
[Who an entry names](PLUGIN_OPERATIONS.md#auditing-installed-plugins) defines the actors. An actor
is only as specific as the transport's identity: over stdio, over AMQP, and over HTTP with OAuth
off, every caller is `unauthenticated`, so the record says what happened and not who did it. The
credential store's own log uses the same actors, and a failure's `reason` carries the underlying
error message ([Known limitations](../SECURITY.md#known-limitations)).
