# Installing MCP Open Discovery

This page takes MCP Open Discovery from a clone to a running server and confirms that it is up.
There are three ways to run it, and a section on Windows:

| Route                                       | Suits                                                                 | Transports        |
| ------------------------------------------- | --------------------------------------------------------------------- | ----------------- |
| [From source](#from-source)                 | a workstation, or an agent client that launches the server over stdio | stdio, HTTP, AMQP |
| [Docker Compose](#docker-compose)           | one container, with optional lab services to discover against         | HTTP, AMQP        |
| [Ubuntu with systemd](#ubuntu-with-systemd) | a dedicated host, with a local RabbitMQ and optionally Keycloak       | HTTP, AMQP        |

With the shipped defaults the HTTP port is open to anyone who can reach it, and OAuth is off. Each
route below says how to keep the port on the machine it runs on, and
[SECURITY.md](../SECURITY.md#security-model-and-operator-responsibilities) lists what else an
operator takes on. Once the server runs, [Connecting a client](CLIENTS.md) is the next step.

## Requirements

### Node.js

- Node.js `^22.15.0 || >=24`, the `engines.node` range in `package.json`. Node 23 is outside it.
  The image in `docker/Dockerfile` and the CI workflow in `.github/workflows/ci.yml` use Node 24.
  The systemd unit and the image start Node with `--use-system-ca`, which the 22.x line has from
  22.15.0, and with `--disable-sigusr1` ([Signals](PLUGIN_SANDBOXING.md#signals)).
- A build with full ICU, as the official Node.js builds are. This prints `enero` when the full
  locale data is present:

  ```bash
  node -p "new Intl.DateTimeFormat('es', { month: 'long' }).format(new Date(9e8))"
  ```

### A native addon

`npm ci` installs `better-sqlite3`, the SQLite binding behind the plugin database and the
memory-cmdb store. Its install script (`prebuild-install || node-gyp rebuild --release`) downloads a
prebuilt binary for the platform and Node.js version from the better-sqlite3 GitHub releases, and
compiles one with `node-gyp` when none is available. Compiling needs Python 3, `make` and a C/C++
toolchain: `build-essential` and `python3` on Ubuntu.

The better-sqlite3 release publishes no checksum for the prebuilt binary, so the Ubuntu installer,
`od-deploy`, the Docker image and CI set `npm_config_build_from_source=true` and compile the addon.
To do the same from source:

```bash
npm_config_build_from_source=true npm ci
```

### System tools

Three built-in plugins run system binaries. The server starts without them, and a tool whose binary
is missing fails when it is called.

| Plugin      | Runs                                                               | Ubuntu packages                                  |
| ----------- | ------------------------------------------------------------------ | ------------------------------------------------ |
| `nmap`      | `nmap`                                                             | `nmap`                                           |
| `snmp`      | `snmpget`, `snmpgetnext`, `snmpwalk`, `snmptable`, `snmptranslate` | `snmp`                                           |
| `net-utils` | `ping`, `whois`, `arp`, `ifconfig`, `netstat`, `route`, `ip`       | `iputils-ping`, `whois`, `net-tools`, `iproute2` |

The Ubuntu installer installs these packages. The Docker image adds `net-snmp-tools` to its Alpine
base, which already provides the `net-utils` binaries. The one `docker/compose.yml` builds also has
`nmap`, and [the published image](#the-published-image) does not.

- **Net-SNMP through a container.** Outside a container, the `snmp` tools look for a running compose
  `mcp-server` container in the Compose project that `COMPOSE_PROJECT_NAME` names, or the server's
  working directory when that is unset. When they find one, they run each Net-SNMP command in it
  with `docker exec`, even on a host that has the binaries. A tool fails only when neither that
  container nor the binaries are found
  ([Troubleshooting](TROUBLESHOOTING.md#an-snmp-tool-fails-with-unable-to-execute-command)).

- **Raw sockets for nmap.** `mcp_od_nmap_tcp_syn_scan` and `mcp_od_nmap_udp_scan` run nmap with
  `--privileged`, which needs raw-socket capabilities; they are the only nmap tools that pass it. The
  image grants them to its `nmap` binary, and the systemd unit to the server, which passes them on to
  what it starts. On a from-source install, do without those two scans, or start the server under a
  unit with `AmbientCapabilities=CAP_NET_RAW CAP_NET_ADMIN`. Granting them to the binary with `setcap`
  works too, and lets every local user who can run that nmap send raw packets.
  [The plugins that run external binaries](PLUGIN_SANDBOXING.md#the-plugins-that-run-external-binaries-the-container--or-the-systemd-unit--is-the-boundary)
  describes the boundary each deployment draws around these plugins.

- **MIB files.** The image and the installer download five MIBs (`SNMPv2-MIB`, `IF-MIB`, `IP-MIB`,
  `HOST-RESOURCES-MIB` and `SNMP-FRAMEWORK-MIB`) and the five modules those import, the files
  `scripts/lib/pins.env` lists. The image has them in `/usr/share/snmp/mibs` and loads them with
  `mibs +ALL` in its `/etc/snmp/snmp.conf`. The installer puts them in
  `/usr/local/share/mcp-open-discovery/mibs`, and the unit names that directory in `MIBDIRS` and
  sets `MIBS=+ALL`, so the service alone reads them and the host's own Net-SNMP configuration stays
  as it is. The `snmp` tools use them to read a name such as `SNMPv2-MIB::sysName.0`
  in a request, and to find the columns of `mcp_od_snmp_table`. A from-source install uses the host's
  Net-SNMP configuration as it stands. Where a MIB is missing, its names are refused, and
  numeric OIDs still work in every tool but `mcp_od_snmp_table`, which cannot do without the MIB. The
  other tools return numeric OIDs either way.

### Network access

Each step downloads from the hosts listed for it.

- **`git clone`**: `github.com`.
- **`npm ci`**:
  - the npm registry, `registry.npmjs.org`;
  - one GitHub release download, which `github.com` redirects to
    `release-assets.githubusercontent.com`: the better-sqlite3 prebuilt binary;
  - when better-sqlite3 is compiled instead ([A native addon](#a-native-addon)), the Node.js headers,
    which `node-gyp` downloads unless it has them cached, from the URL that
    `node -p process.release.headersUrl` prints: `nodejs.org` for the official Node.js builds.
- **The image build** (`docker/Dockerfile`):
  - the `node:24-alpine` base image from Docker Hub, by digest;
  - the Alpine packages, from `cdn.alpinelinux.org`, the mirror the base image names;
  - the npm registry. The build always compiles better-sqlite3, with the Node.js headers the base
    image carries;
  - the MIB files from the LibreNMS repository, on `raw.githubusercontent.com`, at one commit. A
    file that cannot be downloaded is left out and the build still succeeds, so an image built
    offline accepts fewer SNMP names. A file with other content than the pinned one fails the build.
- **The compose profiles**: their images from Docker Hub, and Keycloak's from `quay.io`, all by digest. Each `snmp`
  agent container installs Net-SNMP from the Alpine mirror every time it starts.
- **The Ubuntu installer**:
  - the Ubuntu archive and the npm registry;
  - the Node.js headers, from `nodejs.org`, only when the installed Node.js package has none in
    `/usr/include/node`;
  - the MIB files from `raw.githubusercontent.com`, as for the image;
  - `github.com` when it clones;
  - for `--with-oauth`, Docker from the Ubuntu archive when it is missing, and the Keycloak and
    PostgreSQL images from `quay.io` and Docker Hub;
  - for `--with-tunnel`, the `cloudflared` package from its GitHub release downloads, at one version.

### What is pinned

What an install or a build downloads is pinned to its content, so a tag or a branch that moves
upstream does not change it, and a download that does not match is not used:

| Download                                          | Pinned by                                                                                                                        |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| npm packages                                      | the hash of each in `package-lock.json`, which `npm ci` checks                                                                   |
| container images, in `docker/`                    | digest                                                                                                                           |
| `cloudflared`                                     | version and SHA-256, in `scripts/lib/pins.env`; the values are the ones its release notes list                                   |
| MIB files                                         | commit and SHA-256, in `scripts/lib/pins.env`. LibreNMS publishes no checksums; the values are those of the files at that commit |
| the merge bar's gitleaks, and the actions CI uses | SHA-256 in `.vibeforge/gates.yaml`, and commit                                                                                   |
| what builds and scans the published image         | digest, in `.github/workflows/release-image.yml`                                                                                 |

These are not:

- **Ubuntu and Alpine packages**, Node.js, RabbitMQ and Docker on an installer host among them. They
  are whatever version the distribution offers that day, and `apt` and `apk` check the
  distribution's signature. A pinned version would stop installing once the archive drops it, and
  would hold back security updates.
- **The better-sqlite3 prebuilt binary**, which publishes no checksum. A plain `npm ci` from source
  downloads it; [A native addon](#a-native-addon) compiles it instead.
- **The Node.js headers** that `node-gyp` downloads when none are installed. It compares them with
  the checksum file on the same server, which is no pin.
- **The Node.js that CI runs**, which `actions/setup-node` picks as the newest 24 release.

## From source

1. Clone the repository and enter it.

   ```bash
   git clone https://github.com/VibeForge-Systems/mcp-open-discovery
   cd mcp-open-discovery
   ```

2. Install the dependencies the lockfile pins.

   ```bash
   npm ci
   ```

   To contribute, arm the merge bar's git hooks as well, with `npm run hooks:install`
   ([Installing the hooks](../CONTRIBUTING.md#installing-the-hooks)).

   npm can end by reporting advisories and suggesting `npm audit fix`. Do not run it: it rewrites
   `package-lock.json`, the file `npm ci` installs exactly.
   [Dependencies and pins](../CONTRIBUTING.md#dependencies-and-pins) gives the advisory policy.

3. Build the runtime and the built-in plugins.

   ```bash
   npm run build
   ```

   `build:ts` compiles `src/` into `dist-ts/`, and `build:plugins` compiles each plugin under
   `plugins/src/` into its own `dist/`. The `start*` scripts run only `build:ts`, and the server
   loads each built-in plugin from its `dist/` at boot, so run `npm run build` once after cloning
   and again after any change under `plugins/src/`. A server started without the plugin build logs
   `dist directory missing for plugin <name>` for each plugin and exits with
   `Error: No plugin is active`.

4. Start the server over HTTP, bound to loopback.

   ```bash
   npm run start:http
   ```

   `start:http` sets `TRANSPORT_MODE=http` and, unless it is already set, `HTTP_PORT=6270`. Outside
   the image `HTTP_HOST` defaults to `127.0.0.1`. `HTTP_HOST=0.0.0.0` binds every interface instead,
   which needs OAuth or `HTTP_ALLOW_UNAUTHENTICATED=true`
   (see [Core Runtime](ENVIRONMENT_VARIABLES.md#core-runtime)). [Windows](#windows) gives
   the forms other shells take. The server runs in the foreground until Ctrl-C stops it.

   Port 6270 has to be free. When another process holds it, the server logs
   `HTTP transport listening` and returns to the prompt, and the check below reaches that other
   process.
   [Troubleshooting](TROUBLESHOOTING.md#the-log-says-http-transport-listening-but-another-process-answers-on-the-port)
   shows how to find it. To use another port, prefix `HTTP_PORT=<port>` and use that port in the
   checks.

5. From another terminal, check it.

   ```bash
   curl -s http://127.0.0.1:6270/health
   ```

   A running server answers with `"status":"healthy"`;
   [Checking the connection](CLIENTS.md#checking-the-connection) says what the rest of the answer
   means. The server logs to standard error, and its first line,
   `Starting typed MCP Open Discovery runtime`, names the data and plugin directories it uses
   ([Reading the server log](TROUBLESHOOTING.md#reading-the-server-log)).

[Start Modes](QUICK_REFERENCE.md#start-modes) lists the other start scripts. A client that launches
the server over stdio runs `node` on `dist-ts/src/main.js` itself ([stdio](CLIENTS.md#stdio)). The
AMQP transport, which `npm run start:amqp` adds, needs a RabbitMQ broker at `AMQP_URL`
([AMQP](CLIENTS.md#amqp)).

### Where state goes

A server keeps its state under `DATA_DIR` and `PLUGINS_ROOT`, which default to directories inside the
clone, whatever the working directory.
[Paths and the working directory](ENVIRONMENT_VARIABLES.md#paths-and-the-working-directory) and
[Credential & Persistence Paths](ENVIRONMENT_VARIABLES.md#credential--persistence-paths) give the
defaults and what each directory holds.

To keep state elsewhere, for example when the client runs as a user who cannot write to the clone,
set both before starting. The server creates the directories if they do not exist.

```bash
export DATA_DIR="$HOME/.local/share/mcp-open-discovery/data"
export PLUGINS_ROOT="$HOME/.local/share/mcp-open-discovery/plugins"
```

Back up `DATA_DIR` as a whole: it holds the credential store and, while `MCP_CREDS_KEY` is unset,
the key file it cannot be decrypted without.
[Backup and restore](OPERATIONS.md#backup-and-restore) says what to copy and how.

The server reads no `.env` file. Set variables in the shell that starts it, or in the `env` block of
the client that launches it.

## The published image

Each release publishes the server as a container image for `linux/amd64` and `linux/arm64`:
`ghcr.io/vibeforge-systems/mcp-open-discovery:<version>`. The
[releases](https://github.com/VibeForge-Systems/mcp-open-discovery/releases) are the versions it
exists for. There is no `latest` tag, so name one. For any other commit, and for the services to try the
server against, build the image as under [Docker Compose](#docker-compose).

`docker/compose.release.yml` runs it, and needs Docker Engine with Compose 2.24 or later, but no
checkout:

1. Download the file of that release into a directory of its own.

   ```bash
   version=<version>
   mkdir mcp-open-discovery && cd mcp-open-discovery
   curl -fsSLO "https://raw.githubusercontent.com/VibeForge-Systems/mcp-open-discovery/v${version}/docker/compose.release.yml"
   ```

2. Check who built the image, with the [GitHub CLI](https://cli.github.com/). The release workflow
   signs each image as it publishes it, and this fails for one that anything else built.

   ```bash
   gh attestation verify "oci://ghcr.io/vibeforge-systems/mcp-open-discovery:${version}" \
     --repo VibeForge-Systems/mcp-open-discovery \
     --signer-workflow VibeForge-Systems/mcp-open-discovery/.github/workflows/release-image.yml
   ```

   It prints the image's digest. To run that image and no other, whatever the tag names later, put
   both in a `.env` file beside the compose file: `MCP_IMAGE_TAG=<version>@sha256:<digest>`.

3. Put the server's own settings in the same `.env` file
   ([Environment variables](ENVIRONMENT_VARIABLES.md)). Without any, the server runs with OAuth off and
   is published on the host's loopback, as under [What the container runs](#what-the-container-runs).

4. Start it, and check it.

   ```bash
   docker compose -f compose.release.yml up -d --wait
   curl -s http://127.0.0.1:6270/health
   ```

The container is confined as the built one is, and further: it has no capability at all, and
`no-new-privileges` is on.

### Nmap in the published image

It has none, so the `nmap` tools are listed and fail when they are called. The
[Nmap licence](https://nmap.org/npsl/) sets terms for distributing Nmap together with software that is
made to run it and read its output, which the `nmap` plugin is. Installing Nmap yourself is another
matter, and `docker/compose.nmap.yml` does that: it builds an image on your machine from the published
one, with Nmap and the three capabilities its raw scans need. Download it as in step 1, and name both
files in every command:

```bash
docker compose -f compose.release.yml -f compose.nmap.yml up -d --build --wait
```

The image `docker/compose.yml` builds has Nmap from the start. Keep both to machines of your own.

### What is in it

Each image carries a list of every package in it, with versions and licences, in SPDX format. The
signature covers the list:

```bash
docker buildx imagetools inspect "ghcr.io/vibeforge-systems/mcp-open-discovery:${version}" \
  --format '{{json (index .SBOM "linux/amd64").SPDX}}'
```

The Alpine Linux packages among them have licences of their own, the GPL for some. Alpine publishes
the source of each: the recipe in [aports](https://gitlab.alpinelinux.org/alpine/aports), which names
the upstream release and holds the patches.

## Docker Compose

`docker/compose.yml` builds the image locally from this repository, and does not ask a registry for it
(`pull_policy: never`). Do not start the stack with `--pull always`, which overrides that. It needs
Docker Engine with the Compose v2 plugin
(`docker compose`). The `npm run docker:*` scripts wrap `docker compose -f docker/compose.yml`, so a
host without Node.js can run the same commands directly.

1. Build the image. The build installs the dependencies and compiles the runtime and the built-in
   plugins inside the image, with the network access listed under [Network access](#network-access).

   ```bash
   npm run docker:build
   ```

2. Start the server container.

   ```bash
   npm run docker:up
   ```

3. Check it. `ps` shows the container as `healthy` once its own health check against `/health`
   passes. From the host, `/health` answers `{"status":"healthy"}`; the version and the counts are for
   callers inside the container ([Who sees what](OPERATIONS.md#who-sees-what)).

   ```bash
   curl -s http://127.0.0.1:6270/health
   docker compose -f docker/compose.yml ps
   docker compose -f docker/compose.yml logs -f mcp-server
   ```

4. After a code change, rebuild and restart only the server with `npm run docker:rebuild:server`.

5. Stop it with `npm run docker:down`. That script names no profile, so it removes only
   `mcp-server`. To stop services that a profile started, pass the same `--profile` options to
   `down` (see [Profiles](#profiles)).

### What the container runs

- **HTTP only, published on loopback.** The image sets `TRANSPORT_MODE=http` and compose passes
  `${TRANSPORT_MODE:-http}`, so the container never serves stdio, and serves AMQP only when
  `TRANSPORT_MODE=http,amqp` is set. Compose sets `HTTP_HOST=0.0.0.0` inside the container, so an
  `HTTP_HOST` in your shell has no effect, and publishes the port on `127.0.0.1` of the host.
  `MCP_PUBLISH_ADDRESS=0.0.0.0` in `docker/.env` publishes it on every interface: turn OAuth on
  first, and set `HTTP_ALLOW_UNAUTHENTICATED=false`, so that the server never runs open there
  ([Under Docker Compose](SECURITY_MODEL.md#under-docker-compose)). Leave `HTTP_PORT` at `6270`;
  [Core Runtime](ENVIRONMENT_VARIABLES.md#core-runtime) says why.
- **State in two named volumes.** `mcp_data` holds `DATA_DIR` (`/home/mcpuser/app/data`) and
  `mcp_plugins` holds `PLUGINS_ROOT` (`/home/mcpuser/plugins`). Compose prefixes volume names with
  the project name, which is `docker` for the npm scripts, so they appear as `docker_mcp_data` and
  `docker_mcp_plugins`. `npm run docker:down` keeps them.
- **A confined process.** The server runs as the non-root `mcpuser`, with a read-only root
  filesystem, every capability dropped except `NET_RAW`, `NET_ADMIN` and `NET_BIND_SERVICE`, and the
  runtime's default seccomp profile. For the plugins that run system binaries, this container is
  the security boundary (see
  [The plugins that run external binaries](PLUGIN_SANDBOXING.md#the-plugins-that-run-external-binaries-the-container--or-the-systemd-unit--is-the-boundary)).

### Profiles

`mcp-server` is the only service without a `profiles:` key, so nothing else starts unless a profile
is named. The profiles stand up services to discover against, on one machine.

| Profile  | Services                                                                                                             | Host ports                                                                               | Start with                                                    |
| -------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| none     | `mcp-server`                                                                                                         | `127.0.0.1:6270`                                                                         | `npm run docker:up`                                           |
| `amqp`   | `rabbitmq`                                                                                                           | `127.0.0.1:5672`; the management UI on `127.0.0.1:15672` under `/rabbitmq/`              | `npm run docker:up:amqp`                                      |
| `oauth`  | `keycloak`, `postgres-keycloak`                                                                                      | Keycloak on `127.0.0.1:8081`                                                             | `npm run docker:up:oauth`                                     |
| `snmp`   | `snmp-agent-1`, `snmp-agent-2`, `snmp-agent-3`                                                                       | UDP `1161`, `2161`, `3161`                                                               | `docker compose -f docker/compose.yml --profile snmp up -d`   |
| `zabbix` | `zabbix-server`, `zabbix-web`, `zabbix-agent`, `zabbix-agent-2`, `postgres-zabbix`, `nginx-test`, `zabbix-bootstrap` | `10050`, `10051`, `10052`, `8888`; the frontend on `127.0.0.1:8080` and `127.0.0.1:8443` | `docker compose -f docker/compose.yml --profile zabbix up -d` |

A port listed without an address is published on every host interface. `npm run docker:up:lab`
starts all four profiles; `lab` names the script, not a profile. To stop that stack, name its
profiles:

```bash
docker compose -f docker/compose.yml --profile amqp --profile oauth --profile snmp --profile zabbix down --remove-orphans
```

A profile does not change what the server does. It stays HTTP-only with OAuth off until
`TRANSPORT_MODE` and `OAUTH_ENABLED` say otherwise.

- **`amqp`.** RabbitMQ 4.3 with the management plugin. It ships the login `mcp` / `discovery`
  (`RABBITMQ_DEFAULT_USER` and `RABBITMQ_DEFAULT_PASS`), and the server's compose default `AMQP_URL`
  is `amqp://mcp:discovery@rabbitmq:5672`. Port `5672` is published on loopback, and
  `AMQP_PUBLISH_ADDRESS` publishes it elsewhere. Whoever logs in to the broker can call the
  server's tools, up to `AMQP_MAX_LEVEL`
  ([The AMQP transport](SECURITY_MODEL.md#the-amqp-transport)), so before the first start set both in
  `docker/.env` with `AMQP_URL` to match. To run the server's AMQP transport against it:

  ```bash
  TRANSPORT_MODE=http,amqp npm run docker:up:amqp
  ```

- **`oauth`.** Keycloak 26.8.4 in production mode on PostgreSQL, importing the
  `mcp-open-discovery` realm from `docker/keycloak-realm.json`. It ships the bootstrap admin
  `admin` / `admin` (`KEYCLOAK_ADMIN_USER` and `KEYCLOAK_ADMIN_PASSWORD`) and the database password
  `change_me_dev_only` (`KEYCLOAK_DB_PASSWORD`). The realm takes its client secret and the password
  of its `mcpuser` from `MCP_OAUTH_CLIENT_SECRET` and `MCP_REALM_USER_PASSWORD`, which default to
  empty. Keycloak does not start without a hostname, `KEYCLOAK_PUBLIC_URL`, which has no default:
  `http://localhost:8081` for a lab on one machine
  ([What the shipped files configure](KEYCLOAK_PRODUCTION.md#what-the-shipped-files-configure)).
  Set all of these in `docker/.env` before the first start, and set the server's
  `OAUTH_CLIENT_SECRET` to the value of `MCP_OAUTH_CLIENT_SECRET` (compose ships `change_me`), since
  the server presents that secret when it introspects a token. With `OAUTH_ENABLED=true` the server
  does not start until `OAUTH_AUTHORIZATION_SERVER` and `OAUTH_AUDIENCE` are set too;
  [Docker Compose](OAUTH_DEPLOYMENT.md#docker-compose) in the OAuth guide lists every value. [Keycloak in production mode](KEYCLOAK_PRODUCTION.md)
  covers the Keycloak side, including its slow first start.
- **`snmp`.** Three Net-SNMP agents answering the read-only community `public`; `snmp-agent-3` also
  answers `testcommunity`. The server container reaches them by service name on the compose
  network, and the host reaches them on the UDP ports above.
- **`zabbix`.** Zabbix 8.0 on PostgreSQL, two agents, an nginx test target, and `zabbix-bootstrap`,
  a one-shot container that registers the two agents as hosts in the group `MCP Open Discovery Lab`.
  The frontend ships the login `Admin` / `zabbix`, and its database the password
  `change_me_dev_only` (`POSTGRES_PASSWORD`). Compose passes the server
  `ZABBIX_BASE_URL=http://zabbix-web:8080` and that login. `npm run docker:bootstrap:zabbix` runs
  the bootstrap again.

### Setting variables

Compose fills only the `${NAME:-default}` slots that `docker/compose.yml` declares, from
`docker/.env` and the shell that runs it. [Docker Compose](ENVIRONMENT_VARIABLES.md#docker-compose)
in the variable reference says which file it reads and lists the slots for `mcp-server`, with their
defaults. For the lab services they are the logins and passwords above, `RABBITMQ_DEFAULT_VHOST`,
`KEYCLOAK_PUBLIC_URL`, `KEYCLOAK_ADMIN_URL`, and `MCP_NETWORK_PREFIX`, which moves the compose
network off `10.253.0.0/24` when that range is taken. `.gitignore` keeps `docker/.env` out of git,
and the Ubuntu installer's `--with-oauth` writes one of its own.

Any other server variable, such as `MCP_CREDS_KEY`, goes in an override file
([Overrides](#overrides)). [ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md) defines every server
variable.

### Overrides

Compose merges a second file over `docker/compose.yml`. Name it `docker/docker-compose.override.yml`,
which `.gitignore` ignores. This one publishes the server on one address of the host and passes the
server one more variable:

```yaml
services:
  mcp-server:
    ports: !override
      - '192.0.2.10:6270:6270'
    environment:
      MARKETPLACE_URL: https://marketplace.example.com
```

`!override`, which needs Compose 2.24.4 or later, replaces the `ports` list; without it Compose adds
the entries to the ports already published. `environment` entries merge into the service's own. Compose loads no override file by
itself when `-f` is given, and the npm scripts pass only `docker/compose.yml`, so name both files in
every command for the stack, with any `--profile` options:

```bash
docker compose -f docker/compose.yml -f docker/docker-compose.override.yml up -d
```

### The redeploy scripts

`npm run deploy:sh` runs `scripts/rebuild_redeploy.sh` in bash, and `npm run deploy:ps` runs
`scripts/rebuild_deploy.ps1` in PowerShell ([Windows](#windows) lists its switches). By default
both run `npm run typecheck`, stop the stack with every profile named, rebuild the image, start the
stack and follow its logs. `npm run deploy:sh -- --help` lists the bash options: a
`--with-<profile>` option per profile, `--targeted` to rebuild and restart only `mcp-server`,
`--no-logs`, `--ssh user@host` for a remote Docker host, and `--skip-typecheck` among them.

Both name the compose project `mcp-open-discovery`, or `COMPOSE_PROJECT_NAME` when that is set.
The `docker:*` scripts use the project name `docker`. The two make separate containers, networks
and volumes, but both publish port `6270` and give their network the same subnet, `10.253.0.0/24`
unless `MCP_NETWORK_PREFIX` moves it ([Setting variables](#setting-variables)). Stop one stack
before starting the other: the second one otherwise fails when it creates its network
([Troubleshooting](TROUBLESHOOTING.md#starting-the-stack-fails-with-invalid-pool-request-pool-overlaps-with-other-one-on-this-address-space)).
`npm run docker:down` does not stop a stack the redeploy scripts started; this does:

```bash
docker compose -p mcp-open-discovery -f docker/compose.yml --profile amqp --profile oauth --profile snmp --profile zabbix down --remove-orphans
```

## Ubuntu with systemd

`scripts/install_ubuntu.sh` installs the server as a systemd service on a dedicated host. It is
written for Ubuntu 26.04 LTS. On another distribution it warns and carries on, and it needs
`apt-get` and systemd.

1. Clone the repository onto the host, as in step 1 of [From source](#from-source). Install `git`
   first if the host has none.

2. Run the installer as root. With no options it binds loopback with OAuth off.

   ```bash
   sudo ./scripts/install_ubuntu.sh
   ```

   For OAuth, follow [OAuth deployment](OAUTH_DEPLOYMENT.md#install) instead, which runs the
   installer with `--with-oauth`, `--with-tunnel`, `--public-url` and `--keycloak-public-url`.

3. Unless given `--no-start`, the installer finishes by waiting up to 30 seconds for `/health` on
   `127.0.0.1` and printing the answer. To check the service later:

   ```bash
   systemctl status mcp-open-discovery
   journalctl -u mcp-open-discovery -f
   curl -s http://127.0.0.1:6270/health
   ```

4. To change a setting, edit `/etc/mcp-open-discovery/server.env` and restart the service.
   [The systemd service](ENVIRONMENT_VARIABLES.md#the-systemd-service) gives the file's format.

   ```bash
   sudo systemctl restart mcp-open-discovery
   ```

Run from a checkout, the installer installs the files git tracks there, uncommitted changes to them
included. Untracked files, such as a `.env`, a `data/` directory or a new file not yet added with
`git add`, stay behind. With `--clone`, or when it is not run from a checkout, it fetches `--repo` at
`--ref` into a temporary directory and installs that instead.

Keep the checkout in a directory of your own. The installer refuses to run from
`/opt/mcp-open-discovery`, which it replaces, and from files that belong to the `mcpod` account.

### Options

These are the options `scripts/install_ubuntu.sh --help` lists.

| Option                                        | Effect                                                                                                                                                                                  | Default                                                       |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `--clone`                                     | Clone from GitHub even when run inside a checkout                                                                                                                                       | off                                                           |
| `--repo URL`                                  | Repository to clone                                                                                                                                                                     | `https://github.com/VibeForge-Systems/mcp-open-discovery.git` |
| `--ref REF`                                   | Branch or tag to check out                                                                                                                                                              | `main`                                                        |
| `--port N`                                    | HTTP listen port                                                                                                                                                                        | `6270`                                                        |
| `--bind ADDR`                                 | HTTP bind address. Other than loopback without `--with-oauth`, it also writes `HTTP_ALLOW_UNAUTHENTICATED=true`                                                                         | `127.0.0.1`, or `0.0.0.0` with `--with-oauth`                 |
| `--with-oauth`                                | Install Keycloak (Docker) and enforce OAuth on `/mcp`                                                                                                                                   | off                                                           |
| `--with-tunnel`                               | Install `cloudflared` for outbound-only exposure; it prints the commands that finish the tunnel                                                                                         | off                                                           |
| `--public-url URL`                            | Public URL clients reach; sets `OAUTH_RESOURCE_SERVER_URI`                                                                                                                              | none                                                          |
| `--keycloak-public-url URL`                   | Keycloak's URL as its clients reach it; sets `KC_HOSTNAME` and the advertised `OAUTH_AUTHORIZATION_SERVER`. Keycloak does not start without it ([Install](OAUTH_DEPLOYMENT.md#install)) | none                                                          |
| `--docker-subnet-prefix P`                    | `/24` prefix for the compose network, such as `10.199.0`                                                                                                                                | the one the stack has; else `10.253.0`, or the next free one  |
| `--dcr-trusted-hosts H,H`                     | Hosts whose redirect URIs may register OAuth clients, in place of the list the realm has                                                                                                | the realm's own list; `claude.ai` when it has none            |
| `--node-env ENV`                              | The value of `NODE_ENV`. It does not decide whether OAuth requires HTTPS; `OAUTH_REQUIRE_HTTPS` does                                                                                    | `production` with `--public-url`, otherwise `development`     |
| `--no-amqp`                                   | Skip the RabbitMQ install and disable the AMQP transport                                                                                                                                | off                                                           |
| `--amqp-bind ADDR`                            | IPv4 address on which RabbitMQ accepts other machines, or `0.0.0.0` ([AMQP clients on other machines](#amqp-clients-on-other-machines))                                                 | loopback on a new broker; an existing one keeps its listener  |
| `--amqp-tls-cert FILE`, `--amqp-tls-key FILE` | PEM certificate and key for `--amqp-bind`: other machines connect with TLS on 5671, and 5672 stays on loopback                                                                          | none                                                          |
| `--overwrite-env`                             | Rewrite `/etc/mcp-open-discovery/server.env` from the template, discarding settings edited by hand                                                                                      | off                                                           |
| `--no-start`                                  | Install the unit but leave it stopped and disabled                                                                                                                                      | off                                                           |
| `-h`, `--help`                                | Show the help                                                                                                                                                                           |                                                               |

[OAuth deployment](OAUTH_DEPLOYMENT.md#install) explains the OAuth options, and
[Keycloak in production mode](KEYCLOAK_PRODUCTION.md) the Keycloak ones, `--dcr-trusted-hosts` under
[Trusted Hosts](KEYCLOAK_PRODUCTION.md#trusted-hosts).

### What it sets up

- **Packages** from the Ubuntu archive: `ca-certificates`, `curl`, `wget`, `git`, `rsync`,
  `openssl`, `nodejs`, `npm`, `build-essential`, `python3`, `nmap`, `libcap2-bin`, `snmp`, `whois`,
  `iputils-ping`, `net-tools` and `iproute2`. The installer stops if that `nodejs` is outside the `engines.node`
  range in `package.json`.
- **System tools**: `/usr/bin/nmap` without file capabilities, because the unit has the ones raw scans
  need, and the MIB files in
  `/usr/local/share/mcp-open-discovery/mibs`, as under [System tools](#system-tools).
- **An account and three directories.** The system user `mcpod`, with no login shell. The
  application in `/opt/mcp-open-discovery`, which root owns and `mcpod` only reads. State in `/var/lib/mcp-open-discovery`, which is `DATA_DIR`, with
  `PLUGINS_ROOT` at its `plugins/`. Configuration in `/etc/mcp-open-discovery`.
- **The build** runs beside the installed application, in `/opt/mcp-open-discovery.build.<random>`,
  so a build that fails leaves the installed one as it was. `npm ci`, `npm run build` and
  `npm prune --omit=dev` run as `mcpod`, each in a sandboxed transient systemd unit that cannot read
  the server's state or `server.env`; [How the build is confined](OPERATIONS.md#push-to-deploy)
  lists the settings. Root then installs a copy of the result, with every tracked file taken from
  the checkout again. The build reads no npm setting from your shell or your `~/.npmrc`: only
  `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, their lower-case forms and `NODE_EXTRA_CA_CERTS` reach it.
  A private registry goes in npm's global configuration file, the path `npm config get globalconfig`
  prints, readable by `mcpod`.
- **RabbitMQ**, unless `--no-amqp`: the `rabbitmq-server` package, a broker user `mcp` with a
  generated password on vhost `/`, and the server set to `TRANSPORT_MODE=http,amqp` against
  `127.0.0.1:5672`. A broker the run installs listens for clients on loopback only and has no `guest`
  account. A broker that was there keeps its listener and its accounts, and the run warns when other
  machines reach port 5672 or `guest` exists.
  [AMQP clients on other machines](#amqp-clients-on-other-machines) opens it.
- **The environment file** `/etc/mcp-open-discovery/server.env`, rendered from
  `scripts/server.env.template`, owned by `root` with group `mcpod` and mode 0640. It holds a
  generated `MCP_CREDS_KEY`. Keep a copy: the credential store cannot be decrypted without it.
- **The unit** `/etc/systemd/system/mcp-open-discovery.service`, enabled and started unless
  `--no-start`. It runs `/usr/bin/node --use-system-ca --disable-sigusr1 dist-ts/src/main.js` as `mcpod` from
  `/opt/mcp-open-discovery`, restarts it on failure, and logs to the journal. Its confinement
  includes:
  - `AmbientCapabilities=CAP_NET_RAW CAP_NET_ADMIN`, so the server and every process it starts hold
    the raw-socket and network-administration capabilities, within
    `CapabilityBoundingSet=CAP_NET_RAW CAP_NET_ADMIN CAP_NET_BIND_SERVICE`;
  - `ProtectSystem=strict`, with `ReadWritePaths` set to `/var/lib/mcp-open-discovery`, plus
    `ProtectHome`, `PrivateDevices`, and `PrivateTmp`, which gives the service a private `/tmp`;
  - `MemoryMax=1G`, and `PLUGIN_STAGING_DIR` set to `/var/lib/mcp-open-discovery/plugin-staging`.

  Comments in the unit give the reasons for its confinement settings and for the ones it leaves
  out.
  [The plugins that run external binaries](PLUGIN_SANDBOXING.md#the-plugins-that-run-external-binaries-the-container--or-the-systemd-unit--is-the-boundary)
  explains why the unit is the boundary for the `nmap`, `snmp` and `net-utils` plugins.

- **With `--with-oauth`**: Docker, if it is missing, then Keycloak and its PostgreSQL from the
  `oauth` compose profile, with their secrets in `/etc/mcp-open-discovery/keycloak-admin.env` and
  `/opt/mcp-open-discovery/docker/.env`, both mode 0600. Keep a copy of
  `/etc/mcp-open-discovery/keycloak-admin.env`: the realm database cannot be opened without the
  password it holds.

- **A last check** that `mcpod` can write none of what root runs or reads as configuration: the
  application, `/etc/mcp-open-discovery`, the unit, the MIB files and what
  [push to deploy](OPERATIONS.md#push-to-deploy) installs. The run fails, naming the files, when it
  can. To repeat the check later, which prints nothing and exits 0 when all is well:

  ```bash
  sudo ./scripts/check_install_ownership.sh
  ```

### AMQP clients on other machines

Whoever logs in to the broker can call the server's tools, up to `AMQP_MAX_LEVEL`
([The AMQP transport](SECURITY_MODEL.md#the-amqp-transport)). To let other machines reach it, name
the address of this host they connect to, and a certificate for it:

```bash
sudo ./scripts/install_ubuntu.sh --amqp-bind 192.0.2.10 \
  --amqp-tls-cert /path/to/fullchain.pem --amqp-tls-key /path/to/key.pem
```

Clients then use `amqps://mcp:<password>@<host>:5671` and check the certificate, and plaintext stays
on loopback. The run copies both files to `/etc/rabbitmq/mcp-open-discovery-tls`, so run it again when
the certificate is renewed. Without a certificate, `--amqp-bind` opens plaintext on 5672, and the
broker password and every request cross the network readable.

The settings are in `/etc/rabbitmq/conf.d/10-mcp-open-discovery.conf`. A run changes them only when it
is given `--amqp-bind`, and restarts the broker. `--amqp-bind 127.0.0.1` closes a broker that is
open, an existing one included. `--amqp-bind 0.0.0.0` opens 5672 on every IPv4 address, as installs
before this one did. Listeners set in another file under `/etc/rabbitmq` add to these; the run ends by
reporting who can reach 5672.

Two more ports belong to RabbitMQ itself and stay on every interface: 25672, for clustering and
`rabbitmqctl`, which checks the secret in `/var/lib/rabbitmq/.erlang.cookie`, and 4369, which names
the first. No client needs them, so close both to other machines in the host's firewall.

### Running it again

A re-run keeps every value already set in `/etc/mcp-open-discovery/server.env`, so an option passed
on a re-run does not change a key the file already has, and the installer names each key it kept.
Generated secrets are reused. [Re-running it](OAUTH_DEPLOYMENT.md#re-running-it) explains the rules,
and `--overwrite-env` takes the template's values instead.

## Windows

Nothing in the merge bar or CI runs on Windows: `.github/workflows/ci.yml` runs on `ubuntu-latest`,
and `.vibeforge/gates.yaml` lists the cross-platform matrix as not covered. This section describes
what the scripts allow, not a tested configuration.

- **Docker Desktop.** The `npm run docker:*` scripts are plain `docker compose` commands.
  `npm run deploy:ps` runs `scripts/rebuild_deploy.ps1`:

  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\rebuild_deploy.ps1 -WithAmqp -NoLogs
  ```

  `-WithAmqp`, `-WithOAuth`, `-WithSnmp` and `-WithZabbix` each add a profile, and `-BuildAll` adds
  all four. `-WithAmqp` also sets `TRANSPORT_MODE=http,amqp`, and `-WithOAuth` sets
  `OAUTH_ENABLED=true`. `-TransportMode`, or `-Stdio`, `-Http` and `-Amqp`, choose the transports.
  `-Targeted` rebuilds and restarts only `mcp-server`, or the services `-Services` names, and leaves
  the rest running. The others are `-NoCache`, `-NoLogs`, `-ProjectName`, `-Ssh user@host` for a
  remote Docker host, and `-Help`. The script runs `npm run typecheck` first, which needs `npm ci` on
  the Windows side, unless `-SkipTypecheck` is given. It manages its own compose project, apart from
  the one the `docker:*` scripts use ([The redeploy scripts](#the-redeploy-scripts)).

- **WSL2.** A Linux distribution under WSL2 can follow [From source](#from-source).
- **Native Node.js.** npm runs package scripts with `cmd.exe` on Windows. The scripts that set a
  variable do it inside `node -e`, so `npm run build` and the `start*` scripts need no POSIX shell.
  `test:policy` defines a POSIX shell function, so it needs one, and so do `npm test` and
  `npm run test:ci`, which run it. `npm run deploy:sh`, the merge bar (`.vibeforge/gate.sh`) and the
  git hooks that call it are bash scripts.
- **Shells.** A command written `NAME=value command` on these pages is POSIX syntax, which WSL2 and
  Git Bash run as written. In PowerShell or Command Prompt, set the variable first; it then holds
  for the rest of that session. In PowerShell:

  ```powershell
  $env:HTTP_HOST = '127.0.0.1'
  npm run start:http
  ```

  In Command Prompt:

  ```bat
  set HTTP_HOST=127.0.0.1
  npm run start:http
  ```

- **System tools.** On Windows the `net-utils` plugin builds Windows command lines for ping,
  netstat, route and ifconfig (which becomes `ipconfig`). The `nmap` and `snmp` plugins need `nmap`
  and the Net-SNMP tools on `PATH`.

## Next steps

- [Connecting a client](CLIENTS.md): [stdio](CLIENTS.md#stdio) for a client that launches the
  server, and [HTTP](CLIENTS.md#http) for one that connects to a running server.
- [Troubleshooting](TROUBLESHOOTING.md), when a step above fails.
- [Installing A Plugin](PLUGIN_OPERATIONS.md#installing-a-plugin): installing a signed plugin from a
  local archive or a URL, then updating and removing it.
  [Connect a server](../README.md#connect-a-server) covers listing and installing from a marketplace.
- [Quick reference](QUICK_REFERENCE.md) for the start commands and checks on one page, and
  [Environment variables](ENVIRONMENT_VARIABLES.md) for every setting.
