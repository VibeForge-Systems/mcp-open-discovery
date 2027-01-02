# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Breaking changes

- **The credential store refuses what it cannot vouch for.**
  [Upgrading](docs/UPGRADING.md#the-credential-store) says what to do about each.
  - `MCP_CREDS_KEY` must be one key in base64 and nothing else. A value with quotes, a comment or a
    stray character used to be read without them. The `credentials` and `proxmox` plugins no longer
    start with one.
  - Secrets in the AES-256-CBC format of very early versions are read by
    `scripts/creds-store.js migrate` only.
  - The key is not rotated while a stored secret cannot be read, as before, and the error now names the
    credential.
- **`docker/compose.yml` runs Keycloak 26.8.4** (was 26.3.2). A realm set up by an earlier release has to
  be **provisioned once more before the new Keycloak starts**, or every token is refused:
  `node scripts/keycloak-realm.js provision`. The installer does it for you. Keycloak migrates its database,
  so back it up first. [Upgrading](docs/UPGRADING.md#keycloak-268) has the steps.
- **The lab profiles run RabbitMQ 4.3, Zabbix 8.0 and Alpine 3.25** (were 3.13, 6.4 and 3.24).
  [Upgrading](docs/UPGRADING.md#the-lab-services) says how to keep data you have in them.
- **Public names drop the internal `-3` suffix.** The defaults change; a deployment that sets these
  variables keeps its values. [Upgrading](docs/UPGRADING.md) lists what a deployment changes.
  - The AMQP exchange is `mcp-open-discovery.notifications` (`AMQP_EXCHANGE`, was
    `mcp-open-discovery-3.notifications`), so clients publish to
    `mcp-open-discovery.notifications.mcp.routing`. The queue prefix is
    `mcp-open-discovery.discovery` (`AMQP_QUEUE_PREFIX`, was `mcp-open-discovery-3.discovery`).
  - The Keycloak realm in `docker/keycloak-realm.json`, the installer and the `OAUTH_REALM` default
    is `mcp-open-discovery` (was `mcp-open-discovery-3`), and so is its client, the
    `OAUTH_CLIENT_ID` default. The issuer and every endpoint URL change with the realm, so OAuth
    clients registered against the old realm must be re-registered.
  - The server's `serverInfo.name` and its MCP logger name are `mcp-open-discovery` (was
    `mcp-open-discovery-3`).
  - The redeploy scripts name the Compose project `mcp-open-discovery` (was
    `mcp-open-discovery-3`), which prefixes its volumes. Set `COMPOSE_PROJECT_NAME` to the old name
    to keep an existing stack's volumes.
  - The npm package is `@vibeforge-systems/mcp-open-discovery` (was `mcp-open-discovery-3`).
  - The image `docker/compose.yml` builds is `vibeforgesystems/mcp-open-discovery`, tagged with the
    product version (was `vibeforgesystems/mcp-open-discovery-3.0-server:alpha`).
- **A launch outside a container serves stdio only, on a loopback HTTP host, and a loopback bind
  checks `Host` and `Origin`.** With `TRANSPORT_MODE` unset, the server outside a container serves
  `stdio` (was `stdio,http` without a terminal), and `HTTP_HOST` defaults to `127.0.0.1` there (was
  `0.0.0.0`). The image keeps `http,amqp` on `0.0.0.0`. On a loopback bind the HTTP transport
  answers `403` to a request whose `Host` or `Origin` names a host other than `localhost`,
  `127.0.0.1` or `[::1]`, which closes DNS rebinding. The new `HTTP_ALLOWED_HOSTS` and
  `HTTP_ALLOWED_ORIGINS` replace those lists on any bind. Loopback is the address the socket bound, so `127.1` or a name that resolves to
  loopback counts. The Ubuntu installer writes `HTTP_ALLOWED_HOSTS` for a loopback `--bind` with
  `--public-url`. [Upgrading](docs/UPGRADING.md#the-bare-launch-defaults-and-the-host-and-origin-checks)
  lists who has to change something.
- **The server does not start open, or with a token check left off, unless a setting says so.**
  [Upgrading](docs/UPGRADING.md#who-can-reach-the-server-and-how-a-token-arrives) lists each deployment
  this changes and the setting that restores the old behaviour.
  - With OAuth off, a bind wider than loopback needs `HTTP_ALLOW_UNAUTHENTICATED=true`. The image binds
    `0.0.0.0` and does not set it, so `docker run` without OAuth stops with an error that names it.
  - `docker/compose.yml` publishes ports `6270` and `5672` on `127.0.0.1` (was every interface).
    `MCP_PUBLISH_ADDRESS` and `AMQP_PUBLISH_ADDRESS` publish them elsewhere.
  - The Ubuntu installer binds `127.0.0.1` without `--with-oauth` (was `0.0.0.0`). A re-run keeps the
    bind `server.env` has.
  - With OAuth on, `OAUTH_AUDIENCE` and `OAUTH_AUTHORIZATION_SERVER` are required.
    `OAUTH_ALLOW_ANY_AUDIENCE=true` and `OAUTH_VALIDATE_ISSUER=false` waive them. A token without `iss`
    is refused unless `OAUTH_ALLOW_MISSING_ISSUER=true`.
  - With OAuth on, HTTPS is required on every bind but loopback, whatever `NODE_ENV` says.
    `OAUTH_REQUIRE_HTTPS` decides it when set, and `false` accepts tokens over plain HTTP. On a loopback
    bind, a request that a proxy passed on needs `X-Forwarded-Proto: https`.
  - A request that carries an `Origin` header is refused on a bind wider than loopback unless
    `HTTP_ALLOWED_ORIGINS` lists the origin. `HTTP_ALLOWED_HOSTS=*` no longer turns the `Origin` check
    off, and `Access-Control-Allow-Origin` echoes the allowed origin. `HTTP_ALLOWED_ORIGINS=*`
    accepts any origin and answers `*`.
  - AMQP does not start on the broker's `guest` login unless `AMQP_ALLOW_GUEST_LOGIN=true`.
  - Only the image's own `DOCKER_CONTAINER` selects the container defaults. In a toolbox, a distrobox or
    another image, a server without `TRANSPORT_MODE` serves stdio only.
  - `OAUTH_PROTECTED_ENDPOINTS` is gone. It changed what `/health` reported and protected nothing;
    `oauth.protectedEndpoints` now lists the path that needs a token, and is empty with OAuth off.
- **`/health` sends its details to callers on the same host or with a token.** Anyone else, a proxy or
  tunnel on the same host included, is sent `{"status":"healthy"}`. A monitor on another host that reads
  other fields needs a token, or has to run on the server's host; under Docker, inside the container.
  AMQP errors in it are one of a fixed set of words, and `GET /` no longer names the version
  ([Upgrading](docs/UPGRADING.md#limits-on-requests-tokens-and-sessions)).
- **A `POST /mcp` body over 1 MiB is answered `413`** (was 10 MB). `HTTP_MAX_BODY_BYTES` sets the limit.
- **Requests in progress are limited.** Past 256 `POST /mcp` requests at once, or 64 without a session,
  one more is answered `503`. `HTTP_MAX_CONCURRENT_REQUESTS` and `HTTP_MAX_STATELESS_REQUESTS` set the
  limits, and `0` turns one off.
- **Every tool call needs a permission level: look, use or manage.** Until now every accepted caller could
  call every tool. `MCP_TOOL_LEVELS=off` restores that. [Who can call
  tools](docs/SECURITY_MODEL.md#who-can-call-tools) lists the level of every built-in tool, and
  [Upgrading](docs/UPGRADING.md#permission-levels) says what each deployment does.
  - With OAuth, the token's scopes decide, at every call: `mcp:read` looks, `mcp:tools` uses and `mcp:admin`,
    a new scope, manages. **Nobody can manage plugins or credentials over HTTP until the realm has been
    provisioned once more**: `node scripts/keycloak-realm.js provision`. It adds the roles `mcp-admin`, for
    `mcpuser` or the account `--grant-admin` names, and `mcp-viewer`. Connected apps need no new sign-in.
    Then set `OAUTH_SUPPORTED_SCOPES` to advertise `mcp:admin`, so that apps which connect later get it.
  - Another authorization server has to issue `mcp:admin` to the accounts that manage.
  - AMQP callers have use. `AMQP_MAX_LEVEL=manage` restores the old behaviour.
  - HTTP callers without OAuth have use, except a caller on the same host as a server bound to loopback.
    `HTTP_UNAUTHENTICATED_LEVEL=manage` restores the old behaviour, under Docker Compose too.
  - The tools of an installed plugin need use, and `toolLevels` in its manifest can raise one to manage.
  - A refused call is a tool error with the code `insufficient_scope`, and the plugin audit log records it as
    `tool_call_refused`.
- **The plugin manifest schema's `$id`** is
  `https://www.mcp-open-discovery.org/schemas/mcp-plugin.schema.v2.json` (was on
  `mcp-open-discovery.io`), and the project website serves the schema at that URL. Manifests
  validate as before, whatever URL their `$schema` names.
- **Plugin `dist.hash` is `mcpod-dist-v2`**, and the `sha256:<hex>` format is refused everywhere
  with `DIST_HASH_V1`, with no transition window. Every plugin that is not a built-in has to be
  re-hashed and re-signed by its publisher, then removed and installed again; the built-ins carry
  the new format, and their stored rows are rewritten at the first boot.
  [Moving to mcpod-dist-v2](docs/UPGRADING.md#moving-to-mcpod-dist-v2) is the procedure.
  - The value is the SHA-256 of a canonical list of every file under `dist/`, with its content
    SHA-256, size and path, sorted by the bytes of the path. The signature still covers the
    `dist.hash` string, so no signature made over a `sha256:` value verifies.
  - A bundle holds `mcp-plugin.json` and `dist/` only. Anything beside them, a name under `dist/`
    that starts or ends with `.` or uses a character outside `[A-Za-z0-9._@+-]`, two names that
    differ only in case, a symbolic link, an empty directory and an archive entry whose size or
    CRC does not match are each refused with their own code. See
    [Bundle Layout](docs/PLUGIN_AUTHORING.md#bundle-layout).
  - `manifest.entry` must name a file in `dist/`, and `sbom.path` must start with `dist/`.
  - `mcp_od_store_verify` and `mcp_od_store_rescan` compare the two values exactly and report a
    `code` with `match: false`; a row under the old format reads `v1 dist hash: re-sign needed`.
- **The credentials and Proxmox tools are stricter about where a secret goes.** Existing stores keep
  working. [Upgrading](docs/UPGRADING.md#stored-credentials-and-the-proxmox-tools) lists what to
  check.
  - `mcp_od_credentials_get` no longer takes `reveal`, and always masks secrets, as `********`. The
    new tool `mcp_od_credentials_reveal` returns them, and exists only when `MCP_CREDS_ALLOW_REVEAL`
    is on. It is off by default.
  - `mcp_od_credentials_update` needs every stored secret in the same call when it changes where the
    credential is sent, or turns `verify_ssl` off. An empty string removes a secret.
  - A Proxmox tool called without `creds_id` is refused when more than one stored credential is for
    Proxmox, and lists their ids. It used the first one.
  - A Proxmox tool uses a credential only when it names port 8006, or has `proxmox` in its id or
    notes. A port written in the `url` is always used, `443` included.
  - A new `url` must be `https://` without a user name or password. A new id is 1 to 128 letters,
    digits and `. _ : @ -`, starting with a letter or digit. Field lengths are limited, and a store
    holds at most 1,000 credentials.
  - `realm:` and `verify_ssl:false` in a credential's notes are no longer settings. In a record
    written before this release they become the `realm` and `verify_ssl` fields.
- **The nmap, snmp and net-utils tools check their input and limit what one call can do.**
  [Upgrading](docs/UPGRADING.md#the-network-tools) lists what to check.
  - A host, scan target, port list, interface name or OID that is not in its own format is refused.
    Characters used to be removed from it, which could turn it into another target.
  - One nmap call covers at most 4,096 addresses (`MCP_OD_MAX_SCAN_ADDRESSES`), at most 8 scans run at
    once, and `timing_template` 5 needs `MCP_OD_NMAP_ALLOW_T5`.
  - SNMP results carry numeric OIDs and values whatever MIBs are installed, except in
    `mcp_od_snmp_table`, whose columns come from the MIB. Text has no quotes around it. Requests still
    take names.
  - SNMPv3 options that do not fit together are refused, and `securityLevel` sets the level. SNMP
    timeouts are 1 to 60 seconds, retries 0 to 5, and one call takes at most 100 OIDs.
  - `mcp_od_snmp_discover` and `mcp_od_snmp_network_topology` refuse a range larger than a /24, unless
    `MCP_OD_MAX_SNMP_DISCOVERY_ADDRESSES` allows more, up to 4,096 addresses. They searched its first 254
    addresses and did not say so.
  - An nmap or SNMP result is at most 4 MiB long, and says when it was cut. `MCP_OD_MAX_RESULT_BYTES`
    changes that.
  - `mcp_od_net_wget` returns at most 2 MiB and follows `max_redirect` exactly.

- **The host and the compose stack give away less by default.**
  [Upgrading](docs/UPGRADING.md#host-and-compose-hardening) lists what to check and the setting that
  restores each.
  - A RabbitMQ that the Ubuntu installer installs listens on loopback and has no `guest` account.
    `--amqp-bind` opens it, with TLS when `--amqp-tls-cert` and `--amqp-tls-key` are given. A broker
    that was there keeps both, and the run warns.
  - The installer removes the file capabilities it used to set on `/usr/bin/nmap`. The service has its
    own, so its scans work as before.
  - The systemd unit sets `NoNewPrivileges`, `UMask=0077` and `TasksMax=512`.
  - Every compose service has a memory and a process limit, and all but `mcp-server` have
    `no-new-privileges`. `MCP_MEM_LIMIT` and `MCP_PIDS_LIMIT` set those of the server.
  - The shipped Keycloak realm has brute-force protection on, and its `mcp-open-discovery` client takes
    no passwords and no browser sign-in. Keycloak does not start under compose while
    `MCP_OAUTH_CLIENT_SECRET` or `MCP_REALM_USER_PASSWORD` is empty.
  - `npm install` no longer arms the git hooks. `npm run hooks:install` does.
- **Discovery claims are exported only where the operator said, and kept only as far as the server can
  vouch for them.** [Upgrading](docs/UPGRADING.md#discovery-claims) lists what to check.
  - With `CLAIMS_ENABLED` on, an `http` collector on a host other than loopback stops the start, unless
    `CLAIMS_ALLOW_INSECURE_HTTP=true`. So do a scheme other than `http` and `https`, and a
    `CLAIMS_EXPORT_TIMEOUT_MS` that is not a whole number from 100 to 300000. A redirect from the
    collector is a failure.
  - `mcp_od_zabbix_host_discover` makes no claims from a server the caller named, unless
    `CLAIMS_ALLOW_CALLER_SOURCES=true`. The claims then carry that server's origin.
  - The server computes each claim's id, so the id of the same content changes once. A claim whose
    times are more than 60 seconds outside the call that produced it is refused, and so is one over
    65,536 bytes. Confidence is at most 0.9.

- **openapi-bridge checks each spec, and the Zabbix tools refuse input they used to ignore.**
  [Upgrading](docs/UPGRADING.md#the-openapi-bridge-and-the-zabbix-tools) lists what to check, and
  [openapi-bridge specs](docs/ENVIRONMENT_VARIABLES.md#openapi-bridge-specs) the settings.
  - A spec with `upstreamAuth` needs `baseUrl`, and `https` unless `allowHttp` is set. A credential
    variable that is not set is an error.
  - A path parameter with a slash is refused unless the spec sets `allowSlashInPathParams`, and an
    empty one, `.` or `..` always is. A redirect is returned and not followed.
  - A Zabbix host filter that matches nothing is an error in every tool, a time that cannot be read is
    an error, and `limit` is a whole number from 1 to 10,000. `mcp_od_zabbix_get_metrics` refuses
    `timeFrom` and `timeTill`, which it never applied.

- **memory-cmdb limits what it stores, answers a query in pages, and imports one file only.**
  [Upgrading](docs/UPGRADING.md#the-cmdb-memory) lists what to check.
  - New limits, each with a variable: 256 KiB for one item (`MEMORY_MAX_VALUE_BYTES`), 10,000 items
    (`MEMORY_MAX_ITEMS`) and 256 MiB in all (`MEMORY_MAX_TOTAL_BYTES`). What is stored already stays
    readable.
  - `mcp_od_memory_query` returns up to 100 items, or `limit`, at most 1,000, and ends an answer at
    about 1 MiB. `count` is still every match, and `nextOffset` is the `offset` of the next page.
  - `mcp_od_memory_migrate_from_filesystem` takes no `oldDataPath`. It reads
    `DATA_DIR/memory_data.json`, and imports all of it or nothing.
  - `mcp_od_memory_rotate_key`, which only refuses, takes no `newKey`, and its unused table is
    removed from the database.
  - The keys `__proto__`, `constructor` and `prototype` are refused, and so is a value nested more
    than 100 levels deep or a pattern that would take too much work over the stored keys.
  - Answers hold compact JSON, without indentation.

- **A plugin install checks where it reads from, and what the bundle says about itself.** Installed
  plugins keep working. [Upgrading](docs/UPGRADING.md#what-a-plugin-install-reads-and-accepts) lists
  who has to change something.
  - A URL install needs `https` (`PLUGIN_ALLOW_INSECURE_DOWNLOAD` allows `http`), and an address on the
    public internet. `PLUGIN_DOWNLOAD_PRIVATE_HOSTS` names the private hosts to allow, which a
    marketplace on your own network needs. Up to five redirects are followed, each held to the same
    rules.
  - A download connects directly even when `HTTPS_PROXY` is set. `PLUGIN_DOWNLOAD_USE_PROXY` sends it
    through the proxy, as before.
  - A download has five minutes in all (`PLUGIN_DOWNLOAD_TIMEOUT_MS`). Three run at a time, and another
    is refused with `DOWNLOAD_BUSY`.
  - `PLUGIN_MAX_DOWNLOAD_BYTES` is a plain number of bytes, at most 512 MiB. The server does not start
    with any other value; `64MiB` used to mean 64 bytes, and `0` the default.
  - An archive on the server's own disk is limited too, to the same size unless
    `PLUGIN_MAX_ARCHIVE_FILE_BYTES` says otherwise.
  - A plugin installed from a directory runs from a copy. Editing the directory no longer changes the
    plugin.
  - Every manifest field is held to the type, length and count in the published schema, and a bundle
    outside them is refused with `MANIFEST_INVALID`. No setting turns this off.
  - `checksumAlgorithm` is `sha256` or `sha512`, and a plugin id in a tool call has to have the form
    `<name>@<version>`.
  - `mcp_od_registry_list_available` does not follow a redirect. Set `MARKETPLACE_URL` to the address
    the marketplace answers at.
  - A copy of `registry-tools` or `marketplace` that does not ship with the server no longer looks for
    the server's code in the working directory. Its tools answer with an error.
- **On an Ubuntu host the application belongs to root, and root takes nothing from it.** An existing
  host moves over with the next installer run.
  [Upgrading](docs/UPGRADING.md#the-ubuntu-installer-and-push-to-deploy) lists who has to change
  something, and the setting for it where there is one.
  - `/opt/mcp-open-discovery` is owned by root (was `mcpod`), and the service only reads it.
  - The installer installs the files git tracks (was the whole working tree, a `.env` and `data/`
    included). It does not run from `/opt/mcp-open-discovery` or from files `mcpod` owns.
  - The installer's build runs in a sandboxed systemd unit and takes no npm setting from the shell or
    `~/.npmrc`. Proxy variables still reach it.
  - `od-deploy` takes its settings from `/etc/mcp-open-discovery/od-deploy.conf` and no longer from
    `OD_*` environment variables, and refuses a commit that tracks a symbolic link.
  - The installer no longer writes `/etc/snmp/snmp.conf` or `/usr/share/snmp/mibs`. The MIB files are
    the service's own, in `/usr/local/share/mcp-open-discovery/mibs`.
- **An installed plugin is held to the signature policy when it activates, and the plugin audit log has
  a size.** [Upgrading](docs/UPGRADING.md#what-an-installed-plugin-may-do) lists who has to change
  something.
  - A plugin that was installed without a signature activates only while the server allows unsigned
    installs (`PLUGIN_ALLOW_UNSIGNED_NETWORK` on, `REQUIRE_SIGNATURES` and `PLUGIN_REQUIRE_SIGNED` off).
    Built-ins are not affected.
  - `mcp_od_registry_update` refuses a bundle that is a release of another plugin.
  - The plugin audit log keeps the newest 10,000 entries and replaces older ones with a count.
    `PLUGIN_AUDIT_MAX_ROWS` keeps up to 1,000,000.
  - A revoked signing key cannot be added again under another id, by the tool or through
    `VIBEFORGE_PUBLIC_KEY_PEM`. No setting turns this off.

### Security

- **What an install, an image build and CI download is pinned to its content.** Container images are
  named by digest, `cloudflared`, the MIB files and the merge bar's gitleaks have a SHA-256 that is
  checked before use, and better-sqlite3 is compiled instead of downloaded in the installer,
  `od-deploy`, the image and CI. Dependabot raises images, actions and npm packages.
  [What is pinned](docs/INSTALL.md#what-is-pinned) also lists what is not.
- **Compose builds the server image and never downloads it.** `docker compose up` builds it when it is
  not there. Before, compose first asked a registry for an image with that name.
- **The installer keeps secrets off command lines and out of readable files.** The broker password
  goes to `rabbitmqctl` on standard input, and a file with secrets has mode `0600` or `0640` from the
  moment it exists.
- **The installer ends with a check of who can write what root runs**, which
  `scripts/check_install_ownership.sh` repeats at any time.
- **What an operator decided about a plugin stays decided, and shows.**
  - A capability that was switched off stays off when its plugin leaves it out for a while and then
    registers it again.
  - `PLUGIN_REVERIFY_AT_ACTIVATION` checks signatures again at every activation, so that revoking a key
    also stops the plugins it signed. It is off by default. A start then names those plugins in a
    warning.
  - A refused install is in the audit log, with the caller and the reason.
    `mcp_od_registry_audit_log` reads further back with `before_id`, and reads every plugin's entries,
    removed ones too, when `plugin_id` is left out.
  - An audit entry is at most 2 KiB, whatever the caller sent.
  - The server logs an error when `VIBEFORGE_PUBLIC_KEY_PEM` is not the key it trusts under that id.
  - `mcp_od_store_list_policies` and `mcp_od_store_security_report` show whether an unsigned plugin can
    be installed from a URL, and the settings behind it. `mcp_od_store_verify` and
    `mcp_od_store_rescan` list files beside `dist/`.
  - Checking a large plugin at activation no longer keeps other requests waiting, and the database no
    longer stores a second copy of each archive.
  - Two plugins that activate at the same time no longer share each other's `require()` checks.
  - An install directory in use by a running server is not taken over, however long the operation takes.
    When several servers on the same directory find what a crashed one left, only one of them takes it over.
- **What the plugin sandbox child can do to the server is bounded.**
  [Plugin sandboxing](docs/PLUGIN_SANDBOXING.md#limits-on-what-the-child-sends) lists the limits.
  - A routed plugin registers only the capabilities its manifest declares or, for `openapi-bridge`,
    tools with a prefix from `OPENAPI_BRIDGE_CONFIG`. Anything else fails its activation with
    `ERR_SANDBOX_ADVERTISEMENT_REFUSED`.
  - A signal from the child does not open the server's debugger. The image, the systemd unit, the
    `npm run start*` scripts and the documented client entries start Node with `--disable-sigusr1`. A
    server started without it ignores `SIGUSR1` and logs a warning; on Windows it starts without the
    routed plugins until the flag is added.
  - Protocol messages, results, capability lists, schemas and stderr output from the child have fixed
    limits. A result over 20 MiB fails that call with `ERR_SANDBOX_RESULT_TOO_LARGE`.
  - The server does not compile a `pattern` from a routed plugin's schema, so `tools/list` leaves it
    out. The child still enforces it.
  - A `sandbox` field in the `structuredContent` of a routed plugin's result arrives as
    `sandbox_from_plugin`. Child text in the log and the audit trail is one line without control
    characters, and an activation error in the child's words is marked as reported by it.
  - The child can still stop or suspend the server with a signal, which
    [Signals](docs/PLUGIN_SANDBOXING.md#signals) describes.
- **A plugin in the sandbox cannot call the server's own `/mcp`.** The HTTP transport answers it with 403,
  also with OAuth off; other local clients need no token, as before. `/health` tells it the status alone,
  with a token or without. This works on Linux. Elsewhere the
  server warns at start-up when OAuth is off
  ([There is no network permission](docs/PLUGIN_SANDBOXING.md#there-is-no-network-permission)).
- **The sandbox child restarts by itself** when it exits with no call in flight, at most 3 times in 10
  minutes. It exits when its server is killed, and a call that the client cancels is cancelled in the
  child.
- **`file` in `OPENAPI_BRIDGE_CONFIG` may not contain `*`**, which the sandbox's grant would read as a
  wildcard. Such a path fails the activation of `openapi-bridge`.
- **Plugin installs read less, wait less and say less.**
  - A local source is opened only when it is a regular file within the size limit, and it is read once:
    the checksum, the signature and the install all work on the same bytes.
  - `PLUGIN_INSTALL_SOURCE_ROOTS` optionally limits local installs to the directories it names.
  - A directory is verified on the copy that is installed, not on the original.
  - A failed checksum no longer reports the digest of the file. It is in the server's log.
  - Deactivating or removing a plugin no longer waits while an update of it downloads.
  - A manifest has at most 16 signatures, and each key is tried once.
  - A plugin's description and capability names stay on one line in logs and in tool answers, and
    `mcp_od_store_verify` reports malformed checksum entries instead of failing.
  - The marketplace catalogue is read under limits on time and size.
- **`POST /mcp` checks the token before it reads the body.** A request without a valid token is answered
  while its body is still arriving, and takes none of the places for requests in progress.
- **A revoked token is refused within `OAUTH_TOKEN_CACHE_TTL` seconds**, 300 by default. The setting now
  bounds how long any accepted token goes unchecked. The cache is keyed by a hash of the token and has a
  maximum size.
- **Introspection is bounded.** A call has `OAUTH_INTROSPECTION_TIMEOUT_MS` to finish, 5 seconds by
  default, follows no redirect, and reads a limited answer. A refused token is remembered for 30
  seconds, requests with one token share one call, and at most 32 calls run at once. When the
  authorization server gives no answer the request is refused with `503`.
- **An HTTP session can be used only by the OAuth client and user that opened it.** Any other token is
  answered `404`, like a session that does not exist. A notification stream is closed when the token
  that opened it expires.
- **`logging/setLevel` changes what the caller receives and nothing else.** `LOG_LEVEL` stays the level
  every session starts from.
- **Clients are not sent the message or stack of an unexpected server error.** They get
  `Internal server error`; the details are in the server's log.
- **One unhandled promise rejection no longer stops the server.** It is logged and counted, and more than
  10 within a minute still stop it with status 1.

- **Access to `/mcp` through the Keycloak realm is a role.** The realm issues the `mcp:` scopes, and the
  audience that comes with them, only to users and service accounts that hold the new realm role
  `mcp-access`. MCP clients still register themselves. **An existing realm has to be updated once, and
  users other than `mcpuser` and services with their own client then need the role**:
  [The `mcp-access` role](docs/UPGRADING.md#the-mcp-access-role) is the procedure.
  - `scripts/keycloak-realm.js` provisions the realm, for the installer and for Compose, and its
    `verify` command checks that a client nobody approved gets no access. The installer runs it at the
    end of a `--with-oauth` run, and stops the server when the check fails.
  - `OAUTH_ALLOWED_CLIENT_IDS` optionally limits the server to tokens issued to the clients it lists.
- **The audit trail names the person behind an OAuth call**, as `oauth:<user ID>`, where a realm set up
  by this project let it name only the client. `scripts/keycloak-realm.js provision` adds the mapper;
  run it once more on a realm that has the role already
  ([Naming the person in the audit trail](docs/UPGRADING.md#naming-the-person-in-the-audit-trail)).
  - The Keycloak admin password is no longer passed on a command line while the installer runs.
  - An installer run without `--public-url` leaves the realm's audience mapper as it is. It used to
    delete it.
- **A new server can install VibeForge's own plugins without being told whose key to trust.** The
  server ships with the public key that signs them and no one else's work. A signature by that key
  covers the whole manifest, name, version, entry and permissions included, as well as the code, and a
  signature by it over the code alone is refused. `PLUGIN_TRUST_SHIPPED_KEYS=false` turns it off, and
  revoking the key lasts through restarts and upgrades. Keys an operator added work as before
  ([The keys the server ships with](docs/SECURITY_MODEL.md#the-keys-the-server-ships-with)).
- **The key listing says what each key's signature covers**, as `signature_covers`, and
  `mcp_od_store_verify` says it for a plugin's signer, as `signerKey.covers`.
- **A stored key that no longer parses does not hide a valid signature by another key.** The check used
  to stop at the first one it could not use.
- **memory-cmdb writes only the item that changed.** Every write and every automatic save used to
  rewrite all items and add an audit row for each. Now a save with nothing to write does nothing, and
  two servers on one database no longer put back each other's older values of keys they did not change.
  A write that the database refuses is an error, stays in memory, and is tried again by the next save.
- **`memory_audit` keeps its newest 10,000 rows.** The first use after the upgrade removes older
  rows and gives the space back to the disk.
- **The memory-cmdb database is created with mode `0600`**, and an older one is closed to other
  accounts and to writes by its group. Group read is left in place.
- **An OpenAPI document decides which tools exist, not where a credential goes.** The bridge sends a
  credential only to the configured `baseUrl`, keeps every call on its operation's path, and does not
  let an operation set the headers that carry credentials or run the connection. Generated tools
  cannot take the names of the server's own tools.
- **openapi-bridge and the Zabbix tools limit time and size.** A deadline covers the whole answer, and
  the size of documents, answers and expanded schemas is limited. One spec that cannot be loaded no
  longer affects the others.
- **openapi-bridge can check the document it loads** against a `sha256`, and can fetch it with a
  credential of its own, `specAuth`. The query of a document's address is not shown or logged.
- **A path parameter cannot reach an operation that `include`, `exclude` or `tags` leaves out**, such
  as `/users/admin` through `/users/{id}`.
- **Zabbix sessions kept for reuse end after 30 minutes without use**, and at most 32 are kept.
- **The programs that the nmap, snmp and net-utils tools run are held to limits.** Each gets a short
  list of environment variables instead of the server's, a deadline and at most 1 MiB of output, and
  ends when the client cancels the call. At most 32 run at once.
  [The limits on external programs](docs/SECURITY_MODEL.md#the-limits-on-external-programs) has the
  rules.
- **SNMPv3 sessions always state their security level**, so a session with keys is authenticated, and
  encrypted when it has a privacy key. SNMP requests always use UDP.
- **Text that an SNMP device returns stays one value.** A line break in it no longer starts another
  result.
- **SNMP sessions expire** after 10 minutes without use, and at most 256 are open. They are forgotten
  when the snmp plugin is deactivated and when the server stops.
- **SNMP results count what a device sent without being asked for it**, as `droppedVarbinds`. Those
  values are left out, as before.
- **A program stopped for writing too much no longer fills the server's memory** when it goes on
  writing until it ends.
- **An answer from Proxmox that lacks a record's id or state is refused**, with the name of the field.
  Other fields may be missing or change, and show as a dash. Texts in an answer are cut at 16,384
  characters.
- **The Proxmox, Zabbix and openapi-bridge tools escape text from other systems in the same way** in
  the markdown format. The Zabbix tools put their data in a fenced JSON block, where nothing in it is a
  link, an image or HTML.
- **`MCP_OD_FETCH_PUBLIC_ONLY` limits `mcp_od_net_wget` to the public internet.** It is off by default.
- **Every use of a stored credential is recorded with its caller and destination.** The credential
  audit log names the caller and the plugin on each line, and the Proxmox tools write a `use` line
  with the destination before they connect. A use or a reveal that cannot be recorded is refused, and
  an operation that is refused or fails is recorded as such. The
  log is created with mode `0600`, and rotated at 10 MiB with five old files kept.
- **Secrets are removed from what a Proxmox server answers** before it reaches a tool result or the
  server log, and a Proxmox call ends after 30 seconds or 16 MiB. A login ticket is reused for up to
  ten minutes, so the password is sent less often.
- **A credential id matches a stored record or nothing**, and a record's values cannot add rows or
  cells to the markdown the credentials tools return.
- **A new `DATA_DIR` is created with mode `0700`**, and the server warns on standard error when the
  credential key file is open to other accounts.
- **The HTTP transport closes idle sessions and caps how many are open.** A session ended only when
  its client deleted it or the server stopped, so a client that went away left its session, and a
  server holding every plugin's registrations, in memory. A session unused for an hour is now closed,
  and at most 1,000 are open at once: one more ends the session unused for longest, or is answered
  `503` when all are in use. A session with a request running or a `GET` stream open is in use.
  `HTTP_SESSION_IDLE_TIMEOUT_MS` and `HTTP_MAX_SESSIONS` change the limits, `0` turns either off, and
  `/health` reports the open count as `http.openSessions`.
  [Session limits](docs/TRANSPORT_ARCHITECTURE.md#session-limits) has the rules.
- **Zabbix no longer sends the server's credentials to a host the caller names.** Every zabbix
  tool takes a `baseUrl` argument and filled a missing `username` or `password` from
  `ZABBIX_USERNAME` and `ZABBIX_PASSWORD`, so a call that passed only `baseUrl` sent the operator's
  Zabbix login to any server. A call that uses either environment credential now reaches only
  `ZABBIX_BASE_URL` itself: a `baseUrl` must equal it once case, the default port, trailing slashes
  and dot segments are normalised, and any other origin, path or query is refused before a request
  is sent. A call that passes both `username` and `password` may still name any server. A `baseUrl`
  or `ZABBIX_BASE_URL` containing a user name or password, or whose host ends in a dot, is refused.
  The client no longer follows any redirect: every 3xx answer fails the call, because a 307 or 308
  would re-send the login or session ID to the redirect's origin. A deployment whose Zabbix API
  answers through a redirect sets `ZABBIX_BASE_URL` to the final address. This is a refresh of the
  zabbix built-in, not a new version: it stays 1.0.0, and an upgraded server refreshes its stored
  record at boot, as for every built-in.
- **The credential store survives a crash and concurrent writers.** It was written in place with
  no lock, so a crash mid-save could truncate it and two processes saving at once could silently
  drop one update. Key rotation wrote the new key before the re-encrypted store, so a crash between
  the two left every credential under a key no longer on disk. The store and key file are now
  replaced atomically (temporary file, fsync, rename, directory fsync) under one lock file,
  `mcp_creds_store.lock`, that the credentials and proxmox plugins both take, with a stale lock
  broken once its process is gone. Rotation journals the new key in `mcp_creds_key.next` first,
  and a rotation a crash interrupted is finished or undone on the next credential operation,
  whichever matches the store on disk. Two processes creating the key file at once no longer each
  encrypt under their own key, a key file of the wrong length is refused by name, and the proxmox
  plugin now refuses an unreadable store instead of reading it as empty. An interrupted
  rotation is completed as soon as one stored value verifies under the new key, and recovery never
  deletes a key file: the previous key is kept as `mcp_creds_key.superseded-<time>`, or an unused
  new key as `mcp_creds_key.next.discarded-<time>`. This is a refresh of the credentials and
  proxmox built-ins, not a new version: both stay 1.0.0, and an upgraded server refreshes their
  stored records at boot, as for every built-in.
- **Push to deploy builds each release in a sandboxed transient systemd unit.** `od-deploy` runs
  `npm ci`, `npm run build` and `npm prune --omit=dev` with `systemd-run` as `mcpod`, instead of
  through `runuser`, which gave the build, and every dependency's install scripts, the account's
  whole view of the host: the live tree and the one kept for `--rollback`, which it owns, and the
  server's state and `server.env`, which it reads. The unit is read-only but for the new tree and
  the build's own home, `/var/cache/od-deploy/build-home`; it cannot see
  `/var/lib/mcp-open-discovery` or `server.env`, has no capabilities and cannot gain one, and keeps
  the network for the registry, with the service unit's other restrictions. systemd ends what a step
  leaves running. npm's and `node-gyp`'s caches, and `~/.npmrc`, move out of
  `/var/lib/mcp-open-discovery`, which the running server can write, so a server cannot choose what
  the next release is built from; the first deploy fills the new cache from the registry. A step
  that fails, or a unit that does not start, is a failed build: the deploy ends with status 1 and
  the live release is unchanged. `setup-push-deploy.sh` now requires `systemd-run`.
  [Push to deploy](docs/OPERATIONS.md#push-to-deploy) describes the sandbox. The `od-deploy` on a
  host changes only when root runs `setup-push-deploy.sh` again.
- **The AMQP transport is `@vibeforge-systems/amqp-mcp-transport` 1.4.0 from npm, on amqplib 2.4.3.**
  It replaces the `amqp-mcp-transport` 1.2.0 release tarball, and the server's own `amqplib` moves
  from `^0.10.8` to `^2.4.3`, the range the transport declares, so one copy is installed. amqplib 2
  carries the fix for GHSA-37f9-7m79-6866, which the 0.10 line never received: a broker-sent
  `frameMax` below the protocol minimum could make a publish loop until memory ran out. The
  advisory is not public yet; amqplib's CHANGELOG for v2.3.0 describes the fix. The wire
  format, the exchange and the queue names are unchanged, and so is the `NativeAmqpRuntimeAdapter`
  this server uses. Two amqplib 2 changes reach a deployment only through `AMQP_URL`: a URL that
  carries `heartbeat=0` now turns heartbeats off, where 0.10 took the broker's value, and a frame
  larger than `maxFrameSize` (64 MiB, or the negotiated `frameMax` if larger) closes the
  connection. `@types/amqplib` is gone, because amqplib 2 ships its own types, and `npm ci` no
  longer downloads from GitHub for the transport.
- **amqplib 2.4.5.** A user name or password in `AMQP_URL` with characters outside ASCII is sent as UTF-8,
  written as it is or percent-encoded. Before, such a login was refused.
- **`dist.hash` is `mcpod-dist-v2`, and a bundle holds only what its signature covers.** Each
  `dist/` tree has one canonical encoding, every site computes it the same way, and nothing but
  `mcp-plugin.json` may sit beside `dist/`. The retired `sha256:` format is refused everywhere.
  See [Moving to mcpod-dist-v2](docs/UPGRADING.md#moving-to-mcpod-dist-v2).
- Installed plugin files are created with mode `0644` and directories with `0755`, so the umask
  can narrow both and nothing widens them.
- **The HTTP transport never answers with a stack trace.** A request that fails before it reaches
  the MCP layer, such as one whose body is not valid JSON, used to get Express's error page, which
  outside `NODE_ENV=production` carries the error's stack. `NODE_ENV` defaults to `development`, and
  `docker/compose.yml` passes that default through. Such a request is now answered with a JSON-RPC
  error: `400` and `-32700` for a body that does not parse, `413` or `415` with `-32600`, and `500`
  with `-32603` for anything else, which is also logged.
- **axios is 1.21.1 or later.** 1.7.6 to 1.20.0 are affected by
  [GHSA-6746-99mh-37fc](https://github.com/advisories/GHSA-6746-99mh-37fc) (high): a
  prototype-polluted `unsubscribe` throws an uncaught exception during fetch signal cleanup. The
  dependency range is raised to `^1.21.1`, so an install of this package cannot resolve an affected
  version. hono, which the MCP SDK brings in, moves to 4.13.28 for
  [GHSA-fchq-xxfc-3c5m](https://github.com/advisories/GHSA-fchq-xxfc-3c5m) (low); this server does
  not use its AWS Lambda adapters.
- **`docker/keycloak-master-realm.json` is gone.** Nothing used it, and importing an export of the
  `master` realm would give a Keycloak the administrator setup of another one.

### Changed

- **Adding a trusted signing key checks the key.** `mcp_od_registry_add_signing_key` refuses a PEM that
  does not parse, a private key, and a key of another kind than its algorithm names: `Ed25519` takes an
  Ed25519 key, `RSA-SHA256` an RSA key, `ECDSA-P256-SHA256` a P-256 key. Before, any text was stored, and
  because an id is never replaced, a mistake used that id up. **An algorithm that does not match the key used
  to work and no longer does.** `Ed25519` is the default, so an RSA key now needs `RSA-SHA256` named, and a
  P-256 key (with an uncompressed point, as tools write it) `ECDSA-P256-SHA256`. Other curves, RSA-PSS
  and DSA keys can no longer be added, and neither can an RSA key under 2048 bits or with a public
  exponent other than 65537. Keys already in the trust store are not touched and go on verifying.
- **A request that carries the id of a session that has ended is answered `404`** with JSON-RPC error
  `-32001`, `Session not found`, as the MCP specification requires, so the client knows to initialize
  again. A session ends when it is deleted, unused for the idle timeout, or the server restarts.
  Before, a `POST` was served as a one-shot, so its client was never told and received no
  notifications, and `GET` and `DELETE` were answered `400`. A client that does not reconnect on a
  `404` now reports an error where it went on working: reconnect it, or raise
  `HTTP_SESSION_IDLE_TIMEOUT_MS`. A `POST` with no session id is still served as a one-shot, and a
  `GET` or `DELETE` with none is still answered `400`.
- **The container image ships `LICENSE`, `NOTICE` and `LICENSES/`** in its app directory, and
  carries the `org.opencontainers.image.licenses` label (`MPL-2.0 AND MIT`).
- **A plugin manifest may carry up to 16 `signatures` (was 5).** Signing-key rotation fills the
  slots: a publisher may sign a release under both the outgoing and the incoming key during a
  rotation's overlap, entries under keys retired earlier stay on it, and an author's own entries are
  never removed, so five ran out after a few rotations. The cap is `maxItems` in
  `docs/mcp-od-marketplace/specs/schemas/mcp-plugin.schema.v2.json`, and
  [the manifest reference](docs/reference/PLUGIN_MANIFEST.md#signatures) is regenerated from it.
  Installs are unaffected: the server does not validate a manifest against that file, and the
  install-time check already examined every entry and accepts the bundle when one verifies.
- **`mcp_od_memory_query` matches each key in one left-to-right pass, after a substring prefilter.**
  Per key, a query costs at most that key's length times the pattern's, whatever the pattern holds,
  and it selects the same keys as before. Its input schema now declares the 512-character limit the
  store already applied to `pattern`, so a longer pattern is refused by input validation, with the
  SDK's validation error in place of the tool's own message.
- **`mcp_od_memory_set` and `mcp_od_memory_merge` refuse a key longer than 1,024 characters**, which
  bounds what one key can add to a query. The input schema declares the limit, so the refusal is an
  input-validation error. A longer key already in the database still loads and stays readable and
  queryable; set, merge and the import refuse it.
- **A plugin tool's `inputSchema` may be a `z.object(...)`, zod 3 or zod 4.** The loader adds the
  discovery-claims flag fields through the schema's own `.extend()`, which keeps a `.strict()` object
  strict and a zod 4 refinement running. Before, the fields were spread into it, so a zod 4 object
  listed only the flags and failed every call, a zod 3 object listed no fields, and the error, when
  there was one, was `Mixed Zod versions detected in object shape.` A schema with no `.extend()` is
  registered as it is, without the flags, and the server says so once on standard error.
  [Tool Input Schemas](docs/PLUGIN_AUTHORING.md#tool-input-schemas) has the rules.

### Changed

- **The Proxmox tools accept `node` and `vmid` only in the formats the Proxmox VE API declares for
  them.** `node` is a node name (`pve-node`: letters, digits and hyphens, not starting or ending
  with a hyphen, at most 63 characters). `vmid` is a VMID (`pve-vmid`: 100 to 999999999, still
  passed as a string). Any other value returns an error result that names the field, and no request
  is sent. On `mcp_od_proxmox_get_metrics`, an empty `vmid` is now refused instead of being read as a
  request for node metrics. Leave `vmid` out to get node metrics.

- **The nmap tools take several targets**, separated by commas or spaces, and IPv6 addresses.
- **Zabbix results say what they are for**: the hosts, time window and limit used, and whether the
  limit was reached.
- **A Zabbix host that Zabbix has not checked has the availability `unknown`** (was `unavailable`). A
  record without its id or state is an error, and a time that never came is `null`.
- **`openapi_bridge_status` and `openapi_bridge_list_specs` show** each spec's base address, the specs
  that did not load and the operations that got no tool, with the reasons.
- **`mcp_od_net_wget` reports `final_url`, `redirects` and `truncated`**, and the nmap and SNMP tools
  say when a result was cut off.

### Fixed

- **The OAuth metadata names documentation that exists.** `resource_documentation` in the
  protected-resource metadata is the address of [Connecting a client](docs/CLIENTS.md) on GitHub. It was
  `/docs` on the server, which serves no such page.
- **The description of `openapi-bridge` no longer advertises AMQP delivery.** The plugin has none of its own.
- **Running the installer again changes less.**
  - The compose network keeps its address range. The installer took its own network for another stack's and
    moved to the next free range, which recreated the Keycloak containers at new addresses.
  - The hosts that may register OAuth clients stay as the realm has them. They were reset to `claude.ai`.
    `--dcr-trusted-hosts` still replaces the list.
- **Push to deploy keeps `docker/.env`.** The installer writes Keycloak's passwords and network there, and
  a deploy left the file behind, so a later `docker compose` run by hand used the defaults.
- **Push to deploy leaves other backups alone.** Any directory in `/var/backups/mcp-open-discovery` counted
  as one of its own state copies: it could be removed, or push out the copy `od-deploy --rollback` needs.
  Only `<time>-<commit>` directories count now. For both, run `setup-push-deploy.sh` again.
- **The documented way to restore Keycloak's database works after an upgrade.** `pg_restore --clean` failed
  on a database a newer Keycloak had migrated. [Keycloak in production
  mode](docs/KEYCLOAK_PRODUCTION.md#backup-and-restore) now replaces the database first, and only when the
  dump can be read. The backup and restore blocks can be pasted as a whole: a command no longer swallows
  the ones after it.
- **Waiting for the credential store no longer stops the server.** While another process holds the lock,
  for up to 15 seconds, other calls go on. A lock dated in the future is broken like any other that is
  old.
- Claims staged while `mcp_od_claims_assert` waits for the collector stay staged. They were removed
  with the ones that had been sent. The report says how many claims were accepted, rejected and remain.
- A batch of discovery claims that outgrows the staging area keeps what it has. All of it was dropped.
- `mcp_od_claims_assert` reads at most 64 KiB of the collector's answer. When an answer with a success
  status is longer, or breaks off before its end, the outcome is `accepted-details-unread` and the batch
  stays staged.
- **Two processes no longer write the credential store at once after a lock is released or broken.** A
  process waiting for `mcp_creds_store.lock` took a lock released at that moment for a stale one, and
  could move aside the lock another process had just taken. A third process could then take the lock as
  well, and one of the two updates was lost. A released lock is no longer stale, only one process at a
  time can break a stale one, and it checks the lock again before it removes it. A process whose lock
  was broken no longer deletes the next holder's lock. The credentials and proxmox plugins both have
  the fix.
- **Installing a release of a built-in plugin replaces the built-in.** While the built-in was
  serving, `mcp_od_registry_install` with `auto_activate`, `mcp_od_store_install` with `autoLoad` and
  `mcp_od_registry_activate` failed with `Tool <name> is already registered`. They left the release
  installed, and `mcp_od_registry_update` then refused the same source. They now replace the built-in
  as an update does, and return its id as `replacedVersion`. If the release does not start, the
  built-in serves again. While another installed release is serving, an install that asks for
  activation is refused before anything is written, and the message names `mcp_od_registry_update`.
- **`mcp_od_net_route` with a `destination` works on Linux.** It returned a usage error. It now shows
  the route to that host, with the program `ip`: `iproute2` on Ubuntu, which the installer now
  installs, and part of the Docker image's base.
- **One failing built-in plugin no longer stops the server.** A built-in that failed on a first start,
  or after it was turned off, ended the start. The server now logs it at `ERROR`, lists it as `error`
  and starts with the others. When no plugin at all activates, the server refuses to start, where one
  that had run before used to start with nothing to serve.
- **A failed plugin serves nothing.** A plugin whose activation failed at its last step was listed as
  not active while its tools still answered. Its tools are now withdrawn.
- **The version of a built-in that serves keeps serving after a restart**, and a tool switched off on it
  stays off when a newer version takes over.
- **The audit log shows `<path>` in place of a file path** in every failed activation and update.
- **A server starts after a built-in plugin was updated to an installed release.** Boot activated the
  built-in again beside the release that had replaced it, both registered the same names, and the
  server stopped. A built-in now stays inactive once an installed release of the same name has
  replaced it. To go back to the built-in, see
  [Replacing a built-in](docs/PLUGIN_OPERATIONS.md#replacing-a-built-in).
- **An update keeps switched-off capabilities off.** `mcp_od_registry_update` started the new version
  with every tool, prompt and resource enabled. What `mcp_od_registry_disable_capability` switched off
  on the version that served last now stays off on the new one, also when you activate the new version
  yourself. `hot_swap_completed` in the audit log lists what is off under `keptDisabled`.
- **A server stopped part way through a plugin update serves the old version again.** An installed
  release was left `updating`, and no later boot activated it.
- **An expired Zabbix session is renewed.** The tools looked for the reason in the wrong part of
  Zabbix's error, so calls failed until the server restarted.
- **The server works with Keycloak 26.6.2 and later.** Those releases answer a client only about tokens
  that name it, and the realm's tokens named the server's public URL alone, so every request was refused.
  `scripts/keycloak-realm.js provision` now puts the server's own client in the audience as well, and
  `verify` says when it is missing.
- **The Zabbix lab's bootstrap can run again on Zabbix 8.0**, which has no `hostinterface.update`.
- **The Zabbix tools work with Zabbix 7.0, 7.2 and 8.0.** They sent parameters that Zabbix does not
  have, which 6.4 ignores and later versions refuse. Every tool was tried on 6.0, 6.4, 7.0, 7.2 and 8.0.
  - Every call failed from 7.2 on, because the session was sent in a field that is gone. It is now sent
    in the `Authorization` header there, and as before to older versions.
  - `mcp_od_zabbix_get_problems` failed from 7.0 on. On older versions the hosts of a problem were always
    empty, and are now given.
  - `mcp_od_zabbix_get_alerts` with `actionIds` or `eventIds` failed from 7.0 on. **On older versions it
    returned every alert.** It now returns the alerts asked for.
  - `mcp_od_zabbix_host_discover` always returned an empty list of templates, and from 7.2 on an empty
    list of groups. Both are now filled, also in the discovery claims.
  - `mcp_od_zabbix_get_events` returned nothing for `discovery` and `autoregistration`, and only events
    about triggers for `internal`. It now returns them all, and `value` uses the words of each kind.
  - A list that Zabbix leaves out of its answer is now an error, not an empty list.
- **Proxmox tables keep one row per record** when a name or a setting contains a line break, and show
  links and HTML in one as text. An answer that is not the list or object asked for is an error.
- **SNMP lookups no longer hold up other sessions.** The check for the Net-SNMP programs and their
  container ran before every command and blocked the server while it ran. It now runs in the
  background, at most once a minute for each program, and `mcp_od_snmp_interface_discovery` and
  `mcp_od_snmp_system_health` read a device in a few walks instead of several requests per interface.
- **SNMP tools no longer report what they could not read as a finding.** A table that a device does not
  have gives no rows, where its error text was read as an interface or a process. A discovery that
  fails on the server itself, for one because `snmpget` is missing, is an error and not an empty
  network. A device that answers a topology scan only in part stays in it, with what is missing named.
- **nmap reports the targets it skipped**, such as a name that does not resolve, as `warnings`.
- **The AMQP transport moves to `@vibeforge-systems/amqp-mcp-transport` 1.5.0 (from 1.4.0).** Two
  of its fixes are on the server side:
  - **`/health` reports the reconnect loop truthfully.** `amqp.recovery.state` reads `waiting` while
    a retry is pending, where it read `idle` between failed attempts. The backoff now grows from the
    first retry: with the defaults, 30 s, 45 s, 67.5 s, where it was 30 s, 30 s, 45 s.
  - **A cancellation from a 1.5.0 client stops the call it names.** Such a client sets header
    `mcp-request-message-id` on `notifications/cancelled` to the cancelled request's
    `correlationId`, and the server aborts that request. A cancellation without the header,
    from an older client, is acked and dropped, and the call runs to completion, as before.
    A request that carries no correlation properties can no longer be cancelled at all, because a
    cancellation naming the client's own id is now dropped. Such a request already received no
    response. [Operating notes](docs/AMQP_SESSION_MODEL.md#8-operating-notes) has the details.

  The client-side changes in 1.5.0 do not touch this server, which uses no `AMQPClientTransport`:
  `client.connect()` performs the `initialize` handshake, and `AMQPClientTransport.sessionId` is gone.
  The §6 contract pins pass unchanged.

- **Push to deploy checks `/health` where the service listens.** `od-deploy` reads `HTTP_HOST` and
  `HTTP_PORT` (or `PORT`) from `server.env`, as the installer's `--bind` and `--port` wrote them,
  and checks `http://<that address>:<that port>/health`; an unset or wildcard address is checked on
  loopback. It used to check `http://127.0.0.1:6270/health` whatever the host was installed with,
  and `sudo` resets the environment that could have changed it, so on a host installed on another
  port every deploy was withdrawn as unhealthy. A `server.env` no URL can be made from is refused
  before anything changes. The `od-deploy` on a host changes only when root runs
  `setup-push-deploy.sh` again.
- **Push to deploy refuses a record the live tree does not match, and unpacks pushed content as
  the deploy account.** An installer run replaces the tree, drops `REVISION` and leaves root's
  record of the live commit, so the older-tag check compared tags against a release that was no
  longer live: a tag newer than the record could replace a newer tree, and a push of the recorded
  tag reported it already live. `od-deploy` now refuses every tag while `REVISION` and the record
  disagree, until root runs `od-deploy --allow-older <tag>`. The `git archive` of a tag is unpacked
  by `oddeploy`, not root, and `setup-push-deploy.sh` makes the deploy repository refuse a rewound
  or deleted branch and check every object it receives. A host gets these when root runs
  `setup-push-deploy.sh` again.
- **A tool asked for `response_format: 'json'` no longer fails when its result is a list.** MCP
  requires `structuredContent` to be an object, and the SDK's client rejected anything else with
  `MCP error -32602: Invalid tools/call result`. The builders passed a tool's data through as is, so
  every list tool, such as `mcp_od_proxmox_list_nodes`, failed outright in JSON format. An array
  now travels as `structuredContent: { items: [...] }`, and `null` or another non-object value as
  `{ value: ... }`. An object is unchanged, and so is the text block, which still holds the data as
  pretty-printed JSON. The response builders in the published package (`src/types/tool.types.ts`)
  behave the same way, and export `toStructuredContent` and the `StructuredContent<T>` type.
- **Uninstalling a built-in is refused before anything is withdrawn.** `mcp_od_store_remove` on a
  built-in still answers `Cannot uninstall built-in plugin: <id>`, and the built-in keeps serving.
  Before, the refusal came after the built-in had been withdrawn from every session and its row set
  to `uninstalling`, so it served nothing until the next restart. An install marked built-in is now
  refused unless it comes from the built-in's own directory, `<app>/plugins/src/<name>`. Only the
  boot sequence marks an install built-in, and it always does so from that directory.
- **A plugin that fails to activate at boot is logged, listed as `error`, and no longer counted as
  served.** The server still starts without it. Each failure is now one `ERROR` line,
  `Plugin failed to activate at boot and is not served`, with the plugin's id, an error `code` such
  as `DIST_HASH_V1`, and the error with absolute paths replaced by `<path>`; up to 20 plugins get a
  line each, and one more line counts the rest. The plugin's row moves from `active` to `error` and
  is audited as `activation_failed`, so `registry.activePlugins`, `activeTools`, `activeResources`
  and `activePrompts` in `/health` and in the `runtime started` line, and
  `mcp_od_registry_list_plugins`, report what is served. Each start tries an `error` plugin again,
  and one that activates is `active` again. A failed update of an `error` plugin leaves it `error`
  with its recorded error, where it used to clear it. Before, the failure was not reported and the
  plugin stayed `active` and counted.
  [When An Operation Fails](docs/PLUGIN_OPERATIONS.md#when-an-operation-fails) says what to do.
- **A session's log level is removed when the session ends, and is set only for the session that
  asked.** The level a `logging/setLevel` request sets for its own session was keyed by a
  `_meta.sessionId` the client wrote, and never removed. It is now keyed by the transport's session
  id, kept only for a live HTTP session, and removed when that session closes. A `logging/setLevel`
  request still replaces the process-wide default as well.
- **The OAuth posture line no longer reads `issuer: enforced (null)`.** With
  `OAUTH_AUTHORIZATION_SERVER` unset the issuer is not checked, and the line now says
  `NOT CHECKED — set OAUTH_AUTHORIZATION_SERVER to enable`, followed by a warning, as it does for an
  unset `OAUTH_AUDIENCE`.
- **A message the AMQP transport refuses is logged.** A body that is not JSON, not JSON-RPC, or
  over `maxMessageSize` is nacked by the transport, which reports it to the server's error handler,
  and nothing logged it, so a client whose requests were all refused left no trace on the server.
  Each one is now a `warn` line from `AMQP_TRANSPORT`, with the error's class and its text up to
  anything that could quote the body, and never the body. At most 5 lines a minute are written;
  the next line after that counts the ones held back.
- **Proxmox tables keep a value's backslashes.** A cell escaped its pipes but not its backslashes,
  so a value holding `\|` rendered as `|`, and a JSON value lost the backslash of each escaped
  quote. Backslashes are now escaped first.
- **`MarketplaceClient` trims its base URL in linear time.** Trailing slashes were removed with a
  regular expression that backtracks quadratically on a long run of slashes not at the end of the
  string; 100,000 of them took about 4 s. The server's own `MARKETPLACE_URL` is operator
  configuration, but the class is exported, so a caller could pass it untrusted input.
- **With `LOG_LEVEL` unset, clients are sent log notifications from `info` up**, as documented. `debug`
  ones were sent too.

### Added

- **A plugin can say who holds its copyright and who maintains it.** The manifest takes `copyright` and
  `maintainers` beside `license` and `repository`, and the license text goes in `dist/LICENSE`
  ([License, Source And Maintainers](docs/PLUGIN_AUTHORING.md#license-source-and-maintainers)).
  `mcp_od_store_show` gives all four under `declaredByAuthor`, with `null` for what the manifest leaves
  out, and an install of a plugin that declares no license returns and logs a warning. All four are
  optional, so every package without them installs as before. One that already has a `copyright` or
  `maintainers` in another form is refused with `MANIFEST_INVALID` when it is installed; where it is
  installed already, it keeps working.
- **Each release publishes a container image,** `ghcr.io/vibeforge-systems/mcp-open-discovery:<version>`,
  for `linux/amd64` and `linux/arm64`. It is signed, and carries a list of the packages in it.
  `docker/compose.release.yml` runs it without a checkout. The image has no Nmap;
  `docker/compose.nmap.yml` adds it on your machine. The image `docker/compose.yml` builds has it as before
  ([The published image](docs/INSTALL.md#the-published-image)).
- **The credential store can be protected against changes on disk.** `scripts/creds-store.js migrate`
  ties each secret to its record and gives each record a checksum under the key. A record that was
  changed outside the server is then not used. The server keeps the old format until the command is
  run, because an older `credentials` or `proxmox` plugin cannot read the new one
  ([Protecting the credential store](docs/OPERATIONS.md#protecting-the-credential-store-against-changes-on-disk)).
- **`scripts/creds-store.js` lists and deletes old key files and backups of the credential store.** The
  image includes the script.
- `CLAIMS_OTLP_HEADERS` sets headers for the discovery-claim collector, such as a token. The values do
  not appear in logs or results.
- `mcp_od_claims_pending` shows which plugin produced a claim and who called the tool, how many claims
  a batch refused, and how many batches were removed to make room.
- **Plugins can clean up when they are deactivated.** The entry may export `deactivatePlugin`, which
  the server calls on deactivation, update, uninstall and shutdown, for at most 5 seconds
  ([The Deactivation Hook](docs/PLUGIN_AUTHORING.md#the-deactivation-hook)). The limit for the whole
  shutdown is 16 seconds instead of 10, to leave room for it, and the compose files give the server 20
  seconds before Docker kills it.
- **A tool to sign a packaged plugin with a key you already hold.** `scripts/sign-plugin/` signs with
  AWS KMS, Google Cloud KMS, Azure Key Vault, HashiCorp Vault, OpenBao, a PKCS#11 device or a
  passphrase-protected key file, or takes a signature made elsewhere, with Cosign say. It works out the
  hash from the package, checks every signature as the server does before it writes one, and needs only
  Node.js. Each key service is one file with a small contract, so adding one, or keeping a private one,
  touches nothing else. AWS has been tried with a real account; Google Cloud and Azure have not yet.
  [Signing A Plugin](docs/PLUGIN_SIGNING.md) is the guide.
- **ECDSA P-256 is a supported kind of signing key,** added as `ECDSA-P256-SHA256`. The server already
  verified such a signature when its key was added as `RSA-SHA256`; now it has a name, and tests.
- **`mcp_od_nmap_ping_scan` takes `privileged` and `timing_template`.** Without privileges, `nmap -sn`
  probes TCP ports 80 and 443 only, so a host that firewalls both is reported down. With
  `privileged: true` the scan runs with `--privileged` and finds hosts on the local segment by ARP.
  It needs raw sockets (root or `CAP_NET_RAW`); without them nmap refuses and the call fails. Both
  options are optional, and leaving them out runs the same command as before.
- **Push to deploy, for a host the Ubuntu installer set up.** `scripts/deploy/setup-push-deploy.sh`
  gives the host a bare repository that takes a push over SSH. Pushing a release tag that is on
  `main` builds it beside the live release, switches to it, and puts the previous release and its
  state back when `/health` does not report the new version, or when the switch itself fails part
  way, with the service stopped. Before it copies the state it ends whatever the service account
  still runs, such as a process the build left behind. `od-deploy --rollback` does the same by hand,
  and an allowed-signers file makes it refuse unsigned tags.
  [Push to deploy](docs/OPERATIONS.md#push-to-deploy) describes it.
- **`SUPPORT.md`** says where to ask for help, which versions are supported and the versioning
  policy. `CODE_OF_CONDUCT.md` names conduct@vibeforgesystems.com for reports, and `SECURITY.md`
  adds security@vibeforgesystems.com beside the private GitHub advisory.
- **The project website, `www.mcp-open-discovery.org`, is in `site/`.** `npm run site:build` builds
  it into `site/dist/` with no dependencies beyond Node, and fails on a link to a file or heading
  this repository does not have. [site/README.md](site/README.md) covers building, previewing and
  deploying it. The server is unchanged.

## [1.0.0-beta.1]

The first public release.

### Added

- **MCP Open Discovery**, an MCP server for infrastructure discovery, with eleven built-in plugins:
  `net-utils`, `nmap`, `snmp`, `proxmox`, `zabbix`, `memory-cmdb`, `credentials`,
  `openapi-bridge`, `prompts`, `registry-tools` and `marketplace`. The [README](README.md) lists
  what each one does.
- **Three transports**: stdio, streamable HTTP on `/mcp`, and AMQP through the
  `amqp-mcp-transport` package, pinned to its 1.2.0 release tarball. See
  [Transport architecture](docs/TRANSPORT_ARCHITECTURE.md).
- **OAuth for HTTP `/mcp`**, off by default: the server validates each bearer token by token
  introspection (RFC 7662). See [OAuth deployment](docs/OAUTH_DEPLOYMENT.md).
- **Plugin installs** from a `.zip` on the host, a directory on the host or a URL, signature-checked
  against the server's own trust store unless the operator allows unsigned URL installs. See
  [Plugin operations](docs/PLUGIN_OPERATIONS.md).
- **The `prompts` and `openapi-bridge` built-ins run in a sandbox child process by default**, under
  Node's permission model. The other built-ins and every installed plugin run in the server
  process. `MCPOD_SANDBOX_TIER` changes which built-ins are routed. See
  [Plugin sandboxing](docs/PLUGIN_SANDBOXING.md) and
  [Plugin policy and packaging](docs/ENVIRONMENT_VARIABLES.md#plugin-policy-and-packaging).
- **`mcp_od_registry_list_signing_keys`**, a read-only tool that lists the trust store over MCP.
  See [Withdrawing Trust In A Key](docs/PLUGIN_OPERATIONS.md#withdrawing-trust-in-a-key).
- **Caller identity for tool handlers**: a handler running in the server process receives an OAuth
  caller's identity. See [Caller Identity](docs/PLUGIN_AUTHORING.md#caller-identity).
- **The manifest field `hostDependencies`** declares a native addon that the plugin binds to the
  server's own copy instead of vendoring it. An installed plugin that declares one needs
  `PLUGIN_ALLOW_NATIVE`. See
  [Native addons](docs/PLUGIN_AUTHORING.md#native-addons-are-bound-to-the-host-never-vendored).
- **Licensing for every file** is declared in `REUSE.toml`, with the license texts in `LICENSES/`,
  and `NOTICE` lists what the plugin bundles redistribute. The plugin manifest schema is published
  under MPL-2.0.

### Security

- The HTTP transport withholds `Authorization`, `Proxy-Authorization` and `Cookie` from the MCP
  layer whether or not OAuth is enabled, so no tool handler can read or replay a caller's
  credentials.
- Plugin installs, activations, deactivations, updates, capability gates and uninstalls are audited
  under the identity of the caller who made them, and the trust store records who added and who
  revoked each signing key. See
  [Auditing installed plugins](docs/PLUGIN_OPERATIONS.md#auditing-installed-plugins).
- Every boolean environment variable follows one rule, and a value outside it stops the server
  before it binds a port or loads a plugin. See
  [Boolean values](docs/ENVIRONMENT_VARIABLES.md#boolean-values).
- An install bounds every step it takes before the bundle's signature is checked. See
  [Before the signature is checked](docs/SECURITY_MODEL.md#before-the-signature-is-checked).
- The credential store is encrypted with AES-256-GCM, and its key file and store file are written
  with mode 0600.
- The lockfile resolves `adm-zip` 0.6.1 and `follow-redirects` 1.16.2, which include the fixes for
  GHSA-xcpc-8h2w-3j85 (CVE-2026-39244) and GHSA-mrwp-f3q8-3g9p (CVE-2026-116689), both rated high.

### Known limitations

- See [Known limitations](SECURITY.md#known-limitations) in the security policy.

[Unreleased]: https://github.com/VibeForge-Systems/mcp-open-discovery/commits/main
