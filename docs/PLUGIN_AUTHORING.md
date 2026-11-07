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
the fields it uses and checks those in code, and each field's description says whether the server
reads it.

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

A tool's `inputSchema` is a zod **raw shape**: a plain object whose values are zod types, such as
`{}` for a tool that takes no arguments or `{ host: z.string() }` for one that does. Every built-in
passes one. Two other forms fail:

- **A JSON Schema object is refused.** On the host path, where every installed bundle runs, nothing
  converts it, and the plugin does not activate:
  `registerTool` throws `inputSchema must be a Zod schema or raw shape, received an unrecognized object`.
- **A `z.object(...)` does not survive the host's own extension.** The loader adds the
  discovery-claims flag fields to every tool's shape by object spread (`withClaimFlags` in
  `src/plugins/plugin-loader.ts`), and only a raw shape survives the spread. With a `z.object`, the
  plugin activates, but on every client session the tool lists only the flag fields the loader
  added, none of its own, and every call to it returns an error.

**Build every field of one shape with one zod major.** The server runs zod 4. A bundle that vendors
zod 3 must build all of a shape's fields with it, because the SDK refuses a shape that mixes the two
with the message `Mixed Zod versions detected in object shape.` The loader matches the flag fields
it adds to the shape's own version (`isZod3Shape` in `src/plugins/plugin-loader.ts`).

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
throws or rejects fails that call, and the client gets the error's message. An uncaught exception or
unhandled promise rejection from plugin code, such as one thrown from a timer or an unawaited
promise, stops the whole server with status 1
([The shutdown sequence](OPERATIONS.md#the-shutdown-sequence)). The rest of this section applies to
a routed built-in.

A routed plugin's calls cross a process boundary, and that changes how its handlers are written.

- **No retry and no automatic respawn.** A tool that had performed a side effect before the child
  died would perform it twice, and the host cannot tell whether it had (`SandboxSupervisor` in
  `src/sandbox/supervisor.ts`). The child stays down until something restarts it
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
covers only that hash ([What a signature covers](SECURITY_MODEL.md#what-a-signature-covers)). Lay
the bundle out so that everything the plugin runs is inside it:

- Ship `mcp-plugin.json` and a single `dist/` at the archive root, or both inside one top-level
  folder, and nothing else.
- Put every file the plugin loads under that `dist/`, vendored dependencies included
  (`dist/node_modules/`). `manifest.entry` must resolve inside `dist/`.
- Under `dist/`, ship no file or directory whose name starts with `.`, such as `.keep` or `.bin/`.
- Keep the bundle inside the server's
  [archive expansion limits](ENVIRONMENT_VARIABLES.md#plugin-archive-expansion-limits). They apply
  at install, to an archive or a directory, and to `dist/` again at every activation.

### What The Installer Refuses

Each of these stops an install, with an error that names the rule:

- **A manifest that is not version 2, or whose identity is outside the schema.** `manifestVersion`
  must be `"2"`. `name` must match `^[a-z0-9-_]+$` (lowercase letters, digits, `-` and `_`, at most
  100 characters) and `version` must match `^\d+\.\d+\.\d+(-[0-9A-Za-z-.]+)?$` (at most 64
  characters). These are the manifest schema's patterns, enforced by `assertValidPluginIdentity` in
  `src/plugins/manifest-identity.ts`.
- **An unsafe archive entry name**: empty, absolute, drive-prefixed (`C:`), containing a backslash,
  or climbing out with `..` (`assertSafeZipEntry` in `src/plugins/marketplace/local-import.ts`).
  Separate path segments with `/`.
- **Two entry names that differ only in case**, such as `dist/Index.js` and `dist/index.js`
  (`assertNoCaseCollidingEntries`, same file). They are one file on a case-insensitive filesystem.
- **A symbolic link** anywhere in the staged bundle (`SYMLINK_IN_BUNDLE`, raised by `copyDirectory`
  in `src/plugins/plugin-manager.ts`). This refusal comes after the install has written its database
  row, so it leaves that row and a partial directory behind; `mcp_od_store_remove` clears both (see
  [When An Operation Fails](PLUGIN_OPERATIONS.md#when-an-operation-fails)).
- **An archive with no `mcp-plugin.json`** at its root or inside its single top-level folder, or one
  over an [expansion limit](ENVIRONMENT_VARIABLES.md#plugin-archive-expansion-limits).
- **A `dist/` whose hash does not match `dist.hash`** (`dist hash mismatch`), from an archive or a
  directory (`importPluginFromFile` in `src/plugins/marketplace/local-import.ts`).
- **A URL download whose `Content-Type` is neither a zip type nor `application/octet-stream`**
  (`loadInstallArtifact` in `src/plugins/plugin-manager.ts`).
- **A bundle without a signature the server trusts**, except where the operator has allowed unsigned
  URL installs; [When an install needs a signature](SECURITY_MODEL.md#when-an-install-needs-a-signature)
  sets out exactly when.

Activation, at every start and every activate, refuses:

- **A `dist/` whose hash no longer matches** the manifest.
- **An `entry` that is absolute, resolves outside `dist/`, does not exist, or exports no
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

### Packaging A Bundle

`npm run build:plugins:blessed` runs the repository's packager,
`plugins/scripts/build-blessed-plugins.js`. For each directory under `plugins/src/` that has an
`mcp-plugin.json` and a compiled `dist/`, it:

- writes the `dist` block of the source manifest;
- stages a copy of `dist/` with every package the compiled code requires vendored under
  `dist/node_modules/`, resolved from the repository's own `node_modules`, apart from
  `@modelcontextprotocol/sdk` and the host-bound packages;
- refuses the build under the host-dependency rules above, or when the staged copy holds a `.node`
  file;
- writes `plugins/builtin/<name>@<version>.zip`, with a manifest whose `dist` block describes the
  `dist/` in that archive, and leaves a bundle whose content has not changed untouched.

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

The repository has no signing command. A signature is an entry in the manifest's `signatures`
array, and the server reads two of its fields (`verifySignatures` in
`src/plugins/integrity/signature-verifier.ts`):

- `keyId`, the id the operator trusts the key under. A signature whose `keyId` names no active key
  in the trust store does not verify, even when the key itself is trusted under another id.
- `signature`, the base64-encoded signature of the manifest's `dist.hash` value, verified with the
  algorithm the trust store records for that key: Ed25519 or RSA-SHA256. `alg` is informational.

Sign the manifest inside the packaged archive, which is the one the server reads. An Ed25519 key
pair can come from OpenSSL: `openssl genpkey -algorithm ed25519 -out publisher.key` writes the
private key, and `openssl pkey -in publisher.key -pubout -out publisher.pub` the public key to give
operators. With Node.js and that key:

```js
const crypto = require('node:crypto');

// manifest: mcp-plugin.json from the packaged archive, parsed. privateKeyPem: the publisher's key.
const signature = crypto.sign(null, Buffer.from(manifest.dist.hash, 'utf8'), privateKeyPem).toString('base64');
manifest.signatures = [{ alg: 'Ed25519', keyId: 'example-publisher-1', signature }];
```

Then write `mcp-plugin.json` back into the archive. Nothing under `dist/` changes, so `dist.hash`
still matches. With Info-ZIP, `unzip -p <archive> mcp-plugin.json` prints the packaged manifest,
and `zip <archive> mcp-plugin.json`, run in the directory that holds the signed copy, replaces that
one entry and leaves the others as they are. To build an archive from a directory tree instead, use
`zip -r -D`: without `-D`, `zip -r` also writes a record for every directory, and those records
count against `PLUGIN_MAX_ARCHIVE_ENTRIES`
([Plugin archive expansion limits](ENVIRONMENT_VARIABLES.md#plugin-archive-expansion-limits)).
`signBlessedBundleForValidation` in `src/validate-typed-plugin-manager.ts` signs a packaged archive
the same way, with a throwaway key. The schema allows up to five signatures, and one that verifies
is enough.

### How An Operator Trusts Your Key

Publish the public key as PEM, with the key id you sign under. The operator adds the key to the
server's trust store as [Installing A Plugin](PLUGIN_OPERATIONS.md#installing-a-plugin) describes.
The variables that seed the trust store at startup take an Ed25519 key only, and
`mcp_od_registry_add_signing_key` takes Ed25519 or RSA-SHA256 on a server whose operator set
`MCP_ALLOW_RUNTIME_TRUST_ANCHOR`
([Plugin Policy And Packaging](ENVIRONMENT_VARIABLES.md#plugin-policy-and-packaging)). The operator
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
