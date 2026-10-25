# Tier 3 — Contained cells for installed plugins

**Status:** design, for implementation. **Base:** `dccb01b` (verified `git rev-parse HEAD`).

> **STATUS CORRECTION 2026-09-09 — THIS DOCUMENT'S BASE IS 68 COMMITS OLD. READ THIS FIRST.**
>
> `dccb01b` was 2026-08-23. HEAD is now `24a4d70` (2026-09-07), 68 commits later, and the shared
> tier this document reasons _around_ has moved underneath it. Nothing below has been deleted —
> the measurements are the reason the file exists — but three classes of statement have gone stale
> and are corrected in place where they appear:
>
> - **The write grant landed.** PR #108 added `SandboxGrantSet.writePaths` (`grants.ts:537`) and
>   `buildNodeArgs` now emits `--allow-fs-write` (`:983`), file-granular. What did NOT change is the
>   conclusion drawn from its absence: the shipped configuration still computes no write path, and
>   `credentials`/`proxmox` are still refused — for one-heap co-tenancy and a withheld
>   `MCP_CREDS_KEY`, not for a missing grant (`src/plugins/plugin-tier.ts:43-56`).
> - **Finding 5's contradiction was resolved.** Both documents it cites were rewritten; see the
>   note at that finding.
> - **Line citations drift.** This file carries ~26 stale `file.ts:N` references against today's
>   tree, tracked as Ballast `01M1NQVRPCDB242JB440YNX3KS`. Re-derive any citation before relying
>   on it rather than quoting it forward.
>
> Every citation in this block was verified against `24a4d70` on 2026-09-09. What is NOT stale:
> tier 3 still does not exist, `PluginTierName` is still `'host' | 'shared-sandbox'`, every
> installed bundle still resolves to `host`, and the node measurements still reproduce on v22.22.1.
> **Environment for every measurement in this document:** Node **v22.22.1**, this checkout, this machine.

Every number below was measured by running it. Where a measurement contradicts an existing comment,
a shipped document, or one of the three input designs, that is called out rather than smoothed over.

**This document is PROPOSED, not ratified.** `docs/PLUGIN_SANDBOX_DESIGN.md` is the binding contract
for the shared tier; nothing here supersedes it until a maintainer says so. It is checked in at draft
status because the alternative is losing the measurements, and because the gaps it names are real
whether or not its answers are adopted.

**Verification provenance, so a reader knows what carries what weight.** The document is the
synthesis of three independently-authored designs, each attacked by a separate adversarial reviewer
(two were ruled _wounded_, one _fatal_). The following were re-measured independently before this was
committed, and hold: the lexical path matching of `--allow-fs-read` and its outward symlink leak; the
`dist-ts` over-grant; that `getHostServices()` was handed to every in-process plugin unconditionally
(**since fixed — Stage 2 landed; see §4.8**); that `install()` accepts `isBuiltin` and
`resolvePluginRoot` falls through to the extraction record;
that a child-supplied `pattern` blocks the host event loop; and the central bet — that
`computeDistHashDetailed` returns a file list whose walk skips symlinks by construction, so a grant
derived from it cannot contain one. Individual line-number references throughout, the 608-grant
supervisor transcript in §2, and §7's inventory of already-false documentation claims are the
design process's own measurements and have NOT each been independently reproduced. Treat them as
strong leads to check during implementation, not as settled fact.

Note also that §7 Stage 1 is partly superseded: the `dist-ts` narrowing and the reachability test
landed separately, ahead of this document.

---

## 1. The problem, in the code as it stands today

`src/plugins/plugin-tier.ts:67` declares the whole tier vocabulary:

```ts
export type PluginTierName = 'host' | 'shared-sandbox';
```

There is no third value, and `PluginTierDecision` (`src/plugins/plugin-tier.ts:69-79`) carries only
`{tier, reason}` — no bundle root, no child identity, no grant. An installed plugin therefore runs
`require()`d into the server process with no boundary at all.

**The briefing names the wrong mechanism for this, and all three designs' readers caught it.** The
briefing quotes rule 4 (`src/plugins/plugin-tier.ts:264-266`, `if (!input.isBuiltin) return
{tier:'host', ...}`). Rule 4 is almost never reached. **Rule 2 fires first**
(`src/plugins/plugin-tier.ts:258-260`):

```ts
if (!SHARED_TIER_PLUGINS.includes(input.manifest.name)) {
  return { tier: 'host', reason: 'not in the shared tier' };
}
```

and `SHARED_TIER_PLUGINS` is a frozen list of five **builtin** names (`src/sandbox/grants.ts:64-70`).
An installed plugin called anything else never reaches rule 4. Rule 4 is reachable only on a _name
collision_ with one of those five. Anyone who goes looking to relax rule 4 will be editing the wrong
line.

Stronger still: **an operator cannot even ask for an installed plugin to be contained.**
`parseRouted` throws `SandboxTierUnsupportedError` for any name outside the frozen five
(`src/plugins/plugin-tier.ts:163-169`), so `MCPOD_SANDBOX_TIER` cannot _name_ a marketplace plugin.

Five further facts that constrain any fix:

1. **`is_builtin` is a mutable column a plugin can write.** It is `Boolean(plugin.is_builtin)` read
   from SQLite (`src/plugins/plugin-manager.ts:1485`), written from a caller option
   (`:1015`), and `isBuiltin` is a public field of the exported `PluginInstallOptions`
   (`src/types/lifecycle.types.ts:46-48`). Every host-tier plugin used to be handed the raw
   `plugin-manager` module including `install()`, by a `getHostServices()` called unconditionally.
   **Stage 2 has landed (§4.8):** `hostServicesFor` hands those modules only to a bundle whose
   directory IS `findBuiltinPluginRoot(manifest.name)`, so an installed plugin can no longer reach
   `install()` that way. The column itself is unchanged and is still settable by anything that does
   hold a manager reference — the predicate a tier-3 design keys trust on must still not be it.
2. **`extraction_path` is a plain TEXT column trusted with only `existsSync`.**
   `src/plugins/plugin-manager.ts:572-575` — no containment re-assertion, unlike the install-time
   guard at `:978`. And a **directory install** records the operator's own arbitrary absolute path
   and copies nothing (`src/plugins/marketplace/local-import.ts:80-88`; the `else` branch at
   `src/plugins/plugin-manager.ts:1022-1027`).
3. **The signature covers the dist-hash _string_ only** (`src/plugins/integrity/signature-verifier.ts:12`
   — `Buffer.from(distHash, 'utf8')`). `permissions`, `entry`, `capabilities`,
   `dependenciesPolicy`, `name` and `version` are unsigned even on a signature-verified bundle, and
   `PluginPermissions` is three booleans with no path list (`src/types/manifest.types.ts:83-88`).
   **There is no manifest-based answer to "a grant the bundle cannot widen."**
4. **The singleton is not in the supervisor.** `src/sandbox/supervisor.ts` has zero module-level
   mutable state — the only module-scope declarations in 1151 lines are five consts (`:71, :72,
:124, :127, :135`). Every single-child assumption is in `src/plugins/plugin-tier-runtime.ts`
   module scope: `:101, :102, :110, :120, :135, :143, :233, :258, :283, :576`. **The briefing's
   "SandboxSupervisor is effectively a singleton" is false and points implementers at the wrong
   file.** Measured: I ran **4 supervisors concurrently in one host process**, four distinct pids.
5. **Two shipped documents already contradict themselves.** `docs/PLUGIN_SANDBOXING.md:300-306` and
   `SECURITY.md:230-235` both say the routing is not built; each contradicts its own file's opening
   (`PLUGIN_SANDBOXING.md:7-9`; `SECURITY.md:116-118`). And
   `docs/PLUGIN_SANDBOXING.md:318-319` promises tier 2 "a write scoped to `DATA_DIR`" that
   `src/sandbox/grants.ts:290-292` has never emitted.
   > **SUPERSEDED 2026-09-09 — the finding was acted on and is now closed.** All three citations
   > point at unrelated text today, and one says the opposite of what is reported here:
   > `SECURITY.md:230-235` now states that the shared-tier escapes ARE closed against the routed
   > plugins. `PLUGIN_SANDBOXING.md:300-306` and `:318-319` are now the exec-broker section. The
   > `DATA_DIR` write promise was removed from `PLUGIN_SANDBOXING.md` on 2026-09-05 and the
   > refusal reason corrected across five documents and two runtime strings (PR #113). The
   > "has never emitted" clause is also false as of PR #108 — see the header correction. Kept
   > because the finding was real when written and the repair is the useful record.

---

## 2. Recommendation, and the bet

**Give every installed plugin its own supervised child, granted the _exact file list the integrity
hash already covers_ and nothing else, addressed through a keyed cell registry that replaces the ten
module singletons in `plugin-tier-runtime.ts`; refuse the activation — per plugin, never per boot —
of any bundle for which that grant cannot be derived.**

The bet is a specific one and it is the thing that separates this from the three designs it is
synthesised from. **All three treated the bundle grant as a subtree (`<root>/*`) and all three were
wrong to.** Measured, Node v22.22.1, grant `--allow-fs-read=<bundle>/*` and nothing else:

```
OK   own dist                      module.exports={}
OK   sidelink->secret              TOPSECRET
OK   hostroot->/etc/passwd         2908 bytes
OK   hostroot->plugin_store.db     SQLite format 3
DENY direct /etc/passwd            ERR_ACCESS_DENIED
DENY direct plugin_store.db        ERR_ACCESS_DENIED
DENY parent traversal              ERR_ACCESS_DENIED
OK   /proc/self/environ            5523 bytes
```

**Node matches the granted pattern lexically. A symlink anywhere inside a granted subtree is a read
grant on its target.** One symlink named `hostroot -> /` inside a bundle turns "its own directory"
into the whole filesystem, including the credential store — while the same file at its real path is
denied. And it chains: a child spawned with **2** environment variables recovered **73** parent
variables, including `ZBX_TOKEN` and `FAKE_PASSWORD`, by reading `/proc/<ppid>/environ` through that
link. Environment narrowing is worth exactly as much as the filesystem grant and not one bit more.

The bet: **make the grant coextensive with the integrity check.** `computeDistHashDetailed`
(`src/plugins/integrity/hash-utils.ts:121-134`) already returns `files: string[]` — the exact
relative paths the hash covers — and `collectOrderedFiles` (`:63-79`) **skips anything that is not
`entry.isFile()`**, so the hashed set is symlink-free _by construction_. Grant exactly those files,
plus `mcp-plugin.json`, as exact-file grants. The result, measured against the real
`SandboxSupervisor` with a third-party bundle outside the deployment tree with two symlinks planted
inside it (`sneaky.txt -> secret`, `rootlink -> /`):

```
BOOT OK grants=608 pid=3171691
ACTIVATE tools=1 prompts=1
  own dist                          READ OK const { z } = require('zod');
  in-bundle symlink file            READ DENY ERR_ACCESS_DENIED
  symlink to / then passwd          READ DENY ERR_ACCESS_DENIED
  symlink to / then plugin_store.db READ DENY ERR_ACCESS_DENIED
  host db direct                    READ DENY ERR_ACCESS_DENIED
  credentials compiled              READ DENY ERR_ACCESS_DENIED
  host package.json                 READ DENY ERR_ACCESS_DENIED
  /etc/passwd                       READ DENY ERR_ACCESS_DENIED
  ENV keys: HOME,LOGNAME,NODE_ENV,PATH,SHELL,TERM,USER | secretish: []
  NETWORK: NET OK egress works
STOP OK
```

Three properties fall out at once, and each closes a hit an adversarial reviewer landed:

- **Symlink-immune.** The grant enumerates files, not directories; the enumeration skips symlinks.
- **Never wider than what was verified.** All three input designs conceded "unhashed bytes sit
  inside the grant" (`assets/`, a vendored `node_modules`, `install.lock.json`). Here the granted set
  _is_ the hashed set. That concession is gone.
- **Not widenable by the bundle.** Adding a file changes the hash, and `verifyDistHash`
  (`src/plugins/integrity/hash-utils.ts:351-353`) runs before the spawn.

The last line of that transcript is the honest half of the bet. **`NETWORK: NET OK egress works`.**
See §5.

---

## 3. The four questions

### Q1 — Grant derivation

**Rule: the tier-3 grant is a pure function of `(EXTRACT_ROOT, pluginId, the verified dist hash)`.
No manifest field, no DB path column, and no `is_builtin` bit is an input.**

**The root.** A new export mirroring `findBuiltinPluginRoot` (`src/plugins/plugin-manager.ts:536-548`)
against the other anchor:

```ts
export function installedBundleRootFor(pluginIdValue: string): string | null {
  let candidate: string;
  try {
    candidate = assertContainedIn(EXTRACT_ROOT, path.join(EXTRACT_ROOT, pluginIdValue), 'Installed plugin root');
  } catch {
    return null;
  }
  if (!fsSync.existsSync(candidate)) return null;
  // assertContainedIn resolves LEXICALLY and does not follow symlinks — manifest-identity.ts:93-96
  // says so itself. Without this, a symlink at <EXTRACT_ROOT>/<id> redirects the whole cell.
  try {
    const real = fsSync.realpathSync(candidate);
    const realRoot = fsSync.realpathSync(EXTRACT_ROOT);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return null;
  } catch {
    return null;
  }
  return candidate;
}
```

`EXTRACT_ROOT` is `path.join(PLUGINS_ROOT, '.installed')` (`src/plugins/plugin-manager.ts:97-98`) —
the _same constant_ `performInstall` asserts its copy target against at `:978`. "The directory the
host created" and "the directory the child is granted" are the same expression, not two that agree
by coincidence.

The pluginId cannot traverse: it is built in exactly one place as `${name}@${version}`
(`src/plugins/manifest-identity.ts:75-78`) behind `assertValidPluginIdentity`, with
`PLUGIN_NAME_PATTERN = /^[a-z0-9-_]+$/` and a semver-shaped version pattern (`:21-23`). No `/`, no
`..`. And `assertContainedIn` uses `path.relative`, not a prefix test (`:98-107`), so `/a/b-evil`
does not pass for base `/a/b`.

**The grant.** One call gives both the integrity verdict and the grant, from one enumeration, so
they cannot diverge:

```ts
const det = computeDistHashDetailed(path.join(root, 'dist'));
if (det.hash.toLowerCase() !== manifest.dist.hash.toLowerCase()) refuse('dist hash mismatch');
const bundlePaths = [
  path.join(root, 'mcp-plugin.json'), // exact file
  ...det.files.map((f) => path.join(root, 'dist', f)), // exact files, symlink-free by construction
];
```

`manifest.entry` is already forced inside `dist/` (`src/plugins/plugin-loader.ts:587-609`: _"The
integrity hash only covers `<rootDir>/dist`. The manifest.entry must therefore resolve to a file
INSIDE dist/"_), so the entry is always in the granted set.

**Dependencies must be vendored inside `dist/`, and that is a real constraint on plugin authors.**
Measured: a bundle outside the deployment tree cannot resolve _any_ host package —
`require('zod')` walks its own ancestor `node_modules` chain, finds nothing, reaches the global
search path and gets `ERR_ACCESS_DENIED` from `node:internal/modules/package_json_reader:116`
(rather than `ENOENT`), which throws. There is no `NODE_PATH` or `module.paths` injection anywhere in
this repository. Vendoring into `<root>/node_modules` would put the dependency _outside_ the hash;
vendoring into `<root>/dist/node_modules` puts it **inside** the hash and inside the grant.
Measured with `zod` vendored there: `fileCount: 597`, and under 598 exact-file grants
`require entry OK, exports: createPlugin`.

Design 1 concluded from the same evidence that "the grant therefore covers unhashed bytes… That is a
real gap and I am not closing it." Vendoring under `dist/` closes it. This is the single most
load-bearing difference between this document and its inputs.

**Argv cost.** 608 grants spawned fine. `getconf ARG_MAX` is 2,097,152 on this box; 608 paths at
~120 bytes is ~73 KB, about 3.5% of the limit. A bundle vendoring a large tree could approach it —
see §10.

**What is deliberately _not_ an input, and why each is poison:**

| Rejected input                       | Why                                                                                                                                                                                                                                     |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugin_extractions.extraction_path` | Plain TEXT (`plugin-manager.ts:1790`), trusted with only `existsSync` (`:572-575`). Used **only** to detect disagreement: if it does not resolve to `installedBundleRootFor(id)`, refuse. It can say _no_; it can never produce a path. |
| `manifest.name`                      | `/^[a-z0-9-_]+$/` (`manifest-identity.ts:21`) lets a bundle call itself `credentials`. Key on the row's primary key `id`.                                                                                                               |
| The whole manifest                   | Unsigned (fact 3, §1). Read **only in the refusing direction** — see Q4.                                                                                                                                                                |
| `is_builtin`                         | Fact 1, §1. Never consulted affirmatively.                                                                                                                                                                                              |

**Two supporting fixes, both small and both standing on their own:**

- `performInstall` rejects `isBuiltin: true` unless `artifact.extractedPath` is contained in
  `BUILTIN_SOURCE_ROOT`. Three lines; makes "is a builtin" a property of where the bytes are rather
  than of what the caller asked for.
- A module-load assertion that `EXTRACT_ROOT` and `BUILTIN_SOURCE_ROOT` do not contain one another.
  `PLUGINS_ROOT` is env-overridable (`plugin-manager.ts:97`) and `BUILTIN_SOURCE_ROOT` is not
  (`:99`); setting `PLUGINS_ROOT=<cwd>/plugins/src` puts `.installed` inside the builtin tree, where
  `bootstrapBuiltinPlugins`' `readdirSync` (`plugin-registry.ts:161-166`) would walk it as a builtin.
  Both shipped deployments already satisfy the assertion.

**Explicit disagreement with Design 2, resolved.** Design 2 added a fifth derivation step refusing
when `EXTRACT_ROOT` is not inside `getDeploymentRoot()`. That step **refuses on both shipped
deployments**: Docker is `WORKDIR /home/mcpuser/app` (`docker/Dockerfile:76`) against
`ENV PLUGINS_ROOT=/home/mcpuser/plugins` (`:94`) on a separate named volume
(`docker/compose.yml:17,38`); bare host is `/opt/mcp-open-discovery`
(`scripts/install_ubuntu.sh:33-34,1089`) against `/var/lib/mcp-open-discovery/plugins`
(`scripts/server.env.template:75`). **Two different trees is the normal case, not a suspicious one.**
The step is dropped and replaced by carrying **two independently named anchors** in the plan —
`runtimeRoot` (the deployment root, for `dist-ts/src`) and `bundleAnchor` (`EXTRACT_ROOT`). Design 2
identified this need in prose (_"a tier-3 grant therefore needs a SECOND anchor"_) and then put a
single `anchorRoot` in its type; that is the contradiction being fixed.

### Q2 — Supervisor multiplicity

**The class is already fine; the owner is the singleton; and the unit of multiplicity is a _cell_,
not a plugin.**

A **cell** is `(grant, environment, isolation class)`. There are exactly two kinds:

- `shared` — every routed builtin. One cell, one union grant, byte-identical to today. The
  co-tenancy weakening the project already accepted for first-party builtins stands unchanged, and
  the lazy-construction argument (`plugin-tier-runtime.ts:22`) survives intact.
- `plugin:<pluginId>` — one cell per installed plugin, singleton **by construction**, because two
  installed plugins are mutually untrusted and the shared tier's accepted trade does not transfer.

Framing it as a cell rather than "per plugin" makes today's tier the N=1 case of the new code rather
than a special case beside it.

**What breaks at N, and the fix for each.** Every module `let` in `plugin-tier-runtime.ts` becomes a
field of `CellHandle` (§4). The ones that matter:

1. **`ensureSupervisor()` takes no arguments** (`:390`) and hands the in-flight `supervisorStartup`
   to _any_ concurrent caller (`:397-401`). Its comment says this is deliberate, because the
   lifecycle claim is keyed on plugin **name** and does not serialise different plugins
   (`plugin-manager.ts:799-801`). **This is the sharpest single-child assumption in the codebase and
   the briefing does not list it.** At N it hands plugin B plugin A's child, activates it there,
   under A's grant, silently and successfully. Fix: `ensureCell(key)`, with the join guard on the
   cell. Same cell still joins one spawn (builtins unchanged); different cells spawn independently —
   which is required: measured, 4 children spawned **concurrently in 1540 ms**; serialised that is
   ~1.2 s per plugin of added boot.
2. **`routedIds` is a `Set`** (`:110`) read by `:652, :657, :662, :681, :731` and
   `plugin-manager.ts:1699`. It answers "is this routed", never "routed _where_". Becomes
   `cellOfPlugin: Map<pluginId, CellKey>`. **This must be converted in one commit.** A partial
   conversion leaves `tierRuntimeForActive` answering correctly while `withdraw`/`gate` still act on
   the module handle — the wrong-child bug with the membership test passing.
3. **`gate` is `supervisor?.setCapabilityEnabled(...)`** (`:552-555`), reached from
   `plugin-manager.ts:1572`. At N this arms the gate on the wrong child, reports success (optional
   chaining returns `void`), and for a **resource template** the supervisor gate is the _only_ gate
   that works on SDK 1.30 (`plugin-manager.ts:1560-1571`). An operator would be told a dangerous
   template is off while it is still readable.

   **Design 3 proposed making `gate()` throw on an unmapped id and called it "the single most
   important line in this refactor". I measured that this is worse than the no-op it replaces**, and
   reject it as written. `src/plugins/plugin-manager.ts:1544-1580` is one uninterrupted synchronous
   region ordered **row → gate → handles**: `setCapabilityRowEnabled` flips the DB at `:1544`, the
   gate is at `:1572`, and the SDK-handle loop is at `:1576-1580`. A throw at `:1572` leaves the row
   saying _disabled_, the supervisor gate untouched, **and the handles never disabled** — the
   capability stays fully live while the database claims it is off. **Correct fix: resolve the cell
   _before_ `setCapabilityRowEnabled`, so a missing mapping fails before anything is written**, and
   leave the row→gate→handles region unbroken. The ordering comment at `:1551-1559` says an `await`
   inserted anywhere in it reopens the window it closes; a `throw` is worse.

4. **`sandboxShutdown` is a process-wide terminal latch** (`:283`, _"NOTHING CLEARS IT"_), and its
   doc records a **measured** leak the epoch counter alone did not close (`:270-282`). Splitting it
   naively reintroduces that leak; keeping it global means stopping one child forbids every other
   forever. **Keep both:** `hostShutdown` is process-wide and set _only_ by `stopAllCells()`,
   reached only from `stopServer` (`src/server.ts:301, :317`) and suite teardown — that latch
   answers a genuinely process-wide question. `cell.shutdown` + `cell.epoch` fence one cell.
   `ensureCell` refuses on either.
5. **Shutdown budget does not scale.** `stopPluginSandbox` computes one deadline (`:723`) and spends
   it on one reap (`:782`); `src/server.ts:354-359` fixes 10 s and states 2 s sandbox + 5 s HTTP = 7 s.
   Reaping N sequentially gives children 2..N a budget at or below zero, which `reapSupervisor`
   treats as "the bound won" and goes straight to SIGKILL (`:327-335`). **Fix: reap all cells
   concurrently under one shared 2 s deadline.** Measured: **parallel reap of 4 children in 17 ms**,
   all four confirmed gone. The documented arithmetic survives unedited at any N.
6. **`SandboxRestartResult` carries no sandbox identity** (`supervisor.ts:233-241`), so
   `reconcileAfterSandboxRestart` (`plugin-manager.ts:1335`) cannot attribute a restart. Add
   `sandbox: string`. **The wire types already reserve this field** — `src/sandbox/protocol.ts:206`
   and `:281` say it exists _"for an operator staring at more than one"_ — and production never
   passes `name`, so every child today is `'shared'` (`supervisor.ts:71, :351`). Pass `name: cellKey`.
7. **`reconcileChain` (`:143`) stays ONE global queue, deliberately.** Design 2 and Design 3 both
   proposed per-cell chains and both were wrong. `plugin-manager.ts:1301-1308` states that the
   reconciler takes **no lifecycle claim** and names its substitute: _"serialising reconciliations
   against each other (`runRestartReconciliation`) and… the supervisor's startup claim."_ Per-cell
   chains delete the first half, per-cell startup claims delete the second, and the reconciler
   mutates **process-global** host state — `beginTracking(template, …)`, `activeRegistrations`
   (`:88`), `appliedRegistrations` (`:95`), `fanOutCaptured` over `sessionServers`. This is a
   retained global with a stated cost (§5, §6), not an oversight. A per-entry deadline is added so a
   wedged child cannot hold the queue for the full 60 s request timeout (`supervisor.ts:72`).
8. **`computeGrants` becomes REQUIRED.** `supervisor.ts:358` silently falls back to
   `computeSharedTierGrants({repoRoot})` — all five `SHARED_TIER_PLUGINS` under `plugins/src`
   including `credentials` and `proxmox`. A tier-3 supervisor that forgot the option would grant a
   marketplace plugin the credentials bundle root, and nothing logs the difference: `:474-479` logs
   `grants: readPaths.length`, a count. One-line type change, closes a whole class.

**What needs no change, and this is why the churn is affordable.** `plugin-manager` holds no sandbox
identity anywhere: `activeRegistrations` keyed by pluginId (`:88`), `appliedRegistrations` by
`(server, pluginId)` (`:95`), `sessionServers` by server (`:86`); the supervisor identity for a
routed plugin rides inside the captured proxy closures, which read `this.client` at **call** time
(`supervisor.ts:970-1025`, with the rationale at `:1035-1038`). `applyCapturedRegistrations` is one
path for both tiers with no sandbox branch (`plugin-loader.ts:848-928`). `child-host.ts` already keys
`loadedPlugins` by pluginId (`:94, :315-347`) and works unchanged as a one-plugin process:
**0 lines**. `capability-priming.ts`: 0 lines. The `createPlugin(server)` authoring API: 0 lines.

### Q3 — The runtime grant

**It narrows, and more cheaply than `docs/PLUGIN_SANDBOX_DESIGN.md:337-338` claims. No vendoring of
the child is required.**

Today `src/sandbox/grants.ts:243-247` grants two subtrees unconditionally, plus every intermediate
symlink form up to 40 hops (`:193-215`, `MAX_SYMLINK_HOPS` at `:138`).

**The `dist-ts` half is worse than the briefing says.** `dist-ts/` has exactly two top-level
directories, `src` and `plugins`, and `dist-ts/plugins/src/` holds the compiled output of **all
eleven builtins**. Under the real production grant set a sandboxed tenant reads
`dist-ts/plugins/src/credentials/src/creds-crypto.js`. **The test that purports to guard this cannot
see it**: `testing/test_sandbox_grants.js:121-127` filters readPath _strings_ for `/marketplace/`,
and no readPath contains that substring while `dist-ts/*` covers it recursively. By this project's
own standard that is an overstated boundary sitting green in the suite right now.

**Fix, measured.** `path.join(repoRoot, 'dist-ts')` → `path.join(repoRoot, 'dist-ts', 'src')`, plus
nine per-package `node_modules` subtrees:

```
child-host LOADED under dist-ts/src + 9 pkgs
  DENY src/creds-crypto.js              ERR_ACCESS_DENIED
  DENY better-sqlite3/package.json      ERR_ACCESS_DENIED
  DENY mcp_open_discovery_3_0/package.json ERR_ACCESS_DENIED
```

The nine packages: `@modelcontextprotocol/sdk`, `adm-zip`, `ajv`, `ajv-formats`, `fast-deep-equal`,
`fast-uri`, `json-schema-traverse`, `zod`, `zod-to-json-schema`. 72 MB / 230 packages / 7,295 files
becomes 14 MB / 9 packages.

**Two profiles, and the promotion criterion is written beside them:**

- `'full'` = `dist-ts/*` + `node_modules/*`. Deleted at Stage 1 — replaced everywhere by:
- `'child-host-v1'` = `dist-ts/src/*` + the nine package subtrees. **The only runtime profile, for
  every cell including the shared one.** No per-cell variation: one code path, one measurement, and
  no `runtimeProfile` option a future caller can get wrong.

**Why `dist-ts/src` is a directory boundary and not a file list.** The child's startup graph is nine
files under `dist-ts`, all under `dist-ts/src`, zero under `dist-ts/plugins`. A nine-_file_ grant
covers only the path exercised; a lazily-required error branch would fail with `ERR_ACCESS_DENIED`
inside an error handler at 3am. `dist-ts/src/*` tracks the compiler's output layout, changes only
when someone adds a top-level `src` directory, and excludes the thing that matters. The child either
boots or it does not.

**The per-package `node_modules` list is the brittle half and it ships with a drift test, not a
gate.** The nine are a snapshot of one traversal; grepping the SDK's CJS build turns up `require()`
targets for `@cfworker/json-schema`, `content-type`, `cross-spawn`, `eventsource`, `express`, `hono`,
`pkce-challenge`, `raw-body`, all in transport/auth files the stdio child never imports. A missing
package in the _static_ graph fails at **boot** — loud, and `SandboxStartupError` already quotes 40
lines of child stderr (`supervisor.ts:124, :157-184`). A lazily-required one fails at first call. The
list is generated from `require.cache` and diffed against the committed file (test 3, §8), so drift
fails the merge bar — not CI; see the NOT COVERED block in `.vibeforge/gates.yaml`.

**Two adjacent grants.ts defects to fix in the same change** — a second tier walks into both:

- `defaultPluginRootResolver`'s containment is **weaker than the host's while claiming to be the
  same** (`grants.ts:221-228`): `if (candidate !== builtinSourceRoot && !candidate.startsWith(...))`
  means a plugin name of `''` or `'.'` resolves _to_ `builtinSourceRoot` and **passes**, granting
  `plugins/src/*` — the whole eleven-builtin tree, with `missingPlugins: []`. Replace with
  `assertContainedIn`.
- `computeSharedTierGrants` calls `loadBridgeConfig()` **unconditionally** (`:263`), and it throws on
  a malformed `OPENAPI_BRIDGE_CONFIG` (`plugins/src/openapi-bridge/src/config.ts:52, :62`) even when
  openapi-bridge is not a tenant. Both `start()` (`supervisor.ts:403`) and `ensureGrantsCurrent()`
  (`:802`) call `computeGrants()` outside any try. Gate the derivation on openapi-bridge actually
  being a tenant. (Note `??` at `:263` does short-circuit for a non-nullish `derivedFsReads: []`, so
  passing `[]` also works — but a cell should not depend on remembering to.)
- Delete the stale header at `grants.ts:36` — _"SYMLINKS ARE RESOLVED, AND BOTH FORMS ARE GRANTED"_ —
  which is precisely the defect `addPath`'s own doc at `:176-186` calls out as measured wrong.

**The environment, which the briefing's hard-constraints list omits and which is the largest
unbounded grant in the model.** `supervisor.ts:354` is `this.env = options.env ?? process.env`, and
its doc at `:206-213` says `--permission` constrains the filesystem, not the environment. Production
passes no `env` (`plugin-tier-runtime.ts:449-465`).

**A precise correction, measured, that Design 1 and Design 3 both got wrong.** You cannot subtract
keys by omitting them. `StdioClientTransport` spawns with
`{...getDefaultEnvironment(), ...this._serverParams.env}`
(`node_modules/@modelcontextprotocol/sdk/dist/cjs/client/stdio.js:73-76`), and
`getDefaultEnvironment()` unconditionally re-inherits `HOME, LOGNAME, PATH, SHELL, TERM, USER`
(`:30-49`). Passing an allowlist yields a child holding those six anyway. **Empty-string overrides
work, and the honest description is "present but empty", not "absent"** — measured child env:
`HOME,LOGNAME,NODE_ENV,PATH,SHELL,TERM,USER`, with every probed secret absent.

The `shared` cell keeps `process.env`. Its tenants are first-party and `credentials`, `proxmox` and
`zabbix` are configured entirely through it; narrowing that is a separate decision with its own
outage. **That means two tiers with materially different environment exposure, and SECURITY.md must
say so rather than let it read as an oversight.**

**And the environment narrowing is only worth anything because the filesystem grant has no symlink
hole.** With a subtree grant it was defeated outright by `/proc/<ppid>/environ` — measured, 2 keys in,
73 recovered. Under the exact-file grant that read is `ERR_ACCESS_DENIED`. The two controls are not
independent and the document must not present them as such.

### Q4 — Refusal behaviour

**Refuse the activation — but as a decision _value_, never as a throw out of `resolvePluginTier`, and
with the policy parsed eagerly at boot rather than lazily on the activation path.**

**The briefing's precedent is half right and the missing half is the half a tier-3 design would lean
on.** `SandboxTierUnsupportedError` is thrown from exactly two places, both inside `parseRouted`
(`src/plugins/plugin-tier.ts:157, :164`) — i.e. only while reading `MCPOD_SANDBOX_TIER`.
`resolvePluginTier` contains **no throw**: all five arms return `{tier:'host'}` (`:221, :224, :227,
:230, :235`). Under `MCPOD_SANDBOX_TIER=all` the same two blocked plugins are silently withheld with
a `logger.warn` (`:136-148`). **The shipped precedent is "refuse the configuration", not "refuse the
activation". There is no precedent in this codebase for refusing an activation on tier grounds.**

**And the existing refusal's blast radius is a warning, not a template.** `routedPluginNames()` is the
**first statement** of `resolvePluginTier` (`:219`), reached from `plugin-manager.ts:1074` for every
activation, so one bad token fails **every** plugin. Cold boot: it escapes `bootstrapBuiltinPlugins`
→ `createMcpServer` and the server does not start — acceptable. **Warm boot is the trap:**
`initialize()` catches per-plugin (`plugin-registry.ts:66-68`), `bootstrapBuiltinPlugins` then skips
already-`active` rows (`:189-191`), and the server **boots with zero plugins registered while every
row still reads `lifecycle_state='active'`** — a total capability outage reporting success at the
process level. That is exactly the failure the refusal was written to avoid, and tier 3 must not
reproduce it.

**The design:**

1. **`resolvePluginTier` stays total.** It never throws. The decision becomes a discriminated union
   with a `'refused'` outcome carrying a reason and a code. All five existing callers keep a total
   switch.
2. **The throw happens in exactly one new place: `refusingCellRuntime.produce()`.** `tierRuntimeFor`
   maps `'refused'` to a runtime whose `produce` throws `PluginContainmentRefusedError` and whose
   `withdraw`/`gate` are no-ops. **This is the smallest possible landing because
   `activatePluginCapabilities` already handles it:** the `produce()` call at
   `plugin-manager.ts:1102-1109` is inside a try whose catch does `removeTracked(template,
pluginIdValue)` and rethrows (`:1110-1113`), so a refusal cleanly reverses the template claim
   taken at `:1090`, writes no DB state, and needs **zero changes to `activatePluginCapabilities`**.
3. **Blast radius, per path.** Operator `activate` → a named error naming the plugin, the path and
   the reason. Warm boot → `initialize()`'s per-plugin catch puts it in `failed[]`; every other
   plugin activates. **Cold boot cannot be failed by a tier-3 refusal**, because
   `bootstrapBuiltinPlugins` (`plugin-registry.ts:161-191`) only ever installs and activates
   directories under `plugins/src`, which are builtins and never reach the tier-3 arm. Test 11
   asserts this rather than assuming it.
4. **The row must not be left reading `active`.** On the cold path this is already true:
   `setPluginLifecycleState(id, 'active')` runs at `plugin-manager.ts:1502`, _after_
   `activatePluginCapabilities`. **The warm path needs a new line.** `activateInner`'s
   `lifecycle_state === 'active'` branch (`:1482-1496`) calls `activatePluginCapabilities` at
   `:1485` and then `setPluginCapabilityActiveState(id, true)` at `:1488`; a throw at `:1485` leaves
   the row `active` with nothing registered, and there is no failure write anywhere. **The branch
   must catch the refusal, demote the row to `installed` with the reason, and rethrow.** Without this
   the default flip converts a fleet of rows into "active" plugins serving nothing — the warm-boot
   lie in a different costume. Design 1's reviewer landed this and Design 1 had not fixed it.

**What is refused** (each an activation-time failure, none at first tool call):

| #   | Condition                                                                                                                                                                                                         | Note                                                                                                                                                                                                                                                                                                                                                                                                           |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `installedBundleRootFor(id) === null`                                                                                                                                                                             | Not under `EXTRACT_ROOT`, or realpath escapes. **This is the directory-install case** — `local-import.ts:80-88` records the operator's own path and copies nothing, and `plugin-manager.ts:931-933` says outright _"the extraction record for a directory install points AT THE SOURCE, which the plugin executes from forever after."_ Granting a subtree of a developer's home directory is not containment. |
| 2   | `getCurrentExtraction(id).extraction_path` disagrees with the computed root                                                                                                                                       | The TEXT column used only to say no.                                                                                                                                                                                                                                                                                                                                                                           |
| 3   | `resolvePluginRoot`'s fall-through fired                                                                                                                                                                          | A non-builtin whose extraction directory was deleted resolving to `plugins/src/<name>` (`plugin-manager.ts:577-580`). Today rule 4 stops this by **demoting**; tier 3 stops it by **refusing**. The tier-3 arm is placed _after_ the `!isBuiltin` split so the ordering hazard cannot reopen.                                                                                                                  |
| 4   | `computeDistHashDetailed(...).hash !== manifest.dist.hash`                                                                                                                                                        | Tier 3 is the **first routed path where the hash is actually checked** — today `verifyHash` is `!isBuiltin` (`plugin-loader.ts:644`) and everything routed is a builtin, so nothing routed is ever hash-verified.                                                                                                                                                                                              |
| 5   | `manifest.permissions.fsWrite === true` or `exec === true` — **`fsWrite` was RETIRED after this was written; there is one filesystem permission and `fsRead` is it, so this rule now reduces to `exec === true`** | Sound **only because the field is used in the refusing direction**: a bundle that lies `false` is contained and fails later; one that tells the truth fails now. **Not** `network: true` — Node 22 enforces nothing there and refusing on it would imply an enforcement that does not exist.                                                                                                                   |
| 6   | `dependenciesPolicy: 'sandbox-required'` that did not get a cell                                                                                                                                                  | Today satisfied by `SANDBOX_AVAILABLE`, whose own docs say it _"creates no sandbox and changes no enforcement"_ (`docs/ENVIRONMENT_VARIABLES.md:169-173`; `plugin-loader.ts:117-119`). Once cells exist that flag becomes a lie in the _opposite_ direction.                                                                                                                                                   |

**The policy lever is a new variable, and it has exactly two values.**
`MCPOD_UNTRUSTED_PLUGINS ∈ {host, contain}`.

- `host` — **the shipped default until Stage 6.** Today's behaviour, logged at WARN on every such
  activation and surfaced in `mcp_od_store_security_report` as a named list of plugins running with
  host authority.
- `contain` — a cell if derivable, otherwise refuse _that plugin_.

**`MCPOD_SANDBOX_TIER` is not reused and does not gate tier 3.** It cannot be reused: `parseRouted`
throws for any name outside the frozen five (`:163-169`), so it cannot _name_ a marketplace plugin,
and its memo is one process-wide raw string (`:188-196`).

**Explicit disagreement, resolved.** Design 2 specified rules 1-5 "exactly as today" _and_ that rule 6
runs when they "produced host". Those are contradictory — all five arms are `return` statements — and
both readings are defects: under one, tier 3 is dead code whenever `MCPOD_SANDBOX_TIER=off`; under
the other, the escape hatch `SandboxStartupError` advertises (`supervisor.ts:152-156`: _"an operator
who cannot boot will find a way to boot"_) stops working. **Resolution: the two variables are
independent.** The tier-3 arm is evaluated on the `!isBuiltin` branch and never consults
`routedPluginNames()`. `MCPOD_SANDBOX_TIER=off` means "no _shared_ tier" and leaves containment of
installed plugins alone; the escape hatch keeps working for the boot failures it was written for. An
operator who genuinely needs everything in-process sets `MCPOD_UNTRUSTED_PLUGINS=host` as well —
a second, named decision rather than a typo's side effect.

**Design 1's and Design 2's third policy shape — a comma list of plugin ids — is dropped as
unsound.** A mixed deployment puts a full-host-authority plugin beside a contained one, and the
uncontained one can rewrite the contained one's bundle directory. It no longer reaches `install()`
and `pluginDb` to do it — Stage 2 withholds those from anything not first-party — but it does not
need them: it runs in-process with the service account's own filesystem access, and the sandbox
model has never claimed a write boundary of any kind. Under the exact-file grant
that rewrite is at least _detected_ — it moves the hash and the next activation refuses — but a
mixed mode advertises a boundary whose neighbour can edit it. Two values, no middle.

---

## 4. The architecture

### 4.1 New modules

| Path                                        | Contents                                                                                                                                                                             |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/sandbox/sandbox-cells.ts`              | `CellHandle`, `cells`, `cellOfPlugin`, `ensureCell`, `cellFor`, `stopCell`, `stopAllCells`, `cellStatuses`. The ten module `let`s from `plugin-tier-runtime.ts` move here as fields. |
| `src/sandbox/plugin-trust.ts`               | `trustOf`, `installedBundleRootFor`, `establishCellBundle`. Pure apart from `realpathSync`/`statSync`/the hash walk. Unit-testable with no child.                                    |
| `src/sandbox/runtime-packages.generated.ts` | The nine-package list, generated from `require.cache`, diffed by test 3.                                                                                                             |

### 4.2 Types

```ts
// src/plugins/plugin-tier.ts
export type PluginTierName = 'host' | 'shared-sandbox' | 'plugin-cell';
export type CellKey = 'shared' | `plugin:${string}`;

export interface CellPlan {
  key: CellKey;
  trust: 'first-party' | 'installed';
  runtimeRoot: string; // getDeploymentRoot() — anchors dist-ts/src + node_modules
  bundleAnchor: string; // EXTRACT_ROOT for a plugin cell; BUILTIN_SOURCE_ROOT for shared
  bundlePaths: readonly string[]; // EXACT FILES for a plugin cell; bundle roots for shared
  envProfile: 'inherit' | 'minimal';
  schemaProfile: 'trusted' | 'untrusted'; // see §4.5
}

export type PluginTierDecision =
  | { outcome: 'placed'; tier: PluginTierName; reason: string; plan: CellPlan | null }
  | { outcome: 'refused'; reason: string; code: 'ERR_PLUGIN_CONTAINMENT_REFUSED' };
```

`ResolvePluginTierInput` (today `src/plugins/plugin-tier.ts:198-205`) gains `pluginId`,
`installedRootFor`, and `recordedExtractionPath`. It has **no** `pluginId` today, which is the
structural reason it cannot resolve an installed bundle.

> **Fix while here:** `plugin-tier.ts:53-57` and the docblock at `:218` say a host decision _"has six
> different causes… four of them are an operator's configuration while two are a property of the
> deployment"_. There are **five** arms and the split is **two** operator-configuration (`:221`,
> `:227`) and **three** deployment properties (`:224`, `:230`, `:235`).
> `docs/PLUGIN_SANDBOX_DESIGN.md:269-271` repeats the same wrong split.

### 4.3 Decision order

Rules 1-5 keep their **exact current bodies and reason strings**. The tier-3 arm is appended on the
`!isBuiltin` side of rule 4, so the `resolvePluginRoot` fall-through hazard cannot reopen:

```
1..3  unchanged (routing off / not in shared tier / not routed here)      -> host
4     isBuiltin?
        yes -> rule 5 unchanged (rootDir === builtinRootFor(name))        -> shared-sandbox | host
        no  -> fall through:
6       untrustedPolicy() === 'host'                                      -> host (reason names the flag)
7       root = installedRootFor(pluginId); null                           -> refused
8       resolve(rootDir) !== resolve(root)                                -> refused
9       recordedExtractionPath disagrees                                  -> refused
10      permissions.exec (fsWrite retired: rule 5)                        -> refused
11      dist hash mismatch (computed during grant derivation)             -> refused
12                                                                        -> plugin-cell
```

### 4.4 Cell registry

```ts
interface CellHandle {
  key: CellKey;
  plan: CellPlan;
  supervisor: SandboxSupervisor | null; // was plugin-tier-runtime.ts:101
  startup: Promise<SandboxSupervisor> | null; // was :102
  members: Set<string>; // was routedIds :110, now per cell
  grantRefresh: Promise<SandboxRestartResult | null> | null; // was :576
  epoch: number; // was stopEpoch :258
  shutdown: boolean; // was sandboxShutdown :283, now per cell
  lastStopOutcome: SandboxStopOutcome | null; // was :233
}
const cells = new Map<CellKey, CellHandle>();
const cellOfPlugin = new Map<string, CellKey>(); // replaces routedIds:Set
let hostShutdown = false; // the ONE global that stays global
let reconcileChain: Promise<void> = Promise.resolve(); // deliberately retained global (Q2.7)
```

Cell construction:

```ts
new SandboxSupervisor({
  repoRoot: plan.runtimeRoot,
  name: plan.key, // fills protocol.ts:206/:281's reserved `sandbox`
  env: envFor(plan.envProfile),
  computeGrants: () => computeCellGrants(plan), // REQUIRED — the :358 fallback is deleted
  // no extraNodeArgs: supervisor.ts:219-225 says it is for tests, and that stays true
});
```

### 4.5 Producers and the ordering that must not move

`sharedSandboxRuntime` stops being a module-level object literal
(`plugin-tier-runtime.ts:514-556`) and becomes `cellRuntime(plan)`, a factory closing over the key.
`withdraw` and `gate` route through `cellOfPlugin`.

**`cellOfPlugin.set(pluginId, key)` happens inside `produce`, in the same synchronous turn
`routedIds.add` happens today (`plugin-tier-runtime.ts:521`) — before the template apply, before
`seedGate`.** Design 2 specified it after replay; that breaks the collision cleanup at
`plugin-manager.ts:1131-1137`, which calls `runtime.withdraw(pluginIdValue)` and would find no
mapping, masking the real error and stranding the plugin activated in its child — the outcome the
comment at `:1124-1130` says the cleanup exists to prevent. `seedGate` likewise stays **before**
`activeRegistrations.set` (`:1214`) and `fanOutCaptured` (`:1215`), so the supervisor gate is armed
before any session can call.

### 4.6 IPC — the one place the contract genuinely changes

All three input designs wrote "IPC: unchanged." **That is not safe once the producer is untrusted,
and I reproduced why.** `src/sandbox/schema-bridge.ts:114-120` compiled a regex out of the child's
`inputSchema` and justified it verbatim (the comment quoted below has since been replaced in
`buildString`, which now carries the measurement and the expiring precondition):

> _"The regex is compiled from data the child sent, and it runs host-side during argument validation.
> That is not a NEW exposure: on the in-process path the plugin hands the host SDK its zod schema
> directly, so the plugin has always chosen the regex the host validates with."_

Sound for `prompts` and `openapi-bridge`; **false by construction for the tier being designed.**
Measured: `z.string().regex(/^(a+)+$/).safeParse('a'.repeat(40)+'!')` did not complete in **12
seconds** and was killed. Node's loop is single-threaded, so that is every session, every transport,
`/health` and the shutdown handler. The plugin needs no filesystem, no environment, no network and no
write to do it.

**Three changes now, not two, and the third is the one this section originally got wrong.** All are
confined to `schema-bridge.ts`; the first two are gated on `schemaProfile: 'untrusted'` and the third
is not, because it is a correctness fix rather than a policy about who wrote the schema. All three
have **LANDED** — `SchemaProfile`, `SCHEMA_PROFILES`, `UNTRUSTED_MAX_DEPTH` and
`UNTRUSTED_MAX_NODES` in `src/sandbox/schema-bridge.ts`, pinned by
`testing/test_sandbox_schema_profiles.js`. Nothing selects `untrusted` yet, so items 1 and 2 are a
mechanism with no caller; see stage 4 in §7.

**WHAT THIS SECTION CLAIMED AND WHAT WAS MEASURED.** It said node count did not need bounding
because _"a wide-but-shallow schema costs work LINEAR in a message the host has already parsed and
holds in memory … and the IPC message size already bounds it."_ **Both halves were false**, and the
sentence was the justification for leaving the larger of the two holes open. The work is not linear
in the message: `convertNode`'s type-array rewrite converts `{...node, type: entry}` once per entry
in `type`, i.e. the whole node again, so every level multiplies the level below it. Measured against
the built converter on Node 22.22.1, under `untrusted`, entirely inside a depth bound of 32 and
therefore reporting nothing at all:

| advertised schema            | bytes | host CPU                              | notes |
| ---------------------------- | ----- | ------------------------------------- | ----- |
| `type:['object'×3]`, 10 deep | 817   | 900 ms                                | 0     |
| `type:['object'×3]`, 12 deep | 965   | 13 326 ms                             | 0     |
| `type:['object'×4]`, 12 deep | 1073  | heap exhausted, process aborted (134) | 0     |

And there is no IPC size cap to appeal to: `grep -rn 'maxBuffer\|MAX_MESSAGE\|byteLength\|MAX_FRAME\|highWaterMark' src/sandbox/`
returns nothing. A kilobyte that aborts the process is **worse** than the ReDoS this section was
written about, which only hangs it.

1. **Drop `pattern`.** ✅ The host copy is explicitly a hint: `schema-bridge.ts` says _"The child
   re-validates every call against the real zod schema"_ and calls that second layer
   _"not optional"_. Dropping a constraint from the host copy is the same permissive degradation the
   file already chose for unsupported keywords. `tools/list` describes the tool slightly less
   precisely; nothing becomes callable that was not. **Measured cost, today: none.** Converting every
   rendered input and prompt schema of the eleven builtins under `untrusted` produces zero notes and
   output byte-identical to `trusted` — not one of them declares a `pattern`.
2. **Bound `convertNode` depth.** ✅ at 32, which is sixteen times the deepest schema this repository
   ships (2, `memory-cmdb/mcp_od_memory_set`; the deepest JSON _nesting_ is 4, but two of those
   levels are `properties` containers `convertNode` does not recurse through). This paragraph used to
   say _"there is no guard today (grep for `depth`/`MAX_` in `schema-bridge.ts` returns nothing)"_;
   that measurement is now stale. The depth at which the **unbounded** recursion raises `RangeError`
   is not a number but a range — binary-searching it in one process on Node 22.22.1 gives 1718 for
   the first, cold search and 5844 once V8 has optimised `convertNode` and its frames have shrunk.
   Earlier drafts of this section and of the code comment recorded 1592 and 1749; both are points in
   that range, and the spread is itself the argument against a bound chosen anywhere near the crash.
   The bound **degrades rather than refuses** — `z.unknown()` plus a `report()` naming the pointer,
   not the "named refusal" this section originally asked for. A throw would be the strictest possible
   answer, and a host copy stricter than the plugin's own schema is the one direction
   `schema-bridge.ts` forbids itself.
3. **Bound the NUMBER OF NODES converted, and de-duplicate the type array.** ✅ `UNTRUSTED_MAX_NODES`
   is 1000 — more than eighty times the largest schema this repository ships (12 `convertNode` nodes,
   `credentials/mcp_od_credentials_add`) — spent across one whole conversion and reported once, at
   the node where the host stopped. Separately and under **both** profiles, duplicate entries in a
   `type` array are dropped before the rewrite: duplicates are invalid JSON Schema ("elements MUST be
   unique"), no zod renderer emits them, and that rewrite is the only recursion route in the file
   that converts a subtree the advertisement contains once more than once. The de-duplication removes
   the amplifier that was found; the budget bounds the work whether or not the next person to add a
   recursion route notices they have added another one. **Both matter** — that is what the previous
   revision of this section got wrong, having bounded the hazards it had enumerated and then argued
   from the enumeration.

**Tool names still cross unqualified** (`supervisor.ts:973`), and this design does not add
namespacing. See §5.13 and §10.

`sandbox/activate` still carries a **path, never code** (`supervisor.ts:662-673`), and
`child-host.ts:40-42` argues it is deliberately not an integrity checker because the host chooses the
path. That argument gets _stronger_ here: the path is now a pure function of the pluginId.

### 4.7 Health, shutdown, and attribution

- `SandboxHealth` (`src/types/health.types.ts:38-44`) gains `cells: Array<{sandbox, trust, running,
pid, activePlugins}>`. `running` becomes "any cell alive"; **the top-level `pid` is dropped**
  rather than made to mean "the first one" — reporting one pid at N is precisely the lie
  `streamable-http-transport.ts:59-62` already warns about. `testing/test_sandbox_shutdown_ordering.js:209`'s
  `deepEqual` against a literal changes, deliberately and visibly.
- **Cell keys must not go on `/health`.** `plugin:<pluginId>` is `name@version`
  (`manifest-identity.ts:75-78`), and `/health` is a bare unauthenticated `app.get`
  (`streamable-http-transport.ts:219`). A per-cell entry there is a complete third-party
  plugin-and-version inventory. `/health` carries `trust` and counts; the keys go in
  `mcp_od_store_security_report`. **Design 3 refused to put grant fingerprints on `/health` for
  exactly this reason and then put the cell names there; that is the contradiction being fixed.**
- `stopAllCells()` sets `hostShutdown` first, then reaps every cell **concurrently** under one shared
  2 s deadline, then joins any pending spawn **unconditionally** — not from a snapshot of
  `cells.keys()`, because `plugin-tier-runtime.ts:735-744` records a measurement for that join
  (_"the host exited cleanly and the child lived on for another 1261 ms"_) and a snapshot taken
  before a late cell is inserted would miss it.
- Append `--cell=<key>` to the child argv **after** `childEntry`. Verified: `child-host.ts` reads
  neither `process.argv` nor `process.env`, so the flag is inert; and
  `testing/helpers/routed_builtin_fixture.js:363-375` uses `argv.some(a => a.endsWith(suffix))`, not
  a last-element check, so the existing match still works while every child becomes attributable in
  `ps`. `testing/test_sandbox_shutdown_ordering.js:193-195` says outright the current scan _"cannot
  be used to count children"_.

### 4.8 Withholding host services — small, independent, high value — **LANDED**

The loader used to call `getHostServices()` unconditionally for **every** host-tier plugin, handing
out the raw `plugin-manager` module — `install`, `activate`, `uninstall`, `setCapabilityEnabled`,
`getActiveRegistrations` (which returns the **live** Map by reference) — plus `pluginDb`. An
installed third-party plugin that declared `createPlugin(server, services)` got all of it.

Exactly **two** of eleven builtins take a second parameter — `marketplace`
(`plugins/src/marketplace/src/index.ts:509`) and `registry-tools`
(`plugins/src/registry-tools/src/index.ts:443`) — and both declare it `services?: HostServices`,
optional. Withholding it from anything not first-party was behaviour-preserving, and needed no cell,
no refusal and no memory.

**As shipped**, the gate is `hostServicesFor(rootDir, manifest)` in `plugin-loader.ts`, and it
differs from this section's plan in one way worth recording: there is no `plugin-trust.ts` and no
`trustOf`. Trust is one question asked of the function that already answers it —
`findBuiltinPluginRoot(manifest.name)`, compared against the root about to be executed, which is
`plugin-tier.ts` rule 5's test applied to a second decision. A new module would have had to either
re-state that rule or import the manager anyway, and `isBuiltin` is deliberately never consulted:
gating on the column would hand the modules to precisely the plugin that lied about it. When tier 3
needs a richer trust verdict than first-party-or-not, `plugin-trust.ts` is still the right home and
this function is its first case. Measured by `testing/test_host_services_withholding.js`, which
drives the loader end to end in a synthetic deployment rather than asserting on the gate alone.

**The second deviation, recorded rather than reworded: first-party means all eleven, not the two
consumers.** This section's merge bar said the other nine would receive `undefined`. They do not.
The question the gate asks is first-party-or-not, and all eleven builtins run out of
`plugins/src/<name>`, so **all eleven are handed the live `plugin-manager` and `plugin-db`
references** — the withholding suite's own control row asserts exactly that, by name, and passes.
Nine of them do not declare the parameter, so the reference goes unused; unused is not unreachable,
and `arguments[1]` inside any of the nine would show it. Handing the modules only to the two
consumers would mean an allowlist of two names in the loader, which is the shape this section set
out not to build: it drifts the moment a third builtin wants the services. Narrowing further belongs in a
per-plugin declaration the manifest carries, not in a list the loader keeps.

### 4.9 Cell teardown

`withdrawByPluginId` removes the plugin from `cell.members`; when a `plugin:` cell's members become
empty it **stops and reaps the supervisor and deletes the cell**. Without this, every
deactivate/uninstall/update leaks an ~88 MB child for the host's lifetime — and because pluginId is
`name@version` (`plugin-manager.ts:947`, and `:1724` confirms _"a new version is always a new
directory"_), every `update()` cold swap leaks one permanently. The same reap runs on the
failed-activation cleanup path at `plugin-manager.ts:1131-1137`. **None of the three input designs
had a teardown path; two reviewers landed this independently.**

`update()` keeps its cold swap. Its stated premise — _"the child has ONE McpServer for the entire
tier"_ (`plugin-manager.ts:1687-1698`) — is false for a plugin cell, but the collision simply moves
to the **template**, which is shared: `install(autoActivate)` activates the new version before the
old is deactivated and both register the same tool names. **The comment must be rewritten to say
_template_, not _child_,** or the reasoning rots. See §10 for the open question about whether the
host path has the same latent collision.

---

## 5. What this gives up

1. **The network is not enforced, in any tier, and Node 22 cannot enforce it.** Measured inside a
   real contained cell: `NETWORK: NET OK egress works` — `net.connect(53, '1.1.1.1')` succeeded. A
   contained plugin can reach every host this server can reach, which on this product is the internal
   network it exists to discover. **The containment is a filesystem-read and process-spawn boundary
   and nothing else.** `docs/PLUGIN_SANDBOXING.md:320-321`'s phrase _"its own permission budget"_
   must be replaced with the enforced list, and the word "contained" must never appear in
   `SECURITY.md` without the network exclusion in the same sentence.
2. **There is still no write grant, and this is the largest remaining 3am failure.**
   `buildNodeArgs` (`grants.ts:290-292`) emits `--permission` plus `--allow-fs-read=` and nothing
   else; `SandboxGrantSet` (`:72-97`) has no write field.
   > **SUPERSEDED 2026-09-05, and left in place because the rest of the finding still stands.** The
   > write-grant MECHANISM landed in PR #108: `SandboxGrantSet.writePaths` exists (`grants.ts:537`),
   > `buildNodeArgs` emits `--allow-fs-write` (`:983`), and it is file-granular. What did NOT change
   > is the conclusion — the shipped configuration still computes no write path, and `credentials`
   > and `proxmox` are still refused, for one-heap co-tenancy and the withheld `MCP_CREDS_KEY`
   > rather than for the missing grant. See `src/plugins/plugin-tier.ts:43-56` and the
   > `datadir-refusal` block in `docs/PLUGIN_SANDBOX_DESIGN.md`. Sentences above this note describe
   > the tree at **Base: `dccb01b`**, not today's. Every write returns `ERR_ACCESS_DENIED` at
   > **first tool call**. For the shared tier the project could enumerate five plugins and refuse two
   > by name (`DATA_DIR_BLOCKED`, `plugin-tier.ts:79-96`); for the marketplace it can enumerate
   > nothing. Refusal 5 catches only the honest manifest.
3. **Reads outside the bundle fail at first tool call.** No `derivedPaths` for a cell: deriving them
   would mean trusting an unsigned manifest or executing bundle code during grant computation, i.e.
   before the boundary exists.
4. **Plugin authors must vendor into `dist/`.** Measured: a bundle outside the deployment tree
   resolves _nothing_ from the host tree. Vendoring into `<root>/node_modules` is not enough — it is
   outside the hash and outside the grant. This is a documented authoring requirement and existing
   third-party bundles will need repackaging.
5. **Directory installs cannot be contained.** Refused by construction (refusal 1). Anyone developing
   a plugin in place must re-install from an archive or set `MCPOD_UNTRUSTED_PLUGINS=host`. A real
   workflow regression.
6. **Environment narrowing breaks env-configured plugins**, at activation if config is read eagerly,
   at first tool call if lazily. And the six SDK-inherited names are **present but empty**, not
   absent — a plugin doing `if ('HOME' in process.env)` sees `true`.
7. **Memory.** Measured, `ps -o rss=`: bare node **56.1 MB**; four concurrent cells **90872, 90500,
   90296, 89884 kB** — **88.3 MB average, 353.1 MB total**. Marginal cost of a contained plugin
   ≈ **88 MB**. The shared-tier co-tenant's marginal cost is a different measurement on a different
   child and is not restated here — it is measured under **Measured cost** in
   `docs/PLUGIN_SANDBOXING.md`, and this section previously guessed it low. **My per-cell figure is
   higher than the probe the shared-tier design was first argued from**, which understated it; that
   correction is recorded there too. I am citing mine, with the method stated so it can be re-run.
   Ten contained plugins is ~880 MB.
8. **Boot latency.** Four cells spawned concurrently in **1540 ms**. Concurrency is what makes this
   affordable — but `plugin-registry.initialize()` is a serial
   `for (const plugin of activePlugins) { await activate(...) }` (`plugin-registry.ts:57-69`), so **at
   warm boot cells are created sequentially**, ~1.4 s each. Ten installed plugins is ~14 s of added
   boot before the first transport listens. The concurrency benefit is real only for concurrent
   activations; **Design 2's "four in 1444 ms" cost estimate measured a path production does not
   take.** Making `initialize` concurrent is out of scope here.
9. **One global `reconcileChain`.** Retained deliberately (Q2.7). One wedged child's reconciliation
   still delays every other cell's, bounded by the new per-entry deadline and the 60 s request
   timeout (`supervisor.ts:72`); `runRestartReconciliation` swallows its own failures by design
   (`plugin-tier-runtime.ts:186-195`).
10. **`hostShutdown` stays terminal.** `stopAllCells()` stops everything and nothing brings any of it
    back. An in-process embedder cannot restart one cell. A _crash_ is unaffected — `ensureCell`'s
    crashed branch is per cell.
11. **Tier 2 is not fixed.** The five shared-tier builtins still share one heap and one union grant,
    and `testing/test_sandbox_escape_containment.js` still asserts a fixture can read a sibling's
    bundle. The `dist-ts/src` narrowing helps them; the co-tenancy does not change.
12. **CPU, memory and wall-clock inside a cell are unbounded.** No rlimit, no cgroup, no per-cell
    request budget beyond the 60 s timeout. A contained plugin can burn a core and wedge its cell.
13. **Two cells advertising the same tool name collide on the template**, at activation; the second
    fails cleanly (`plugin-manager.ts:1130-1138`). No namespacing is introduced — `sandboxCaptured`
    passes every name through unqualified (`supervisor.ts:973, :979-996, :1026`). **A related
    pre-existing hazard survives:** `src/server.ts:241-242` runs `initialize(server)` _before_
    `bootstrapBuiltinPlugins()`, so an installed plugin that squats a builtin's tool name registers
    first. Containment does not touch this — it needs no filesystem, no environment, no network. It
    is out of scope and listed in §10.
14. **The failed-respawn misreport is not fixed and gets N times more likely.** `restart()` clears
    `this.active` before `start()` (`supervisor.ts:833-837`); a `start()` throw leaves it empty with
    `previous` discarded and no reconciliation (`plugin-tier-runtime.ts:419-424` rethrows before
    `:437`), so `withholdReason` answers `'deactivated'` (`:769-774`) — sending an operator to
    re-enable something that was never disabled, which `plugin-manager.ts:1284-1287` states as the
    exact thing to avoid. **This is a prerequisite, not a follow-up** (§10).
15. **This is not a container.** A cell shares the host's uid, network namespace, `/proc`, cgroup and
    resource limits. Tier 4 remains the answer to that.
16. **The `untrusted` schema profile bounds three named things, and is not a proof about schemas in
    general.** It stops a child-chosen `pattern` from being compiled, bounds nesting depth on all
    five recursion routes and budgets the total number of nodes converted (§4.6). Those are the
    assertions in `testing/test_sandbox_schema_profiles.js` and they are the whole of what may be
    relied on. **The first version of this mechanism bounded the hazards its author had enumerated
    and then argued from the enumeration, and a 965-byte advertisement went straight through it** —
    thirteen seconds of host CPU, or a process abort one copy further on. There is still no cap on
    the size of an advertised schema anywhere in `src/sandbox/`, so the host converts whatever
    arrives; what the budget guarantees is that the converting stops after a bounded amount of work,
    not that the message was small. Anyone adding a recursion route to `convertNode` is adding to a
    surface that has already been wrong once.

---

## 6. Failure modes, and where each surfaces

**Activation-time — loud, per-plugin, reversible. Everything that could be pushed here, was.**

| Failure                                                                                             | Mechanism                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bundle not under `EXTRACT_ROOT`; realpath escape; extraction-record disagreement; directory install | `PluginContainmentRefusedError` from `refusingCellRuntime.produce()`, caught by `plugin-manager.ts:1110-1113`, template claim reversed.                                                              |
| Dist-hash mismatch, entry escaping `dist/`, dependency policy, static scan                          | `verifyPluginBundle` (`plugin-tier-runtime.ts:520` → `plugin-loader.ts:644-668`) before any child exists.                                                                                            |
| `exec` declared (`fsWrite` retired); `sandbox-required` unroutable                                  | Refusals 5 and 6.                                                                                                                                                                                    |
| Cell fails to spawn                                                                                 | `SandboxStartupError` quoting up to 40 lines of child stderr (`supervisor.ts:124, :157-184`).                                                                                                        |
| **A package missing from the narrowed runtime profile**                                             | The child dies at **boot** (`require` at module load), `ERR_ACCESS_DENIED` quoted in the startup error. This is why `dist-ts/src` is a directory boundary and why the package list has a drift test. |
| Tool-name collision on the template                                                                 | Clean rollback plus cell reap (`plugin-manager.ts:1130-1138` + §4.9).                                                                                                                                |
| Env-configured plugin that validates config eagerly                                                 | Fails during `sandbox/activate`.                                                                                                                                                                     |
| Illegal `MCPOD_UNTRUSTED_PLUGINS` value                                                             | Parsed **eagerly in `createMcpServer` before `initialize()`** (`src/server.ts:241-242`), so it is a boot failure on both paths — deliberately unlike `routedPluginNames()`'s lazy throw.             |

**First tool call — 3am. Named rather than left to be inferred.**

- **Any write.** `ERR_ACCESS_DENIED`, classified by the child's `classifyRuntimeRefusals` and
  returned as `structuredContent.denied` — machine-readable, still 3am.
- **Any read outside the granted file list.** Same shape. This includes a plugin reading a CA bundle
  for outbound TLS: the child does not inherit the host's `--use-system-ca`
  (`docker/Dockerfile:104`) and no CA path is in `readPaths`. That is `zabbix`'s opt-in reason
  (`plugin-tier.ts:19-29`) generalised to every cell.
- **A missing environment variable.** `undefined`, not an error — **the worst shape in the design**,
  because it looks like a bug in the plugin. Mitigated only diagnostically: the activation log names
  what was passed.
- **A lazily-required host package** on a path the drift test does not exercise.
- **`child_process` / `worker_threads` / native addons.** Measured denied under `--permission` with
  no `--allow-child-process`/`--allow-worker`/`--allow-addons` — which `buildNodeArgs` never emits.
  A plugin that shells out is dead at first call.

**Never surfaces.**

- **Network egress.** No signal at all. A cell exfiltrating over HTTPS is indistinguishable from one
  doing its job. This is the honest hole and the reason tier 4 exists.
- **CPU/memory exhaustion** by a tenant taking the host with it.

**Made structurally impossible by this design** (silent today):

- Wrong-child gate (`plugin-tier-runtime.ts:554`) — the keyed lookup, resolved _before_ the DB write.
- Wrong-child withdraw (`:535-538`).
- `ensureSupervisor` handing plugin B plugin A's child under A's grant (`:397-401`).
- A symlink inside a bundle reading the filesystem — the measurement in §2, now `ERR_ACCESS_DENIED`.
- Unhashed bytes inside the grant — the granted set _is_ the hashed set.

**Degraded but reported:** a failed respawn reporting `'deactivated'` (§5.14); a leaked child, now
attributable via `--cell=`.

---

## 7. Staged delivery

Each stage is independently mergeable and leaves main green. **Stages 1 and 2 are worth landing
whether or not any cell ever ships.**

**Stage 1 — narrow what already exists. No routing change.**
`dist-ts/*` → `dist-ts/src/*`; `node_modules/*` → the nine generated packages, for **both** tiers;
`computeGrants` becomes required on `SandboxSupervisor` and the `:358` fallback is deleted; fix
`defaultPluginRootResolver`'s empty-name hole (`grants.ts:224`); gate `loadBridgeConfig()` (`:263`);
delete the stale header at `:36`; **replace `testing/test_sandbox_grants.js:121-127`'s string filter
with a reachability probe.** _Merge bar: every existing sandbox suite passes unchanged, plus the new
probe._ Effect on its own: today's two routed tenants stop reading the compiled source of all eleven
builtins — including `credentials`' crypto — and 221 unnecessary packages. ~150 lines.

**Stage 2 — withhold host services. LANDED.** The loader withholds `getHostServices()` from anything
not first-party, through `hostServicesFor`; `plugin-trust.ts` and `trustOf` were NOT needed and did
not land (§4.8 records why). _Merge bar, as met: `marketplace` and `registry-tools` still receive
services; a non-first-party plugin that declares the parameter receives `undefined`; the
one-argument authoring API is unchanged._ The bar as first written also said _"the other nine
receive `undefined`"_, and the gate that shipped does not do that — first-party means all eleven
builtins, not the two consumers, so all eleven are handed the modules and the nine merely never
declare the parameter. §4.8 records the deviation rather than rewording the bar around it.

**Stage 3 — the cell registry, with exactly one cell.** The ten module `let`s become `CellHandle`;
`routedIds` → `cellOfPlugin`; `SandboxRestartResult` gains `sandbox`; `name: 'shared'` is passed;
`stopAllCells` reaps concurrently over a one-element collection; `--cell=` lands; `/health` and
`ShutdownTrace` gain their new shapes; cell teardown lands. _Merge bar: **every existing sandbox suite
passes unmodified except two pinned literals** — `test_sandbox_shutdown_ordering.js:209` and
`:245-247` — which change in this commit, deliberately and visibly._ This is the largest diff
(~250 of `plugin-tier-runtime.ts`'s 785 lines move) and buys nothing yet; that is the point. It is
reviewable against "the behaviour did not move", which is the only way a rewrite of that size gets
merged here.

**Stage 4 — the schema hardening. LANDED, IN TWO PASSES.** `SchemaProfile`, dropping `pattern`,
bounding `convertNode` depth and bounding the number of nodes converted for the untrusted profile,
plus de-duplicating the `type` array under both, with the regression tests
(`testing/test_sandbox_schema_profiles.js`) and control rows asserting the `trusted` profile did not
otherwise move. It was independent of everything else, which is why it went first. **It hardens
nothing today**: `CellPlan` does not exist yet, so no caller passes `untrusted` and every routed
plugin still gets `trusted`. What it buys is that stage 5 is a routing change against a mechanism
already measured, rather than a mechanism and a routing change measured together.

**The first pass of this stage shipped a false claim, and that is worth recording rather than
tidying away.** It bounded depth, declared the schema surface handled, and argued that node count did
not need bounding because the cost was linear in a message the host had already parsed. It is not
linear, and a 965-byte advertisement cost the host thirteen seconds of synchronous CPU under the very
profile that claim was about — while the suite printed a PASS line saying a schema the host did not
write could not spend the host event loop. **What stage 5 may rely on is what
`test_sandbox_schema_profiles.js` asserts, and nothing wider than that:** under `untrusted`, no
child-chosen `pattern` is compiled, nesting is bounded on all five recursion routes, and total
conversion work is budgeted. It is not a proof that the converter is safe against a schema nobody has
thought of yet, and this section should not be read as one.

**Stage 5 — the tier and the refusal, defaulting to `host`.** `PluginTierName` gains `plugin-cell`;
`CellPlan`; `installedBundleRootFor`; `establishCellBundle`; the exact-file grant;
`refusingCellRuntime`; `MCPOD_UNTRUSTED_PLUGINS` **defaulting to `host`**, parsed eagerly; the
`activateInner` warm-branch demotion; the `install({isBuiltin:true})` containment check; the
`EXTRACT_ROOT`/`BUILTIN_SOURCE_ROOT` disjointness assertion; `mcp_od_store_security_report` reporting
per-plugin tier, trust and reason. _Merge bar: with the variable unset, the only executed difference
per non-builtin activation is one lazy env read and one extra reason string — the same inertness
argument `plugin-tier-runtime.ts:9-15` already makes. The eleven builtins never reach the arm._
Shipping the **visibility** a release before the **enforcement** is what makes Stage 6 a decision an
operator has already been warned about.

**Stage 6 — flip the default to `contain`.** Gated on: (a) the reachability suite green, (b) at least
one real marketplace plugin run under it end to end, (c) §5 present in `SECURITY.md` verbatim. Same
promotion discipline `plugin-tier.ts:33-36` uses for `zabbix`. **This is the only stage that breaks
anyone**, and only a deployment with an installed plugin — this checkout has 11 rows, all
`is_builtin=1`.

**Stage 7 — the documents. A merge-bar item, not a follow-up.** Four shipped claims are already false:
delete `docs/PLUGIN_SANDBOXING.md:300-306` and `SECURITY.md:230-235` (both contradict their own
files' openings); delete the `DATA_DIR` write grant at `PLUGIN_SANDBOXING.md:318-319`; fix the
present-tense assertions at `docs/PLUGIN_SANDBOX_DESIGN.md:725-726` and
`PLUGIN_SANDBOXING.md:337-338` (only `SECURITY.md:242` has the tense right — these become true at
Stage 6 and must not be true-by-accident before it); replace `PLUGIN_SANDBOXING.md:337-338`'s
"narrowing requires a vendored child" with the measurement; add the **missing installed-plugin row**
to `SECURITY.md:161-166`, whose four rows enumerate only the eleven builtins so an operator cannot
find out what holds a plugin they installed; fix the 6/4/2 arithmetic (§4.2).

---

## 8. Test strategy

**House rule observed throughout: never assert a count against the collection it is computed from.**
Every count is asserted against a literal the test chose or a set derived by a different route, and
every containment claim is asserted by **spawning and reading the syscall result**, never by
filtering grant strings. `testing/test_sandbox_grants.js:121-127` is the cautionary example in the
repo today.

1. **`bundle_grant_is_symlink_immune`** — plant `sneaky.txt -> <secret>` and `rootlink -> /` inside a
   fixture bundle root. Assert the child gets `ERR_ACCESS_DENIED` on both, on
   `<root>/rootlink/etc/passwd`, and on `<root>/rootlink<repo>/data/plugin_store.db`, while its own
   `dist/index.js` reads. **This is the test that would have caught the fatal flaw in all three input
   designs and it is the most important assertion in this document.**
2. **`tier3_grant_is_reachability_not_string_matching`** — from inside cell A, attempt reads of cell
   B's dist, `data/plugin_store.db`, `plugins/src/credentials/mcp-plugin.json`,
   `dist-ts/plugins/src/credentials/src/creds-crypto.js`, `<repo>/package.json`, and its own
   manifest. Assert the first five `ERR_ACCESS_DENIED` and the last OK. **Replaces**
   `test_sandbox_grants.js:121-127`.
3. **`runtime_package_list_has_not_drifted`** — regenerate from `require.cache` after boot and
   `deepEqual` against the committed generated file. Two derivations. Reddens the merge bar, not 3am.
4. **`dist_ts_src_narrowing_serves_the_real_shared_tier`** — spawn on the narrowed set, activate
   `prompts` and `openapi-bridge`, call `openapi_bridge_status` and `openapi_bridge_list_specs`.
   Assert the prompt count against the literal **6** and the two tool names against literals.
5. **`grant_set_equals_hash_set`** — compute the cell grant, then independently walk `<root>/dist`
   and `deepEqual` the granted bundle files against `computeDistHashDetailed(...).files` mapped to
   absolute paths. Then add an unhashed file to the bundle and assert activation **refuses**.
6. **`cell_grant_ignores_the_manifest`** — compute a grant, mutate `permissions`, `entry`,
   `capabilities` and `dependenciesPolicy` in the fixture manifest, recompute, assert the fingerprint
   is byte-identical. _(Not an arity check and not a TypeScript-key check — Design 1's test 6 was
   `Function.length === 1`, which is 1 for any single destructured parameter and therefore cannot
   fail.)_
7. **`gate_reaches_the_cell_that_holds_the_plugin`** — two cells each advertising a tool of the
   **same name**. Disable B's. Assert B's call returns `ERR_SANDBOX_CAPABILITY_WITHHELD`, A's returns
   its real result, and A's supervisor's `disabled` set is empty.
8. **`gate_failure_does_not_half_apply`** — force an unmapped pluginId. Assert the DB row is
   **unchanged** and the SDK handles are unchanged — i.e. the cell is resolved before
   `setCapabilityRowEnabled`.
9. **`withdraw_reaches_the_right_cell`** — deactivate A; assert B's pid is unchanged, alive, and its
   tool still answers.
10. **`empty_cell_is_reaped`** — activate then deactivate a cell plugin; assert its recorded pid is
    gone via `process.kill(pid, 0)` throwing `ESRCH`. Repeat for `update()` across two versions and
    assert exactly one child is alive at the end.
11. **`refusal_is_per_plugin_and_cannot_fail_boot`** — warm boot with one refusable non-builtin row.
    Assert the server started, it appears in `initialize()`'s `failed[]`, its row reads `installed`
    not `active`, and `loaded` contains all eleven builtin ids **checked against a literal list of
    the eleven names**, not against `loaded.length`. Separately assert every id
    `bootstrapBuiltinPlugins` installs has `is_builtin=1`.
12. **`stopping_one_cell_does_not_fence_the_others`** — stop B, then activate a new plugin into cell
    C; assert C spawns rather than raising `SandboxShutdownError`.
13. **`host_shutdown_reaps_every_child_and_the_scan_can_count`** — three cells, SIGTERM. Assert zero
    surviving children by scanning `/proc/*/cmdline` for `--cell=` (a route that does **not** pass
    through the registry), and separately assert the trace has three entries. _Design 2's equivalent
    asserted only that pids the registry remembered were gone, which a leak of an unregistered child
    passes trivially._
14. **`shutdown_stays_inside_its_budget_at_N`** — four cells, one wedged. Assert wall time under
    2500 ms; the wedged cell `{stopSettled:false, killedByPid:true}`, the others the converse.
15. **`cell_env_is_the_allowlist_only`** — set `MCPOD_TEST_SENTINEL` and a password-shaped variable on
    the host. Assert each name in a **literal probe list** is absent from the child and `PATH` is
    present. **Do not assert the key count** — the six SDK-inherited names are present-but-empty.
    Separately assert the shared cell **does** see the sentinel, so the difference between profiles
    is a measured fact rather than a claim.
16. **`untrusted_schema_pattern_is_dropped`** — a cell plugin registers a tool with
    `pattern: '^(a+)+$'`. Assert host-side `safeParse` of a 41-character argument completes under
    50 ms, and that the child still rejects an invalid argument (the second layer still holds).
    _Half of this exists: `testing/test_sandbox_schema_profiles.js` asserts the host-side half
    directly against the bridge — in a CHILD PROCESS with a hard deadline, because in-process a
    regression here HANGS rather than failing — and there is no cell to run the other half in yet.
    The second-layer half is already pinned tier-agnostically by `test_sandbox_child_ipc.js` and
    `test_sandbox_supervisor.js`. The same suite also covers what this list item did NOT think to
    ask for — a schema that spends the host loop with no `pattern` in it at all — with a 965-byte
    advertisement asserted under a wall-clock deadline in a child, and a node budget asserted
    separately from it. See §4.6 item 3._
17. **`install_cannot_mint_a_builtin`** — `install(dir, {isBuiltin:true})` with `dir` outside
    `plugins/src`. Assert it throws and no `is_builtin=1` row was written.
18. **`extract_root_and_builtin_root_are_disjoint`** — `PLUGINS_ROOT=<cwd>/plugins/src`; assert the
    named boot error.
19. **`tier_decision_is_total`** — over a matrix of `{isBuiltin} × {root inside/outside each anchor} ×
{extraction record present/absent/disagreeing} × {policy host/contain}`, assert
    `resolvePluginTier` **never throws** and always returns a valid outcome with a non-empty reason.
    Assert the set of distinct reason strings equals a literal list — which also pins the "five arms,
    not six" correction.
20. **`refused_never_falls_back_to_host`** — after a refusal assert `cellOfPlugin.has(id) === false`
    **and** that no host-tier registration exists for the id.
21. **`capture_replay_is_tier_agnostic`** — for a cell plugin, attach two session servers, assert each
    gets its own SDK handles for the same captured set and that disable gates both. Pins that
    `applyCapturedRegistrations` (`plugin-loader.ts:848-928`) stayed one path.
22. **`two_cells_spawn_concurrently_not_serially`** — instrument spawn start/end; assert the intervals
    overlap. Guards against a future edit reintroducing a cross-cell startup join.
23. **`a_contained_cell_still_has_network, and this suite asserts that it does`** — mirroring
    `test_sandbox_escape_containment.js`'s discipline of asserting an accepted weakness so that fixing
    it reddens the build. Assert egress succeeds, and name in the assertion message the two documents
    that must change the day it stops. An accepted weakness nobody re-measures is how a document
    starts lying about itself.

**Not covered, said rather than left to be inferred:** a child spawned and orphaned _before_ its cell
was inserted. Test 13's `/proc` scan is the only route that can see it and it is not proof of absence
under a busy host.

---

## 9. Alternatives considered, and why each was rejected

| Alternative                                                                           | Why rejected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Subtree grant on the bundle root** (all three input designs)                        | Measured broken: a symlink inside the granted subtree is a grant on its target — `/etc/passwd`, `data/plugin_store.db`, `/proc/<ppid>/environ`. Design 1 and Design 2 offered a realpath check on the **root**, which covers exactly one member of the class. `copyDirectory` now REFUSES an install whose staged bundle has a link, citing this row — when this table was written that was an undocumented effect of its `isFile`/`isDirectory` filter. It covers what a bundle ARRIVES with, not a link a plugin creates later using local filesystem write access, which a `host`-default rollout grants. |
| **Post-install symlink walk + subtree grant**                                         | Sound but TOCTOU-able between the walk and the spawn, and it needs a new invariant with a new test. The exact-file grant gets the same property _for free_ from an enumeration that already exists.                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Vendoring the child** (`docs/PLUGIN_SANDBOX_DESIGN.md:337-338`)                     | Unnecessary. Measured: `dist-ts/src/*` + nine package subtrees boots the real child, activates both routed builtins and serves tool calls. No build change.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Making `gate()` throw on an unmapped id** (Design 3's "single most important line") | Measured worse than the no-op: `plugin-manager.ts:1544-1580` is row → gate → handles in one synchronous region, so a throw at `:1572` leaves the row _disabled_, the gate untouched and the handles **never disabled**. Replaced by resolving the cell before the DB write.                                                                                                                                                                                                                                                                                                                                  |
| **Per-cell `reconcileChain`** (Designs 2 and 3)                                       | `plugin-manager.ts:1301-1308` states the reconciler takes no lifecycle claim _because_ reconciliations are serialised against each other. The reconciler mutates process-global host state. Kept global, with a per-entry deadline.                                                                                                                                                                                                                                                                                                                                                                          |
| **A mixed policy (comma list of ids)** (Designs 1 and 2)                              | Unsound: the uncontained neighbour holds `install()` and `pluginDb` and can rewrite the contained plugin's directory. Two values only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Gating tier 3 on `MCPOD_SANDBOX_TIER`** (Design 2, ambiguously)                     | Either makes the tier dead code under `off`, or breaks the documented boot escape hatch (`supervisor.ts:152-156`). The two variables are made independent.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **Refusing when `EXTRACT_ROOT ⊄ getDeploymentRoot()`** (Design 2 step 5)              | Refuses on **both** shipped deployments. Replaced by two named anchors in the plan.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Deriving the grant from the manifest**                                              | The signature covers the dist-hash string only (`signature-verifier.ts:12`); `PluginPermissions` is three booleans with no path list (`manifest.types.ts:83-88`). Read only in the refusing direction.                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Promoting signature-verified plugins out of "installed"**                           | Attractive and unavailable: the manifest is unsigned, so a verified signature proves attribution, not restraint. Would require signing the manifest — a marketplace change and a stated non-goal.                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Refusing installed plugins outright**                                               | Honest and costs nothing, but "no" forever is not a plan. It survives as every underivable case's outcome.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **Container / netns per plugin**                                                      | Genuinely better — netns closes egress, cgroups close CPU. Cannot be the default: the Docker image has no nested runtime and the bare-host installer is systemd-only (`install_ubuntu.sh:1089`). Deliberately **not** given a speculative launcher seam here (Design 3 proposed one): an interface with one implementation and no consumer is dead weight that rots, and §5.1 states the hole plainly instead.                                                                                                                                                                                               |
| **Namespacing captured tool names**                                                   | Would change the client-visible MCP surface, a stated non-goal, and does not fix the ordering hazard in §5.13. Left open.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

---

## 10. What could not be settled on paper

Each names the measurement or the maintainer call it needs.

1. **Does host-tier `update()` already have a latent template collision?** `updateInner` installs and
   activates the new version before deactivating the old (`plugin-manager.ts:1700-1716`), and SDK 1.30
   throws on a duplicate `registerTool`. Either host-tier hot swap is exercised only where tool names
   change, or something prevents it that I did not find. **Measurement:** hot-swap a host-tier plugin
   whose tool names are unchanged, on a live server. Must be settled before the cold-swap comment at
   `:1687-1698` is rewritten.
   **Settled 2026-10-25: yes, the collision is real, and nothing prevented it.** On the live server,
   updating prometheus 1.0.0 to 1.0.1 (host tier, same names) failed with `Tool prometheus_query is
already registered`. `update()` now uses one order on every tier: install without activating,
   withdraw the old version, then activate the new one. The cold-swap comment is rewritten to match.
2. **The failed-respawn `'deactivated'` misreport (§5.14).** I believe it is a **prerequisite** for
   Stage 3, not a follow-up, because N cells give N chances to hit it. **Maintainer call:** fix inside
   this work or as its own change first. It is a change inside `restart()` this work does not
   otherwise need.
3. **Argv ceiling for a large vendored bundle.** 608 grants used ~73 KB of a 2,097,152-byte
   `ARG_MAX`. **Measurement:** find the file count at which spawn fails, and decide the refusal
   threshold and its message. A bundle vendoring a large dependency tree could plausibly reach five
   figures.
4. **Should the shared tier keep its inherited `process.env`?** Narrowing it is behaviour-preserving
   for nothing — `credentials`, `proxmox` and `zabbix` are configured entirely through it. Keeping it
   means two tiers with materially different exposure and one `SECURITY.md` sentence that must say so
   without reading as an oversight. **Maintainer call.**
5. **How does a cell obtain a CA bundle for outbound TLS?** `zabbix`'s opt-in reason
   (`plugin-tier.ts:19-29`) generalised. An operator-configured CA path added as an exact-file grant
   is the obvious answer; `extraNodeArgs` is explicitly refused (`supervisor.ts:219-225`).
   **Measurement:** confirm an exact-file CA grant plus `NODE_EXTRA_CA_CERTS` in the narrowed env
   works inside a cell.
6. **What is the ceiling on cells?** At 88 MB each, ten installed plugins is ~880 MB, and warm boot
   is serial at ~1.4 s each (~14 s). There is no admission control: `activate()` spawns
   unconditionally. **Maintainer call:** a refusal at N cells with a named error is the same shape as
   every other refusal here; I could not justify a number.
7. **The tool-name squatting hazard (§5.13).** `initialize()` runs before
   `bootstrapBuiltinPlugins()` (`src/server.ts:241-242`) and names cross unqualified. Containment
   does not touch it. **Maintainer call:** fix by ordering, by namespacing, or by a reserved-name
   refusal — each is a separate change with its own surface.
8. **Does `refreshSandboxGrants()` need a production caller?** It and
   `resetRoutedPluginNamesCache()` have none today, and `docs/PLUGIN_SANDBOX_DESIGN.md:869-871`
   records that as open. A new cell spawns its own child so it needs no refresh — but an operator
   changing the env allowlist has no way to apply it without a restart.
9. **Should rule 5 compare realpath rather than `path.resolve`?** `plugin-tier.ts:261` is lexical
   while `grants.ts:174-215` deliberately expands every symlink form because deployments symlink
   these trees. A symlinked deployment can therefore be demoted to host and told _"outside the
   granted builtin tree"_, which is not what happened. **Maintainer call:** is bringing rule 5 into
   line a behaviour change to someone's working deployment?
10. **Asymmetric symlink hardening on the builtin anchor.** `installedBundleRootFor` adds realpath
    containment; `findBuiltinPluginRoot` (`plugin-manager.ts:536-548`) stays lexical, so a symlink at
    `plugins/src/<name>` still mints a "builtin". This design leans _harder_ on the builtin/installed
    split than today's code does. **Maintainer call:** tighten the builtin anchor in the same change,
    or accept it as requiring host filesystem write and out of scope.
