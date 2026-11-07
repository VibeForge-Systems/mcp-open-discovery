# Plugin Authoring And Packaging

This guide covers the authoring model this repository expects for typed built-in or marketplace-ready plugins.

Package plugins as self-contained typed units: everything a plugin runs lives in its own package.

## Source Layout

Use a package-local layout under `plugins/src/<plugin>/`.

Recommended structure:

- `plugins/src/<plugin>/package.json`
- `plugins/src/<plugin>/tsconfig.json`
- `plugins/src/<plugin>/tsconfig.strict.json`
- `plugins/src/<plugin>/mcp-plugin.json`
- `plugins/src/<plugin>/src/index.ts`
- package-local helper modules under `src/`

## Authoring Rules

- keep `src/index.ts` thin
- register the final tool, resource, or prompt names directly from the typed package
- keep operational logic package-local
- do not import server-root implementation code into plugin business logic
- if a plugin is intentionally host-coupled, isolate that dependency behind one adapter module
- return structured content for tool calls
- support `response_format` for read-oriented tools when practical

### Tool Input Schemas

A tool's `inputSchema` is a zod **raw shape**: a plain object whose values are zod types, such as
`{}` for a tool that takes no arguments or `{ host: z.string() }` for one that does. Every built-in
passes one. Two other forms fail, and neither reaches a client:

- **A JSON Schema object is refused.** On the host path, where every installed bundle runs, nothing
  converts it, and the plugin does not activate:
  `registerTool` throws `inputSchema must be a Zod schema or raw shape, received an unrecognized object`.
- **A `z.object(...)` does not survive the host's own extension.** The loader adds the
  discovery-claims flag fields to every tool's shape by object spread (`withClaimFlags` in
  `src/plugins/plugin-loader.ts`), and only a raw shape survives the spread. A spread `z.object`
  makes `registerTool` throw on every session server, with the misleading message
  `Mixed Zod versions detected in object shape.`

**Build every field of one shape with one zod major.** The server runs zod 4. A bundle that vendors
zod 3 must build all of a shape's fields with it, because the SDK refuses a shape that mixes the two
with that same message. The loader matches the flag fields it adds to the shape's own version
(`isZod3Shape` in `src/plugins/plugin-loader.ts`).

### Never Write To Stdout

When the server runs the stdio transport, its standard output carries newline-delimited JSON-RPC
and nothing else. An installed plugin runs in the server process, and nothing redirects its output:
one `console.log`, or a dependency's `process.stdout.write`, lands in that stream and breaks the
client. Send diagnostics to stderr (`console.error`), or return them in a tool result. The sandbox
child sends a routed built-in's stdout to stderr (`isolateProtocolChannel` in
`src/sandbox/child-host.ts`), and an installed plugin never runs there.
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

There are two placements. The host decides which one you get, nothing you write in the manifest asks
for either, and the same bundle behaves differently in each. What follows is only what changes for
the author — `SECURITY.md` states what a running server enforces and `docs/PLUGIN_SANDBOXING.md` is
the per-plugin account of what is and is not contained. Read those for the tier model; do not read
the model back out of this file.

**Installed from the marketplace: the host process, with the host's privileges.** Tier resolution
returns `host` for any bundle that is not a built-in: an installed bundle that is not in the shared
tier gets the reason `not in the shared tier`, and `src/plugins/plugin-tier.ts:264` catches one
that reuses a routed built-in's name, with the reason `installed bundles resolve outside the shared
tier grant`. There are exactly two tier names
(`plugin-tier.ts:67`) and no installed plugin ever reaches the second one. So there is no boundary
between your code and the server: no separate process, no filesystem confinement, and the
`permissions` you declared changes nothing about what you can reach at runtime. Write an installed
plugin as if it were part of the server, because that is what it is.

**A routed built-in: a shared sandbox child process, alongside co-tenants.** Which built-ins are
routed is `MCPOD_SANDBOX_TIER` — see the policy flags below. There is one supervisor and therefore
one child (`src/plugins/plugin-tier-runtime.ts:101`), so every routed plugin in that deployment is a
co-tenant of yours inside a single process. A co-tenant can:

- **read your bundle.** The read grant is issued over each routed plugin's bundle **root**, not a
  per-tenant slice — `src/sandbox/grants.ts:528`. Every tenant can read every other tenant's
  `mcp-plugin.json` and `dist/`.
- **patch your module graph.** The child `require()`s each entry into one module registry —
  `src/sandbox/child-host.ts:332` — so a co-tenant loaded before you can replace anything you
  resolve.
- **read the environment you were started with.** Not the host's whole environment any more — the
  child's is an allowlist, built with `selectChildEnv()` from a computed set
  (`src/sandbox/supervisor.ts:460`; the `envSource` field doc at `:206-228` says why it is named
  that and what it used to be). `MCP_CREDS_KEY` and `DATA_DIR` are subtracted from it. But the
  allowlist is one union for the whole tier, so every name that crosses is readable by **every**
  tenant: a value your plugin needs is a value your co-tenants get. `SECURITY.md` states the
  narrowing and what it does not close.

**The sandbox boundary is between the child and the host. It is not between two tenants of the
child.** Treat a co-tenant exactly as you would treat any other code running in your own process,
because that is what it is. Do not ship a secret inside your bundle, and do not assume a value you
read from `process.env` is yours alone.

### Reads Are Granted, Writes Are Not Asked For, And Both Fail At First Tool Call

`buildNodeArgs` (`src/sandbox/grants.ts:979-985`) emits `--permission` plus one `--allow-fs-read`
per granted read path, then one `--allow-fs-write` per granted **write** path. A write grant is
therefore a mechanism that exists — it is exact-file granular and measured by
`testing/test_sandbox_write_grant.js`. What is true is that **nothing computes a write path in the
shipped configuration**: `ComputeGrantsOptions.writePaths` is caller-supplied, both real callers
compute one tier-wide grant at spawn with no manifest in scope, and the emitted argv accordingly
carries no `--allow-fs-write` at all. There is also no `--allow-child-process` and no
`--allow-worker`. So under a routed tier Node itself refuses at the syscall: a write anywhere, a
read outside the grant, a `child_process` spawn, a `worker_threads` isolate.

Nothing in your manifest changes that. No `permissions` field is an input to the grant computation,
and deliberately so — the block is not covered by the integrity hash, so reading it in the widening
direction would let a bundle grant itself a write path.

**None of that happens at load.** Registration builds handlers; the syscall happens when a handler
runs. So the plugin activates, its tools list, the boot log is clean, and the first real tool call
is where the author finds out.

**Do not try to tell the four apart by their text.** On node v22.22.1 all four carry the same
`code` — `ERR_ACCESS_DENIED` — and the same message shape, `Access to this API has been restricted.
Use --allow-fs-read to manage permissions.`, with only the suggested flag differing
(`--allow-fs-read`, `--allow-fs-write`, `--allow-child-process`, `--allow-worker`). That is also the
reason to trust the code: the host classifies a runtime refusal on the error **code** alone
(`src/types/tool.types.ts:185`), which catches all four — but only if you let the error propagate.

What this asks of an author: keep whatever writable state a routed plugin needs out of the
filesystem, and do not swallow a refusal into a generic error. A clean activation is not evidence
that the grants fit.

### The Load-Time Module Guard Does Not Run In A Routed Tier

The load-time `require()` guard described under `permissions` below
(`runCreatePluginWithRuntimeGuards` in `src/plugins/plugin-loader.ts`) runs **only on the
in-process path**. The static scan is not one of the differences: the host runs it through
`verifyPluginBundle`, in the same file, before it routes a bundle to the sandbox child, as it does
before loading one in its own process. The child then requires the entry with no guard
(`src/sandbox/child-host.ts` loads it with a bare `require()`) and reads `manifest.permissions`
nowhere at all, because containment there is the operating system's job.

So the same manifest means different things in the two placements, and neither meaning is
enforcement: in the host the `permissions` block widens the allowlists of both advisory checks, and
for a routed plugin it widens only the static scan's, which runs in the host before the child sees
the bundle. `SECURITY.md` states this from the other side.

## The Crash Contract

This is the one item here that changes how handler code is written.

- **No retry and no automatic respawn.** `src/sandbox/supervisor.ts:33-36` states it as a decision
  rather than an omission: a tool that had already executed a side effect before the crash would
  execute it twice, and the host cannot know whether it had. A restart is something a caller asks
  for.
- **In-flight calls report an outcome of `UNKNOWN`, not failure.** `SandboxOutcomeUnknownError`
  (`supervisor.ts:88-93`) carries the wording exactly: the call "may have completed, and it has NOT
  been retried". A tool call reports that as a result; `resources/read` and `prompts/get` throw it.
  Both carry one machine-readable code.
- **One tenant's crash takes down every co-tenant.** The child is one process. When it exits the
  supervisor marks the sandbox dead and logs every plugin that was active in it
  (`supervisor.ts:482-485`) — including yours, which did nothing wrong.

Therefore: **write every handler to be idempotent, and put the side effect last.** A caller that
sees `UNKNOWN` and calls again must not double-write, double-charge or double-enqueue. Where a tool
genuinely cannot be made idempotent, give it an explicit caller-supplied key that a second call can
be recognised by, and say so in the tool description — a caller cannot tell "never ran" from "ran
and the answer was lost" on your behalf.

## Packaging Rules

- build the plugin before packaging
- compute and maintain `dist.hash` against the packaged `dist/` tree
- vendor every runtime dependency into the packaged `dist/` — except a native addon, which is never
  vendored (see below)
- ship no compiled code: a bundle that contains a `.node` file is refused at build
- keep the manifest capabilities aligned with what the plugin actually registers
- validate the packaged artifact, not only the source tree

Vendoring is unconditional because both placements refuse the alternative, for different reasons. In
the host, `PLUGIN_ALLOW_RUNTIME_DEPS` defaults to `false` and an un-vendored dependency is refused
while the plugin registers. In a routed tier the refusal comes from Node: the child's read grant
covers your bundle root plus **nine named packages**, measured from the shipped child's own
`require.cache` (`CHILD_RUNTIME_PACKAGES`, `src/sandbox/grants.ts:346`), and nothing else under the
server's `node_modules` is readable. A dependency that resolves there is `ERR_ACCESS_DENIED` — at
module load that is a boot failure, but behind an error branch it is a refusal on the first call
that takes the branch, hours later.

### Native Addons Are Bound To The Host, Never Vendored

A compiled addon (`.node`) is built for **one** Node ABI and **one** libc. A bundle is built once,
committed, imported by the marketplace (`api/scripts/import-builtin-packages.js` in
mcp-od-marketplace) and redistributed to hosts that differ, while `package.json` admits
`engines.node "^22.15.0 || >=24"` — an open-ended range no set of prebuilt binaries can cover. That
is not hypothetical. `memory-cmdb@1.0.0.zip` vendored better-sqlite3's
`build/Release/better_sqlite3.node`, exporting `node_register_module_v127` (Node 22) and linked
against glibc. The first CI run on Node 24 (ABI 137) failed
`testing/test_blessed_build_is_content_addressed.js`, because the blessed build packed the runner's
binary. Installed from the marketplace, the same bundle could not load on Node 24, on musl (the
`node:24-alpine` image) or on arm64.

So a plugin that needs a native package **declares** it, and carries none of it:

```json
"hostDependencies": [{ "name": "better-sqlite3", "version": "^12.8.0" }]
```

What each side does with that:

- **The builder** (`build-blessed-plugins.js`) never vendors a host-bound package
  (`HOST_BOUND_PACKAGES`), wherever the dependency closure meets it. It refuses the build if the code
  requires one that the manifest does not declare. It also refuses a declaration nothing requires, a
  declaration that this build host's own copy does not satisfy, and any staged bundle that still
  contains a `.node` file.
- **The host** (`src/plugins/host-dependencies.ts`) accepts only names on
  `HOST_PROVIDED_DEPENDENCIES` (today: `better-sqlite3`). The admission test is that the server
  itself loads the package at boot (`plugin-db.ts` opens the plugin store with it), so the host's
  copy is correct for the running ABI and libc by construction. At verify, before any plugin code
  runs, the host refuses an unknown name, a range its copy does not satisfy (`^MAJOR.MINOR.PATCH`,
  `MAJOR >= 1`, npm caret semantics, a host prerelease never satisfies) and, **for an installed
  plugin**, any declaration at all unless the operator set `PLUGIN_ALLOW_NATIVE=true`. Builtins are
  exempt from the flag for the same reason they are exempt from the dist-hash and signature checks:
  they are compiled from in-repo source. They have always resolved the host's copy by directory
  walk.
- **The binding** is a CommonJS resolve hook scoped by plugin root. A `require('better-sqlite3')`
  from a file inside a root that declared it returns the host's own module, the same instance
  `plugin-db` holds, so the addon is never loaded twice. A root that did not declare it resolves
  exactly as before. In the Docker image (`PLUGINS_ROOT=/home/mcpuser/plugins`, beside
  `/home/mcpuser/app`) and under systemd (`{{DATA_DIR}}/plugins`) that means `MODULE_NOT_FOUND`: the
  hook never widens resolution for a plugin that did not ask, in a manifest the operator can read.
- **The shared sandbox** cannot honour a host dependency. The child has no binding, so the routed
  tier refuses such a bundle by name instead of letting it fail inside the child.
- **The marketplace** accepts the declared import under `bundled-only` only for a name on its own
  host-provided list. Its builtin importer refuses any archive that carries a compiled addon.

What the declaration costs: the plugin is coupled to the host's **major** version of the package.
A host that moves better-sqlite3 to 13.x refuses every bundle declaring `^12` until the bundle is
republished. The refusal happens at verify and names both versions, which is the failure you want.
The builtins have always had this coupling.

What it buys: the bundle is pure JavaScript, so it is byte-identical on every Node and platform the
host supports. memory-cmdb's bundle went from 4.6 MB to 0.8 MB, and the content-addressing suite
means the same thing on every runner: a rebuild changes nothing.
`testing/test_host_dependencies.js` pins every part of this, including a real signed install of
the shipped bundle into a `PLUGINS_ROOT` outside the application tree.

Do not put a pure-JavaScript package on the host-provided list. Sharing one couples every plugin
to the host's version and buys no portability: vendor it.

The repo-local packaging helper is:

- `plugins/scripts/build-blessed-plugins.js`

The schema contract lives at:

- `docs/mcp-od-marketplace/specs/schemas/mcp-plugin.schema.v2.json`

[The plugin manifest reference](reference/PLUGIN_MANIFEST.md) lists every field that schema
defines, with its type, constraints and description.

### Bundle Layout

`dist.hash` covers the files under the bundle's top-level `dist/` and nothing else, and a signature
covers only that hash
([SECURITY.md](../SECURITY.md#plugin-execution-what-the-permission-model-does-and-does-not-do)).
Lay the bundle out so that everything the plugin runs is inside it:

- Ship `mcp-plugin.json` and a single `dist/` at the archive root, or both inside one top-level
  folder, and nothing else.
- Put every file the plugin loads under that `dist/`, vendored dependencies included
  (`dist/node_modules/`). `manifest.entry` must resolve inside `dist/`.
- Under `dist/`, ship no file or directory whose name starts with `.`, such as `.keep` or `.bin/`.
  The packager and `mcp_od_store_verify` leave such names out of the hash and the install and
  activation checks do not, so the bundle reads as a hash mismatch in one place or the other, with
  no file named.
- Build and hash on a Node.js with full ICU, as official and distribution builds are. The hash
  orders paths with `Intl.Collator('en-US')` (`comparePluginPaths` in
  `src/plugins/integrity/path-order.ts`), and a small-ICU build can order them differently: a bundle
  hashed on one is refused elsewhere, and a server running on one can refuse a healthy bundle.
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
- **A bundle without a signature the server trusts**, except where the operator has allowed unsigned
  URL installs; [SECURITY.md](../SECURITY.md#plugin-execution-what-the-permission-model-does-and-does-not-do)
  sets out exactly when.

Activation then refuses a `dist/` whose hash does not match `dist.hash`, an `entry` that is absolute
or resolves outside `dist/` (`resolvePluginEntry` in `src/plugins/plugin-loader.ts`), and a
`hostDependencies` declaration the host cannot honour (see
[Native Addons Are Bound To The Host, Never Vendored](#native-addons-are-bound-to-the-host-never-vendored)).
A bundle refused at activation stays installed and inactive.

## Validation Expectations

Use the repo-local validation commands to verify lifecycle behavior.

- `npm run validate:typed-plugin-manager`
- `npm run validate:typed-plugin:<plugin>`

Validation should cover:

- install
- activate
- deactivate
- uninstall
- capability capture
- packaged dependency resolution

## Policy Flags That Matter

These flags shape the runtime acceptance rules for packaged plugins.

- `MCPOD_SANDBOX_TIER`
- `PLUGIN_ALLOW_RUNTIME_DEPS`
- `REQUIRE_SIGNATURES`
- `PLUGIN_REQUIRE_SIGNED`
- `STRICT_CAPABILITIES`
- `STRICT_INTEGRITY`
- `STRICT_SBOM` — enforces nothing; `mcp_od_store_list_policies` only displays it
- `SANDBOX_AVAILABLE`
- `PLUGIN_ALLOW_NATIVE`

See `docs/ENVIRONMENT_VARIABLES.md` for what each one accepts and does.

Three of these are easy to over-read, and the first two are easy to mistake for each other.
`MCPOD_SANDBOX_TIER` is the one that decides host versus shared sandbox child for a built-in; it
defaults to `prompts,openapi-bridge`, so routing is already **on** for those two on a server that
configures nothing. `SANDBOX_AVAILABLE` is an operator assertion consumed only by the
`sandbox-required` dependency policy; it creates no sandbox, and the `SANDBOX_AVAILABLE` entry in `docs/ENVIRONMENT_VARIABLES.md`
warns in as many words that the two are unrelated and share no code. `PLUGIN_ALLOW_NATIVE` decides
whether the static scan and the load-time guard refuse `.node` requires from plugin code, which they
do by default; it is a review aid, not confinement. It also decides whether an **installed** plugin
may declare `hostDependencies` at all, and that check is not advisory: it runs in
`verifyPluginBundle`, before any plugin code is required, and refuses the bundle by name.

## What The Manifest `permissions` Block Means

`permissions` (`network`, `fsRead`, `exec`) is a declaration of intent, useful for review. Declare
it accurately, and do not treat it as a boundary the runtime will hold for you.

Concretely, it widens the allowlist of core modules two advisory checks admit: the static scan,
which the host runs before every activation in either placement, and the load-time guard, which
runs on the in-process path only and lets the plugin `require()` them while it registers. `network`
admits `net`/`dns`/`http`/`https`/`tls`, `fsRead` admits `fs`, `exec` admits `child_process`. One function
states that mapping and both mechanisms call it (`restrictedModulesAllowedBy`,
`src/plugins/plugin-loader.ts:105`). It says nothing about what the plugin may reach once it is
running.

**There is ONE filesystem permission, and its name is narrower than what it grants.** `fsRead`
admits the `fs` **module**, and that module carries `writeFileSync`, `appendFileSync`, `mkdirSync`
and `rmSync`. So a plugin that declares `fsRead` can **write** — including into `$DATA_DIR`, where
the encrypted credential store lives — because in the host tier it is the server's own process
running as the server's own user, and there is no read-only `fs` to hand it instead. Declaring
`fsRead` states that your plugin touches the filesystem at all, not that it only reads.

`fsWrite` used to sit beside it and is **gone**: both booleans were ORed into the same single `fs`
allowlist entry, so either one alone admitted the whole module and `{ fsRead: true, fsWrite: false }`
told a reviewer something false. It was deleted rather than made real — `fs` is one module, the
guard is torn down before any handler runs, and a fourth advisory flag that looked like a write
boundary would have been worse than none. The manifest schema now refuses the key
(`additionalProperties: false`), no shipped manifest declares it, and one that reaches the loader
anyway grants nothing. Do not declare it.

**`network` gates those five imports and nothing else.** It constrains no egress, because Node has
no network permission — and in particular it does not touch global `fetch`, which is not a module
and so never reaches the guard. A plugin with `network` unset can call `fetch` freely. The shipped
case makes the point: `zabbix` declares `network: true`, imports none of the five, and reaches the
Zabbix API through global `fetch` (`plugins/src/zabbix/src/client.ts:70`). The declaration is honest
about intent and still unrelated to the egress that actually happens.

**No field grants `dgram`.** `dgram` is on the restricted list (`src/plugins/plugin-loader.ts:11`)
and no boolean adds it to the allowlist — with every one of them set true, a plugin that requires
`dgram` **while registering** is still refused. UDP is not expressible in this vocabulary.

Keep that claim at its measured boundary: it is a statement about **load time**, not about reach. A
tool handler that builds the specifier at call time — `require('dg' + 'ram')` — gets a working
`dgram.createSocket`, measured, because the static scan matches quoted specifiers only and the
`Module._load` patch is removed in a `finally` block the moment registration returns. The same
handler gets a working `fs` from a bundle that declared no permissions at all. So "refused" here
means "refused at registration", and that is the whole of what either mechanism can say.

The shipped SNMP plugin does not open a UDP socket: it spawns `snmpget`/`snmpwalk` as external
binaries (`plugins/src/snmp/src/tools.ts:1`, `:341`) and declares `exec: true`
(`plugins/src/snmp/mcp-plugin.json:14-18`). That is the mechanism, and it is all the tree records —
nothing in it says the missing `dgram` field is _why_ the plugin was written that way, so do not
read this as a worked example of the trade. What it does show is the shape of the declaration you
end up filing: `exec` is a broad permission, so if you reach for it, say in review what you are
actually spawning.

**`permissions` is outside the integrity hash and outside the signature.** `computeDistHash` walks
`dist/**` only (`src/plugins/integrity/hash-utils.ts:121-139`), and the signature payload is that
hash string and nothing more — `Buffer.from(distHash, 'utf8')`,
`src/plugins/integrity/signature-verifier.ts:12`. `mcp-plugin.json` is a **sibling** of `dist/`, so
`permissions`, `entry`, `capabilities`, `name` and `version` are covered by neither: flipping every
permission boolean leaves the dist hash byte-identical and the signature still verifying. Treat the
block as a request to a human reviewer, never as an attested fact, and never point at a valid
signature as evidence that it has not changed.

That is also the standing argument against ever turning one of these fields into a real grant. A
field the author controls, that no integrity check covers, must never be read in the **widening**
direction: a bundle could then widen its own grant by editing a file the signature does not reach.
Read in the **refusing** direction it is sound — a bundle that lies is contained and fails later —
which is why `docs/PLUGIN_SANDBOX_TIER3_DESIGN.md` keys a planned routing refusal on it.

`docs/PLUGIN_SANDBOXING.md` is the per-plugin account of what is and is not enforced, including the
three built-ins that run external binaries and therefore cannot be constrained by Node at all.

## Current Reference Shapes

This repository already contains several verified typed plugin shapes under `plugins/src/`.

- command and network-backed tools
- credential-backed API plugins
- SQLite-backed stateful plugins
- prompt-only plugins
- host-coupled administrative plugins

Use those existing plugin packages as the first reference point before adding new patterns.

## What To Target

New plugin work targets the typed plugin packages under `plugins/src/` and the typed plugin manager;
there is no other host shape in this repository.
