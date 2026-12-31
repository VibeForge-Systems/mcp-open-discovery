# Operations

Running a server that is installed: checking that it is up, reading its log, stopping it, backing up
and restoring its state, and upgrading it. [Installing MCP Open Discovery](INSTALL.md) covers the
install itself. The commands below use the default port, `6270`; on another port, use the one
`HTTP_PORT` sets ([Core runtime](ENVIRONMENT_VARIABLES.md#core-runtime)).

|                | [From source](INSTALL.md#from-source)                  | [Docker Compose](INSTALL.md#docker-compose)                                            | [Ubuntu with systemd](INSTALL.md#ubuntu-with-systemd)      |
| -------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Health         | `curl -s http://127.0.0.1:6270/health`, when HTTP runs | the container's health check, and the same `curl`                                      | `systemctl status mcp-open-discovery`, and the same `curl` |
| Log            | the terminal that started it, or the stdio client      | `docker compose -f docker/compose.yml logs -f mcp-server`                              | `journalctl -u mcp-open-discovery -f`                      |
| Stop           | Ctrl-C, or the client closes the connection            | `docker compose -f docker/compose.yml stop mcp-server`                                 | `sudo systemctl stop mcp-open-discovery`                   |
| `DATA_DIR`     | `data/` in the clone, unless set                       | the volume `docker_mcp_data`, at `/home/mcpuser/app/data`                              | `/var/lib/mcp-open-discovery`                              |
| `PLUGINS_ROOT` | `plugins/` in the clone, unless set                    | the volume `docker_mcp_plugins`, at `/home/mcpuser/plugins`                            | `/var/lib/mcp-open-discovery/plugins`                      |
| Credential key | `mcp_creds_key` in `DATA_DIR`                          | `mcp_creds_key` in the `docker_mcp_data` volume                                        | `MCP_CREDS_KEY` in `/etc/mcp-open-discovery/server.env`    |
| Settings       | the shell or the client's `env` block                  | `docker/.env` and an override file ([Setting variables](INSTALL.md#setting-variables)) | `/etc/mcp-open-discovery/server.env`                       |

The volume names carry the Compose project name, `docker` for the `npm run docker:*` scripts. A stack
that the redeploy scripts started uses the project `mcp-open-discovery`, so its volumes are
`mcp-open-discovery_mcp_data` and `mcp-open-discovery_mcp_plugins`
([The redeploy scripts](INSTALL.md#the-redeploy-scripts)). `docker volume ls` lists them.

## Health checks

### `GET /health`

The HTTP transport answers `GET /health` (and `HEAD`) with `200` and a JSON body whenever it is
listening. It needs no token, with OAuth on or off. What the body holds depends on who asks
([Who sees what](#who-sees-what)): the fields below for a caller on the same host or with a token, and
`status` alone for anyone else. There is no failing answer. `status` is always
`healthy`, so a `200` says that the HTTP listener answered, and the other fields say the rest. The body is built by `buildHealthResponse` in `src/transports/core/transport-manager.ts`, to the
`HealthResponse` type in `src/types/health.types.ts`.

| Field                                                      | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `status`                                                   | Always `healthy`. The type also admits `degraded` and `unhealthy`, and nothing sets them.                                                                                                                                                                                                                                                                                                                                                                                                              |
| `version`                                                  | The server's version, `APP_VERSION` in `src/runtime/metadata.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `registry.totalPlugins`                                    | Plugin rows in the plugin database: every plugin and version installed, active or not.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `registry.activePlugins`                                   | Rows whose lifecycle state is active. A plugin that failed to activate at boot is in the `error` state instead, so it is not counted here and its capabilities are not counted below ([When An Operation Fails](PLUGIN_OPERATIONS.md#when-an-operation-fails)).                                                                                                                                                                                                                                        |
| `registry.activeTools`, `activeResources`, `activePrompts` | The tools, resources and prompts served: those of active plugins, less any the [per-capability gate](SECURITY_MODEL.md#the-per-capability-gate) turned off. A client's `tools/list` also carries the two tools the server registers itself.                                                                                                                                                                                                                                                            |
| `uptime`                                                   | Seconds since the process started.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `timestamp`                                                | When this answer was built, in ISO 8601 UTC.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `oauth.enabled`                                            | Whether `/mcp` requires a token (`OAUTH_ENABLED`).                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `oauth.realm`, `oauth.protectedEndpoints`                  | The value of `OAUTH_REALM`, and the paths that need a token: `/mcp` with OAuth on, none with it off.                                                                                                                                                                                                                                                                                                                                                                                                   |
| `http.openSessions`                                        | How many HTTP sessions are open ([Session limits](TRANSPORT_ARCHITECTURE.md#session-limits)).                                                                                                                                                                                                                                                                                                                                                                                                          |
| `amqp.enabled`                                             | Whether the server runs the AMQP transport, connected or not. `false` when `TRANSPORT_MODE` does not select `amqp` or `AMQP_ENABLED` is off.                                                                                                                                                                                                                                                                                                                                                           |
| `amqp.connected`                                           | Whether the server holds a broker connection at that moment.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `amqp.exchange`, `amqp.queuePrefix`, `amqp.error`          | Once the transport has reached the broker: the exchange and queue prefix it uses, and what kind of error it last had: `access-refused`, `connection-refused`, `connection-lost`, `host-not-found`, `timed-out`, `tls-failed` or `other`. The error's text is in the server's log. A start that never reached the broker reports the kind under `recovery.lastError` while `AMQP_AUTO_RECOVERY` is on; with it off, the error appears only under `failed` in the `Transport startup complete` log line. |
| `amqp.recovery`                                            | The reconnect loop: `enabled`, `state` (`disabled`, `idle`, `waiting`, `attempting` or `stopped`), `retryCount`, and, when set, `nextRetryAt`, `lastAttemptAt`, `lastError` and the loop's settings (`AmqpRecoveryStatus`).                                                                                                                                                                                                                                                                            |
| `sandbox.running`                                          | Whether a sandbox child process is alive. `false` when the deployment routes no plugin to it ([The tiers](PLUGIN_SANDBOXING.md#the-tiers--what-is-built-and-what-is-not)).                                                                                                                                                                                                                                                                                                                             |
| `sandbox.pid`                                              | The child's process id, or `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `sandbox.activePlugins`                                    | How many plugins the server is proxying into the child.                                                                                                                                                                                                                                                                                                                                                                                                                                                |

`/health` reads the plugin database and three in-process getters. It never calls into the sandbox
child, so a probe cannot make a request of a plugin
([4.4 Shutdown](PLUGIN_SANDBOX_DESIGN.md#44-shutdown)).

A check that needs more than a listening port tests the fields. `jq -e` exits non-zero when the
expression is `false` or `null`:

```bash
curl -fsS http://127.0.0.1:6270/health | jq -e '.registry.activeTools > 0'
curl -fsS http://127.0.0.1:6270/health | jq -e '.amqp.connected'
```

The second line suits a deployment that runs the AMQP transport; on any other it always fails.

### Who sees what

| Caller                                                                                    | Body of `GET /health`  |
| ----------------------------------------------------------------------------------------- | ---------------------- |
| On the same host: the connection comes from loopback, or from the address it was made to  | Every field            |
| With OAuth on, any caller that sends a token `/mcp` would accept                          | Every field            |
| Anyone else, and [the sandbox child](PLUGIN_SANDBOXING.md#there-is-no-network-permission) | `{"status":"healthy"}` |

A request that carries a forwarding header, such as `X-Forwarded-For`, `Forwarded` or
`CF-Connecting-IP`, was sent by a proxy or tunnel for somebody else, so it counts as "anyone else" even
when the proxy runs on the same host (`isSameHostCaller` in
`src/transports/core/health-disclosure.ts`). A proxy that adds no such header is not recognised; have it
add one, or keep it from forwarding `/health`. A token that `/mcp` would refuse is refused here too,
with the same answer.

Under Docker a request to the published port reaches the container from the bridge's address, so it is
answered with the status alone. Ask from inside for the rest:

```bash
docker compose -f docker/compose.yml exec mcp-server wget -qO- http://localhost:6270/health
```

The body never carries the OAuth client id, client secret or introspection endpoint. `GET /` answers
anyone, with the service name, the paths of `/health` and `/mcp`, whether OAuth is on and the
authorization server. [Who can call tools](SECURITY_MODEL.md#who-can-call-tools) says who can reach the
port.

### The container health check

`docker/Dockerfile` declares a `HEALTHCHECK`, and `docker/compose.yml` gives `mcp-server` the same
check: `wget --quiet --tries=1 --spider http://localhost:6270/health` inside the container, every 30
seconds, with a 10-second timeout, a 5-second start period and 3 retries. The container is
therefore `healthy` whenever the HTTP transport answers on port `6270` inside it, which is why
`HTTP_PORT` stays at `6270` in a container.

```bash
docker compose -f docker/compose.yml ps
docker inspect --format '{{json .State.Health}}' "$(docker compose -f docker/compose.yml ps -q mcp-server)"
```

`ps` shows `healthy` or `unhealthy` in the status column, and `inspect` shows the last probes and
their output. Docker does not restart a container for being unhealthy. `restart: unless-stopped`
restarts it when the server process exits, so a server that fails at startup shows as `Restarting`
([Troubleshooting](TROUBLESHOOTING.md#docker-compose-ps-shows-mcp-server-as-unhealthy-or-restarting)).

### The systemd unit

The unit that `scripts/install_ubuntu.sh` writes has no health check of its own. With
`Restart=on-failure` and `RestartSec=5`, systemd starts the server again 5 seconds after it exits
with a non-zero status, as a failed start or an uncaught exception does, or is killed, as the
unit's `MemoryMax=1G` limit kills it. A server that is running but not answering is not restarted.
A start whose HTTP port is already taken logs `HTTP transport listening` and, with no other
transport, exits with status 0, so systemd does not start it again
([Troubleshooting](TROUBLESHOOTING.md#the-log-says-http-transport-listening-but-another-process-answers-on-the-port)).

```bash
systemctl status mcp-open-discovery
curl -s http://127.0.0.1:6270/health
```

The installer itself waits for `/health` at the end of a run
([Ubuntu with systemd](INSTALL.md#ubuntu-with-systemd)).

### Over stdio

A server that runs only the stdio transport has no HTTP endpoint. Its health is what its client
reports, such as the client's server list, and
[Checking the connection](CLIENTS.md#checking-the-connection) gives a check from a shell. Outside a
container, a launch without `TRANSPORT_MODE` serves stdio only
([Which transports start](SECURITY_MODEL.md#which-transports-start)).

## Logging

### Where the log goes

The server writes its log to standard error and nowhere else. It writes no log file: the `logs`
directory that the image creates, and that `docker/compose.yml` mounts from `logs/` at the
repository root, which Docker creates on first start and git ignores, stays empty. Standard output
carries the stdio transport's JSON-RPC and nothing else.

- **From source**, the log is in the terminal. A stdio client decides what to do with the standard
  error of a server it launches;
  [Reading the server log](TROUBLESHOOTING.md#reading-the-server-log) shows how to run the client's
  command in a terminal to see it.
- **Under systemd**, the unit sends standard output and standard error to the journal, under the
  identifier `mcp-open-discovery`. journald stores every line at the same priority, whatever level
  the line names, so filter on the level text:

  ```bash
  journalctl -u mcp-open-discovery -f
  journalctl -u mcp-open-discovery --since "1 hour ago" --no-pager | grep -F '[ERROR]'
  ```

- **Under Docker**, the container's output goes to Docker's log driver.
  `docker/compose.yml` sets no `logging:` options, so the Docker daemon's default driver and its
  rotation settings apply.

  ```bash
  docker compose -f docker/compose.yml logs -f mcp-server
  ```

### The line format

Most lines take the form `[<time>] [<LEVEL>] [<SCOPE>] <message> <JSON context>` (`writeLog` in
`src/utils/logger.ts`):

- `<time>` is ISO 8601 UTC with milliseconds.
- `<LEVEL>` is `DEBUG`, `INFO`, `WARN` or `ERROR`. Every level is written: no setting filters the
  standard error log, `LOG_LEVEL` included.
- `<SCOPE>` names the component, such as `SERVER`, `HTTP`, `TRANSPORT_MANAGER`, `PLUGIN_MANAGER`,
  `SANDBOX` or `OAUTH`.
- `<JSON context>`, when present, is one line of JSON.

Some lines start with a bracketed component name instead, such as `[Plugin Loader]`, `[Plugin DB]`
or `[credentials]`. Lines the sandbox child writes to its standard error appear as `WARN` lines
under `SANDBOX` whose message starts with `[shared]`. A failure before the server is up is printed
as a stack trace over several lines, and the process exits with status 1.
[Reading the server log](TROUBLESHOOTING.md#reading-the-server-log) says what a healthy start logs.

### Log notifications to clients

The lines that `src/server.ts` logs under `SERVER`, which cover startup and shutdown, are also sent to
connected clients as MCP `notifications/message`, `WARN` as `warning`. For an error the server did not
expect, clients are sent `Internal server error` at level `error`; the message and stack are in the
standard error log only.
Other components log to standard error only. A client receives the notifications at or above its
level, which starts at `LOG_LEVEL` ([Core runtime](ENVIRONMENT_VARIABLES.md#core-runtime) defines it and
its values). A `logging/setLevel` request changes the level of the HTTP session it arrives in, or of the
stdio client. AMQP clients receive one published stream, so they share a level. The server reads no other logging variable.

### Audit logs

- **Plugin operations.** Installs, activations, deactivations, updates, capability gates,
  uninstalls and trust-store changes are recorded in the plugin database, under the caller's actor.
  `mcp_od_registry_audit_log` reads them
  ([Auditing Installed Plugins](PLUGIN_OPERATIONS.md#auditing-installed-plugins)), and
  [The audit trail](SECURITY_MODEL.md#the-audit-trail) says what an actor can and cannot tell you.
- **The credential store.** `mcp_creds_audit.log` in `DATA_DIR` gets one JSON line per operation,
  with `timestamp`, `action`, `id`, `type`, `actor`, `plugin` and `pid`. The credentials plugin
  writes `add`, `add-failed`, `get`, `get-reveal`, `list`, `update`, `remove` and `rotate`. The
  proxmox plugin writes `use` for each call, with the `destination`, `verify_ssl` and the API path
  as `request`. A line with an `outcome`, which is `not-found`, `no-default`, `refused` or `failed`,
  is an operation that did not happen. A `use` line says that the secret was about to be sent, not
  that Proxmox accepted it. Arguments a tool's schema rejects never reach the plugin, and are not
  logged. A
  line that cannot be written is reported on standard error as `AUDIT WRITE FAILED`, and a reveal or
  a use whose line cannot be written is refused. At 10 MiB the file becomes
  `mcp_creds_audit.log.1`, and the five newest old files are kept. Copy them elsewhere if you have to
  keep more. The file is created with mode `0600`; group read is left in place if you add it.
- **memory-cmdb** records each item it writes, and each clear, in a `memory_audit` table in its own
  database. The table keeps the newest 10,000 rows.

## Shutting down

### The shutdown sequence

The server stops on `SIGINT` and `SIGTERM`, and runs the same sequence after an uncaught exception
(`installProcessHandlers` in `src/server.ts`). One unhandled promise rejection does not stop it: it is
logged as `Unhandled rejection`, with how many there have been, and the server keeps serving. More than
10 within a minute do (`REJECTION_BUDGET` in `src/runtime/rejection-budget.ts`). The sequence:

1. It logs `Received shutdown signal`, naming the signal, or `uncaughtException` or
   `unhandledRejection`.
2. It runs the [deactivation hook](PLUGIN_AUTHORING.md#the-deactivation-hook) of every active plugin
   that has one, for at most 5 seconds each and all at the same time. A hook that fails or runs out of
   time is logged as `The deactivation hook of a plugin failed`, and the sequence goes on.
3. It stops the sandbox child before any transport (`stopPluginSandbox` in
   `src/plugins/plugin-tier-runtime.ts`), and kills a child that does not exit within a short bound;
   [4.4 Shutdown](PLUGIN_SANDBOX_DESIGN.md#44-shutdown) gives the order and the bound. A proxied
   call still running ends with an unknown outcome. The log shows `Sandbox child exited` at `ERROR`,
   which is normal here
   ([Troubleshooting](TROUBLESHOOTING.md#the-log-shows-sandbox-child-exited-at-error-after-received-shutdown-signal)),
   then `Plugin sandbox stopped`, whose `stopSettled` and `killedByPid` say whether the child left
   by itself or was killed.
4. It stops the transports (`stopConfiguredTransports` in
   `src/transports/core/transport-manager.ts`), each one even if another fails:
   - HTTP: it closes every session, stops accepting connections and drops the open ones, waiting up
     to 5 seconds. Past that it logs `HTTP transport close timed out; proceeding with shutdown`. If
     the port is still bound afterwards, it logs
     `HTTP transport still bound after close; the port remains open` at `ERROR`.
   - stdio: it closes the transport.
   - AMQP: it closes the broker connection. This step has no time limit of its own.
5. It exits: with status 0 after `SIGINT` or `SIGTERM`, and with status 1 after an uncaught
   exception, too many unhandled rejections, or an error during the stop.

The whole sequence is limited to 16 seconds (`SHUTDOWN_TIMEOUT_MS`). When the limit is reached, the
server logs `Graceful shutdown timed out; exiting anyway` and exits with the same status.

Calls in flight are not drained, and the plugins' rows stay active: the next
start activates them again. The databases are not closed, so their `-wal` files stay beside
them, and SQLite applies them when the database is next opened. What the server holds only in
memory is lost: HTTP sessions, discovery claims staged and not asserted, the OAuth token-verdict
cache, and a log level a client set. A signal that arrives during startup runs the same sequence,
and a child already started is stopped with it.

### Under Docker

`docker compose stop`, `docker compose down` and `npm run docker:down` send `SIGTERM` to the
server, which is the container's main process (the image's `CMD` is in exec form). Docker sends
`SIGKILL` 20 seconds later (`stop_grace_period` in `docker/compose.yml`), which is after the server's
own limit. A container started another way, such as with `docker run`, gets 10 seconds unless you set
more (`--stop-timeout 20`), and is then killed while a plugin or a transport is slow to finish.

### Under systemd

The unit sets neither `KillMode` nor `TimeoutStopSec`, so systemd's defaults apply.
`systemctl stop` sends `SIGTERM` to every process in the unit's control group at once: the server,
its sandbox child and any command a plugin is running. The server's sequence runs as above. systemd
sends `SIGKILL` once its default stop timeout passes (`DefaultTimeoutStopSec`, 90 seconds unless the
host sets another), long after the server's own limit. A server stopped by a signal exits with
status 0, and `Restart=on-failure` does not start it again.

### A stdio server

With `TRANSPORT_MODE=stdio`, the server exits with status 0 when its client closes standard input,
without the sequence above and without its log line, and the sandbox child exits when its pipe
closes. When HTTP or AMQP runs as well, the end of standard input does not stop the server. A
stdio server whose standard output closes while its standard input stays open does not exit: it
logs `Uncaught exception` with `write EPIPE` without pause, and `SIGKILL` stops it.

### Stopping a server embedded in another process

The package entry, `dist-ts/src/index.js`, which the build compiles from `src/index.ts`, exports
`startServer` and `stopServer` from `src/server.ts`. `stopServer` performs steps 2 to 4 and does
not exit. Code that starts the transports itself with `startConfiguredTransports` passes the
`managed` field of the result to `stopConfiguredTransports`:

```js
const started = await startConfiguredTransports(serverFactory, config, options);
await stopConfiguredTransports(started.managed);
```

Given the whole result instead, `stopConfiguredTransports` logs a warning and uses its `managed`
field. `testing/test_transport_shutdown_releases_port.js` checks that the HTTP port is released, and
`testing/test_sandbox_shutdown_ordering.js` that the child stops before the transports.

## Backup and restore

### What the server keeps

`DATA_DIR` and `PLUGINS_ROOT` hold everything the server writes
([Paths and the working directory](ENVIRONMENT_VARIABLES.md#paths-and-the-working-directory)). By
default `PLUGINS_ROOT` is the clone's `plugins/` directory, which also holds the built-in plugins'
source; only its `.installed/` directory is state.

| Path                                                                             | What it is                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATA_DIR/plugin_store.db`, with `plugin_store.db-wal` and `-shm`                | The plugin database: install records, lifecycle states, per-capability gates, the trust store and the plugin audit log (`src/plugins/db/plugin-db.ts`).                                                                                                                                                                                                                                                                                                                                              |
| `DATA_DIR/mcp_creds_store.json`                                                  | The credential store, each secret encrypted, mode `0600`.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `DATA_DIR/mcp_creds_key`                                                         | The credential store's key, written on first use while `MCP_CREDS_KEY` is unset, mode `0600`.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `DATA_DIR/mcp_creds_key.next`                                                    | Present only while `mcp_od_credentials_rotate_key` runs, or after a rotation a crash interrupted: the new key. The next credential operation finishes or undoes that rotation, whichever matches the store on disk, and removes it. Back it up with the key file when it is present.                                                                                                                                                                                                                 |
| `DATA_DIR/mcp_creds_store.lock`                                                  | The lock every credential read and write takes, credentials and proxmox alike. Transient; one a crashed process left behind is broken once its process is gone, or after two minutes. `mcp_creds_store.lock.break-*` and `mcp_creds_store.lock.stale-*` beside it exist only while that happens; a later credential operation removes any that a crash left.                                                                                                                                         |
| `DATA_DIR/mcp_creds_key.superseded-*`, `DATA_DIR/mcp_creds_key.next.discarded-*` | Keys an interrupted rotation's recovery set aside instead of deleting: the previous key when the rotation was completed, the unused new key when it was undone. Each is as sensitive as the key file. `scripts/creds-store.js` lists and deletes them ([Old key files and backups](#old-key-files-and-backups)); stderr reports any value the current key cannot read.                                                                                                                               |
| `DATA_DIR/mcp_creds_store.json.backup-*`                                         | The store as it was before a migration, mode `0600`. It is as sensitive as the store.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `DATA_DIR/mcp_creds_audit.log`                                                   | The credential audit log, and its rotated files `.1` to `.5` ([Audit logs](#audit-logs)).                                                                                                                                                                                                                                                                                                                                                                                                            |
| `DATA_DIR/mcp_memory.db`, with `mcp_memory.db-wal` and `-shm`                    | The memory-cmdb database, in plaintext, opened and read into memory once, at memory-cmdb's first use. Every `mcp_od_memory_set` and `mcp_od_memory_merge` writes the one key it changes before it answers. If the database refuses, the call is an error, the value stays in memory, and the next write, `mcp_od_memory_save` or `MEMORY_AUTO_SAVE`, on an interval, tries again. `mcp_od_memory_clear` empties the database as well as the process's copy (`plugins/src/memory-cmdb/src/store.ts`). |
| `DATA_DIR/plugin-staging/`                                                       | Where a plugin archive unpacks during an install. Transient and swept at startup, so a backup can leave it out.                                                                                                                                                                                                                                                                                                                                                                                      |
| `PLUGINS_ROOT/.installed/<name>@<version>/`                                      | Each plugin installed from an archive, which runs from this copy ([Where An Installed Plugin Lives](PLUGIN_OPERATIONS.md#where-an-installed-plugin-lives)).                                                                                                                                                                                                                                                                                                                                          |
| `PLUGINS_ROOT/.installed/.claims/`                                               | Claims the server takes on an install directory while it changes it. Transient.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| a plugin an earlier release installed in place from a directory                  | That directory, wherever it is. The plugin runs from it, so back it up with the rest.                                                                                                                                                                                                                                                                                                                                                                                                                |

What the server holds only in memory, and loses at every restart, is listed under
[The shutdown sequence](#the-shutdown-sequence).

A variable can move the plugin database, the memory-cmdb database or the staging directory out of
`DATA_DIR`; [Credential & persistence paths](ENVIRONMENT_VARIABLES.md#credential--persistence-paths)
lists which moves what, and a moved file is backed up from where it is. A backup also needs the
settings that live outside these directories:

- **systemd**: `/etc/mcp-open-discovery/server.env`, which holds `MCP_CREDS_KEY`, the broker
  password in `AMQP_URL` and the OAuth client secret. With `--with-oauth`, also
  `/etc/mcp-open-discovery/keycloak-admin.env`, which holds the Keycloak admin, database, client and
  realm-user passwords that the installer generated. Keycloak's own database has a backup of its
  own ([Backup and restore](KEYCLOAK_PRODUCTION.md#backup-and-restore) in the Keycloak guide).
  `DATA_DIR` is also the home directory of the `mcpod` account, so it holds npm's cache, `.npm`,
  from the installer's builds, which a backup can leave out.
- **Docker**: `docker/.env` and `docker/docker-compose.override.yml`, which `.gitignore` keeps out
  of the repository. The override file holds `MCP_CREDS_KEY` when you set it there. With the
  `oauth` profile, `docker/.env` also holds the Keycloak secrets, and Keycloak's database is backed
  up on its own ([Backup and restore](KEYCLOAK_PRODUCTION.md#backup-and-restore) in the Keycloak
  guide).

### What `MCP_CREDS_KEY` changes

The credential store's key is `MCP_CREDS_KEY` when it is set, and otherwise the key file
`mcp_creds_key` beside the store
([Credential & persistence paths](ENVIRONMENT_VARIABLES.md#credential--persistence-paths)).

- **Unset**, as from source and under Docker by default, the key file sits in `DATA_DIR` with the
  store. A backup that holds both `mcp_creds_store.json` and `mcp_creds_key` holds the secrets in
  effect: anyone with the backup can decrypt every credential. Protect it as you would the
  credentials.
- **Set**, as the Ubuntu installer does in `server.env`, there is no key file. A backup of
  `DATA_DIR` alone cannot decrypt the store, and losing `server.env` loses every secret in it.
  Re-running the installer without that file generates a new key.
- **To move from the key file to `MCP_CREDS_KEY`**, set `MCP_CREDS_KEY` to the base64 encoding of
  the key file's contents (`base64 -w0 mcp_creds_key`). The store stays readable, and the server
  does not read the key file while `MCP_CREDS_KEY` is set. `mcp_od_credentials_rotate_key` then
  refuses to run.
- **Writes are atomic.** The store and the key file are replaced by writing a temporary file
  beside them and renaming it into place, under `mcp_creds_store.lock`, so a crash leaves the old
  file or the new one and two writers cannot lose each other's updates. A rotation writes the new
  key to `mcp_creds_key.next`, then the re-encrypted store, then renames the new key over
  `mcp_creds_key`; a crash at any step resolves on the next credential operation to the key the
  store is actually under.
- **A store restored without its key** cannot be decrypted. With `MCP_CREDS_KEY` unset, the server
  writes a new key file the first time it encrypts or decrypts a secret, and every read of a secret
  then fails with `Unsupported state or unable to authenticate data`. Restore the matching key file
  over the new one, or set the matching `MCP_CREDS_KEY`.

### Protecting the credential store against changes on disk

A store has one of two formats. In the **plain** format each secret is encrypted, and everything else
in a record, such as its `url`, can be changed by anyone who can write the file. In the **bound**
format each secret is tied to its record and field, and each record has a checksum under the key over
all of its fields. A record that was changed outside the server is then not used: the tools say that
it `does not verify`, and `mcp_od_credentials_list` marks it `unverified`.

The server writes the plain format until you migrate the store, because an older `credentials` or
`proxmox` plugin cannot read the bound one. To migrate:

1. Update both plugins, on every server that uses the store, and restart. The built-in ones come with
   the server. If you installed either from an archive, update that copy.
2. Run the migration, as the account the server runs as and with its environment:

   ```bash
   # systemd
   sudo systemd-run --pipe --wait --uid=mcpod --working-directory=/opt/mcp-open-discovery \
     -p EnvironmentFile=/etc/mcp-open-discovery/server.env \
     /usr/bin/node scripts/creds-store.js migrate
   # Docker Compose
   docker compose -f docker/compose.yml exec mcp-server node scripts/creds-store.js migrate
   # from source, in the clone
   DATA_DIR="$PWD/data" node scripts/creds-store.js migrate
   ```

3. Check that the credentials work. Then delete the backup the command named: a copy of the store in
   the plain format, put back under the same key, is accepted. Rotating the key
   (`mcp_od_credentials_rotate_key`) makes every older copy useless. While `MCP_CREDS_KEY` is set that
   tool refuses, so keep older copies out of reach of whoever can write to `DATA_DIR`.

The server can stay up. The migration takes the store's lock, writes a backup beside the store, and
replaces the store in one step. If it cannot read one of the secrets it changes nothing and names the
credential. Run again on a migrated store, it checks every record and changes nothing.

A plugin that is too old for the bound format fails every credential operation with `expected a JSON
object, got an array`, and changes nothing. A `proxmox` plugin from before version 1.1.0 can say that the
credential was not found instead.

To go back, stop the server, put the backup in place of `mcp_creds_store.json`, with the same owner and
mode `0600`, and start it. Credentials added or changed since the migration are not in the backup. It
can only be read with the key it was made under, so go back before you rotate the key.

The format does not show that a record was removed, or that a record or the whole file was put back
from an older copy under the same key. Secrets that very early versions wrote with AES-256-CBC are read
by the migration only. Until then an operation that needs one fails and names the command.

### Old key files and backups

`node scripts/creds-store.js old-files`, run in the same way, lists the keys that rotations set aside
and the backups that migrations made. `purge --older-than-days 30` says which of them it would delete,
and with `--yes` deletes them. A key that a stored secret can still only be read with is kept.

### Files that must be restored together

- **The credential store and its key, from the same backup.** `mcp_od_credentials_rotate_key`
  rewrites both, so a store from after a rotation does not open with a key from before it.
- **The plugin database and `PLUGINS_ROOT/.installed/`, to the same paths.** The database records
  the path of each installed plugin's directory. A row whose directory is missing fails to
  activate with `No plugin root available for <id>`, and at startup the server deletes every
  directory under `.installed/` that the database does not account for
  ([Disk Use And Cleanup](PLUGIN_OPERATIONS.md#disk-use-and-cleanup)).
- **Each database with its own `-wal` file.** Both databases run in SQLite's write-ahead-log mode,
  and recent changes can sit in the `-wal` file rather than the database file. Never combine a
  database file with a `-wal` file from another moment: restore into an emptied directory, so no
  `-wal` file from the replaced state is left behind.

A plugin database restored from before a signing key was revoked trusts that key again; revoke it
again ([Withdrawing Trust In A Key](PLUGIN_OPERATIONS.md#withdrawing-trust-in-a-key)). The
memory-cmdb database can be restored on its own.

### Taking a consistent copy

The simplest consistent copy is taken with the server stopped. Stopping leaves each database and
its `-wal` file in a matching state, and a copy of the directory takes both.

**systemd.**

```bash
sudo systemctl stop mcp-open-discovery
sudo tar -C / --exclude=var/lib/mcp-open-discovery/.npm -cpf /var/backups/mcp-open-discovery.tar \
  var/lib/mcp-open-discovery etc/mcp-open-discovery
sudo systemctl start mcp-open-discovery
```

**Docker.** The server container stops, and a short-lived container copies the two volumes into the
current directory:

```bash
docker compose -f docker/compose.yml stop mcp-server
docker run --rm -v docker_mcp_data:/data -v docker_mcp_plugins:/plugins -v "$PWD":/backup ubuntu \
  tar -cpf /backup/mcp-open-discovery-state.tar -C / data plugins
docker compose -f docker/compose.yml start mcp-server
```

**From source.** Stop the server, then copy `DATA_DIR` and `PLUGINS_ROOT/.installed/`, by default:

```bash
tar -cpf ~/mcp-open-discovery-state.tar -C /path/to/mcp-open-discovery data plugins/.installed
```

### Copying while the server runs

A plain file copy of a running server can take a database and its `-wal` file at different moments.
To copy without stopping, take the two databases with SQLite's online backup and copy the other
files as files. The `better-sqlite3` module in the application tree can take the online backup. Run
it from the application directory, as the account the server runs as, with the data directory and
a destination directory that account can write. Use one apart from `/var/backups/mcp-open-discovery`,
which [push to deploy](#push-to-deploy) keeps for root alone. Under systemd:

```bash
cd /opt/mcp-open-discovery
sudo install -d -o mcpod -m 0700 /var/backups/mcp-open-discovery-online
sudo -u mcpod node -e "const D=require('better-sqlite3');(async()=>{for(const f of ['plugin_store.db','mcp_memory.db']){const db=new D(process.argv[1]+'/'+f,{fileMustExist:true});await db.backup(process.argv[2]+'/'+f);db.close()}})()" \
  /var/lib/mcp-open-discovery /var/backups/mcp-open-discovery-online
```

From source, run the `node` line from the clone with your own `DATA_DIR` and destination. Each copy
is a complete database file with no `-wal` file. Drop `mcp_memory.db` from the list on a server
where memory-cmdb has never written. Then copy `mcp_creds_store.json`, `mcp_creds_key` when it
exists, `mcp_creds_audit.log` with its rotated files, and `PLUGINS_ROOT/.installed/`, while no one rotates the credential
key.

### Restoring

Restore into emptied directories, with the server stopped, then start it.

**systemd, on the same host.**

```bash
sudo systemctl stop mcp-open-discovery
sudo rm -rf /var/lib/mcp-open-discovery
sudo tar -C / -xpf /var/backups/mcp-open-discovery.tar
sudo systemctl start mcp-open-discovery
```

**systemd, on a new host.** Copy the archive to `/var/backups/mcp-open-discovery.tar`. With
`--with-oauth`, first put back the Keycloak secrets file: every installer run, `--no-start`
included, starts Keycloak, and its first start creates Keycloak's database with the password in
that file, or with a new one when the file is missing:

```bash
sudo tar -C / -xpf /var/backups/mcp-open-discovery.tar etc/mcp-open-discovery/keycloak-admin.env
```

Then run the installer with the options of the original install and `--no-start`, extract the
archive as above, and run the installer again with the original options. The second run keeps the
restored `server.env` and its key, sets the broker account's password from its `AMQP_URL`, gives
`DATA_DIR` back to `mcpod`, and starts the service
([Running it again](INSTALL.md#running-it-again)). With `--with-oauth`, restore Keycloak's database
dump once Keycloak is up ([Backup and restore](KEYCLOAK_PRODUCTION.md#backup-and-restore)).

**Docker.**

```bash
docker compose -f docker/compose.yml stop mcp-server
docker run --rm -v docker_mcp_data:/data -v docker_mcp_plugins:/plugins -v "$PWD":/backup ubuntu \
  bash -c 'shopt -s dotglob && rm -rf /data/* /plugins/* && tar -xpf /backup/mcp-open-discovery-state.tar -C /'
docker compose -f docker/compose.yml start mcp-server
```

On a new host, start the stack once with `npm run docker:up` to create the volumes, then run the
three commands above.

After a restore, `/health` should count the plugins and tools you expect. Reading one stored
credential with `mcp_od_credentials_get` confirms that the key matches the store: the call decrypts
the secrets, and fails if it cannot, although it returns them masked.

## Upgrading

### Before you upgrade

- **Take a backup** ([Taking a consistent copy](#taking-a-consistent-copy)). The server changes the
  plugin database in place and has no way back to an earlier schema, so returning to an earlier
  release means restoring that backup with the earlier release's tree.
- **Read what changed.** [CHANGELOG.md](../CHANGELOG.md) describes each release, and
  [Upgrading](UPGRADING.md) what a deployment changes when a release renames a name it depends on,
  such as the AMQP exchange or the Keycloak realm. The generated
  [tool reference](reference/TOOLS.md) and [plugin reference](reference/PLUGINS.md) describe the
  tree they are in, so `git diff <current> <new> -- docs/reference/` lists every tool, plugin and
  plugin variable that changed between two versions of the repository.
- **Compare the built-in plugins' versions.** The plugin reference gives each built-in's version,
  and `mcp_od_registry_list_plugins` gives the running server's. When a release changes a
  built-in's version, an existing plugin database keeps serving the built-in under the old version's
  id, and lists the new one as `error` with `Tool <name> is already registered`.
  [Troubleshooting](TROUBLESHOOTING.md#after-an-upgrade-a-built-in-is-listed-as-error-with-tool-name-is-already-registered)
  says how to move to the new one.

The server's version is `version` in `/health`, and `serverInfo.version` in the answer to a stdio
client's `initialize`. Keycloak, under the `oauth` profile or the installer's `--with-oauth`, is
upgraded on its own, with a backup of its database first
([Upgrading Keycloak](KEYCLOAK_PRODUCTION.md#upgrading-keycloak)).

### From source

```bash
git pull
npm ci
npm run build
```

Stop the server before `npm ci`, which replaces `node_modules`, and start it again after the build.
`npm run build` also rebuilds the built-in plugins, which the `start*` scripts do not
([From source](INSTALL.md#from-source)). A client that launches the server over stdio starts the
new build at its next connection. After a Node.js upgrade, run `npm ci` again so the native SQLite
addon matches
([Troubleshooting](TROUBLESHOOTING.md#the-server-stops-at-startup-with-node_module_version-or-could-not-locate-the-bindings-file)).

### The published image

Replace `compose.release.yml`, and `compose.nmap.yml` if you use it, with the files of the new release,
check its image, and change `MCP_IMAGE_TAG` in `.env` if you set it
([The published image](INSTALL.md#the-published-image)). Then start it with the command you used before:

```bash
docker compose -f compose.release.yml up -d --wait
```

It downloads the new image and recreates the container. The volumes, and with them `DATA_DIR` and
`PLUGINS_ROOT`, carry over.

### Docker Compose

The image is built from the repository, so an upgrade is a new checkout and a rebuild:

```bash
git pull
npm run docker:rebuild:server
```

`docker:rebuild:server` rebuilds the image and recreates only `mcp-server`. The volumes, and with
them `DATA_DIR` and `PLUGINS_ROOT`, carry over. With an override file, name both files instead
([Overrides](INSTALL.md#overrides)):

```bash
docker compose -f docker/compose.yml -f docker/docker-compose.override.yml up -d --build --no-deps mcp-server
```

### Ubuntu with systemd

Update the checkout the installer runs from, and run it again with the options of the original
install:

```bash
git pull
sudo ./scripts/install_ubuntu.sh <original options>
```

With `--clone`, the installer fetches `--ref` from `--repo` instead of copying the checkout
([Options](INSTALL.md#options)). A run:

- **replaces the application tree** in `/opt/mcp-open-discovery` with one it builds beside it, from
  the files git tracks in the checkout or in what it fetched. Anything added to
  `/opt/mcp-open-discovery` by hand is removed. The new tree is root's, whoever owned the old one. A
  build that fails leaves the old one in place, with the service running;
- **keeps every value already in `server.env`**, generated secrets included, and names each key it
  kept ([Running it again](INSTALL.md#running-it-again));
- **leaves `DATA_DIR`'s contents alone**: it creates the directories it needs and gives
  `/var/lib/mcp-open-discovery` to `mcpod` with mode `0750`;
- **rewrites the unit file** from the script. Local changes belong in a drop-in
  (`sudo systemctl edit mcp-open-discovery`), which a run leaves in place;
- **restarts the service** and waits for `/health`, unless given `--no-start`.

After an `apt` upgrade of `nodejs`, run the installer again so that it rebuilds the native SQLite
addon.

### Push to deploy

A host the Ubuntu installer set up can take each release as a `git push` instead of an installer
run: you push a release tag to a repository on the host, and a hook there builds that tag, switches
to it and checks it. Nothing between your machine and the host is involved: the host fetches from
no forge and holds no forge credential, and the path is `git` over SSH.

It deploys the application tree only. It does not change `server.env`, the unit file, RabbitMQ or
Keycloak; a release that changes one of those still needs the installer run
[above](#ubuntu-with-systemd), which [Upgrading](UPGRADING.md) says when it applies.

**Setting it up, once.** On the host, as root, from a checkout or an unpacked copy of this
repository, with the public half of the SSH key you will push with:

```bash
sudo ./scripts/deploy/setup-push-deploy.sh --authorized-key release.pub
```

It creates:

- an account, `oddeploy`, whose login shell is `git-shell` and whose one key is the one you gave. It
  can receive a push and do nothing else;
- a bare repository it owns, `/srv/od-deploy/mcp-open-discovery.git`, with a root-owned `hooks`
  directory, so a push cannot replace the hook. It refuses a push that rewinds or deletes a branch,
  and checks every object it receives (`receive.denyNonFastForwards`, `receive.denyDeletes`,
  `receive.fsckObjects`; git applies the first two to branches only);
- `/usr/local/sbin/od-deploy`, and one `sudoers` rule that lets `oddeploy` run
  `/usr/local/sbin/od-deploy-push`, which accepts one release tag and passes it to `od-deploy`.
  `--allow-older` and `--rollback` stay root's. No environment variable of the caller reaches either
  command: the rule sets `env_reset`, and both commands ignore what they are given.

Run it again to change the key, or after a release changes `scripts/deploy/`: `od-deploy` and the
hook are copies that root installed, and a push does not update them. Whoever can push decides what
the `mcpod` account runs, and that must not extend to what root runs. For the same reason the setup
refuses to install from files that belong to `mcpod`; run it from a checkout of your own.

**Settings.** The paths, names and limits of `od-deploy` have defaults that fit what the installer
sets up. To change one, give it a line `NAME=value` in `/etc/mcp-open-discovery/od-deploy.conf`,
owned by root and writable by nobody else. The names are at the top of `scripts/deploy/od-deploy.sh`,
such as `OD_KEEP`, the number of previous releases kept, and `OD_HEALTH_TRIES`. The file is read, not
run, and a line that is not a setting stops the deploy. `od-deploy --config <file>` reads another
file in its place. Variables of those names in the environment have no effect.

**Releasing.** On the machine you release from, add the host as a remote, once, then push `main` and
a tag that names a commit on it:

```bash
git remote add deploy oddeploy@<host>:/srv/od-deploy/mcp-open-discovery.git
git tag -a v1.0.0-beta.2 -m 'v1.0.0-beta.2'
git push deploy main v1.0.0-beta.2
```

A release tag is `v` and a digit, then letters, digits, `.`, `+` and `-`. A push of branches alone
deploys nothing, and neither does a deleted tag. Two release tags in one push deploy neither, because
which one should be live is not the hook's decision. The output of the deploy is the output of the
push, and its last line says how it ended. `git push` itself reports success either way: git writes
the refs before the hook runs and ignores the hook's exit status.

**What a deploy does**, in order:

1. It refuses a tag that is not on `main`, and a tag older than the live release: one whose commit
   the live commit already contains. Only root on the host can deploy an older tag, with
   `od-deploy --allow-older <tag>`. It also refuses when the filesystem that holds
   `/var/backups/mcp-open-discovery` has no room for a copy of `/var/lib/mcp-open-discovery`, which
   step 3 takes with the service stopped, and it refuses a commit that tracks a symbolic link.
2. It builds the tag in `/opt/mcp-open-discovery.new-<commit>`, from `git archive`, unpacked as
   `oddeploy` rather than root, with `npm ci`, `npm run build` and `npm prune --omit=dev` as `mcpod`,
   each in a sandboxed transient systemd unit of its own, as **How the build is confined** below
   says. The live release keeps serving, and a build that fails, or a unit systemd does not start,
   leaves the host as it was.
3. It stops the service and ends whatever the `mcpod` account still runs outside it, which stopping
   the service does not reach. Then it copies
   `/var/lib/mcp-open-discovery` and `server.env` to
   `/var/backups/mcp-open-discovery/<time>-<commit>/`, renames the live tree to
   `/opt/mcp-open-discovery.prev-<time>` and the new one into place, and starts the service. The
   server is down for these seconds. `docker/.env`, which the installer writes for Keycloak and git
   does not track, goes along into the new tree. If one of these steps fails before the new release starts (a
   full disk, a rename that fails), it puts the previous tree and its record back, removes the
   partial state copy, and starts the previous release. The new tree becomes root's in this step, when
   nothing of the `mcpod` account runs any more, so the service only reads what it runs. A start that systemd reports as failed is
   handled as in step 4, because the new release may already have changed the state.
4. It waits for `/health` to report `healthy` and the new tree's version. It asks where the service
   listens: the address and port in `server.env` (`HTTP_HOST`, and `HTTP_PORT` or `PORT`, which the
   installer's `--bind` and `--port` set), on loopback when the address is unset or `0.0.0.0`, and
   it refuses at step 1 a `server.env` it cannot make a URL from. It tries 45 times, 2 seconds apart,
   and gives each try 5 seconds, so it waits at least 90 seconds and at most about 5 minutes before
   it gives up. If it does not see the new version, it stops the service, puts the previous tree
   and the copied state back, starts that, and leaves the tree that failed in
   `/opt/mcp-open-discovery.withdrawn-<time>`. The state is put back because a server changes its
   plugin database in place when it starts ([Before you upgrade](#before-you-upgrade)). A release in
   which some plugins fail still reports `healthy`, so it stays live. After a deploy, look in the log
   for `Plugin failed to activate at boot`.

The deployed commit is in `/opt/mcp-open-discovery/REVISION`, and in root's own record,
`/var/lib/od-deploy/live-commit`, which is the one the older-tag check reads. When the two disagree,
because something else replaced the tree (an installer run replaces it, drops `REVISION` and leaves
the record), `od-deploy` refuses every tag, the recorded one included, until root has checked what
is live and runs `od-deploy --allow-older <tag>`. Each run's output is also kept in
`/var/log/mcp-open-discovery-deploy/`, and a deploy carries on when the connection that started it
drops. One previous tree and one state copy are kept, and each deploy removes the older ones. Only
directories named `<time>-<commit>` count as state copies, so a backup of your own in
`/var/backups/mcp-open-discovery` stays. The
build needs the npm registry ([Network access](INSTALL.md#network-access)).

| Last line of the push                     | Status | What happened                                                                         |
| ----------------------------------------- | ------ | ------------------------------------------------------------------------------------- |
| `OK, <tag> is live`                       | 0      | the tag is live, or already was                                                       |
| `REFUSED or failed before the switch`     | 1      | refused, the build failed, or no room for the state copy; nothing touched             |
| `FAILED and ROLLED BACK`                  | 2      | it did not start, was not healthy, or the switch failed; the previous release is live |
| `FAILED, and the rollback is NOT healthy` | 3      | the previous release did not come back; the journal says why                          |

**How the build is confined.** The build runs pushed code: `npm ci` runs the install scripts of
every dependency, development ones included, and `npm run build` runs the release's own. `od-deploy`
runs each of the three steps with `systemd-run --wait --pipe --collect` as `mcpod`, in the new tree,
and gives the unit the service unit's sandbox, tightened where a build needs less:

- the filesystem is read-only (`ProtectSystem=strict`) except for the new tree and the build's home,
  `/var/cache/od-deploy/build-home` (`ReadWritePaths=`). The build cannot change the live tree, the
  tree kept for `--rollback` or anything else on the host;
- `/var/lib/mcp-open-discovery` and `server.env` are not there at all (`InaccessiblePaths=`): the
  server's state and secrets are not the build's to read;
- home directories are hidden, and `/tmp` and `/dev` are its own (`ProtectHome=yes`,
  `PrivateTmp=yes`, `PrivateDevices=yes`);
- it has no capabilities and cannot gain one (`NoNewPrivileges=yes`, an empty
  `CapabilityBoundingSet=`). The service keeps `CAP_NET_RAW` and `CAP_NET_ADMIN` for `nmap`;
- it keeps the network, because `npm ci` needs the registry, with the service's socket families
  except `AF_PACKET`;
- it has the service's kernel, namespace, personality and realtime restrictions.

The build's home holds npm's cache and `node-gyp`'s, and npm reads `~/.npmrc` there. It is not
`/var/lib/mcp-open-discovery`, because the running server can write that, and what `node-gyp` finds
in its cache is used as it is. `/var/cache/od-deploy` is root's, so
`mcpod` cannot put a link in its place, and the service's own unit cannot write it. The first
deploy fills the cache from the registry.

The unit's environment is systemd's, with `HOME` set to the build's home and the SQLite addon set to
be [compiled](INSTALL.md#a-native-addon), and its output is the
deploy's output. systemd ends whatever a step leaves running when the step ends. A step that fails,
or a unit systemd does not start, ends the deploy with status 1, and the log names the step and its
status. `setup-push-deploy.sh` refuses a host without `systemd-run`.

**Going back.** `od-deploy --rollback`, as root on the host, restores the tree and the state the last
deploy replaced, which loses what the server stored since. It works once per deploy. To run a
deploy again, for a tag the host already has, run `od-deploy <tag>` there: pushing a tag the
repository already has starts nothing.

**Requiring signed tags.** Give the setup an allowed-signers file, in the format `ssh-keygen` and
git use, and `od-deploy` refuses a tag that carries no SSH signature from a key in it, or that was
signed under another name:

```bash
echo "release@example.com namespaces=\"git\" $(cat signing-key.pub)" > signers
sudo ./scripts/deploy/setup-push-deploy.sh --allowed-signers signers
```

The file is installed as `/etc/mcp-open-discovery/deploy-allowed-signers`, which root owns, so the
account that receives pushes cannot add a key to it. Sign with
`git -c gpg.format=ssh -c user.signingkey=signing-key.pub tag -s <tag>`. Without the file, any
release tag on `main` deploys, and the push key is the only control.

### What happens to the plugin database and the plugins

- **The plugin database** is opened at each start. Tables that do not exist are created, and
  columns a release adds are added to existing tables (`getDb` in `src/plugins/db/plugin-db.ts`).
  Nothing is dropped.
- **Built-in plugins** load from the new tree's `plugins/src`. At each start the server installs
  any built-in that has no row for its name and version, rewrites the stored manifest of one whose
  manifest changed, recorded as `builtin_refreshed` in the plugin audit log
  ([Auditing Installed Plugins](PLUGIN_OPERATIONS.md#auditing-installed-plugins)), and activates
  each one that is not active. A built-in whose version changed therefore gets a row of its own
  beside the earlier version's active row, and both activate: that is the startup failure
  [Before you upgrade](#before-you-upgrade) warns of.
- **Installed plugins** are not changed by a server upgrade. Their rows and directories stay, and
  they are activated at startup as at any restart; one that fails to activate does not stop the
  start. [Updating And Rolling Back](PLUGIN_OPERATIONS.md#updating-and-rolling-back) covers
  updating them.
