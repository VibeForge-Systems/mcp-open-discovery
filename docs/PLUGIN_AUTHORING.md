# Plugin Authoring And Packaging

This guide is for authors of an MCP Open Discovery plugin: a built-in under `plugins/src/`, or a
bundle an operator installs from a path or URL. It covers the source layout, the entry point, where
a plugin runs and what that asks of its code, how a bundle is packaged and signed, and what the
server refuses. [Plugin Operations](PLUGIN_OPERATIONS.md) covers installing and running a plugin,
and the [security model](SECURITY_MODEL.md) covers what the server enforces.

## Source Layout

A plugin is a self-contained typed package: everything it runs lives in its own directory. The
built-ins use this layout under `plugins/src/<plugin>/`:

- `package.json`
- `tsconfig.json`, which compiles `src/` to CommonJS in `dist/`, and optionally
  `tsconfig.strict.json` for a stricter typecheck
- `mcp-plugin.json`, the manifest
- `src/index.ts`, the entry point, with the plugin's other modules beside it under `src/`

[The plugin manifest reference](reference/PLUGIN_MANIFEST.md) lists every manifest field with its
type, constraints and description. It is generated from
`docs/mcp-od-marketplace/specs/schemas/mcp-plugin.schema.v2.json`, which is the published contract
for the format. The server does not validate a manifest against that schema as a whole: it reads
the fields it uses and checks those in code. A field's description, or
[License, Source And Maintainers](#license-source-and-maintainers), says whether the server reads it.

## The Entry Point

`entry` in the manifest names the module the server loads. It is relative to the bundle root and
must resolve inside `dist/`, and the schema's pattern is a `.js` or `.mjs` file under `dist/`. The
server loads it with `require()` (`importPluginModule` in `src/plugins/plugin-loader.ts`, and
`activatePlugin` in `src/sandbox/child-host.ts` for a built-in routed into the sandbox child), so
the entry is a CommonJS module or an ES module with no top-level await; `require()` refuses an ES
module graph that has one, with `ERR_REQUIRE_ASYNC_MODULE`. The built-ins compile TypeScript with
`"module": "commonjs"`.

The entry exports a function named `createPlugin`, either directly or as a property of its default
export (`extractCreatePlugin` in `src/plugins/plugin-loader.ts`). An entry that exports neither
fails activation with `Plugin entry does not export createPlugin(server)`.

### What `createPlugin` Receives

On each activation the server calls `createPlugin(server)` once and awaits it. `server` stands in
for the SDK's `McpServer` (`createCaptureProxy` in `src/plugins/plugin-loader.ts`). Its
registration methods record what the plugin registers rather than registering it, and every other
property reaches the real server underneath it: in the server process the template server, which
no client session uses, and in the sandbox child the child's own server, which only the host talks
to. Use the object to register and for nothing else. Write `createPlugin` with one parameter: any further argument is `undefined` for an
installed bundle and in the sandbox child.

The recording methods are `registerTool(name, config, handler)`,
`registerResource(name, uriOrTemplate, metadata, reader)` and `registerPrompt(name, config,
handler)`, with `config` as the SDK defines it for each. `tool`, `resource` and `prompt` are
recorded too, but only in the argument shapes `createCaptureProxy` reads, so use the `register`
forms. Each recording method returns `true`, not the SDK's registration handle: a plugin cannot
disable, update or remove what it registered. The host keeps the handles, and an operator's
[per-capability gate](SECURITY_MODEL.md#the-per-capability-gate) acts through them.

The SDK calls a tool handler as `(args, extra)` when the tool registers an `inputSchema` and as
`(extra)` when it does not. [Tool Input Schemas](#tool-input-schemas) says what form the schema
takes.

A handler has to be a function. The server refuses every call of a tool registered with an object, such as
the SDK's task handlers, because it cannot check who may call one, and it logs a warning.

### What Happens When It Settles

When `createPlugin` returns, or its promise resolves, the server applies what was recorded. In the
server process it registers the set on its template server and replays it onto every client session,
sessions that connect later included (`applyCapturedRegistrations` in
`src/plugins/plugin-loader.ts`, called from `src/plugins/plugin-manager.ts`). In the sandbox child
it registers the set on the child's own server, and the host replays proxies of it
([Capture and replay](PLUGIN_SANDBOX_DESIGN.md#5-capture-and-replay-across-the-boundary)). Either
way `createPlugin` runs once per activation, not once per session: every session calls the same
handler functions and shares whatever state they close over. Make every registration before
`createPlugin` settles. Its return value is ignored.

In the server process the server then compares the registered names with `capabilities` in the
manifest and logs any difference (`reconcileCapabilities` in `src/plugins/plugin-loader.ts`). It
refuses the activation for a difference only when the operator set `STRICT_CAPABILITIES` or
`PLUGIN_STRICT_CAPABILITIES`. A routed plugin is not compared. Keep `capabilities` equal to what
`createPlugin` registers.

If `createPlugin` throws or its promise rejects, the activation fails with that error and nothing
it recorded is served. [When An Operation Fails](PLUGIN_OPERATIONS.md#when-an-operation-fails)
gives the state the plugin is left in.

The loader drops only the entry module from `require.cache` before it loads it. The entry's top
level therefore runs again at each activation, while the modules it requires keep their state for
the life of the process. The load-time module guard is installed only while `createPlugin` runs
([Packaging Rules](#packaging-rules) says what it refuses).

### The Deactivation Hook

The entry may also export a function named `deactivatePlugin`, in the same place as `createPlugin`
(`extractDeactivationHook` in `src/plugins/deactivation-hook.ts`). Use it to forget secrets, and to
end timers, connections and processes that would otherwise stay behind. A plugin without one behaves
as if the function were empty.

```ts
export async function deactivatePlugin(): Promise<void> {
  sessions.clear();
}
```

The server calls it without arguments, once for each activation, when the plugin is deactivated,
updated or uninstalled, and when the server stops. It also calls it when `createPlugin` succeeded and
what it registered was then refused. A plugin in the sandbox child has its hook run there, with the
same permissions as the rest of its code.

- **It has 5 seconds.** After that the server goes on without it. A hook that throws, or runs out of
  time, is logged as `The deactivation hook of a plugin failed`, and the plugin is deactivated all the same.
- **It runs last.** The plugin's tools, resources and prompts are already withdrawn. Calls that were
  running are not waited for, so a handler can still be at work while the hook runs.
- **It must not block.** The limit cannot interrupt code that never yields, such as an endless loop:
  in the server process that stops the server, as it would in a handler. In the sandbox child a hook
  has a cost even when it never runs: from its activation on, the child ignores `SIGTERM` and
  `SIGINT`. If the server is killed while a plugin is in such a loop, only `SIGKILL` ends the child,
  and systemd sends that when its stop timeout ends. Export a hook only if there is something to
  clean up.
- **It may not run.** It is not called when `createPlugin` throws, when a process crashes or is
  killed, when the sandbox child restarts, or when a stdio server ends because its client closed
  standard input. Do not rely on it to save data.

### A Minimal Plugin

`src/index.ts`, compiled to `dist/index.js` with a `tsconfig.json` like the built-ins':

```ts
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

export async function createPlugin(server: McpServer): Promise<void> {
  server.registerTool(
    'example_echo',
    {
      title: 'Echo',
      description: 'Return the text it is given.',
      inputSchema: { text: z.string().describe('The text to return') },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ text }) => ({
      content: [{ type: 'text', text }],
      structuredContent: { text },
    }),
  );
}
```

`mcp-plugin.json` beside it, before packaging; the packager adds the `dist` block
([Distribution And Signing](#distribution-and-signing)):

```json
{
  "manifestVersion": "2",
  "name": "example-echo",
  "version": "1.0.0",
  "entry": "dist/index.js",
  "description": "Echoes the text it is given",
  "capabilities": { "tools": ["example_echo"], "resources": [], "prompts": [] },
  "dependenciesPolicy": "bundled-only"
}
```

The SDK is imported for its types only, and `zod` is vendored into the bundle when it is packaged
([Packaging Rules](#packaging-rules)). The plugin declares no `permissions`, because it imports no
restricted core module.

## Authoring Rules

- keep `src/index.ts` thin
- register the final tool, resource, or prompt names directly from the typed package
- keep operational logic package-local
- do not import server-root implementation code into plugin business logic
- if a plugin is intentionally host-coupled, isolate that dependency behind one adapter module
- import `@modelcontextprotocol/sdk` with `import type` only
- return structured content for tool calls
- support `response_format` for read-oriented tools when practical

### Tool Input Schemas

A tool's `inputSchema` is a zod **raw shape**, a plain object whose values are zod types, or a
`z.object(...)`. A raw shape is `{}` for a tool that takes no arguments or `{ host: z.string() }` for
one that does; every built-in passes one. The loader adds the discovery-claims flag fields
(`dry_run`, `batch_id`, `action_id`) to every tool's schema (`withClaimFlags` in
`src/plugins/plugin-loader.ts`):

- **A raw shape** gets them by object spread.
- **A `z.object(...)`**, zod 3 or zod 4, gets them through its own `.extend()`, so a `.strict()`
  object stays strict and a `.refine()` on a zod 4 object still runs.
- **A schema with no `.extend()`**, such as a zod 3 `.refine()` or a zod 4-mini object, is
  registered as it is, without the flag fields. The server says so once, on standard error:
  `Tool <name> declares an input schema with no usable .extend(), so it is registered without the discovery-claim flags`.
- **A JSON Schema object is refused.** On the host path, where every installed bundle runs, nothing
  converts it, and the plugin does not activate:
  `registerTool` throws `inputSchema must be a Zod schema or raw shape, received an unrecognized object`.

A result that carries claims is checked against what the server knows. The asserter must name the
tool, `asserted_at` and `valid_from` must lie within a minute of the call, and data from an address
the caller supplied must carry `source` with that address's origin. The server replaces the claim's
id with its own. [The limits](ENVIRONMENT_VARIABLES.md#discovery-claim-export) say what it keeps.

**Build every field of one shape with one zod major.** The server runs zod 4. A bundle that vendors
zod 3 must build all of a shape's fields with it, because the SDK refuses a shape that mixes the two
with the message `Mixed Zod versions detected in object shape.` The loader builds the flag fields it
adds in the schema's own major (`isZod3Shape` in `src/plugins/plugin-loader.ts` for a raw shape).

### Raising A Tool To Manage

Every tool needs a [permission level](SECURITY_MODEL.md#who-can-call-tools) of its caller, and a tool of an
installed plugin needs `use`. When one of yours changes how a system is administered, such as deleting
accounts or replacing keys, raise it in `mcp-plugin.json`:

```json
{
  "toolLevels": { "example_delete_account": "manage" }
}
```

- The field only raises. `use` is what a tool has without it, `look` is ignored, and the server logs a
  warning for it. Annotations such as `readOnlyHint` have no effect on the level.
- The level is one for the whole tool. Where one argument makes a call much more powerful, make that a tool
  of its own.
- A name the plugin does not register is logged as a warning, so a typing error is noticed.
- The field is protected like the rest of the manifest: only a signature by a key the server ships with
  covers it ([The tools of an installed plugin](SECURITY_MODEL.md#the-tools-of-an-installed-plugin)).

A server older than the permission levels ignores the field.

### Never Write To Stdout

When the server runs the stdio transport, its standard output carries newline-delimited JSON-RPC
and nothing else. An installed plugin runs in the server process, and nothing redirects its output:
one `console.log`, or a dependency's `process.stdout.write`, lands in that stream and breaks the
client. Send diagnostics to stderr (`console.error`), or return them in a tool result. The sandbox
child sends a routed built-in's stdout to stderr
([§3.1](PLUGIN_SANDBOX_DESIGN.md#31-mcp-over-stdio)), and an installed plugin never runs there.
`testing/test_stdio_boot_handshake.js` holds the server's boot, the built-ins' registration
included, to this rule; nothing checks what a handler prints when it is called.

### Caller Identity

A handler running in the server process receives the caller's identity as `extra.authInfo` when the
request arrived over HTTP with an accepted OAuth token: `clientId`, `scopes`, `expiresAt`, and `sub`
and `iss` under `extra` when token introspection returned them (`attachCallerIdentity` in
`src/runtime/oauth.ts`). Its `token` is always `[redacted]`. The HTTP transport withholds the
`Authorization`, `Proxy-Authorization` and `Cookie` headers from the MCP layer whether or not OAuth
is on (`withholdCredentialHeaders` in `src/transports/core/streamable-http-transport.ts`), so
`extra.requestInfo.headers` never carries them. Over stdio, AMQP, or HTTP with OAuth off,
`extra.authInfo` is undefined. A plugin routed into the sandbox child is called with the caller's
arguments only (`callTool` in `src/sandbox/supervisor.ts`); nothing from the caller's request
context, `authInfo` included, reaches it.

## Where Your Plugin Actually Runs

There are two placements. The host decides which one a plugin gets, no manifest field asks for
either, and the same bundle behaves differently in each. This section covers what changes for the
author. [Where the boundary is, per plugin tier](SECURITY_MODEL.md#where-the-boundary-is-per-plugin-tier)
states what a running server enforces, and [PLUGIN_SANDBOXING.md](PLUGIN_SANDBOXING.md) measures
each built-in plugin against it.

**Installed from a path or URL: the server process.** `resolvePluginTier`
(`src/plugins/plugin-tier.ts`) returns `host` for every bundle that is not a built-in, so an
installed plugin runs in the server process with the server's privileges, whatever its manifest
declares. Write an installed plugin as if it were part of the server, because it is.

**A routed built-in: a shared sandbox child process, alongside co-tenants.** `MCPOD_SANDBOX_TIER`
names the built-ins that run in the sandbox child
([Plugin Policy And Packaging](ENVIRONMENT_VARIABLES.md#plugin-policy-and-packaging)). The host runs
one child for all of them (`ensureSupervisor` in `src/plugins/plugin-tier-runtime.ts`), so every
other routed plugin is a co-tenant in the same process, with the access to your plugin that
[Two limits of the shared sandbox](../SECURITY.md#two-limits-of-the-shared-sandbox) describes. A
co-tenant also reads every environment variable the child receives, because the environment
allowlist is one union for the whole tier
([The child's environment](PLUGIN_SANDBOXING.md#the-childs-environment-is-an-allowlist-not-the-hosts)).

**The sandbox boundary is between the child and the host. It is not between two tenants of the
child.** Treat a co-tenant as you would any other code in your own process. Do not ship a secret
inside your bundle, and do not assume a value you read from `process.env` is yours alone.

### Reads Are Granted, Writes Are Not Asked For, And Both Fail At First Tool Call

A routed plugin holds read grants and nothing else: no write, child-process or worker grant
([What the child is granted](PLUGIN_SANDBOXING.md#what-the-child-is-granted)). No manifest field is an input to the
grant set (`computeSharedTierGrants` in `src/sandbox/grants.ts`), and the set is fixed when the child
starts ([§4.2](PLUGIN_SANDBOX_DESIGN.md#42-the-grant-set-fixed-at-spawn)). So Node refuses at the
call: a write anywhere, a read outside the grant, a `child_process` spawn, a `worker_threads`
worker. A package the plugin resolves from the server's `node_modules` that is not on the runtime
grant is a read outside it ([§4.2a](PLUGIN_SANDBOX_DESIGN.md#42a-the-runtime-grant)). The child's
TLS trust is also narrower than the server's ([TLS trust](PLUGIN_SANDBOXING.md#tls-trust)).

**None of that happens at load.** Registration builds handlers, and the refused call happens when a
handler runs. The plugin activates, its tools list, the boot log is clean, and the first real tool
call is where the refusal appears. A clean activation is not evidence that the grants fit.

**Tell the refusals apart by code, not by text.** On Node.js 22 all four carry the `code`
`ERR_ACCESS_DENIED`, and their messages differ only in the flag they name (`--allow-fs-read`,
`--allow-fs-write`, `--allow-child-process`, `--allow-worker`). The host classifies a runtime refusal by its code alone
(`describePermissionDenial` in `src/types/tool.types.ts`), which catches all four if the error
propagates. Keep whatever writable state a routed plugin needs out of the filesystem, and do not
turn a refusal into a generic error.

### The Load-Time Module Guard Does Not Run In A Routed Tier

The load-time `require()` guard (`runCreatePluginWithRuntimeGuards` in
`src/plugins/plugin-loader.ts`) runs only in the server process. The static scan runs in both
placements: the host runs it through `verifyPluginBundle`, in the same file, before it routes a
bundle to the sandbox child, as it does before loading one in its own process. The child then
requires the entry with no guard (`activatePlugin` in `src/sandbox/child-host.ts`) and reads
`manifest.permissions` nowhere, because the permission model contains the plugin there.

So the same manifest means different things in the two placements, and neither meaning is
enforcement. In the server process the `permissions` block widens what both advisory checks admit;
for a routed plugin it widens only the static scan's allowlist, and the scan runs in the host before
the child sees the bundle
([The permissions block is a declaration](SECURITY_MODEL.md#the-permissions-block-is-a-declaration)).

## The Crash Contract

An installed plugin runs in the server process, so its failures are the server's. A handler that
throws or rejects fails that call, and the client gets the error's message. An uncaught exception from plugin code, such as one
thrown from a timer, stops the whole server with status 1. A promise rejection nobody handles is logged,
and more than 10 of them within a minute stop the server the same way
([The shutdown sequence](OPERATIONS.md#the-shutdown-sequence)). The rest of this section applies to
a routed built-in.

A routed plugin's calls cross a process boundary, and that changes how its handlers are written.

- **No retry, and no automatic restart after a crash under a call.** A tool that had performed a side effect before the child
  died would perform it twice, and the host cannot tell whether it had (`SandboxSupervisor` in
  `src/sandbox/supervisor.ts`). The child stays down until something restarts it;
  only an exit with no call in flight is followed by a restart
  ([§4.3](PLUGIN_SANDBOX_DESIGN.md#43-crash-detection-and-restart)).
- **In-flight calls report an unknown outcome, not a failure.** The code is
  `ERR_SANDBOX_OUTCOME_UNKNOWN`, and the message says the call "may have completed, and it has NOT
  been retried" (`SandboxOutcomeUnknownError` in `src/sandbox/supervisor.ts`).
  [§3.5](PLUGIN_SANDBOX_DESIGN.md#35-in-flight-calls-when-the-child-dies-and-calls-that-time-out)
  gives the shape a client receives on each path.
- **A call that times out returns an ordinary error.** The host sends the child a cancellation and
  stops waiting, and the handler runs on unless it watches `extra.signal` (§3.5).
- **One tenant's crash takes down every co-tenant.** The child is one process. When it exits, the
  supervisor marks the sandbox dead and logs every plugin that was active in it, yours included.

Therefore: **write every handler to be idempotent, put the side effect last, and stop when
`extra.signal` aborts.** A caller that sees an unknown outcome or a timeout and calls again must not
double-write, double-charge or double-enqueue. Where a tool cannot be made idempotent, give it an
explicit caller-supplied key that a second call can be recognised by, and say so in the tool
description: a caller cannot tell "never ran" from "ran and the answer was lost".

## Packaging Rules

- build the plugin before packaging, and package it with the repository's packager
  ([Distribution And Signing](#distribution-and-signing))
- build, package and run on a Node.js build with full ICU, as official and distribution builds are
- vendor every runtime dependency into the packaged `dist/node_modules/`, except a native addon,
  which is never vendored (see below)
- import `@modelcontextprotocol/sdk` for its types only: the packager does not vendor it
- ship no compiled code: the packager refuses a bundle that contains a `.node` file
- require dependencies at module top level, as compiled `import` statements do
- keep the manifest's `capabilities` equal to what the plugin registers
- validate the packaged archive, not only the source tree

Vendoring is unconditional for a distributed bundle. In the server process, a package the bundle
does not carry resolves only if Node's directory walk from the plugin's install directory reaches
one. Under the default `PLUGINS_ROOT` it reaches the server's own `node_modules`, while in the Docker
image and under the systemd unit it reaches none, so a bundle that loads from a source checkout fails
there with `MODULE_NOT_FOUND` ([Core Runtime](ENVIRONMENT_VARIABLES.md#core-runtime)). A routed
built-in runs from its directory under `plugins/src/` and resolves packages from the server's
`node_modules`, where the child's read grant covers only the packages in `CHILD_RUNTIME_PACKAGES`
(`src/sandbox/grants.ts`). Any other package is `ERR_ACCESS_DENIED`: at module load the plugin fails
to activate, and behind an error branch the first call that takes the branch is refused
([§4.2a](PLUGIN_SANDBOX_DESIGN.md#42a-the-runtime-grant)).

The load-time guard adds one more rule in the server process. A `require()` of a package by name
made while `createPlugin` runs is refused, whether or not the bundle vendors the package, unless the
operator set `PLUGIN_ALLOW_RUNTIME_DEPS` and the manifest's `dependenciesPolicy` admits external
packages. A `require()` that runs while the entry module loads, at the top of the entry or of a
module it imports, comes before the guard is installed.

### Native Addons Are Bound To The Host, Never Vendored

A compiled addon (`.node`) is built for **one** Node.js ABI and **one** libc. A bundle is built once
and installed on hosts that differ, and `package.json` admits `engines.node` `^22.15.0 || >=24`, an
open range that no set of prebuilt binaries covers. A bundle that carried an addon would not load on
a host with another Node.js major, on musl (the `node:24-alpine` image), or on another CPU
architecture.

So a plugin that needs a native package **declares** it, and carries none of it:

```json
"hostDependencies": [{ "name": "better-sqlite3", "version": "^12.8.0" }]
```

What each side does with that:

- **The packager** never vendors a host-bound package (`HOST_BOUND_PACKAGES` in
  `plugins/scripts/build-blessed-plugins.js`), wherever the dependency closure meets it. It refuses
  the build if the code requires one that the manifest does not declare. It also refuses a
  declaration nothing requires, a declaration that the build host's own copy does not satisfy, and
  any staged bundle that still contains a `.node` file.
- **The host** (`src/plugins/host-dependencies.ts`) accepts only names on
  `HOST_PROVIDED_DEPENDENCIES`, which holds `better-sqlite3`. A name is admitted only when the
  server itself loads the package at boot (`src/plugins/db/plugin-db.ts` opens the plugin database
  with it), so the host's copy fits the running ABI and libc. At verify, before any plugin code
  runs, the host refuses an unknown name, a range its copy does not satisfy (`^MAJOR.MINOR.PATCH`
  with `MAJOR >= 1`, npm caret semantics, where a host prerelease never satisfies) and, **for an
  installed plugin**, any declaration at all unless the operator set `PLUGIN_ALLOW_NATIVE`. Built-in
  plugins are exempt from that flag.
- **The binding** is a CommonJS resolve hook scoped by plugin root (`bindHostDependencies`, same
  file). A `require('better-sqlite3')` from a file inside a root that declared it returns the host's
  own module, the instance the plugin database holds, so the addon is never loaded twice. A root
  that did not declare it resolves by Node's ordinary rules. In the Docker image
  (`PLUGINS_ROOT=/home/mcpuser/plugins`, beside `/home/mcpuser/app`) and under systemd
  (`{{DATA_DIR}}/plugins`) that means `MODULE_NOT_FOUND`: the hook never widens resolution for a
  plugin that did not ask, in a manifest the operator can read.
- **The shared sandbox** cannot honour a host dependency. The child has no binding, so the host
  refuses to route such a bundle and names the cause (`assertNoHostDependencies`, same file),
  instead of letting it fail inside the child.

What the declaration costs: the plugin is coupled to the host's **major** version of the package. A
host that moves better-sqlite3 to 13.x refuses every bundle declaring `^12` until the bundle is
republished. The refusal happens at verify and names both versions, which is the failure you want.
What it buys: the bundle is pure JavaScript, the same bytes on every Node.js and platform the host
supports. `testing/test_host_dependencies.js` pins every part of this, including a signed install of
the shipped `memory-cmdb` bundle into a `PLUGINS_ROOT` outside the application tree.

Do not put a pure-JavaScript package on the host-provided list. Sharing one couples every plugin to
the host's version and buys no portability: vendor it.

### Bundle Layout

`dist.hash` covers the files under the bundle's top-level `dist/` and nothing else, and a signature
covers only that hash ([What a signature covers](SECURITY_MODEL.md#what-a-signature-covers)). The
installer therefore refuses anything else a bundle carries, so lay it out so that everything the
plugin runs is inside `dist/`:

- Ship `mcp-plugin.json` and a single `dist/` at the archive root, or both inside one top-level
  folder that holds the `mcp-plugin.json`, and nothing else. A README, `LICENSE`, `package.json`, a
  root `node_modules/`, a second `dist/` nested deeper, `__MACOSX/` or a dotfile beside `dist/` is
  refused (`ENTRY_OUTSIDE_DIST`). Put the license text at `dist/LICENSE`
  ([License, Source And Maintainers](#license-source-and-maintainers)), and a README under `dist/` if
  it should ship.
- Put every file the plugin loads under that `dist/`, vendored dependencies included
  (`dist/node_modules/`). `manifest.entry` must be `dist/` followed by the path of a file in
  `dist/`, byte for byte (`MANIFEST_ENTRY_INVALID`), and `sbom.path`, when present, must start with
  `dist/`.
- Name every file and directory under `dist/` with ASCII letters, digits and `.` `_` `@` `+` `-`
  only, separated by `/` (`PATH_CHARSET`). No name starts with `.`, such as `.keep`, `.env` or
  `.bin/` (`PATH_DOT_SEGMENT`), and none ends with `.` (`PATH_TRAILING_DOT`). A name is at most 255
  bytes, a path at most 1,024 bytes and 32 segments deep (`PATH_TOO_LONG`, `PATH_TOO_DEEP`).
- Ship only regular files and the directories that hold them: no symbolic link, device or FIFO
  (`NOT_REGULAR_FILE`), no empty directory (`EMPTY_DIRECTORY`), no two names that differ only in
  ASCII case, such as `Index.js` and `index.js`, or two archive directory entries `Lib/` and `lib/`
  even when both are empty (`CASE_COLLISION`), no file with the name of a directory
  (`FILE_DIR_CONFLICT`), no name twice (`DUPLICATE_ENTRY`) and at least one file (`DIST_EMPTY`).
- Write each archive entry stored or deflated, unencrypted, without zip64 records and without an
  Info-ZIP Unicode Path field (`ENTRY_UNSUPPORTED`). Each entry must inflate to exactly the size
  and CRC-32 the archive declares for it (`ENTRY_CORRUPT`).
- Keep the bundle inside the server's
  [archive expansion limits](ENVIRONMENT_VARIABLES.md#plugin-archive-expansion-limits). They apply
  at install, to an archive or a directory, and to `dist/` again at every activation.

Nothing is skipped, folded or renamed to make a tree fit: one entry that breaks a rule refuses the
whole bundle, with an error that starts with the code named above and names the entry.

#### How `dist.hash` is computed

The format is `mcpod-dist-v2`, and the value is `mcpod-dist-v2:` followed by 64 lowercase hex
digits. Those digits are the SHA-256 of a canonical text: the line `mcpod-dist-v2`, then one line
per file under `dist/`, each holding the SHA-256 of the file's content in lowercase hex, a space, its
size in bytes, a space and its path relative to `dist/`. The lines are sorted by the bytes of the
path, every line ends with a line feed, and nothing follows the last one. Directory entries are not
hashed, and nothing outside `dist/` is.

The packager writes the value (see [Packaging A Bundle](#packaging-a-bundle)). To check one by hand
on Linux, for a tree that follows the rules above:

```bash
cd <bundle>/dist && find . -type f -printf '%P\n' | LC_ALL=C sort | while IFS= read -r p; do
  printf '%s %s %s\n' "$(sha256sum < "$p" | cut -c1-64)" "$(stat -c %s "$p")" "$p"; done |
  { printf 'mcpod-dist-v2\n'; cat; } | sha256sum
```

It prints the 64 hex digits that follow `mcpod-dist-v2:`. It does not apply the rules, so it is a
debugging aid, not a check. The server compares the whole string exactly, so an upper-case digit or
surrounding whitespace is refused (`DIST_HASH_MALFORMED`). The retired format, `sha256:` and 64 hex
digits, is refused wherever it appears (`DIST_HASH_V1`), and a bundle that carries it has to be
re-hashed and re-signed by its publisher. `src/plugins/integrity/dist-hash-v2.ts` is the
implementation, and `testing/fixtures/dist-hash-v2-vectors.json` holds the shared test vectors.

### What The Installer Refuses

Each of these stops an install, with an error that names the rule:

- **A manifest that is not version 2, or whose identity is outside the schema.** `manifestVersion`
  must be `"2"`. `name` must match `^[a-z0-9-_]+$` (lowercase letters, digits, `-` and `_`, at most
  100 characters) and `version` must match `^\d+\.\d+\.\d+(-[0-9A-Za-z-.]+)?$` (at most 64
  characters). These are the manifest schema's patterns, enforced by `assertValidPluginIdentity` in
  `src/plugins/manifest-identity.ts`.
- **A manifest field of the wrong type or over its size** (`MANIFEST_INVALID`, naming the field). The
  types, lengths and counts are the [schema's](reference/PLUGIN_MANIFEST.md): for example, a
  description of at most 300 characters, at most 500 tools, each named once, in at most 200 characters
  without control characters, and at most 16 signatures. Keys the schema does not name are allowed,
  except in an entry of `maintainers` (`assertValidManifest` in `src/plugins/manifest-validation.ts`).
- **A local source that is not a plain file or a directory** (`INSTALL_SOURCE_NOT_REGULAR`), or an
  archive over [`PLUGIN_MAX_ARCHIVE_FILE_BYTES`](ENVIRONMENT_VARIABLES.md#plugin-archive-expansion-limits)
  (`INSTALL_SOURCE_TOO_LARGE`). Neither is read (`openLocalInstallSource` in
  `src/plugins/marketplace/install-source.ts`).
- **A URL that is not `https`, or that leads to an address that is not public**, directly or by a
  redirect (`DOWNLOAD_INSECURE`, `DOWNLOAD_DESTINATION_REFUSED`).
  [Where an install may read from](ENVIRONMENT_VARIABLES.md#where-an-install-may-read-from) has the
  settings.
- **A `dist.hash` that is not an `mcpod-dist-v2` value**: `DIST_HASH_V1` for the retired
  `sha256:<hex>` form, `DIST_HASH_MALFORMED` for anything else. This is checked right after the
  identity, before anything is staged or any signature is looked at (`importPluginFromBuffer` in
  `src/plugins/marketplace/local-import.ts`).
- **An archive or directory that breaks a rule in [Bundle Layout](#bundle-layout).** Every entry
  of an archive is classified before any of it is extracted (`classifyArchive` in
  `src/plugins/integrity/hash-utils.ts`), and a directory install of a plugin that is not a
  built-in must hold exactly `mcp-plugin.json` and `dist/` (`assertPluginRootLayout`, same file).
  The older checks stay behind it: an entry name that is empty, absolute, drive-prefixed (`C:`),
  holds a backslash or climbs out with `..` is refused by `assertSafeZipEntry`, and two names that
  differ only in case by `assertNoCaseCollidingEntries`, both in `local-import.ts`.
- **A symbolic link that appears in the staged bundle after extraction** (`SYMLINK_IN_BUNDLE`,
  raised by `copyDirectory` in `src/plugins/plugin-manager.ts`). An archive cannot carry one, but
  another process can write into the staging directory. This refusal comes after the install has
  written its database row, so it leaves that row and a partial directory behind;
  `mcp_od_store_remove` clears both (see
  [When An Operation Fails](PLUGIN_OPERATIONS.md#when-an-operation-fails)).
- **An archive with no `mcp-plugin.json`** at its root or inside its single top-level folder
  (`MANIFEST_MISSING`), or one over an
  [expansion limit](ENVIRONMENT_VARIABLES.md#plugin-archive-expansion-limits).
- **A `dist/` whose hash does not equal `dist.hash` exactly** (`DIST_HASH_MISMATCH`, with both
  values in the message), from an archive or a directory.
- **A URL download whose `Content-Type` is neither a zip type nor `application/octet-stream`**
  (`DOWNLOAD_NOT_AN_ARCHIVE`, from `downloadPluginArchive` in
  `src/plugins/marketplace/archive-download.ts`).
- **A bundle without a signature the server trusts**, except where the operator has allowed unsigned
  URL installs; [When an install needs a signature](SECURITY_MODEL.md#when-an-install-needs-a-signature)
  sets out exactly when.

Installed files are created with mode `0644` and directories with `0755`, whatever the archive
declares. The server's umask can narrow both, and nothing widens them.

Activation, at every start and every activate, refuses:

- **A plugin installed under the retired `sha256:` format** (`DIST_HASH_V1`), before its files are
  read. Uninstall it and install the re-signed release.
- **An installed root that holds anything but `mcp-plugin.json` and `dist/`**, and a `dist/` that
  breaks a rule in [Bundle Layout](#bundle-layout) or whose hash no longer equals the manifest's.
  Built-in plugins, which run from this repository's own `plugins/src/<name>/`, are exempt from
  this item and the one above.
- **An `entry` that is not `dist/` and the path of a hashed file, does not exist, or exports no
  `createPlugin`** ([The Entry Point](#the-entry-point)).
- **What the static scan of `dist/` finds**, vendored packages included: a restricted core module
  the `permissions` block does not admit
  ([What The Manifest `permissions` Block Means](#what-the-manifest-permissions-block-means)), a
  `.node` require without `PLUGIN_ALLOW_NATIVE`, and, under `dependenciesPolicy` `sandbox-required`,
  `eval(` or `new Function(`.
- **A `dependenciesPolicy` the operator has not admitted**, or a non-empty `externalDependencies`
  under `bundled-only` ([`dependenciesPolicy`](reference/PLUGIN_MANIFEST.md#dependenciespolicy)).
- **A `hostDependencies` declaration the host cannot honour**
  ([Native Addons Are Bound To The Host, Never Vendored](#native-addons-are-bound-to-the-host-never-vendored)).
- **A `require()` of a package by name while `createPlugin` runs** ([Packaging Rules](#packaging-rules)).
- **An error thrown by `createPlugin`**, and a difference from `capabilities` when the operator set
  `STRICT_CAPABILITIES` ([What Happens When It Settles](#what-happens-when-it-settles)).

A bundle refused at activation stays installed and inactive.

## Distribution And Signing

A distributed plugin is an archive that holds `mcp-plugin.json` and `dist/` as
[Bundle Layout](#bundle-layout) describes, with a `dist` block written by the packager and a
signature from a key the operator trusts.

### License, Source And Maintainers

Say in the manifest who made the plugin and on what terms others may use it:

```json
"license": "MIT",
"copyright": "Example Organisation",
"repository": "https://example.org/source",
"maintainers": [{ "name": "Example Organisation", "url": "https://example.org" }]
```

| Field         | What to write                                                                                                                                                                                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `license`     | An SPDX license expression of at most 50 characters, such as `MIT` or `MIT OR Apache-2.0`. Use `LicenseRef-<name>` for terms that are not on the SPDX list, and `LicenseRef-Proprietary` for "all rights reserved"                                                    |
| `copyright`   | The name of the copyright holder, a person or an organisation, in 1 to 120 characters. Only the name: no "Copyright" and no year                                                                                                                                      |
| `repository`  | The `https` address of the source, at most 200 characters. It is needed when the license asks for source, as MPL, GPL, LGPL, AGPL, EPL, EUPL, CDDL and OSL do                                                                                                         |
| `maintainers` | 1 to 20 entries, each with a `name` of 1 to 100 characters and, if you like, a `url`, an `https` address of at most 200 characters. No other key is allowed, and so no email address: a published version cannot be changed, so an address in it cannot be taken back |

Put the license text itself at `dist/LICENSE`. `LICENSE.txt`, `LICENSE.md` or `COPYING`, directly under
`dist/`, will do as well. It is under `dist/` because nothing else may sit beside the manifest, and
because the hash and the signature then cover it. Copy it there after compiling and before packaging.
The server does not look for the file.

All four fields are optional. The server never refuses a plugin because one is missing, but it warns when
it installs one that declares no license. A marketplace may require them for new uploads. Where
`copyright` or `maintainers` is present, its form is checked as the table says, and a name with control or
invisible characters in it is refused too. Of `license`, `repository` and the free text in `author`, only
the type and the length are checked, and of `homepage` only the type.

`mcp_od_store_show` gives the four fields under `declaredByAuthor`, with `null` for one that the manifest
leaves out. They are your own statement: the server does not verify them, and they give nobody a right.
[A signature by a key the operator added](SECURITY_MODEL.md#what-a-signature-covers) does not cover them,
because it covers `dist/` only.

### Packaging A Bundle

`npm run build:plugins:blessed` runs the repository's packager,
`plugins/scripts/build-blessed-plugins.js`. For each directory under `plugins/src/` that has an
`mcp-plugin.json` and a compiled `dist/`, it:

- writes the `dist` block of the source manifest, with `dist.hash` in the `mcpod-dist-v2` format;
- stages a copy of `dist/` with every package the compiled code requires vendored under
  `dist/node_modules/`, resolved from the repository's own `node_modules`, apart from
  `@modelcontextprotocol/sdk` and the host-bound packages;
- removes from that staged copy every entry whose name starts with `.` (a vendored package's
  `.bin/` or `.package-lock.json`, say) and every directory left empty, and prints a
  `[PRUNE] <name>: dist/<path>` line for each one. It never changes the plugin's own `dist/`;
- refuses the build under the host-dependency rules above, when the staged copy holds a `.node`
  file, when the staged copy breaks any other rule in [Bundle Layout](#bundle-layout), or when
  `manifest.entry` does not name a file in it;
- writes `plugins/builtin/<name>@<version>.zip` holding `mcp-plugin.json` and the staged `dist/`,
  nothing else, with a manifest whose `dist` block describes the `dist/` in that archive, and leaves
  a bundle whose content has not changed untouched.

Compile the plugin first: `node scripts/tsc-build.js -p plugins/src/<name>/tsconfig.json`, which is
what `npm run build:plugin:<name>` runs for a built-in. The packager skips a directory with no
`dist/`. To check the archive it wrote, run `npm run build:ts`, then
`node dist-ts/src/validate-typed-plugin-manager.js <name>`, the command
`npm run validate:typed-plugin:<name>` runs for a built-in; it installs the archive as a signed,
non-built-in plugin in a temporary data directory.

Every directory under `plugins/src/` is also a built-in plugin of a server run from that tree,
installed and activated at boot.
[Changing a built-in plugin](../CONTRIBUTING.md#changing-a-built-in-plugin) covers contributing
one, what the validator checks, and the checks the merge bar runs.

The packager works only inside a checkout of this repository, and there is no standalone one. A
plugin that is not contributed here is packaged the same way, in a checkout kept for packaging: put
its source under `plugins/src/<name>/`, install the packages it requires into the checkout's
`node_modules` (`npm install --no-save <package>`), run the steps above, and take the archive from
`plugins/builtin/`. A server run from that checkout loads the plugin as a built-in, which needs no
signature, so check the archive with the validator, try the signed archive on another server, and
keep the plugin's directory and archive out of any commit to this repository.

### Signing A Bundle

`scripts/sign-plugin/` signs a packaged archive with a key in AWS KMS, Google Cloud KMS, Azure Key
Vault, HashiCorp Vault, OpenBao, a PKCS#11 device or a protected file, or with a signature made
elsewhere. [Signing A Plugin](PLUGIN_SIGNING.md) is its guide. What follows is what it does, for
anyone doing it another way.

A signature is an entry in the manifest's `signatures` array, and the server reads two of its fields
(`verifySignatures` in `src/plugins/integrity/signature-verifier.ts`):

- `keyId`, the id the operator trusts the key under. A signature whose `keyId` names no active key
  in the trust store does not verify, even when the key itself is trusted under another id.
- `signature`, the base64-encoded signature of the UTF-8 bytes of the manifest's `dist.hash`
  string, `mcpod-dist-v2:` tag included, verified with the algorithm the trust store records for
  that key: Ed25519, RSA-SHA256 (PKCS#1 v1.5, not RSA-PSS) or ECDSA-P256-SHA256 (DER-encoded).
  `alg` is informational. The keys the server ships with sign another value, the hash of the whole
  manifest ([The keys the server ships with](SECURITY_MODEL.md#the-keys-the-server-ships-with)); they
  sign VibeForge's own plugins only.

A signature over a retired `sha256:` value verifies nothing, because the server refuses that value
before it consults any key. To re-sign a release built with older tooling, rebuild it with the
current packager and sign the new value.

Sign the manifest inside the packaged archive, which is the one the server reads. With Node.js and an
Ed25519 private key:

```js
const crypto = require('node:crypto');

// manifest: mcp-plugin.json from the packaged archive, parsed. privateKey: the publisher's key.
const signature = crypto.sign(null, Buffer.from(manifest.dist.hash, 'utf8'), privateKey).toString('base64');
manifest.signatures = [{ alg: 'Ed25519', keyId: 'example-publisher-1', signature }];
```

Then write `mcp-plugin.json` back into the archive. Nothing under `dist/` changes, so `dist.hash`
still matches. With Info-ZIP, `unzip -p <archive> mcp-plugin.json` prints the packaged manifest,
and `zip <archive> mcp-plugin.json`, run in the directory that holds the signed copy, replaces that
one entry and leaves the others as they are. To build an archive from a directory tree instead,
run `zip -r -D <archive> mcp-plugin.json dist` in the directory that holds the two, so nothing
beside them is added. Without `-D`, `zip -r` also writes a record for every directory, and those
records count against `PLUGIN_MAX_ARCHIVE_ENTRIES`
([Plugin archive expansion limits](ENVIRONMENT_VARIABLES.md#plugin-archive-expansion-limits)).
`zip -r` also adds dotfiles, which the installer refuses, so remove them first.
`signBlessedBundleForValidation` in `src/validate-typed-plugin-manager.ts` signs a packaged archive
the same way, with a throwaway key. The schema allows up to sixteen signatures, and one that verifies
is enough.

### How An Operator Trusts Your Key

Publish the public key as PEM, with the key id you sign under. The operator adds the key to the
server's trust store as [Installing A Plugin](PLUGIN_OPERATIONS.md#installing-a-plugin) describes.
The variables that seed the trust store at startup take an Ed25519 key only, and
`mcp_od_registry_add_signing_key` takes Ed25519, RSA-SHA256 or ECDSA-P256-SHA256 on a server whose
operator set `MCP_ALLOW_RUNTIME_TRUST_ANCHOR`
([Plugin Policy And Packaging](ENVIRONMENT_VARIABLES.md#plugin-policy-and-packaging)). It refuses a key
that is not of the kind it is added as. The operator
then installs the archive from a path on the server's host or from an HTTP(S) URL.
[When an install needs a signature](SECURITY_MODEL.md#when-an-install-needs-a-signature) sets out
the installs that are accepted without one.

## Policy Flags That Matter

These operator flags change what the server accepts from a bundle.
[Plugin Policy And Packaging](ENVIRONMENT_VARIABLES.md#plugin-policy-and-packaging) defines each
one, with its values and default.

- `MCPOD_SANDBOX_TIER`: which built-ins run in the shared sandbox child
  ([Where Your Plugin Actually Runs](#where-your-plugin-actually-runs)). No installed plugin is
  routed.
- `PLUGIN_ALLOW_RUNTIME_DEPS`: whether `dependenciesPolicy` `external-allowed` and
  `external-allowlist` activate, and whether a package required by name while `createPlugin` runs
  is admitted ([Packaging Rules](#packaging-rules)).
- `STRICT_INTEGRITY`: whether an `external-allowlist` plugin needs an `integrity` on each
  `externalDependencies` entry, and whether an external package outside the server's dependency
  allowlist is refused rather than logged.
- `SANDBOX_AVAILABLE`: whether `dependenciesPolicy` `sandbox-required` activates. It is the
  operator's assertion; it creates no sandbox and is unrelated to `MCPOD_SANDBOX_TIER`.
- `PLUGIN_ALLOW_NATIVE`: whether the static scan and the load-time guard admit a `.node` require,
  and whether an installed plugin may declare `hostDependencies`
  ([Native Addons](#native-addons-are-bound-to-the-host-never-vendored)).
- `STRICT_CAPABILITIES` and its alias `PLUGIN_STRICT_CAPABILITIES`: whether a difference between
  `capabilities` and what `createPlugin` registers refuses the activation
  ([What Happens When It Settles](#what-happens-when-it-settles)).
- `REQUIRE_SIGNATURES` and its alias `PLUGIN_REQUIRE_SIGNED`, `PLUGIN_ALLOW_UNSIGNED_NETWORK` and
  `PLUGIN_ALLOW_NETWORK_AUTOACTIVATE`: whether a URL install needs a signature, and whether an
  unsigned one activates
  ([When an install needs a signature](SECURITY_MODEL.md#when-an-install-needs-a-signature)). A
  local install needs one whatever they say.
- `MCP_ALLOW_RUNTIME_TRUST_ANCHOR`: whether a key can be added to the trust store over MCP
  ([How An Operator Trusts Your Key](#how-an-operator-trusts-your-key)).
- `STRICT_SBOM`: nothing. `sbom` is informational, and `mcp_od_store_list_policies` only displays the
  flag.

## What The Manifest `permissions` Block Means

`permissions` (`network`, `fsRead`, `exec`) is a declaration for a human reviewer, and no boundary
enforces it.
[The permissions block is a declaration](SECURITY_MODEL.md#the-permissions-block-is-a-declaration)
says what each field does and does not stop.
Declare it accurately all the same, because two advisory checks read it and refuse a bundle that
imports a restricted core module it did not declare:

- `network` admits `net`, `dns`, `http`, `https` and `tls`, `fsRead` admits `fs`, and `exec` admits
  `child_process` (`restrictedModulesAllowedBy` in `src/plugins/plugin-loader.ts`). The `node:` and
  subpath forms, such as `node:fs/promises`, count as the module.
- The static scan reads the code under `dist/`, vendored packages included, before every activation
  in either placement. A vendored dependency that imports `http` needs `network` in your manifest.

`exec` is the broadest of the three. The shipped `snmp` plugin declares it to run `snmpget` and
`snmpwalk`. If you declare it, say in review what the plugin spawns.

Treat the block as a request to a reviewer, never as an attested fact
([What a signature covers](SECURITY_MODEL.md#what-a-signature-covers)), and never read a field of it
in the direction that widens a grant:
[the installed-plugin containment ADR](adr/ADR-installed-plugin-containment.md#per-plugin-refusal)
reads `exec` only in the direction that refuses.

[PLUGIN_SANDBOXING.md](PLUGIN_SANDBOXING.md) is the per-plugin account of what is and is not
enforced, including `net-utils`, `nmap` and `snmp`, which run external binaries and therefore
cannot be constrained by Node at all.

## Reference Plugins

The built-ins under `plugins/src/` cover the common shapes; read the closest one before adding a new
pattern. [The plugin reference](reference/PLUGINS.md) lists each one with its credentials, external
binaries and sandbox tier.

- tools that run external binaries: `net-utils`, `nmap`, `snmp`
- API clients with credentials: `proxmox`, `zabbix`, and `openapi-bridge`, which serves the APIs an
  operator configures
- the encrypted credential store, which `proxmox` also reads: `credentials`
- a SQLite-backed stateful plugin with a host dependency: `memory-cmdb`
- a prompt-only plugin: `prompts`
- host-coupled administrative plugins: `marketplace`, `registry-tools`
