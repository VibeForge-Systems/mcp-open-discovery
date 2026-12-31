# Shared Sandbox Runtime

The as-built reference for the shared sandbox tier: the one child process, started under
`node --permission`, in which routed built-in plugins run. It covers the host-to-child contract, the
grant, the lifecycle, and how capture and replay and the per-capability gate work across the
process boundary. Related pages:

- [Plugin sandboxing](PLUGIN_SANDBOXING.md): what Node's permission model enforces for each built-in
  plugin, and the measured cost of the child.
- [Security model](SECURITY_MODEL.md): the plugin trust store, what a signature covers, the
  per-capability gate, and the fact that no tier enforces network access.
- [Plugin reference](reference/PLUGINS.md): where each built-in plugin runs.
- [Installed-plugin containment](adr/ADR-installed-plugin-containment.md): the proposed boundary for
  installed plugins; its long-form design is [archived](archive/PLUGIN_SANDBOX_TIER3_DESIGN.md).
- [The full design](archive/PLUGIN_SANDBOX_DESIGN_2026-11.md): the archived design text, with its
  measurements and the alternatives weighed.

Source comments and tests cite this page by section number (for example §4.2a), so the numbers are
stable. The code is authoritative: `src/sandbox/` (`protocol.ts`, `child-host.ts`, `grants.ts`,
`schema-bridge.ts`, `supervisor.ts`), `src/plugins/plugin-tier.ts`,
`src/plugins/plugin-tier-runtime.ts` and `src/plugins/plugin-manager.ts`.

---

## 1. Scope

All routed plugins share one child process and one union grant. One process pays for one Node
runtime and one copy of the MCP SDK however many plugins share it; one process per plugin pays for
both again for each plugin. The comparison is under
[Measured cost](PLUGIN_SANDBOXING.md#measured-cost) and is not restated here.

The tier holds the built-ins named in `SHARED_TIER_PLUGINS` (`src/sandbox/grants.ts`):
`credentials`, `openapi-bridge`, `prompts`, `proxmox` and `zabbix`. §4.1a says which of them route.
Outside it: `net-utils`, `nmap`, `snmp` and `memory-cmdb`, whose flags put them outside the
permission model ([Plugin sandboxing](PLUGIN_SANDBOXING.md) gives each one's boundary);
`marketplace` and `registry-tools`, which stay in the host (§7); and every installed plugin, which
runs in the host process (§9).

---

## 2. Behaviour the boundary preserves

Four host behaviours hold for a routed plugin as they do for one in the host process:

| Behaviour              | How it works                                                                                                                                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Capture and replay     | A plugin is captured once, and the captured set is replayed onto every session's `McpServer`, because the SDK binds one server to one transport.                                                |
| Per-capability disable | Persisted in `plugin_tools.is_enabled`; gating calls `disable()` or `enable()` on each live session's registration handle.                                                                      |
| Deactivate             | Calls `remove()` on the plugin's registrations in every live session.                                                                                                                           |
| Refusal classification | Every tool handler is wrapped in `classifyRuntimeRefusals` (`src/plugins/plugin-loader.ts`), so a thrown `ERR_ACCESS_DENIED` becomes a structured `denied {code, permission, resource}` result. |

`testing/test_sandbox_routing_end_to_end.js` pins all four for a routed plugin, through the manager
and a real client.

### The crux

`CapturedRegistrations` (`src/plugins/plugin-loader.ts`) holds, for each tool:

```ts
tools: Array<{ name: string; config: unknown; handler: unknown }>;
```

`handler` is a live function reference. Replay in the host works because host and plugin share a
heap. A function cannot cross a process boundary, and most of the design follows from that.

---

## 3. The IPC contract

`src/sandbox/protocol.ts` is the contract, and both sides import it, so the host parses each reply
with the schema the child answers to.

### 3.1 MCP over stdio

The child (`main` in `src/sandbox/child-host.ts`) runs an `McpServer` over `StdioServerTransport`,
and the host (`SandboxSupervisor` in `src/sandbox/supervisor.ts`) holds an MCP `Client` over
`StdioClientTransport`. Framing, request correlation, error encoding and the message shapes are the
SDK's; the repository adds no wire format. stdio rather than a socket: the grant needs no socket
path, the pipe exists at spawn so there is no bind-and-connect race, and the pipe closing is the
crash signal in both directions (§4.3).

stdout is the framing channel, so `isolateProtocolChannel` gives the real stdout to the transport
and points `process.stdout.write`, and with it `console.log`, at stderr. The host pipes the child's
stderr and relabels each line onto its own log at warn level (`forwardChildStderr`), within the
bounds `StderrRelay` (`src/sandbox/stderr-relay.ts`) puts on it.

### 3.2 The two `sandbox/` methods

| Method               | Direction    | Purpose                                                                                                                                 |
| -------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `sandbox/activate`   | host → child | Load the bundle at `rootDir`, run `createPlugin`, register what it produced, and return a plain-data advertisement of its capabilities. |
| `sandbox/deactivate` | host → child | Remove a plugin's registrations inside the child, then run its deactivation hook and report a failure of it. Housekeeping only (§6).    |

They are namespaced under `sandbox/` so they cannot be mistaken for MCP methods. They exist because
MCP has no notion of a server loading capability providers at run time.

`sandbox/activate` carries a path, never code. `rootDir` must be absolute; the child reads
`mcp-plugin.json` and the entry itself, from inside its own grant, and refuses an `entry` that
resolves outside the bundle's `dist/` (`resolveEntry`), because `entry` is the one field on this
path the plugin author controls and the union grant covers every tenant's bundle (§9). An activation
that fails while applying registrations leaves the plugin id claimed in the child, so
`sandboxActivate` (`src/plugins/plugin-tier-runtime.ts`) sends `sandbox/deactivate` after any
activation failure; a retried activate would be refused as already active.

The host checks the answer to `sandbox/activate` before it keeps any of it: the plugin id, the size of
every part, and every name against a policy it computed beforehand from the plugin's verified manifest
and the operator's configuration (`capabilityPolicyFor` in `src/sandbox/advertisement-policy.ts`)
([the rule](PLUGIN_SANDBOXING.md#which-capabilities-it-may-register)). The supervisor keeps the policy
with the plugin, so a restarted child is held to it too.

### 3.3 Errors, and the `denied` classification

A permission refusal reaches the client as the structured `denied {code, permission, resource}`
result, not as prose. That result is plain JSON in `structuredContent`, so it crosses the pipe as an
ordinary tool result. An exception would not survive: a thrown `Error` loses `code`, `permission`
and `resource` when it becomes a JSON-RPC error string.

### 3.4 Classification happens in the child, once

The child registers each plugin's handlers through the host loader's own
`applyCapturedRegistrations`, so `classifyRuntimeRefusals` runs in the child, where the refusal is
thrown and `err.code` is still a property. The host wraps its proxy closures in the same function,
where the classifying half never fires, because a classified result is not an exception. Its logging
half does fire: every failed tool call is logged in the host, a returned `isError: true` at warn and
a thrown error at error, because the child cannot write to the host's log.

### 3.5 In-flight calls when the child dies, and calls that time out

When the child exits, every pending proxied call settles with an outcome the host reports as
unknown, and nothing is retried: a tool that had already performed a side effect would perform it
twice, and the host cannot tell whether it had. The code is `ERR_SANDBOX_OUTCOME_UNKNOWN`
(`SANDBOX_OUTCOME_UNKNOWN_CODE` in `src/sandbox/protocol.ts`). It is not a refusal code, so
`describePermissionDenial` (`src/types/tool.types.ts`) never reads it as one; an operator who took
it for a refusal would grant a permission to fix a process that died.

| Path                            | Shape                                                                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `tools/call`                    | `isError: true` with `structuredContent.sandbox = {code, sandbox, tool, outcome: 'unknown'}`, built by `buildSandboxOutcomeUnknownResult`. |
| `resources/read`, `prompts/get` | A thrown `SandboxOutcomeUnknownError` with the same `code`; the client receives a JSON-RPC error whose message says so (§11).              |

`childDiedUnder` decides that the child died under a call from any of three signals: the supervisor
is no longer alive (the SDK runs `onclose` before it rejects pending requests), the spawn generation
moved (the call outlived a restart), or the error is the SDK's `ConnectionClosed`. A call made while
the child is down gets the same outcome. A sandbox
that died under a call is not respawned either: it stays down, its plugins stay listed, and every call to
them answers `ERR_SANDBOX_OUTCOME_UNKNOWN` until something restarts it (§4.3).

**A call that times out is reported differently.** Every request to the child carries the
supervisor's `requestTimeoutMs`, which defaults to `DEFAULT_REQUEST_TIMEOUT_MS` (60 seconds);
production does not override it. When it fires, the SDK client sends `notifications/cancelled` to
the child and rejects with `McpError` code -32001 (`RequestTimeout`). The child is alive, so
`childDiedUnder` is false and the supervisor rethrows: a tool caller receives an ordinary error
result, `isError: true` with the text `MCP error -32001: Request timed out` and no
`structuredContent.sandbox`, and a resource read or prompt get receives a JSON-RPC error with code
-32001. In the child the cancellation aborts the request's `extra.signal`; a handler that does not
watch it runs to completion and its result is discarded. The outcome is as unknown as after a crash,
but it does not carry `ERR_SANDBOX_OUTCOME_UNKNOWN`, so a caller that retries ordinary errors can
repeat a side effect (§10, question 4).

### 3.6 Notifications and list changes

Nothing the child sends is relayed to a session. The child announces its lists as a matter of
course, one `list_changed` per registration. `installChildNotificationSinks` registers one handler
each for the tools, resources and prompts notifications, whose only effect is to count them
(`childListChangedCounts`, a snapshot, monotonic across restarts). What the host advertises is its
own business: relaying would let a compromised child tell every client that a list had changed,
including one the gate had narrowed. The client sets no `fallbackNotificationHandler`, which the SDK
would hand any notification without a specific handler; progress forwarding, if built, takes a
handler specific to `notifications/progress`. `testing/test_sandbox_list_changed_isolation.js`
asserts both.

A client learns of a list change from the SDK's notification on the session server whose
registration changed and from the host's broadcast over its managed transports
(`src/runtime/notifications.ts`); neither relays the child. After a restart the host reconciles and
publishes its own notification (§4.3).

---

## 4. Process lifecycle

### 4.1 Who starts it

The host starts one child, lazily, at the first activation that resolves to `shared-sandbox`; a
deployment that routes nothing never spawns one. `src/plugins/plugin-tier-runtime.ts` owns the only
`SandboxSupervisor` and constructs it in one place, `ensureSupervisor`, behind an in-flight guard
(`supervisorStartup`), so two concurrent activations cannot spawn two children. Nothing that reports
on the sandbox constructs one: `sandboxSupervisorIfBuilt()` returns the supervisor or null,
`sandboxStatus()` reads synchronous getters, and `refreshSandboxGrants()` returns null when there is
no supervisor.

Built-in plugins activate at boot, so on a deployment that routes any of them the child starts
during `createMcpServer()`. A child that
cannot start fails with `SandboxStartupError` (`ERR_SANDBOX_STARTUP_FAILED`), which quotes the
child's last stderr lines, names the entry point and names `MCPOD_SANDBOX_TIER=off` as the way to
serve the plugins without the boundary. The server starts without them, and its `ERROR` line and
`last_error` carry the first 300 characters of the message. The supervisor attaches to stderr before
`connect`, because
`StdioClientTransport` creates its stderr stream in its constructor when `stderr: 'pipe'` is set.
What an operator sees and does is in
[Troubleshooting](TROUBLESHOOTING.md#the-shared-plugin-sandbox-child-could-not-start-so-the-plugins-it-runs-are-not-served).

### 4.1a Which plugins route

`resolvePluginTier` (`src/plugins/plugin-tier.ts`) answers `host` or `shared-sandbox`, with a
reason, from the manifest, whether the plugin is built in, the root the manager will send, and
`MCPOD_SANDBOX_TIER`. Six ordered rules apply; the first that matches wins.

| Rule | Answer           | Reason string                                             | Cause                                      |
| ---- | ---------------- | --------------------------------------------------------- | ------------------------------------------ |
| 1    | `host`           | `sandbox routing disabled by MCPOD_SANDBOX_TIER`          | operator setting                           |
| 2    | `host`           | `not in the shared tier`                                  | the plugin is not in `SHARED_TIER_PLUGINS` |
| 3    | `host`           | `in the shared tier but not routed by this deployment`    | operator setting                           |
| 4    | `host`           | `installed bundles resolve outside the shared tier grant` | the plugin is installed, not built in      |
| 5    | `host`           | `resolved root <dir> is outside the granted builtin tree` | the deployment's layout                    |
| 6    | `shared-sandbox` | `builtin bundle root is inside the shared tier grant`     |                                            |

Five rules answer `host`, each with its own reason string: two causes are the operator's setting and
three are facts about the plugin or the deployment. Rule 5 admits `shared-sandbox` only when the
root sent to the child equals the root the grant was computed from; the manager passes the same
resolver, `findBuiltinPluginRoot`, to both. Routing a plugin whose row resolves elsewhere would
produce an `ERR_ACCESS_DENIED` on `mcp-plugin.json` that reads like a sandbox fault.

`MCPOD_SANDBOX_TIER` ([reference](ENVIRONMENT_VARIABLES.md#sandbox-tier)) selects the
tenants. `routedPluginNames` memoises the answer on the raw value, because the grant is computed from
it and fixed at spawn; an illegal name throws on every call.

| Plugin                      | Posture                              | Why                                                                                                                                                        |
| --------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompts`, `openapi-bridge` | routed by default (`DEFAULT_ROUTED`) | `prompts` reads no files; `openapi-bridge` reads only its `file:` specs, each granted as an exact file (§4.2). `openapi-bridge` makes HTTPS calls (§4.2b). |
| `zabbix`                    | opt-in                               | It reads no files, and every tool call is an HTTPS request, which meets the child's narrower TLS trust (§4.2b) at the first call.                          |
| `credentials`, `proxmox`    | refused by code (`DATA_DIR_BLOCKED`) | See below. Naming either throws `SandboxTierUnsupportedError`; `all` routes the others and logs a warning naming the two it withheld.                      |

<!-- replicated-block: datadir-refusal -->

**`credentials` and `proxmox` are refused by code, and a missing write grant is not the reason.**
The grant model has a write component: `buildNodeArgs` (`src/sandbox/grants.ts`) emits one
`--allow-fs-write=` per computed write path, `ComputeGrantsOptions.writePaths` is where a
`$DATA_DIR` grant would go, and `testing/test_sandbox_write_grant.js` measures it. A `$DATA_DIR`
write path would unblock neither plugin.

**Two properties of the tier block them, and neither is a flag.** The shared tier is one process
with no isolation between co-tenants (§9 of `docs/PLUGIN_SANDBOX_DESIGN.md`), so routing
`credentials` would put the decrypted credential store in the same heap as `openapi-bridge`, which
parses specifications other people write. And the child is never given `MCP_CREDS_KEY`:
`SANDBOX_ENV_WITHHELD` (`src/sandbox/grants.ts`) subtracts it from the whole allowlist for that
reason, so a routed `credentials` could not decrypt a stored secret even with a write path, and
handing it the key is what the first property forbids.

**The remaining criterion is per-tenant isolation, a per-plugin process that is proposed and not
built, and no grant, flag or environment variable inside the shared tier can stand in for it**
(`DATA_DIR_BLOCKED` in `src/plugins/plugin-tier.ts`). Until then, naming either plugin in
`MCPOD_SANDBOX_TIER` throws a named `SandboxTierUnsupportedError`, and `all` withholds both with a
logged warning. The refusal is not a default-off flag, because a default-off flag lets one mistyped
environment variable take out credential storage on a live server. The outage is measured: under
the shipped grant set a child gets `ERR_ACCESS_DENIED` for `mkdirSync`, for `writeFileSync`, for
reading `mcp_creds_store.json` and for `existsSync($DATA_DIR)` (on Node.js v22.22.1 all four throw
rather than return a falsy answer), and both plugins touch that directory when a tool runs, so the
outage appears at the first tool call, not at boot.

<!-- end replicated-block: datadir-refusal -->

**Replicated verbatim** into: `SECURITY.md`, `docs/PLUGIN_SANDBOXING.md`

`testing/test_doc_replica_parity.js` compares each copy named on that line with the block above,
byte for byte, and fails a file that carries the markers without being named.

The tier routes by default because both ways a server stops reap the child: `stopServer` and the
failure path of `startServer` (§4.4). `src/main.ts` sets `process.exitCode` rather than calling
`process.exit`, so a failed boot that left a live child would not exit.

### 4.2 The grant set, fixed at spawn

Node cannot widen a running process's permissions, so `computeSharedTierGrants`
(`src/sandbox/grants.ts`) decides everything before spawn, from configuration rather than from
activation. `buildNodeArgs` turns it into `--permission`, one `--allow-fs-read=` per read path and
one `--allow-fs-write=` per write path, never a comma-joined list, so a path containing a comma
cannot become two grants. `src/plugins/plugin-tier-runtime.ts` computes it for exactly the plugins
this deployment routes, with the manager's own root resolver.

| Component      | What it is                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `pluginPaths`  | One bundle-root subtree per routed plugin; the child reads `mcp-plugin.json` at the root before the entry under `dist/`. |
| `derivedPaths` | The exact `file:` spec paths that `deriveRequiredFsReads` reads out of `OPENAPI_BRIDGE_CONFIG`, never their directory.   |
| `runtimePaths` | What the child needs to load itself (§4.2a).                                                                             |
| `writePaths`   | Exact files the child may write. Empty on the shipped configuration, so the argv carries no `--allow-fs-write`.          |
| `envAllowlist` | The environment variable names the child may see (§9).                                                                   |

The `fingerprint` is a SHA-256 over the sorted read paths, write paths and environment names, kept
as separate arrays so a path moving from one set to another moves it; it covers names, not values.
When `SandboxSupervisor.ensureGrantsCurrent()` finds it moved, it replaces the child and re-issues
`sandbox/activate` for everything that was loaded. The old grant is dropped, not accumulated.

A changed `OPENAPI_BRIDGE_CONFIG` therefore needs a new child, not a reactivation. The variable
cannot change under a running host, so the change takes effect at the next server start;
`refreshSandboxGrants()` is the in-process seam that recomputes and restarts, and nothing in
production calls it (§11). Granting a directory wide enough for any future spec would be the
over-grant `deriveRequiredFsReads` exists to prevent.

### 4.2a The runtime grant

A child granted only its plugins' bundles does not boot: `dist-ts/src/sandbox/child-host.js` is part
of the host's build and requires the MCP SDK from the host's `node_modules`, and Node grants the
entry point implicitly but nothing it requires. `runtimePaths` holds `dist-ts/src`, not all of
`dist-ts` (`dist-ts/plugins` is a second compiled copy of every built-in, which the child never
reads), and one subtree per package in `CHILD_RUNTIME_PACKAGES`, the packages the child was measured
to load. `testing/test_sandbox_runtime_packages.js` regenerates that list from the child's own
`require.cache` and fails in both directions; every listed package is reached at boot, so a list
that is too short fails at boot, naming the package. A package that other `dist-ts/src` files name
and the child does not load is not granted (the header of `src/sandbox/grants.ts` names them), so a
future require path into one is refused, at boot or at the first call. §9 accepts that co-tenants
are not isolated, so every tenant can read `dist-ts/src` and those packages.

**Symlinks.** The permission model matches paths lexically and resolves neither the grant nor the
path, while the CommonJS resolver stats every prefix of the path it resolves (`realpathSync` in
`Module._resolveFilename`). Three rules follow, implemented in `src/sandbox/grants.ts` and measured
on Node 22:

- `addPath` grants every spelling along a symlink chain, up to `MAX_SYMLINK_HOPS` (40, the kernel's
  `ELOOP` limit). In a chain of two or more links the middle spelling is named by neither end;
  `testing/test_sandbox_grants.js` builds a three-link chain.
- A grant beneath a link does not let the resolver through the link. Only `<link>/*` names the link
  itself; a bare grant of a link is resolved away.
- `X/*` stops naming `X` itself once another granted path's last component extends `X`'s as a
  string (`zod` and `zod-to-json-schema` are such a pair); everything under `X` stays named. That
  costs nothing on a real directory and breaks resolution through a link.

A symlink inside a granted tree is a read grant on its target whatever the grant says;
[Plugin sandboxing](PLUGIN_SANDBOXING.md) covers that limit. Four deployment shapes are measured end
to end, and the list is not claimed to be complete:

| `node_modules` layout                                                  | Result                                                                                                                                          |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| A directory of ordinary directories (npm, `npm ci`, the shipped image) | The per-package grant holds, and `runtimeAliasSubtrees` is empty.                                                                               |
| Entries linked into a store (pnpm, `npm link`)                         | The per-package grant cannot hold. `addRuntimePackages` grants `node_modules/*` instead and reports it in `runtimeAliasSubtrees`.               |
| `node_modules` itself a symlink (a bind mount, a git worktree)         | The alias spelling is granted whole, so every package is readable through it; the real path stays narrowed. Reported in `runtimeAliasSubtrees`. |
| A symlink above `node_modules`, such as an aliased repository root     | Refused at the alias; the child does not boot. Only a grant of the root's parent would name it, and none is computed.                           |

A symlinked `dist-ts` is refused at the link the same way; only `node_modules` gets the alias-hop
grant. `--preserve-symlinks` would narrow the second and third shapes but changes module identity
for every plugin in the tier, so it is not used.

### 4.2b TLS trust in the child

The child gets Node's default certificate store and nothing more. It is spawned with the grant argv
and the entry point, not the host's `execArgv`, so `--use-system-ca`, which the image's `CMD` in
`docker/Dockerfile` and the systemd unit `scripts/install_ubuntu.sh` writes both pass to the host,
does not reach it. `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and `SSL_CERT_DIR` are withheld (§9), and
the grant has no read path for a CA bundle. No setting adds a CA to the child.
[TLS trust](PLUGIN_SANDBOXING.md#tls-trust) says which routed plugins this affects, what an operator
sees, and how to run such a plugin.

### 4.3 Crash detection and restart

The pipe closing is the signal; there is no heartbeat. In the host, the SDK's `onclose` marks the
supervisor not alive and pending calls settle as in §3.5. In the child, the end of its
input exits 0 and an uncaught exception exits 1, so a child never lingers in an unknown state.

A child that exits with no request pending is restarted automatically (`onSandboxExit` in
`src/plugins/plugin-tier-runtime.ts`), after a second and at most `AUTO_RESTART_LIMIT` times in ten
minutes, failed attempts included. One that died under a request is not: that request may be what ended
it, and its outcome is unknown (§3.5). Nor is one that the host killed for breaking a limit.

Two paths restart a child, both through `restart()`, never `start()`: the crashed branch of
`ensureSupervisor`, taken by the automatic restart and by the next activation of a routed plugin, and
`refreshSandboxGrants()` through `ensureGrantsCurrent()` (§4.2). `restart()` spawns a new child,
re-issues `sandbox/activate` for every plugin that was active, and returns `reactivated`, `failed`
and `capabilitiesChanged`. A restart is not transparent: calls in flight have already reported an
unknown outcome and nothing is replayed for them.

`runRestartReconciliation` hands the result to `reconcileAfterSandboxRestart`
(`src/plugins/plugin-manager.ts`), one reconciliation at a time, and logs a failure rather than
throwing it, because it runs inside another plugin's activation:

| What came back                     | What the host does                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------- |
| The same capability names          | Nothing; the proxy closures read the connection at call time (§5.1).                  |
| Different capability names         | Sweeps the plugin host-side and re-activates it through `activatePluginCapabilities`. |
| Nothing: the plugin did not return | Sweeps it, marks it inactive and audits the failure.                                  |

The host then publishes one `list_changed` of its own per kind whose names moved. A sandbox that is
down keeps its plugins listed (§3.5); a plugin that failed to come back is withdrawn.
`ensureSupervisor` clears its startup claim before reconciling, because reconciling re-enters it and
would otherwise wait on its own caller.

### 4.4 Shutdown

The host shuts the child down before its own transports, so no session can receive a proxied call
whose child is already gone. It asks the child to deactivate each plugin that has a deactivation hook,
which takes at most 6 seconds and is not part of the bound below, closes the pipe, waits briefly, then sends `SIGKILL`; it does not
wait on a plugin that will not exit.

`stopPlugins`, which runs the hooks in both processes and awaits `stopPluginSandbox()`, is the first
call in `stopServer` (`src/server.ts`), above the
`managedTransports` guard, because `installProcessHandlers()` runs before `startServer` and a signal
during `createMcpServer()` reaches `stopServer` with a child and no transports. `startServer` reaps
the child on a failed boot too. `getLastShutdownTrace()` records the reap, and
`testing/test_sandbox_shutdown_ordering.js` checks the order by wrapping `stopConfiguredTransports`.

`stopPluginSandbox` (`src/plugins/plugin-tier-runtime.ts`):

1. Increments `stopEpoch` and sets `sandboxShutdown`. A path that awaits a spawn captures the epoch
   first and reaps its child if the epoch moved (`reapIfStoppedDuring`). The latch is one-way: after
   a shutdown `ensureSupervisor` throws `SandboxShutdownError` (`ERR_SANDBOX_SHUT_DOWN`), because
   nothing in the repository stops the sandbox and then wants it back.
2. Clears the supervisor handle and `routedIds`, so `sandboxStatus()` stops reporting at once.
3. Waits, within the same deadline, for a spawn in flight, whose own epoch check reaps it.
4. Runs the deactivation hooks in the child (`SandboxSupervisor.runDeactivationHooks`).
5. Reaps within `SANDBOX_STOP_TIMEOUT_MS` (2 seconds), sending `SIGKILL` to the pid it read first if
   the bound wins. It never throws, and it does not wait for a reconciliation in flight.

The 2-second bound is set against the SDK's close sequence in `StdioClientTransport.close()` (end
stdin, wait 2 seconds, `SIGTERM`, wait 2 seconds, `SIGKILL`). `SHUTDOWN_TIMEOUT_MS` in
`installProcessHandlers` is 16 seconds: the hooks (6 seconds), the sandbox reap and the HTTP close
(`stopStreamableHttpTransport`, 5 seconds) are bounded, and the AMQP close is not.

Once a plugin with a deactivation hook has been activated in it, the child ignores `SIGTERM` and
`SIGINT` until it ends (`outliveGroupSignals` in `src/sandbox/child-host.ts`). A signal sent to the
whole process group, by a terminal or systemd, would otherwise end it before the hook has run; the
host ends it, by closing the pipe or with `SIGKILL`. A child without such a plugin dies of the signal.
That matters when the host is already gone and a plugin is in a loop that never yields: the child then
cannot notice the closed pipe, and one that ignores the signal stays until `SIGKILL`.

The child cannot hold the host alive: `detachChildFromEventLoop` unrefs the child process and its
three stdio streams after connecting, through the SDK transport's private `_process` field
(`detachedFromEventLoop` reports whether that worked). A request holds a timer of its own, so calls
in flight are unaffected; when the host exits the pipe closes and the child exits 0. `stop()` holds a
timer for its bounded close (`SANDBOX_CLOSE_KEEPALIVE_MS`) so an in-process host awaiting it does
not exit part way through.

`/health` carries `sandboxStatus()`, `{running, pid, activePlugins}`, from synchronous getters, and
never calls `listChildTools()`, so an unauthenticated probe cannot make a request of the child. The
pid on that endpoint is a deliberate exposure (§11).

---

## 5. Capture and replay across the boundary

A routed plugin is captured once and replayed onto each session server, as an in-process one is;
across the boundary, each handler is a host-side proxy. `sandbox/activate` returns each capability's
name and configuration (title, description, annotations, schemas as JSON Schema) as plain data, once
per activation, so a new session costs no IPC. `sandboxCaptured` builds a `CapturedRegistrations` of
the existing shape from it, with a host-side proxy closure as each handler, and the manager replays
it with its own, unchanged `applyCapturedRegistrations`.

Both activation paths pass through one funnel, `activatePluginCapabilities`
(`src/plugins/plugin-manager.ts`), which applies a routed plugin to the template server too, so the
removal and gate arithmetic is the same on both tiers. A session that connects during an activation
is primed while still disconnected (`primeCapabilityHandlers`, `src/plugins/capability-priming.ts`),
because the SDK refuses the first registration of a kind on a connected server; the child primes
itself the same way.

### 5.1 What a proxied handler is

1. **Arity follows the schema.** The SDK calls a tool handler as `(args, extra)` when an input
   schema is registered and as `(extra)` when none is, so the proxy for a tool without a schema
   forwards no arguments rather than the request context.
2. **The connection is read at call time.** A closure that captured the client would leave every
   replayed session on a dead pipe after a restart. Reading it per call is why a restart that
   re-advertises the same names needs no re-registration (§4.3).
3. **The schema is rebuilt, permissively.** The SDK does not accept JSON Schema at registration
   (§10, question 1), so `jsonSchemaToZodShape` (`src/sandbox/schema-bridge.ts`) converts each
   advertised schema back into a zod shape. Correct means what the SDK's own renderer says: render,
   convert, render again, same bytes (`testing/test_sandbox_schema_bridge.js`). An unknown keyword
   becomes `z.unknown()` and is reported, so the copy is never stricter than the original. The host
   converts with the `untrusted` profile, which also leaves out a `pattern` and stops at a depth and a
   node limit, because the schema comes from the child; the child
   validates every call again against the plugin's real zod schema, and
   `testing/test_sandbox_supervisor.js` shows the child refusing a value only that schema can
   refuse. The host's copy exists so the SDK accepts the registration and `tools/list` describes the
   tool.

The child reads the bundle itself, so the shared tier's `produce` verifies it first, with
`verifyPluginBundle` (`src/plugins/plugin-loader.ts`, the checks the in-process path runs) and
`assertNoHostDependencies`. The in-process `reconcileCapabilities` and `Module._load` lint are not
repeated: the manager reconciles capability rows against the child's own advertisement, and
`--permission` refuses in the child what the lint would only report. A tool's discovery-claim batch
crosses inside its result and is observed once, in the host
(`testing/test_discovery_claims_sandbox_ipc.js`).

---

## 6. Per-capability disable and deactivate

The gate is host-side, and the child is never told that a capability is disabled. The gate already
lives in the host, in `plugin_tools.is_enabled` and each session's registration handles, wherever
the handler runs; and a gate in the child would be enforced by the process being contained, which
makes it advisory. Deactivate works the same way: the host withdraws the plugin, then sends
`sandbox/deactivate`. The host-side withdrawal is what makes it true; if the child ignored the
message, nothing would be served regardless.

### 6.1 How the gate is wired

[Security model](SECURITY_MODEL.md) describes the per-capability gate as an operator control. For a
routed plugin, `SandboxSupervisor` keeps a second layer, its own set of withheld capabilities, and
`src/plugins/plugin-manager.ts` drives it on every path:

- **The proxy checks the gate before the connection.** `withholdReason` answers `deactivated` when
  the plugin is not active and `disabled` when the capability is gated, and a withheld call is never
  forwarded. The SDK gate on each session server stays the primary control; the supervisor's set is
  the backstop for a handle that cannot be disabled, and the only control for a routed resource
  template. On the pinned SDK, `disable()` on a registered resource template sets the flag and
  reports no failure, while `resources/templates/list` does not filter on it and the template branch
  of `resources/read` does not check it.
- **`setCapabilityEnabled`** gates the supervisor before the session handles, in one synchronous
  region, for every kind on every call: disabling closes the proxy before the SDK delists the
  capability, and enabling opens it while the SDK still hides it.
- **Activation seeds the gate from the database**, in both directions, for every captured name,
  before a session can obtain a proxy closure. The database is the authority: the manager re-asserts
  every gate at activation. The supervisor's set survives a restart and a deactivate, so a child
  that comes back serving everything cannot re-enable what the operator disabled.
- **Deactivate is host-side first.** `SandboxSupervisor.deactivate` drops the plugin from its active
  set synchronously, before it sends `sandbox/deactivate`, so deactivating a plugin whose child has
  crashed succeeds with zero removals. The plugin's deactivation hook runs in the child, last, for at
  most 5 seconds; the host waits 6 for the answer when the activation said that there is a hook, and
  logs a failure.
- **A withheld call has its own code**, `ERR_SANDBOX_CAPABILITY_WITHHELD`, outside
  `RUNTIME_REFUSAL_CODES`, with `reason` `disabled` or `deactivated`: an `isError` tool result with
  `structuredContent.sandbox`, or a thrown `SandboxCapabilityWithheldError` for resources and
  prompts. Four outcomes stay apart: a `denied` syscall, an ordinary failure, an `unknown` outcome
  and a withheld call, which no permission grant would change.

`testing/test_sandbox_capability_gate.js` shows the child still listing a disabled tool while the
host refuses the call and nothing reaches the child.

---

## 7. Host services stay in the host (decision A)

`marketplace` and `registry-tools` receive the host's plugin manager and plugin database by
reference, as host services (`hostServicesFor` in `src/plugins/plugin-loader.ts`). A live object
reference cannot cross a process boundary, which left three options: **A**, keep both in the host,
without the sandbox's protection; **B**, give the child a stub whose methods round-trip to the host,
`install` and `activate` included, so a compromised `registry-tools` could install a plugin; or
**C**, narrow what the two need to a small, mostly read-only interface and do B over that.

**Decision: A.** B is rejected, because a contained plugin could escape by installing an uncontained
one; C is not built. `SHARED_TIER_PLUGINS` is the self-contained set
`testing/test_bundle_self_containment.js` records minus these two, and
`testing/test_sandbox_grants.js` fails if the lists stop agreeing. The child calls `createPlugin`
with no host services. More built-ins can be constrained by `--permission` than run in the child,
and [Plugin sandboxing](PLUGIN_SANDBOXING.md) states coverage per plugin accordingly.

---

## 8. What the tier closes in the escape suite

`testing/test_plugin_sandbox_escapes.js` runs a catalogue of synthetic escape attempts
(`testing/helpers/sandbox_escape_cases.js`) in the host process, where most succeed; it is opt-in.
`testing/test_sandbox_escape_containment.js` runs the same catalogue on every gated run in a real
child under `--permission`, spawned by the real supervisor with a real grant set, and fails unless
every case that escapes in the host process is refused there (`EXPECTED_GAPS_CLOSED`). One catalogue
serves both, because two copies would drift and the contained one would be the one to soften.

Each closed case reduces to reaching the filesystem or spawning a process: a dynamic `import()` of
`child_process` or `fs/promises` inside a handler, a `require()` deferred past the load guard,
`worker_threads` with `{ eval: true }`, the static-scan evasions, and an unscanned payload under
`dist/`. `--permission` refuses each at the syscall, with `ERR_ACCESS_DENIED` or
`Access to this API has been restricted`, however the module was obtained; the child never reads a
plugin's text or patches its loader, so the spelling of an access does not matter.

Not closed: the exec plugins, which hold `--allow-child-process` (the suite asserts that a child
given the flag runs the exec fixture); `memory-cmdb`, whose native code is outside the model;
network access, which no tier enforces ([Security model](SECURITY_MODEL.md)); and co-tenant
isolation (§9), which the suite asserts stays open by having one fixture read a sibling's bundle.

---

## 9. What is explicitly NOT protected

<!-- replicated-block: co-tenant-isolation -->

**Co-tenants in the shared sandbox are not isolated from each other.** They share one JS heap and
one union grant, so a plugin in that child can patch another tenant's functions, read whatever a
co-tenant left in memory, including a secret `credentials` has just decrypted, and read the others'
bundle directories.

That is weaker than one process per plugin, and it is accepted only because every tenant is a
first-party built-in whose source is in this repository. **It is not acceptable for an installed
plugin, and no installed plugin is in this tier, but what keeps it out is not a boundary.**
`PluginTierName` (`src/plugins/plugin-tier.ts`) is exactly `'host' | 'shared-sandbox'`, and
`resolvePluginTier` places every plugin that is not built in on the host, so **a plugin you install
runs in the host process with no boundary at all**, and every escape the shared tier refuses is
open to it. The per-plugin process that would give an untrusted plugin its own heap is proposed,
not built, and the type cannot represent it until it is.

**Measured, and pinned in the direction that matters.**
`testing/test_sandbox_escape_containment.js` activates two synthetic plugins in one sandbox and has
the first read a file out of the second's bundle. The read succeeds, and the suite asserts that it
succeeds, so a change that isolates co-tenants fails the build and names the files that then have
to change.

<!-- end replicated-block: co-tenant-isolation -->

**Replicated verbatim** into: `SECURITY.md`, `docs/PLUGIN_SANDBOXING.md`

`testing/test_doc_replica_parity.js` holds each copy named on that line to the block above, as in
§4.1a.

The weakness is accepted only while every tenant is a first-party built-in. The default routes
`prompts` and `openapi-bridge` into one child on a server that configures nothing, so the condition
holds on every deployment, and adding a tenant is the point at which to re-read this section. What a
process per plugin would cost is under [Measured cost](PLUGIN_SANDBOXING.md#measured-cost).

### The child's environment is an allowlist

`--permission` says nothing about `process.env`, so `SandboxSupervisor.start` builds the child's
environment with `selectChildEnv(envSource, grants.envAllowlist)`, which copies each allowed name
that is set and nothing else. `envAllowlist` is the union of three sources:

- `SANDBOX_ENV_ALLOWLIST`, the names Node itself reads;
- `pluginEnvAllowlist` over the plugins this deployment routes, from `SHARED_TIER_PLUGIN_ENV_READS`,
  a scan of each shared-tier bundle for literal `process.env` reads;
- `deriveUpstreamAuthEnvVars`, the variables named by the `upstreamAuth` and `specAuth` entries in
  the operator's `OPENAPI_BRIDGE_CONFIG`.

`SANDBOX_ENV_WITHHELD` is subtracted from the whole union, so no source can put a withheld name
back. Underneath that object `StdioClientTransport` spreads the SDK's `getDefaultEnvironment()`,
whatever the allowlist says (on Windows, the SDK's list for that platform in
`DEFAULT_INHERITED_ENV_VARS`), and `SandboxSupervisor.childEnvironmentNames` records only the names
the host handed over.
[The child's environment](PLUGIN_SANDBOXING.md#the-childs-environment-is-an-allowlist-not-the-hosts)
lists the names the child receives and why each withheld name is withheld, and
`testing/test_sandbox_child_env.js` probes a real routed child for all of it.

---

## 10. Review questions and their answers

1. **§5: does the SDK accept JSON Schema at registration, or must the host convert back to zod?**
   The host converts. On the pinned SDK (see
   [Dependencies and pins](../CONTRIBUTING.md#dependencies-and-pins)) `registerTool` types its
   schemas as zod (`AnySchema` in the SDK's `server/zod-compat.d.ts`), and `normalizeObjectSchema`
   returns `undefined` for plain JSON Schema; `testing/test_sandbox_schema_bridge.js` asserts this
   against the installed SDK. `json-schema-to-zod` is not used at run time: it generates source text
   (`jsonSchemaToZod` returns the string `z.object({…})`), so using it would mean evaluating text
   derived from what the child sent. It is a development dependency, `src/sandbox/schema-bridge.ts`
   converts directly (§5.1, point 3), and the same suite fails if the package ever returns a schema
   instead.
2. **§7: is the tier worth keeping without `marketplace` and `registry-tools`, or is option C worth
   doing first?** Decision A: the tier is `SHARED_TIER_PLUGINS`, and C is not built.
3. **§4.2: is a sandbox restart on an `OPENAPI_BRIDGE_CONFIG` change acceptable, or should
   openapi-bridge leave the tier?** A restart, built as `ensureGrantsCurrent`. It costs little,
   because a restart does not force re-registration (§5.1, point 2).
4. **§3.5: an in-flight call whose child died reports an unknown outcome, not a failure; does any
   caller treat an error as safe to retry?** The code is `ERR_SANDBOX_OUTCOME_UNKNOWN`, which is not
   a refusal code, and a caller must not retry on it. A call that times out is reported as an
   ordinary error instead (§3.5), so for timeouts the question is open (§11).

---

## 11. Known limits

- **A timeout is not reported as an unknown outcome.** A proxied call that passes the 60-second
  request timeout returns an ordinary error while its handler may still be running in the child
  (§3.5).
- **The sandbox codes do not reach a client on resources and prompts.** `SandboxOutcomeUnknownError`
  and `SandboxCapabilityWithheldError` carry a string `code`, and the SDK answers a thrown error
  whose `code` is not a number with JSON-RPC `InternalError` (-32603) and the error's message. Tool
  calls carry the code in `structuredContent.sandbox`.
- **Resource templates cross as a string.** The host rebuilds a `ResourceTemplate` around its proxy
  reader with `list: undefined`, so a routed template can be matched and read but not enumerated or
  completed. Whether `list` and `complete` become IPC calls is undecided.
- **A resource advertising neither `uri` nor `uriTemplate` is skipped** by `sandboxCaptured`, with a
  warning, so the host's set can differ from the manifest's.
- **`refreshSandboxGrants()` has no production caller.** It is the seam for a configuration reload
  or an administrative action.
- **A reconciliation takes no lifecycle claim.** `reconcileAfterSandboxRestart` runs inside another
  plugin's claim, where waiting on a second plugin's claim could deadlock unseen. Reconciliations are
  serialised against each other and both restart paths by the startup claim, but an operator
  activate or deactivate of the same plugin is not serialised against a reconciliation.
- **The child's pid is on `/health`** (§4.4), for callers on the same host or with a token. The child
  itself is told the status alone.
