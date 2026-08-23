/**
 * THE TWO PRODUCERS BEHIND ONE INTERFACE, and the sole owner of the SandboxSupervisor.
 *
 * `plugin-tier.ts` decides; this module acts. A tier runtime answers three questions and nothing
 * else: how a plugin's capabilities come into existence (`produce`), how they are withdrawn
 * (`withdraw`), and how one of them is gated (`gate`). The host tier's implementations of the last
 * two are empty on purpose — see hostTierRuntime.
 *
 * THE INERTNESS GUARANTEE. With routing off, the only executed difference per activation is one
 * `resolvePluginTier` call. `hostTierRuntime.produce` makes the SAME `loadAndRegisterPlugin` call
 * with the same five arguments in the same positions that `plugin-manager` made before this
 * boundary existed; `withdraw` and `gate` do nothing at all. That is what lets Stage 1 land with a
 * default of "route nothing" and mean it.
 *
 * WHY THE SUPERVISOR LIVES HERE AND NOWHERE ELSE. One shared child serves the whole tier, so there
 * is exactly one supervisor per host process and something has to own it. Putting it in
 * `plugin-manager` would make that 1500-line file the thing that spawns processes; putting it in a
 * DI container would make "is the sandbox running?" a question with more than one answer. It is a
 * module-scoped singleton, constructed LAZILY on the first `shared-sandbox` decision — a deployment
 * that routes nothing never pays the child's 77.8 MB, and never spawns a process it cannot reap.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { computeSharedTierGrants } from '../sandbox/grants';
import { SandboxSupervisor, type SandboxRestartResult } from '../sandbox/supervisor';
import type { PluginCapabilityKind, PluginManifestV2 } from '../types';
import { createLogger } from '../utils';
import {
  loadAndRegisterPlugin,
  verifyPluginBundle,
  type AppliedRegistrations,
  type CapturedRegistrations,
} from './plugin-loader';
import { routedPluginNames, type PluginTierDecision, type PluginTierName } from './plugin-tier';

const logger = createLogger('PLUGIN_TIER_RUNTIME');

export interface TierProduceInput {
  /** The template server. The host tier registers onto it; the sandbox tier never touches it. */
  template: McpServer;
  pluginId: string;
  manifest: PluginManifestV2;
  rootDir: string;
  isBuiltin: boolean;
  /** The handle table the caller has already claimed, so a mid-apply throw stays reversible. */
  applied: AppliedRegistrations;
}

export interface TierProduceResult {
  captured: CapturedRegistrations;
  /**
   * Whether producing the set ALSO registered it on the template.
   *
   * True on the host path, because `loadAndRegisterPlugin` registers as it captures. False on the
   * sandbox path, where the capture came back over a pipe and the template has seen nothing — the
   * caller applies it separately. Reported rather than inferred from the tier name so the caller
   * never has to know which producer it used.
   */
  registeredOnTemplate: boolean;
}

export interface TierRuntime {
  readonly tier: PluginTierName;
  produce(input: TierProduceInput): Promise<TierProduceResult>;
  withdraw(pluginId: string): Promise<void>;
  gate(pluginId: string, kind: PluginCapabilityKind, name: string, isEnabled: boolean): void;
}

export interface TierRuntimeDeps {
  /** The deployment root. Grants and the child entry resolve against it. */
  repoRoot: string;
  /** The manager's OWN builtin resolver — see ensureSupervisor for why this is injected. */
  builtinRootFor: (pluginName: string) => string | null;
}

// --- the host tier ------------------------------------------------------------------------------

/**
 * In-process, exactly as before.
 *
 * Three bodies, and two of them are empty. `withdraw` is empty because the host's withdrawal IS
 * `unregisterCaptured`, which the caller runs either way; `gate` is empty because the host's gate is
 * `gateOnServer` over the live registration handles, which the caller also runs either way. There
 * is no second mechanism hiding behind these — they exist so the caller has one shape to call.
 */
const hostTierRuntime: TierRuntime = {
  tier: 'host',
  produce: async ({ template, rootDir, manifest, isBuiltin, applied }) => ({
    captured: (await loadAndRegisterPlugin(template, rootDir, manifest, { isBuiltin, applied })).captured,
    registeredOnTemplate: true,
  }),
  withdraw: async () => {},
  gate: () => {},
};

// --- the shared sandbox tier --------------------------------------------------------------------

let supervisor: SandboxSupervisor | null = null;
let supervisorStartup: Promise<SandboxSupervisor> | null = null;

/**
 * The plugin ids this host is currently proxying into the child.
 *
 * Kept here rather than read back off the supervisor because it is the HOST's record of what it
 * routed, and it has to answer correctly for a plugin whose sandbox has since died.
 */
const routedIds = new Set<string>();

/**
 * Stashed by `tierRuntimeFor`.
 *
 * `withdraw` and `gate` are reachable from `deactivate`/`setCapabilityEnabled`, which have a plugin
 * id and no deps to hand; `produce` is only ever reached through `tierRuntimeFor`, which always has
 * them. Deps are derived deterministically from the manager's own anchors, so re-stashing them on
 * every activation writes the same two values every time.
 */
let sharedDeps: TierRuntimeDeps | null = null;

/**
 * What a caller does about a restart, registered by whoever owns the host's registration state.
 *
 * A CALLBACK RATHER THAN AN IMPORT, and the direction of the import is the whole reason. Everything
 * a reconciliation touches — `activeRegistrations`, the template server, the session servers, the
 * lifecycle rows, the host's own list-changed publishers — lives in `plugin-manager`, which already
 * imports this module to route. Importing it back would make the pair circular and would put the
 * question "who owns the supervisor?" back in play. So this module keeps the supervisor and knows
 * WHEN a restart happened; `plugin-manager` keeps the registration state and knows WHAT to do
 * about it, and registers itself here at module load.
 */
export type SandboxRestartReconciler = (result: SandboxRestartResult) => Promise<unknown>;

let restartReconciler: SandboxRestartReconciler | null = null;

/** Register (or, with null, remove) the reconciler run after every restart this module performs. */
export function setSandboxRestartReconciler(reconciler: SandboxRestartReconciler | null): void {
  restartReconciler = reconciler;
}

/** The tail of the reconciliation queue. See runRestartReconciliation for why there is a queue. */
let reconcileChain: Promise<void> = Promise.resolve();

/**
 * One reconciliation at a time, and NEVER on the caller's error path.
 *
 * SERIALISED, because a reconciliation re-activates plugins and a second one starting underneath it
 * would sweep registrations the first is in the middle of re-installing — the same
 * activate/deactivate interleaving `withPluginLifecycleClaim` exists to stop, one level up.
 *
 * SWALLOWS ITS OWN FAILURE, because of who is calling. The crash-recovery path reaches this while
 * some OTHER plugin's activation is in flight; a reconciliation that fails for plugin Y must not
 * turn plugin X's activation into a throw. The failure is loud in the log, and what it leaves
 * behind is a plugin whose host-side registrations were already swept — listed nowhere, callable
 * nowhere — rather than a plugin serving from a child that no longer holds it.
 *
 * A RESTART WITH NO RECONCILER IS ALSO NOT SILENT. Until `plugin-manager` is loaded there is
 * nothing to reconcile onto, and saying so beats leaving the caller to infer it from a restart that
 * appeared to do nothing.
 */
async function runRestartReconciliation(result: SandboxRestartResult, trigger: string): Promise<void> {
  if (!result.restarted) {
    return;
  }
  const reconcile = restartReconciler;
  if (!reconcile) {
    logger.warn('A plugin sandbox restarted with no reconciler registered; capability sets were not reconciled', {
      trigger,
      reactivated: result.reactivated,
      failed: result.failed.map((entry) => entry.pluginId),
      capabilitiesChanged: result.capabilitiesChanged,
    });
    return;
  }
  const run = async () => {
    try {
      await reconcile(result);
    } catch (error) {
      logger.error('Reconciling the host after a sandbox restart failed', {
        trigger,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const next = reconcileChain.then(run, run);
  reconcileChain = next;
  await next;
}

async function ensureSupervisor(): Promise<SandboxSupervisor> {
  if (supervisorStartup) {
    // Two plugins activating concurrently must not spawn two children. The claim in
    // `plugin-manager` is keyed on plugin NAME, so it does not serialise different plugins.
    return supervisorStartup;
  }

  const existing = supervisor;
  if (existing && existing.running) {
    return existing;
  }

  if (existing) {
    // CRASHED. restart(), never start(): start() early-returns on `alive` and re-activates
    // nothing, which would leave the host proxying plugins that a fresh child never loaded.
    const restarted = existing.restart();
    // What a concurrent activation waits on. A DERIVED promise, so its rejection needs a handler of
    // its own — the caller below gets the real one off `restarted`.
    const gate = restarted.then(() => existing);
    gate.catch(() => undefined);
    supervisorStartup = gate;

    let result: SandboxRestartResult;
    try {
      result = await restarted;
    } finally {
      supervisorStartup = null;
    }

    // AFTER the startup claim is cleared, and that ordering is load-bearing rather than tidy.
    // Reconciliation re-activates plugins, which re-enters produce() and therefore this function;
    // with `supervisorStartup` still pointing at the promise we are inside, that re-entry would
    // await its own caller and the host would hang. Cleared first, the re-entry finds a supervisor
    // that is running and returns immediately.
    await runRestartReconciliation(result, 'crashed sandbox restarted on demand');
    return existing;
  }

  const deps = sharedDeps;
  if (!deps) {
    // Unreachable: produce() is only reached through tierRuntimeFor, which stashes them.
    throw new Error('The shared sandbox tier was asked to produce before its deployment root was known');
  }

  const startup = (async () => {
    const created = new SandboxSupervisor({
      repoRoot: deps.repoRoot,
      // A FUNCTION, because the supervisor recomputes and compares fingerprints. Both arguments
      // matter: `resolvePluginRoot` is the MANAGER's own resolver rather than grants.ts's
      // independent guess, so the tree the child is granted is by construction the tree the
      // manager sends paths in; and `plugins` is exactly what this deployment routes, so the grant
      // is neither wider than the tenancy nor narrower.
      //
      // No `extraNodeArgs`. Its own doc says it is "for tests that need the child to be able to do
      // something production never grants it" — production must not reach through it.
      computeGrants: () =>
        computeSharedTierGrants({
          repoRoot: deps.repoRoot,
          resolvePluginRoot: deps.builtinRootFor,
          plugins: routedPluginNames(),
        }),
    });
    await created.start();
    supervisor = created;
    return created;
  })();

  supervisorStartup = startup;
  try {
    return await startup;
  } catch (error) {
    supervisor = null;
    throw error;
  } finally {
    supervisorStartup = null;
  }
}

/**
 * Activate in the child, and on ANY failure clear the claim the child has already taken.
 *
 * MANDATORY, not defensive. `child-host.ts` claims the plugin id BEFORE it applies the captured
 * registrations, so a failure part way through the apply — a duplicate tool name, a handler the
 * schema bridge cannot reconstitute — strands that claim, and every later activation of the same
 * plugin is refused with 'already active in this sandbox'. The recovery is deactivate, never retry:
 * a retry would hit the same stranded claim.
 */
async function sandboxActivate(
  sup: SandboxSupervisor,
  pluginId: string,
  rootDir: string,
): Promise<CapturedRegistrations> {
  try {
    return await sup.activate(pluginId, rootDir);
  } catch (error) {
    await sup.deactivate(pluginId).catch(() => undefined);
    throw error;
  }
}

const sharedSandboxRuntime: TierRuntime = {
  tier: 'shared-sandbox',

  produce: async ({ pluginId, manifest, rootDir, isBuiltin }) => {
    // The child reads the bundle itself out of a directory inside its own grant, so this is the
    // host's only chance to verify it. See verifyPluginBundle for what it does and does not cover.
    verifyPluginBundle(rootDir, manifest, { isBuiltin });

    const sup = await ensureSupervisor();
    const captured = await sandboxActivate(sup, pluginId, rootDir);
    routedIds.add(pluginId);
    return { captured, registeredOnTemplate: false };
  },

  withdraw: async (pluginId: string) => {
    // `routedIds.delete` and the `supervisor.deactivate` CALL both happen synchronously in the
    // caller's turn — deactivate's first statement is its own `active.delete`, which is what makes
    // the withdrawal true. Everything after that first await is housekeeping the child is told.
    if (!routedIds.delete(pluginId)) {
      return;
    }
    const sup = supervisor;
    if (!sup) {
      return;
    }
    try {
      await sup.deactivate(pluginId);
    } catch (error) {
      // CAUGHT, NEVER RETHROWN. The child throws for an id it does not hold, and by the time this
      // rejects the host has already stopped proxying — the deactivation fully succeeded. Letting
      // this out would turn a successful deactivation into a thrown one.
      logger.warn('The sandbox child refused a deactivation the host had already made true', {
        pluginId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },

  gate: (pluginId: string, kind: PluginCapabilityKind, name: string, isEnabled: boolean) => {
    // Synchronous, and a Set mutation that cannot fail. See the call site in setCapabilityEnabled.
    supervisor?.setCapabilityEnabled(pluginId, kind, name, isEnabled);
  },
};

/**
 * THE OPERATOR LEVER: recompute the grant set, restart if it moved, and reconcile what came back.
 *
 * DELIBERATELY OFF THE HOT PATH. There is no `ensureGrantsCurrent` per activation, and the reason
 * is not cost. The grant set's only variable input is `OPENAPI_BRIDGE_CONFIG`, which cannot change
 * under a running host, so a per-activation check buys nothing — and it costs a re-entrancy hazard
 * with teeth: `ensureGrantsCurrent` can decide to RESTART, and a restart landing in the middle of
 * the activation loop would tear down and re-activate plugins while that loop was still walking
 * them. This is the seam a future config-reload hook calls, and the deliberate recovery an operator
 * can reach for when the sandbox has crashed — `ensureGrantsCurrent` falls through to `restart()`
 * whenever the child is not alive.
 *
 * NEVER CONSTRUCTS. Asking whether the grants are current must not be the thing that spawns a
 * process: a deployment routing nothing gets `null` and no child.
 *
 * CONCURRENT CALLS COALESCE onto the one in flight. Two operators asking at once must not produce
 * two restarts of the same child.
 */
let grantRefresh: Promise<SandboxRestartResult | null> | null = null;

export function refreshSandboxGrants(): Promise<SandboxRestartResult | null> {
  const inFlight = grantRefresh;
  if (inFlight) {
    return inFlight;
  }
  const work = (async () => {
    // Never across a spawn in progress: a restart decided against a half-started child would be
    // deciding against a grant set that is not yet the child's.
    const pending = supervisorStartup;
    if (pending) {
      await pending.catch(() => undefined);
    }

    const sup = supervisor;
    if (!sup) {
      return null;
    }

    const checked = sup.ensureGrantsCurrent();
    // Same shape as the crashed branch above: a concurrent activation waits on the derived promise,
    // and the reconciliation runs only once the claim is clear so it can re-enter produce().
    const gate = checked.then(() => sup);
    gate.catch(() => undefined);
    supervisorStartup = gate;

    let result: SandboxRestartResult;
    try {
      result = await checked;
    } finally {
      supervisorStartup = null;
    }

    await runRestartReconciliation(result, 'grant set refreshed');
    return result;
  })();

  grantRefresh = work;
  // The claim is released on either settlement, and the housekeeping chain's own rejection is
  // swallowed so that clearing the claim cannot manufacture an unhandled rejection when the real
  // one is already going to the caller.
  void work
    .finally(() => {
      grantRefresh = null;
    })
    .catch(() => undefined);
  return work;
}

// --- selection ----------------------------------------------------------------------------------

/** The runtime for a decision that has just been made. The only path that reaches `produce`. */
export function tierRuntimeFor(decision: PluginTierDecision, deps: TierRuntimeDeps): TierRuntime {
  if (decision.tier !== 'shared-sandbox') {
    return hostTierRuntime;
  }
  sharedDeps = deps;
  return sharedSandboxRuntime;
}

/**
 * The runtime that owns an ALREADY ACTIVE plugin, by membership.
 *
 * Membership, never a re-decision: `MCPOD_SANDBOX_TIER` could in principle have been read at a
 * moment when this plugin was routed, and re-deciding at withdrawal time would leave a routed
 * plugin in the child forever. What routed it is what withdraws it.
 */
export function tierRuntimeForActive(pluginId: string): TierRuntime {
  return routedIds.has(pluginId) ? sharedSandboxRuntime : hostTierRuntime;
}

/** True when this plugin id is currently proxied into the child. */
export function isRoutedPluginId(pluginId: string): boolean {
  return routedIds.has(pluginId);
}

/** Every plugin id currently proxied into the child. */
export function sandboxRoutedPluginIds(): ReadonlySet<string> {
  return routedIds;
}

/** The supervisor if one was ever built. NEVER constructs one — asking must not spawn a process. */
export function sandboxSupervisorIfBuilt(): SandboxSupervisor | null {
  return supervisor;
}

/**
 * Sync getters only.
 *
 * Fed into the health response, which is built synchronously from an unauthenticated probe.
 * Deliberately NOT `listChildTools()`: that is an async IPC round trip with a 60s default timeout,
 * and wiring it here would let an unauthenticated probe make a request of the contained process.
 */
export function sandboxStatus(): { running: boolean; pid: number | null; activePlugins: number } {
  return {
    running: supervisor?.running ?? false,
    pid: supervisor?.pid ?? null,
    activePlugins: routedIds.size,
  };
}

/**
 * Reap the child.
 *
 * STAGE 3 FILLS THIS BODY, in the same commit that wires it into `stopServer()` and flips the
 * routing default on. It is declared now so the shutdown seam exists at the boundary that owns the
 * supervisor rather than being reached for from `server.ts` through a getter.
 *
 * Until then routing is opt-in via MCPOD_SANDBOX_TIER and an operator who opts in early is
 * responsible for the child outliving a failed boot. That is stated rather than papered over.
 */
export async function stopPluginSandbox(): Promise<void> {
  return;
}
