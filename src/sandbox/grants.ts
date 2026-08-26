/**
 * THE UNION GRANT, COMPUTED BEFORE SPAWN.
 *
 * docs/PLUGIN_SANDBOX_DESIGN.md §4.2 states the constraint this file exists for: **Node cannot
 * widen a running process's permissions.** Everything the sandbox will ever be allowed to read has
 * to be known at `spawn()`, so this module is the one place that decides it — before the child
 * exists, from configuration rather than from activation.
 *
 * WHAT GOES IN, AND WHY EACH PART IS SEPARATELY NAMED. The returned set keeps its three components
 * apart instead of merging them into one anonymous list, because they are justified differently and
 * an operator reviewing an allowlist is entitled to know which is which:
 *
 *   pluginPaths   one per shared-tier bundle root. The design's headline grant. The manifest lives
 *                 at the root and the code under dist/, so the grant is the bundle root subtree.
 *   derivedPaths  §4.2's awkward case: openapi-bridge's filesystem needs are a property of the
 *                 OPERATOR'S CONFIG, not of its code, so they come from deriveRequiredFsReads()
 *                 over the parsed OPENAPI_BRIDGE_CONFIG. Exact file paths, never a directory —
 *                 widening to the containing directory is precisely what that function exists to
 *                 prevent.
 *   runtimePaths  THE GRANT THE DESIGN DID NOT COUNT, and it is still the largest one — the host
 *                 build under dist-ts/src, plus the NINE packages the child was measured to load.
 *                 See below for both the measurement and what it gives up.
 *
 * THE GRANT THE DESIGN DID NOT COUNT. §4.2 says the child is spawned with "one --allow-fs-read per
 * plugin bundle directory" and stops there. Measured, that child does not boot: the sandbox host is
 * a real file in the host's own build and it requires the MCP SDK out of the host's node_modules,
 * so `node --permission dist-ts/src/sandbox/child-host.js` dies on
 * `ERR_ACCESS_DENIED … @modelcontextprotocol/sdk/package.json` before a single plugin is named. The
 * entry point itself is implicitly readable; nothing it requires is.
 *
 * So the real union grant necessarily includes the host build and the child's dependencies, and —
 * because §9 accepts that co-tenants in the shared sandbox are not isolated from each other — every
 * plugin in the tier can read both. That is a genuine weakening against what §4.2 describes, it is
 * NOT what testing/test_bundle_self_containment.js measures (that suite loads a bundle with `-e`, so
 * the harness needs no grant of its own), and it is recorded here as its own named component rather
 * than folded quietly into the total.
 *
 * BUT IT DOES NOT HAVE TO BE THE WHOLE OF node_modules, AND IT NO LONGER IS. That grant used to be
 * `node_modules/*`: 263 installed packages, 82 MB, 7,295 files, every one of them readable by every
 * tenant. The child's REAL import graph is nine packages — measured, not inferred, by spawning the
 * shipped child under the production argv with a `require.cache` probe and driving it through
 * activation of all five tier plugins, `tools/list`, every tool of every one of them, every prompt,
 * and the refusal paths. 263 loaded modules; nine packages; the same nine whether the tier holds the
 * two that route by default or all five. See CHILD_RUNTIME_PACKAGES.
 *
 * ON THE SHAPE THIS SHIPS ON. That narrowing is a property of how node_modules was PUT THERE, not of
 * the nine names, and the honest scope is one shape wide: a node_modules of ordinary directories,
 * which is what `npm ci` and the Dockerfile produce. On a store-linked tree (pnpm) no grant derived
 * from those nine names reaches what the resolver opens, so the grant falls back to the whole of
 * node_modules — measured, and see the deployment-shape table below. `runtimeAliasSubtrees` is
 * empty exactly when the narrowing held.
 *
 * THE LAZY-REQUIRE HAZARD, WHICH IS THE REASON THIS IS NOT A ONE-LINER. A package required only on
 * an error branch does not appear in a startup trace and fails hours after a healthy-looking boot.
 * So the dynamic trace is not the only evidence: every bare specifier in every file the child loaded,
 * PLUS every first-party file under the granted `dist-ts/src` and all five bundle `dist/` trees —
 * 305 files — was resolved against the installed tree. Four packages beyond the nine are named
 * anywhere in that set, and all four are named by `dist-ts/src` files the child never loads:
 * `amqplib` (the AMQP transport), `axios` (marketplace-client, plugin-manager), `better-sqlite3`
 * (plugin-db) and `express` (the HTTP transport). That is the standing risk of this narrowing and it
 * is stated rather than hidden: if child-host ever grows a require path into one of those four, it
 * dies — loudly at boot if the require is at module load, quietly at first call if it is not.
 * testing/test_sandbox_runtime_packages.js regenerates the list from the child's own require.cache
 * and fails in BOTH directions, so a tenth package and a stale ninth both redden the build.
 *
 * AND THE HAZARD DOES NOT REACH INSIDE THE LIST, which is the measurement that made this shippable.
 * Each of the nine was dropped from the grant in turn and the shipped child spawned against the
 * result: all nine die AT BOOT, exit 1, with `resource: <pkg>/package.json` in the refusal. Not one
 * of them is reached first on a lazy path. So a list that is too SHORT is always a loud failure the
 * moment the child starts — never a refusal on an error branch hours later — and SandboxStartupError
 * quotes the stderr that names the package. That is asserted, not remembered; the same suite drops
 * each package and spawns.
 *
 * A STATIC CLOSURE IS NOT AN ALTERNATIVE MEASUREMENT, and it was tried. Following every require in
 * every FILE of every reached package pulls in the SDK's express/hono/eventsource transports and its
 * whole examples/ tree, and closes over ~90 packages that the stdio child provably never touches. A
 * bound that loose is not a bound.
 *
 * SYMLINKS: THE MATCH IS LEXICAL, AND IT RESOLVES NEITHER SIDE. Measured on node v22.22.1, four
 * cases, with a granted directory G and an alias A -> G:
 *
 *   grant G, read G/f                      ALLOWED
 *   grant G, read A/f                      DENIED     <- the grant does not follow an alias INWARD
 *   grant A, read G/f                      DENIED     <- nor is the grant itself resolved
 *   grant G, read G/link where link -> /   ALLOWED    <- but it DOES leak OUTWARD
 *
 * BOTH FORMS ARE GRANTED for that second and third row, not the first: whichever spelling the
 * CommonJS resolver happens to use has to be the one in the grant, and on a symlinked node_modules
 * (a git worktree, a pnpm store, a container bind mount) that is not knowable here. Granting one
 * form leaves the child dead on the other.
 *
 * A FIFTH ROW, WHICH IS WHAT DECIDES HOW FAR THE PACKAGE NARROWING REACHES. A grant BENEATH a
 * symlink does not let the resolver THROUGH it, and only the subtree spelling of the link itself
 * does. Measured, same node, with A -> G:
 *
 *   grant A/pkg/* and G/pkg/*, read A/pkg/f          ALLOWED   <- a plain read through the alias
 *   grant A/pkg/* and G/pkg/*, realpathSync(A/pkg/f) DENIED    <- resource: A. This is the one.
 *   grant A (bare, no /*)                            DENIED    <- a bare grant of a LINK names
 *                                                                 nothing; it is resolved away
 *   grant A/*                                        ALLOWED
 *
 * `Module._resolveFilename` -> `tryPackage` -> `tryFile` -> `toRealPath` -> `fs.realpathSync` walks
 * the prefixes of the path it is resolving and stats each one, so every SYMLINK component on the way
 * to a package must be named by a grant of its own. Real directory components need no grant; only
 * links do.
 *
 * A SIXTH ROW, AND IT IS THE ONE THAT DECIDED THE FALLBACK. When some OTHER granted path's LAST
 * COMPONENT string-extends X's, `X/*` stops naming **X ITSELF** — while everything UNDER X stays
 * named. So on a link it is not reading through the link that breaks, it is RESOLVING through it:
 * the fifth row's `toRealPath` stats every prefix, and the link node is the prefix that just went
 * unnamed. It bites the require path and leaves a plain read alone. Measured, same node, L -> T,
 * consumer `require(L/f.js)`:
 *
 *   grant L/* and T/*                          ALLOWED
 *   grant L/* and T/* and <L>Z/*               DENIED    <- resource: L. A SIBLING whose name
 *                                                           extends L's ("link" / "linkZ") splits
 *                                                           the permission model's radix tree at L,
 *                                                           and the split node covers nothing OF
 *                                                           ITS OWN — only its descendants
 *   grant L/* and T/* and unrelated sibling/*  ALLOWED   <- so it is the shared string, not the count
 *   grant L/* and T/* and L/sub/*              ALLOWED   <- and not a descendant either
 *   grant L (bare) and T/*                     ALLOWED   <- a bare grant of a link is not USELESS,
 *                                                           it is just resolved to T; it names L for
 *                                                           nothing that is not already granted
 *   grant L/* only, T ungranted                DENIED    <- resource: T/f.js. The TARGET needs one too
 *
 * WHICH IS NOT THE SAME AS "THE LINK BECOMES UNREADABLE", and that is the reading to head off: the
 * refusals are exactly the calls that touch the SPLIT NODE, not the ones that touch paths under it.
 * Same node, same fixture, holding the grants at `L/*`, `T/*` and `<L>Z/*` and varying only the API:
 *
 *   require(L/f.js)        DENIED   resource: L   <- via realpathSync, below
 *   realpathSync(L/f.js)   DENIED   resource: L   <- it stats the prefix L
 *   readdirSync(L)         DENIED   resource: L   <- L itself
 *   readFileSync(L/f.js)   ALLOWED                <- the identical path require just died on
 *   statSync(L/f.js)       ALLOWED
 *
 * Nor is the split about symlinks at all. An ORDINARY directory D with a granted `<D>Z/*` splits
 * identically — `readdirSync(D)` refused at D — while require, readFileSync AND realpathSync
 * through D all still succeed, because reaching a file under a real directory never needs
 * permission on the directory node. A LINK is only what makes the lost permission on the node
 * MATTER, because it is the one shape whose resolution has to stat that node.
 *
 * That last-component rule is not academic here: `ajv`/`ajv-formats` and `zod`/`zod-to-json-schema`
 * are both pairs inside CHILD_RUNTIME_PACKAGES. On any layout where `node_modules/zod` is a LINK,
 * the `zod-to-json-schema` grant is what makes the `zod` grant stop naming it.
 *
 * That gives FOUR deployment shapes, and the list is not claimed to be closed — it is the four that
 * were measured end to end:
 *
 *   node_modules a real directory (npm, the shipped image)   per-package narrowing HOLDS
 *   node_modules real, entries linked into a store (pnpm)    per-package narrowing DOES NOT HOLD.
 *                                                            `<pkg>/*` does NOT name the entry (sixth
 *                                                            row), and pnpm's transitive packages
 *                                                            have no `<node_modules>/<name>` entry
 *                                                            at all — their dependency edges are
 *                                                            links INSIDE the store, which no grant
 *                                                            derived from the nine NAMES can reach.
 *                                                            Measured: a child on the per-package
 *                                                            grant dies at boot on a tree pnpm
 *                                                            installed. addRuntimePackages detects
 *                                                            the linked entry and falls back to
 *                                                            `node_modules/*` — the grant this
 *                                                            replaced — and REPORTS it.
 *   node_modules ITSELF a symlink (bind mount, worktree)     the alias hop must be granted `A/*`,
 *                                                            and that spelling reaches every package
 *                                                            under it. The narrowing survives at the
 *                                                            REAL path and NOT through the alias.
 *   a symlink ABOVE node_modules — an ALIASED REPO ROOT,     refused at the alias, and the child does
 *   which is what a container bind mount of the app          not boot. NOT addressed here and NOT a
 *   directory looks like                                     regression: measured identical on main,
 *                                                            whose wide `node_modules/*` grant is
 *                                                            refused at the same `resource: <root>`.
 *                                                            Only a grant of the root's PARENT names
 *                                                            it, and this module is not handed one.
 *
 * THE SAME RULE APPLIES TO dist-ts AND IS **NOT** HANDLED THERE. `addRuntimePackages` emits the
 * alias-hop subtree for node_modules; nothing does it for `dist-ts`. A deployment whose `dist-ts` is
 * a symlink is refused at the link — measured, `resource: <root>/dist-ts` — and the child does not
 * boot. That is NOT introduced here: it arrived when the grant went from `dist-ts/*` (which named
 * the link) to `dist-ts/src/*` (which does not), and it reproduces identically on main. It is left
 * alone rather than fixed in passing, and named here so this header is not read as saying the fifth
 * row is handled everywhere. It is handled for node_modules only.
 *
 * Shapes two and three are limits, not mitigations, and they are reported rather than buried:
 * `runtimeAliasSubtrees` names exactly the node_modules subtrees that had to stay wide, and is EMPTY
 * only on shape one — a node_modules that is an ordinary directory OF ORDINARY DIRECTORIES. Empty
 * therefore means the narrowing held; non-empty means it did not, and names where. That field used
 * to read empty on pnpm while the child could not start, which is the defect this correction exists
 * for: a report of "fully narrowed" on a deployment that is dead is worse than no report.
 * `--preserve-symlinks` makes shapes two and three narrow too — measured, it works — and is
 * deliberately not taken: it changes module identity for every plugin in the tier, which is a far
 * larger blast radius than a read grant on public package source.
 *
 * THE FOURTH ROW OF THE FIRST MATRIX IS THE ONE THAT MATTERS — `grant G, read G/link where
 * link -> /` — and it is not a mitigation, it is a limit. A symlink placed anywhere INSIDE a granted
 * subtree is a read grant on its target, while the same file at its real path is refused. A
 * `link -> /` inside a bundle turns "its own directory" into the whole
 * filesystem, and `/proc/<ppid>/environ` through it returns the host's entire environment, which on
 * a deployment is every credential the server was started with. No grant computed here can prevent
 * that, because the permission model never sees the link.
 *
 * WHAT ACTUALLY HOLDS THAT LINE TODAY is not in this file, and it is not one mechanism. Every tree
 * granted above is either FIRST-PARTY or a package manager's own output — dist-ts/src and
 * plugins/src/<name> on one side, whatever is granted under node_modules on the other — so nothing
 * installable writes into any of them: resolvePluginTier (plugin-tier.ts) refuses to route a
 * non-builtin at all, and an installed bundle's tree (plugins/.installed/<id>) is never named here.
 * What watches them for a link that appears anyway is a PAIR of tripwires in
 * testing/test_sandbox_grant_reachability.js, and the duplication between them is deliberate. The
 * first names the first-party trees itself — from SHARED_TIER_PLUGINS and a literal dist-ts/src — so
 * it keeps watching what this repository owns even if the computation here goes wrong and stops
 * naming them. The second takes its walk roots from the set computed HERE, so it follows the grant
 * onto whatever shape a deployment produces — though not blindly, and the difference is worth
 * stating: it still names the bundle roots from SHARED_TIER_PLUGINS to confirm they are present,
 * and REFUSES a shape whose bundle roots are missing rather than following the grant past them. Both assert that no
 * granted subtree holds a symlink at all — save one that had to be granted WHOLE because the
 * per-package narrowing could not hold on the layout, which is a package manager's entire output and
 * carries bin shims by construction. That one keeps the weaker property: no link in it leaves the
 * granted set, and it is exempted by CONTAINMENT of the resolved path, not by how a grant is spelled.
 *
 * SEPARATELY, copyDirectory (plugin-manager.ts) REFUSES an install whose staged bundle contains a
 * symbolic link — an explicit branch citing this limit as its reason, where until recently it was a
 * silent drop falling out of the copy's isFile/isDirectory type filter. That refusal does not hold
 * any line drawn in this file, because nothing here grants the tree it writes. It is what would
 * make granting an installed tree as a subtree a change somebody could safely make, and it is
 * pinned end to end by testing/test_plugin_install_symlink_refusal.js. Anything that grants a
 * DIRECTORY to a tenant whose bytes are not first-party inherits this limit; a per-file grant
 * derived from the integrity hash does not, because the hashed set skips symlinks by construction.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { deriveRequiredFsReads, loadBridgeConfig } from '../../plugins/src/openapi-bridge/src/config';

/**
 * The five plugins that run in the shared sandbox.
 *
 * NOT "the seven self-contained ones". testing/test_bundle_self_containment.js is the measurement
 * and records seven — credentials, marketplace, openapi-bridge, prompts, proxmox, registry-tools,
 * zabbix — as needing nothing but their own directory. `marketplace` and `registry-tools` are held
 * out by §7 decision A: they take the host's pluginManager and pluginDb BY REFERENCE, a live object
 * reference cannot cross a process boundary, and proxying `install`/`activate` into a sandbox would
 * let a contained plugin escape by installing an uncontained one. They stay in the host.
 *
 * The other four builtins are not candidates at all and are not held out by this list: `net-utils`,
 * `nmap` and `snmp` hold --allow-child-process (running external binaries is their purpose) and
 * `memory-cmdb` needs --allow-addons. Node documents both as invalidating the model; those are the
 * step-4 container work.
 */
export const SHARED_TIER_PLUGINS: readonly string[] = Object.freeze([
  'credentials',
  'openapi-bridge',
  'prompts',
  'proxmox',
  'zabbix',
]);

/**
 * THE CHILD'S DEPENDENCIES, BY NAME, AND THIS LIST IS A MEASUREMENT.
 *
 * Nine packages. Every one of them appeared in `require.cache` of the SHIPPED child, spawned under
 * the production argv, after activating all five shared-tier bundles and driving every tool, every
 * prompt and the refusal paths — see the header for the method and for the four packages that the
 * static half of the same measurement says are the standing risk.
 *
 * A NAME MISSING FROM HERE IS A CHILD THAT DIES, and how loudly depends on where the require sits.
 * At module load it is a boot failure, and SandboxStartupError quotes the child's stderr, so the
 * ERR_ACCESS_DENIED names the package. Behind an error branch it is a refusal at first call, hours
 * later. That asymmetry is why this list is regenerated from the child's own require.cache by
 * testing/test_sandbox_runtime_packages.js rather than reviewed by eye, and why that suite fails in
 * both directions: a tenth package the child now loads, and a ninth it has stopped loading.
 *
 * A NAME PRESENT AND UNINSTALLED IS HARMLESS — `addPath` emits the literal form for a path that is
 * not on disk, which grants authority over nothing.
 *
 * WHY NAMES AND NOT A FILE LIST. The same argument `dist-ts/src` gets: a file-level grant covers only
 * the path the measurement walked, and the first lazily-required file inside a package the child
 * already loads would be refused inside an error handler. A package boundary tracks what npm
 * installs and changes only when a dependency does.
 *
 * FOUR OF THESE ARE TRANSITIVE, AND A HOISTING CHANGE CANNOT MOVE THEM OUT OF THE GRANT. None of
 * `ajv-formats`, `fast-deep-equal`, `fast-uri`, `json-schema-traverse` is a direct dependency of this
 * package; they sit at the top of node_modules because npm hoisted them. Two dependents wanting
 * different versions is all it takes to stop that, and then a copy lands at
 * `node_modules/<dependent>/node_modules/<name>`. Measured on the installed tree, the dependents that
 * put these four in the CHILD's graph are `ajv` (three of them) and `@modelcontextprotocol/sdk`
 * (`ajv-formats`) — both in the nine, so a de-hoisted copy is nested inside a subtree already
 * granted. `fast-deep-equal` has a fourth dependent, `eslint`, which is a devDependency the child
 * never reaches; if npm ever hoists ESLINT's copy and nests ajv's, the nested one is still under
 * `node_modules/ajv/*`. Either way the child reads the copy it resolves to. The top-level form is
 * emitted regardless, and `addPath` makes a grant for a path that is not there harmless.
 */
export const CHILD_RUNTIME_PACKAGES: readonly string[] = Object.freeze([
  '@modelcontextprotocol/sdk',
  'adm-zip',
  'ajv',
  'ajv-formats',
  'fast-deep-equal',
  'fast-uri',
  'json-schema-traverse',
  'zod',
  'zod-to-json-schema',
]);

export interface SandboxGrantSet {
  /** Every granted path, deduplicated and sorted. The sum of the three components below. */
  readPaths: string[];
  /** What the child needs to load itself: the host build and its nine packages. See the header. */
  runtimePaths: string[];
  /**
   * The node_modules subtrees that had to be granted WHOLE, and therefore where the narrowing did
   * not hold.
   *
   * EMPTY means narrowed — and it means it honestly, which it did not always. Empty requires a
   * node_modules that is an ordinary directory OF ORDINARY DIRECTORIES: npm's shape, `npm ci`, the
   * shipped image. Two things put an entry here, both measured (header, fifth and sixth rows):
   *
   *   - node_modules is reached through a SYMLINK. The resolver's `realpathSync` stats every link on
   *     the way and only `<link>/*` names one, so that spelling — and every package reachable
   *     through it — is granted. The REAL path stays narrowed.
   *   - the package ENTRIES are links into a store (pnpm, `npm link`). There the per-package grant
   *     cannot be got through at all, so the whole subtree is granted — exactly the grant this
   *     narrowing replaced. Nothing about that deployment is narrowed, and this field is how anyone
   *     finds out.
   */
  runtimeAliasSubtrees: string[];
  /** One bundle root per shared-tier plugin that is actually present on disk. */
  pluginPaths: string[];
  /** Exact files derived from configuration at spawn time (§4.2). */
  derivedPaths: string[];
  /**
   * Shared-tier plugins with no bundle on disk.
   *
   * Recorded rather than silently skipped: a deployment that ships four of the five is a smaller
   * tier than the design was sized on, and the only way anyone finds out is if something says so.
   */
  missingPlugins: string[];
  /** The full argv prefix for `node`, `--permission` first. */
  nodeArgs: string[];
  /**
   * A digest of `readPaths`.
   *
   * §4.2's restart trigger. A running child's permissions cannot be widened, so a configuration
   * change that moves this value is a RESTART, never an amendment — see SandboxSupervisor.
   */
  fingerprint: string;
}

export interface ComputeGrantsOptions {
  /**
   * Repository/deployment root. Bundle roots and the host build resolve against it.
   *
   * REQUIRED, AND NOT DEFAULTED TO THE WORKING DIRECTORY, which is the obvious thing to do and the
   * wrong one. `plugin-manager.ts` resolves builtin bundle roots against its own working-directory
   * anchor; a second, independent read here would agree with it only by coincidence, and the day
   * they disagreed the child would be granted one tree and sent a path in another — surfacing as a
   * permission refusal that looks like a sandbox bug. The caller passes the root it is already
   * using, so there is one answer rather than two.
   *
   * testing/test_cwd_relative_reads_inventory.js enumerates every working-directory anchor in this
   * repository for the same reason: the set has to be deliberate. This module adds none.
   */
  repoRoot: string;
  /** Overrides where a shared-tier plugin's bundle lives. Returns null when it is not installed. */
  resolvePluginRoot?: (pluginName: string) => string | null;
  /** Which plugins the tier holds. Defaults to SHARED_TIER_PLUGINS. */
  plugins?: readonly string[];
  /**
   * Paths openapi-bridge will need to read, already derived.
   *
   * Injected for tests only. Left out, the config is read from the environment the host is running
   * in, which is the point of §4.2: the grant is a function of the operator's configuration.
   */
  derivedFsReads?: readonly string[];
}

/** A directory subtree grant. Node's own spelling for "this directory and everything under it". */
function subtree(directory: string): string {
  return path.join(directory, '*');
}

/**
 * A symlink chain cannot be longer than this before we stop following it.
 *
 * Bounds ELOOP. Linux's own limit is 40, so a layout the kernel would resolve is a layout this
 * expands, and a layout the kernel refuses is one this stops on too.
 */
const MAX_SYMLINK_HOPS = 40;

/**
 * Take ONE symlink hop on the leftmost linked component, returning the WHOLE path with that hop
 * taken — or null when no component is a link, or one cannot be inspected.
 *
 * Whole-path forms rather than per-component ones, because that is the granularity
 * `--allow-fs-read` speaks: the grant names a path, and the resolver stats a path.
 */
function resolveOneLink(absolutePath: string): string | null {
  const root = path.parse(absolutePath).root;
  const parts = absolutePath.slice(root.length).split(path.sep).filter(Boolean);
  let prefix = root;
  for (let index = 0; index < parts.length; index += 1) {
    const step = path.join(prefix, parts[index] as string);
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(step);
    } catch {
      // Nothing here yet. addPath's own comment covers why the literal form is still emitted.
      return null;
    }
    if (stats.isSymbolicLink()) {
      let target: string;
      try {
        target = fs.readlinkSync(step);
      } catch {
        return null;
      }
      return path.join(path.resolve(prefix, target), ...parts.slice(index + 1));
    }
    prefix = step;
  }
  return null;
}

/**
 * Add a path and EVERY form it takes on the way to its realpath — not just the two ends.
 *
 * THE TWO-ENDS VERSION WAS WRONG, AND MEASURED WRONG. It granted the literal path and
 * `realpathSync` of it, which the design doc described as "both forms" and which reads as
 * sufficient. It is sufficient for exactly ONE link. Give a deployment two —
 * `node_modules -> nm_a -> nm_b -> <real>`, ordinary enough in an image built from layered mounts
 * or a store-backed install — and the MIDDLE form is granted by neither end. That middle form is
 * precisely what the CJS resolver's `realpathSync` stats on its way through
 * `toRealPath`/`Module._resolveFilename`, so the child dies inside `node:fs` with ERR_ACCESS_DENIED
 * before it can speak a single MCP message. Reproduced both ways: with only the two ends granted a
 * `require()` through a three-link chain fails with "Access to this API has been restricted"; with
 * the intermediate forms granted the identical require loads. And because the default now ROUTES,
 * that failure is not two lost plugins — it is a server that will not boot.
 *
 * NOT A WIDENING. Every form named here is an alias for a directory the operator already pointed
 * at; what changes is that the permission model can recognise the alias the resolver actually
 * presents to it.
 */
function addPath(into: Set<string>, candidate: string, asSubtree: boolean): void {
  for (const form of pathForms(candidate)) {
    into.add(asSubtree ? subtree(form) : form);
  }
}

/**
 * Every spelling of `candidate` along its symlink chain, literal form first.
 *
 * Split out of addPath because the node_modules narrowing needs the forms THEMSELVES and not just
 * the grants made from them: a hop that is a link has to be recognised as one and granted its whole
 * subtree, while a hop that is a real directory gets nothing of its own.
 */
function pathForms(candidate: string): string[] {
  const forms = new Set<string>([candidate]);
  let current = path.resolve(candidate);
  forms.add(current);
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop += 1) {
    const next = resolveOneLink(current);
    if (next === null) {
      break;
    }
    current = next;
    forms.add(current);
  }
  try {
    forms.add(fs.realpathSync(candidate));
  } catch {
    // Not on disk yet, or unreadable. The literal form is still the right grant to emit: a bundle
    // directory that appears after spawn is a plugin the operator installed later, and refusing to
    // name it here would make that failure surface as a permission refusal instead.
  }
  return [...forms];
}

/** Is this path a symlink? False for "not there" — nothing resolves through a path that is absent. */
function isSymbolicLink(candidate: string): boolean {
  try {
    return fs.lstatSync(candidate).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Grant the child's nine packages under `nodeModulesDir`, and only those — unless the layout is one
 * where a per-package grant provably cannot be got through, in which case the whole subtree is
 * granted and SAID SO.
 *
 * TWO PARTS, AND THE SECOND IS THE ONE THAT COST TWO ROUNDS OF MEASUREMENT.
 *
 *   1. One `<node_modules>/<pkg>/*` per package, through addPath, so every alias spelling of the
 *      package directory is named. On a node_modules whose entries are real directories — npm's
 *      shape, `npm ci`, the shipped image — that is the whole grant and the narrowing holds
 *      completely.
 *   2. A form of node_modules that the resolver cannot be got THROUGH per-package is granted
 *      `<form>/*` instead, and returned so the caller can report it. Two conditions provoke that,
 *      both measured on node v22.22.1, both recorded in the header's fifth and sixth rows:
 *
 *        a. node_modules ITSELF is a symlink (bind mount, worktree). `toRealPath` stats each prefix
 *           of the path it is resolving, a grant beneath a link does not cover the link, and a bare
 *           grant OF a link is resolved away. Without this the child does not boot on the very
 *           deployment shape the two-forms grant existed for.
 *        b. ANY of the granted package ENTRIES is a symlink — a store-linked layout (pnpm, or a
 *           plain `npm link`). Here the per-package grant fails for two independent reasons: the
 *           store's INTERNAL dependency edges are links to package directories that have no
 *           `<node_modules>/<name>` entry at all, so no name-derived grant reaches them; and the
 *           sixth row bites, because `zod` and `zod-to-json-schema` are both in the list and a
 *           `<link>/*` grant stops covering the link itself the moment another granted name extends
 *           it. Neither is repairable by naming more paths derived from the nine names, so this
 *           falls back to exactly the grant it replaced — `node_modules/*`, what main shipped — and
 *           reports it. The narrowing does not hold on this shape; nothing here pretends it does.
 *
 * Part 2 is a real hole in the narrowing and the caller is told about it rather than left to infer
 * it from the path list: the returned array is what lands in `runtimeAliasSubtrees`.
 */
function addRuntimePackages(into: Set<string>, nodeModulesDir: string, packages: readonly string[]): string[] {
  const packageParts = packages.map((packageName) =>
    // split('/') and not path.join on the raw name: a scoped name is `@scope/pkg` on every platform,
    // including the one where the separator is a backslash.
    packageName.split('/'),
  );
  for (const parts of packageParts) {
    addPath(into, path.join(nodeModulesDir, ...parts), true);
  }

  const aliasSubtrees = new Set<string>();
  for (const form of pathForms(nodeModulesDir)) {
    // (a) the directory itself is an alias, or (b) its entries are links into a store. Either way
    // the only spelling the resolver can be got through is the whole subtree.
    const linkedEntry = packageParts.some((parts) => isSymbolicLink(path.join(form, ...parts)));
    if (!isSymbolicLink(form) && !linkedEntry) {
      continue;
    }
    const granted = subtree(form);
    into.add(granted);
    aliasSubtrees.add(granted);
  }
  return [...aliasSubtrees].sort();
}

function defaultPluginRootResolver(repoRoot: string): (pluginName: string) => string | null {
  const builtinSourceRoot = path.join(repoRoot, 'plugins', 'src');
  return (pluginName: string) => {
    // Same containment rule the host's findBuiltinPluginRoot applies: a name is a directory under
    // plugins/src and nothing else, so a name carrying `..` cannot make the host grant a path
    // outside the builtin tree.
    const candidate = path.resolve(builtinSourceRoot, pluginName);
    if (candidate !== builtinSourceRoot && !candidate.startsWith(builtinSourceRoot + path.sep)) {
      return null;
    }
    return fs.existsSync(candidate) ? candidate : null;
  };
}

/**
 * Compute the union grant for the shared tier.
 *
 * Pure with respect to the filesystem in the sense that matters: it reads what exists and what the
 * configuration says, and returns data. Nothing is spawned here, which is why the supervisor can
 * call it again later and compare fingerprints without disturbing a running child.
 */
export function computeSharedTierGrants(options: ComputeGrantsOptions): SandboxGrantSet {
  const repoRoot = options.repoRoot;
  const plugins = options.plugins ?? SHARED_TIER_PLUGINS;
  const resolveRoot = options.resolvePluginRoot ?? defaultPluginRootResolver(repoRoot);

  const runtime = new Set<string>();
  // dist-ts/src, NOT dist-ts. child-host.js and everything it imports live under src/; the sibling
  // dist-ts/plugins is a SECOND compiled copy of all eleven builtins that the child never reads.
  // Granting the parent handed every tenant the compiled source of every builtin — credentials'
  // crypto and store included — and the two plugins held back in the host for being too privileged
  // to contain. Measured before and after; see the reachability probe in test_sandbox_grants.js.
  addPath(runtime, path.join(repoRoot, 'dist-ts', 'src'), true);
  // And the dependencies it imports — the NINE it actually loads, not the 263 that are installed.
  // See the header for how that list was measured and for what it gives up.
  const runtimeAliasSubtrees = addRuntimePackages(runtime, path.join(repoRoot, 'node_modules'), CHILD_RUNTIME_PACKAGES);

  const pluginPaths = new Set<string>();
  const missingPlugins: string[] = [];
  for (const pluginName of plugins) {
    const root = resolveRoot(pluginName);
    if (!root) {
      missingPlugins.push(pluginName);
      continue;
    }
    // The bundle ROOT, not <root>/dist: the child reads mcp-plugin.json at the root before it
    // resolves the entry, so a dist-only grant refuses activation at the manifest.
    addPath(pluginPaths, root, true);
  }

  const derived = new Set<string>();
  const derivedSource = options.derivedFsReads ?? deriveRequiredFsReads(loadBridgeConfig());
  for (const filePath of derivedSource) {
    // A FILE grant, not the containing directory. deriveRequiredFsReads exists to avoid handing out
    // a directory wide enough to cover any future spec; widening it here would undo that.
    addPath(derived, filePath, false);
  }

  const readPaths = [...new Set([...runtime, ...pluginPaths, ...derived])].sort();

  return {
    readPaths,
    runtimePaths: [...runtime].sort(),
    runtimeAliasSubtrees,
    pluginPaths: [...pluginPaths].sort(),
    derivedPaths: [...derived].sort(),
    missingPlugins,
    nodeArgs: buildNodeArgs(readPaths),
    fingerprint: fingerprintOf(readPaths),
  };
}

/**
 * The argv prefix.
 *
 * ONE FLAG PER PATH, never a comma-joined list. Node accepts both, but a path containing a comma
 * silently becomes two grants for two directories that do not exist — a grant set that is wrong in
 * a way nothing reports.
 */
export function buildNodeArgs(readPaths: readonly string[]): string[] {
  return ['--permission', ...readPaths.map((granted) => `--allow-fs-read=${granted}`)];
}

/**
 * A stable digest of the grant set.
 *
 * Over the SORTED paths, so two computations that produced the same authority in a different order
 * are the same fingerprint and do not provoke a pointless restart.
 */
export function fingerprintOf(readPaths: readonly string[]): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([...readPaths].sort()))
    .digest('hex');
}
