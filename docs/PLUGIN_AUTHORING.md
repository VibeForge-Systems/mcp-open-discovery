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

The static scan and the `require()` guard described under `permissions` below run **only on the
in-process path**. The sandbox child requires the bundle with no scan and no guard —
`child-host.ts:332` is a bare `require(entryPath)`, and the child reads `manifest.permissions`
nowhere at all — because containment there is the operating system's job.

So the same manifest means different things in the two placements, and neither meaning is
enforcement: in the host the `permissions` block widens an advisory lint's allowlist, and in the
child it is inert. `SECURITY.md` states this from the other side.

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
- vendor every runtime dependency into the packaged `dist/`, unconditionally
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

The repo-local packaging helper is:

- `plugins/scripts/build-blessed-plugins.js`

A bundle that vendors a native addon (a `.node` file; today only memory-cmdb, through
better-sqlite3) can be reproduced byte for byte only on the Node ABI, platform and architecture it
was blessed on, so the builder records that target in the bundle's embedded manifest as
`build.nativeAddons`. On any other target it never rewrites such a bundle. If everything except the
binary is unchanged it reports `[SAME]` and names the binary it did not compare. If anything else
is stale it fails, because the only bundle it could write would carry a binary for the wrong
target. Re-bless it on the recorded ABI (`process.versions.modules`; `127` is Node 22), or move it
to the current one deliberately with `node plugins/scripts/build-blessed-plugins.js
--rebless-native-abi`.

The schema contract lives at:

- `docs/mcp-od-marketplace/specs/schemas/mcp-plugin.schema.v2.json`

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
do by default; it is a review aid, not confinement.

## What The Manifest `permissions` Block Means

`permissions` (`network`, `fsRead`, `exec`) is a declaration of intent, useful for review. Declare
it accurately, and do not treat it as a boundary the runtime will hold for you.

Concretely, and on the in-process path only, it widens the allowlist of core modules the load-time
guard will let the plugin `require()` while it registers — `network` admits
`net`/`dns`/`http`/`https`/`tls`, `fsRead` admits `fs`, `exec` admits `child_process`. One function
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
