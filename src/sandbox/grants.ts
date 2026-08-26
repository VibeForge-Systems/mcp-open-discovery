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
 *   runtimePaths  THE GRANT THE DESIGN DID NOT COUNT, and it is the largest one. See below.
 *
 * THE GRANT THE DESIGN DID NOT COUNT. §4.2 says the child is spawned with "one --allow-fs-read per
 * plugin bundle directory" and stops there. Measured, that child does not boot: the sandbox host is
 * a real file in the host's own build and it requires the MCP SDK out of the host's node_modules,
 * so `node --permission dist-ts/src/sandbox/child-host.js` dies on
 * `ERR_ACCESS_DENIED … @modelcontextprotocol/sdk/package.json` before a single plugin is named. The
 * entry point itself is implicitly readable; nothing it requires is.
 *
 * So the real union grant necessarily includes the host build and node_modules, and — because §9
 * accepts that co-tenants in the shared sandbox are not isolated from each other — every plugin in
 * the tier can read both. That is a genuine weakening against what §4.2 describes, it is NOT what
 * testing/test_bundle_self_containment.js measures (that suite loads a bundle with `-e`, so the
 * harness needs no grant of its own), and it is recorded here as its own named component rather
 * than folded quietly into the total.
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
 * THE FOURTH ROW IS THE ONE THAT MATTERS, and it is not a mitigation, it is a limit. A symlink
 * placed anywhere INSIDE a granted subtree is a read grant on its target, while the same file at
 * its real path is refused. `link -> /` inside a bundle turns "its own directory" into the whole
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
 * naming them. The second takes its walk roots from the set computed HERE, naming no tree of its
 * own, so it follows the grant onto whatever shape a deployment produces. Both assert that no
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

export interface SandboxGrantSet {
  /** Every granted path, deduplicated and sorted. The sum of the three components below. */
  readPaths: string[];
  /** What the child needs to load itself: the host build and node_modules. See the header. */
  runtimePaths: string[];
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
  for (const form of forms) {
    into.add(asSubtree ? subtree(form) : form);
  }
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
  // And the dependencies it imports. See the header for why this is here at all.
  addPath(runtime, path.join(repoRoot, 'node_modules'), true);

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
