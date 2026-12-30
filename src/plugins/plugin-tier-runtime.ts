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
 * boundary existed; `withdraw` and `gate` do nothing at all. That is what let the routing land with
 * a default of "route nothing" and mean it, and it is what `MCPOD_SANDBOX_TIER=off` still buys now
 * that the default routes: an operator turning the tier off gets the old code path, not a
 * differently-configured new one.
 *
 * WHY THE SUPERVISOR LIVES HERE AND NOWHERE ELSE. One shared child serves the whole tier, so there
 * is exactly one supervisor per host process and something has to own it. Putting it in
 * `plugin-manager` would make that 1500-line file the thing that spawns processes; putting it in a
 * DI container would make "is the sandbox running?" a question with more than one answer. It is a
 * module-scoped singleton, constructed LAZILY on the first `shared-sandbox` decision — a deployment
 * that routes nothing never pays the child's resident cost (docs/PLUGIN_SANDBOXING.md) nor spawns one it cannot reap.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { guardDebugSignal } from '../runtime/debug-signal';
import { capabilityPolicyFor, type SandboxCapabilityPolicy } from '../sandbox/advertisement-policy';
import { computeSharedTierGrants } from '../sandbox/grants';
import { SANDBOX_RECOVERY_TIMEOUT_MS } from '../sandbox/limits';
import { SandboxSupervisor, type SandboxRestartResult } from '../sandbox/supervisor';
import type { PluginCapabilityKind, PluginManifestV2 } from '../types';
import { createLogger } from '../utils';
import { logText } from '../utils/log-text';
import { runDeactivationHook, type DeactivationHook } from './deactivation-hook';
import { assertNoHostDependencies } from './host-dependencies';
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
  /** The manifests of the installed plugins that are not called this. */
  manifestsExcept: (pluginName: string) => PluginManifestV2[];
}

// --- the host tier ------------------------------------------------------------------------------

/** The deactivation hooks of the plugins running in this process. An entry leaves when it is run. */
const hostDeactivationHooks = new Map<string, DeactivationHook>();

async function runHostHook(pluginId: string, hook: DeactivationHook): Promise<void> {
  const failure = await runDeactivationHook(hook);
  if (failure !== null) {
    logger.warn('The deactivation hook of a plugin failed; the plugin is deactivated all the same', {
      pluginId,
      error: logText(failure),
    });
  }
}

/** Run the hook of every plugin in this process, all at once. For the shutdown of the server. */
export async function runHostDeactivationHooks(): Promise<void> {
  const hooks = [...hostDeactivationHooks];
  hostDeactivationHooks.clear();
  await Promise.all(hooks.map(([pluginId, hook]) => runHostHook(pluginId, hook)));
}

/**
 * In-process.
 *
 * `withdraw` runs the plugin's own hook and nothing else, because the host's withdrawal IS
 * `unregisterCaptured`, which the caller runs either way; `gate` is empty because the host's gate is
 * `gateOnServer` over the live registration handles, which the caller also runs either way.
 */
const hostTierRuntime: TierRuntime = {
  tier: 'host',
  produce: async ({ template, pluginId, rootDir, manifest, isBuiltin, applied }) => {
    const { captured, deactivationHook } = await loadAndRegisterPlugin(template, rootDir, manifest, {
      isBuiltin,
      applied,
    });
    if (deactivationHook) {
      hostDeactivationHooks.set(pluginId, deactivationHook);
    }
    return { captured, registeredOnTemplate: true };
  },
  withdraw: async (pluginId: string) => {
    const hook = hostDeactivationHooks.get(pluginId);
    if (!hook || !hostDeactivationHooks.delete(pluginId)) {
      return;
    }
    // The caller removes the registrations in the same turn, right after this call. Yielding first
    // means that the hook runs when no new call can reach the plugin.
    await Promise.resolve();
    await runHostHook(pluginId, hook);
  },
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
async function runRestartReconciliation(result: SandboxRestartResult, trigger: string, epoch: number): Promise<void> {
  if (!result.restarted) {
    return;
  }
  if (stopEpoch !== epoch) {
    // The sandbox was stopped underneath this restart. Reconciling now would re-activate plugins
    // into a child that no longer exists — and, because re-activation re-enters produce(), it would
    // SPAWN one. There is nothing left to reconcile onto, so say so and stop.
    logger.warn('Skipping a sandbox reconciliation because the sandbox was stopped underneath it', {
      trigger,
      reactivated: result.reactivated,
    });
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

/**
 * How long the host waits for `sup.stop()` before it stops asking politely.
 *
 * Two seconds, and the number is chosen against the SDK's own ladder rather than plucked.
 * `StdioClientTransport.close()` ends stdin, waits 2s, SIGTERMs, waits 2s, SIGKILLs — up to four
 * seconds, and its last SIGKILL is NOT followed by an await, so `stop()` resolving is not proof the
 * child is gone. Bounding at 2s means the host escalates at roughly the moment the SDK would only
 * be reaching for SIGTERM, which is what keeps the whole shutdown chain inside its budget.
 */
const SANDBOX_STOP_TIMEOUT_MS = 2000;

/** What one reap actually did. Returned so the caller can say it rather than assume it. */
export interface SandboxStopOutcome {
  /** False when there was no supervisor to stop — an unrouted deployment, or a second stop. */
  hadSupervisor: boolean;
  /** The child's pid, read BEFORE stop() because stop() nulls the transport the getter reads. */
  pid: number | null;
  /** Whether `sup.stop()` settled inside the bound. False means the bound won. */
  stopSettled: boolean;
  /** Whether the host escalated to SIGKILL by pid. Only ever true when the bound won. */
  killedByPid: boolean;
  /**
   * Whether a spawn was in flight and this stop waited for it. See stopPluginSandbox.
   *
   * True is the mid-boot case: a signal arrived while the child was still coming up.
   */
  awaitedPendingSpawn: boolean;
  /** Wall clock at entry and exit, so a caller can assert this finished before anything else did. */
  startedAt: number;
  finishedAt: number;
}

let lastStopOutcome: SandboxStopOutcome | null = null;

/** The last reap this process performed, as a copy. Null until something has been stopped. */
export function lastSandboxStopOutcome(): SandboxStopOutcome | null {
  return lastStopOutcome ? { ...lastStopOutcome } : null;
}

/**
 * Incremented by every `stopPluginSandbox()`, BEFORE it touches anything else.
 *
 * THE SHUTDOWN FENCE. A restart is not instantaneous: `ensureSupervisor`'s crashed branch and
 * `refreshSandboxGrants` both await a spawn, and a shutdown landing during that await would null the
 * module handle while a brand new child was still coming up — a live process nothing points at, i.e.
 * exactly the orphan this stage exists to prevent. Every path that can produce a live child captures
 * this counter before its await and checks it after; a change means "a stop happened underneath me",
 * and the child that just came up is reaped instead of handed out.
 *
 * A COUNTER RATHER THAN A STICKY FLAG for the IN-FLIGHT case: a sticky flag would have to be
 * cleared by something, and whatever cleared it would be a way to defeat the fence.
 *
 * BUT THE COUNTER ALONE IS NOT ENOUGH, AND BELIEVING IT WAS COST A LEAK — see `sandboxShutdown`
 * below. It fences a spawn that is ALREADY IN FLIGHT when the stop lands, because such a spawn
 * captured the pre-stop value. It cannot fence a caller that reaches `ensureSupervisor` AFTER the
 * reap has finished, because that caller reads the post-stop value and compares it against itself.
 */
let stopEpoch = 0;

/**
 * A SHUTDOWN IS TERMINAL FOR THIS PROCESS. Once the sandbox has been stopped, it stays stopped.
 *
 * THE LEAK THIS CLOSES, REPRODUCED. `stopPluginSandbox()` reaped pid A and logged "Plugin sandbox
 * stopped"; a `manager.activate()` that had been queued behind the lifecycle claim then entered
 * `ensureSupervisor`, captured the ALREADY-INCREMENTED epoch, spawned pid B, saw its own epoch
 * unchanged, and installed it. Measured afterwards: `sandboxStatus()` = {running:true, pid:B,
 * activePlugins:1}, pid B alive, the activation reporting success to its caller — all after the
 * host had declared the sandbox down. Both §4.4 of the design doc and this file's own comments
 * claimed the epoch fence made that impossible. It did not, and this is what does.
 *
 * NOTHING CLEARS IT, which is the property that makes it a fence rather than a flag. Nothing in
 * this repository stops the sandbox and then legitimately wants it back: `refreshSandboxGrants` and
 * the crashed branch both use `restart()`, and `stopPluginSandbox` is reached only from
 * `stopServer` (both its normal and its failed-boot path) and from a suite's teardown. An
 * activation that arrives after a shutdown is a queued operation racing a dying process, and the
 * right answer for it is a refusal that says so — not a child nobody will ever reap.
 *
 * In the shipped binary the old behaviour was BOUNDED but not harmless: the resurrected child dies
 * with a host that actually calls `process.exit`, so the exposure was the remaining shutdown (HTTP
 * drain up to 5s, AMQP unbounded) during which /health reported `running:true` and a fresh pid. In
 * any in-process embedder or suite that stops the server and keeps running, it was permanent.
 */
let sandboxShutdown = false;

/**
 * Close the pipe, wait briefly, SIGKILL — and never throw.
 *
 * The conditional kill is the part worth reading. `stop()` resolving is not proof the child is gone
 * (see SANDBOX_STOP_TIMEOUT_MS), so the kill is REQUIRED rather than redundant when the bound won.
 * But it is also CONDITIONAL, because signalling a pid whose owner was seen to exit is how a
 * shutdown kills an unrelated process that inherited the number. The bound-won case is the only one
 * where we have not seen the child leave, and therefore the only one where the pid is still ours.
 *
 * NEVER THROWS, because every caller is on a shutdown path. A shutdown that throws part way through
 * leaves the child holding a grant set and a pipe, which is the failure this function exists to
 * prevent — so a rejecting `stop()` is treated as "not observed gone" and escalated, not raised.
 */
async function reapSupervisor(sup: SandboxSupervisor, budgetMs = SANDBOX_STOP_TIMEOUT_MS): Promise<SandboxStopOutcome> {
  const startedAt = Date.now();
  const pid = sup.pid;

  let stopSettled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, budgetMs));
  });
  const stopped = sup
    .stop()
    .then(() => {
      stopSettled = true;
    })
    .catch((error) => {
      // Not settled: we did not observe the child leave, so the escalation below still applies.
      logger.warn('Stopping the plugin sandbox failed; escalating to a signal', {
        pid,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  try {
    await Promise.race([stopped, bound]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }

  let killedByPid = false;
  if (!stopSettled && pid !== null) {
    try {
      process.kill(pid, 'SIGKILL');
      killedByPid = true;
    } catch {
      // ESRCH: it left between the bound firing and the signal. Nothing to do.
    }
  }

  const outcome: SandboxStopOutcome = {
    hadSupervisor: true,
    pid,
    stopSettled,
    killedByPid,
    awaitedPendingSpawn: false,
    startedAt,
    finishedAt: Date.now(),
  };
  logger.info('Plugin sandbox stopped', outcome);
  return outcome;
}

/**
 * A child that came up after a shutdown started must not survive it.
 *
 * Returns true when it reaped one, in which case the caller must NOT hand that supervisor out.
 */
async function reapIfStoppedDuring(sup: SandboxSupervisor, epoch: number, context: string): Promise<boolean> {
  // Both conditions, not one. The epoch catches a stop that landed DURING this spawn; the latch
  // catches a spawn that began after a stop had already finished and therefore compares its own
  // epoch against itself. Belt and braces on purpose: `ensureSupervisor` refuses such a caller up
  // front, and this is the line that reaps the child if one ever gets past it anyway.
  if (stopEpoch === epoch && !sandboxShutdown) {
    return false;
  }
  logger.warn('The plugin sandbox was stopped while a child was starting; reaping the one that came up', {
    context,
    pid: sup.pid,
  });
  await reapSupervisor(sup);
  return true;
}

/**
 * Raised by every path that would otherwise bring a child up after the host has stopped the sandbox.
 *
 * A distinct type rather than a bare Error so a caller — or a suite — can tell "the sandbox is shut
 * down" from "the sandbox failed to start", which are the same sentence from the outside and
 * opposite facts.
 */
export class SandboxShutdownError extends Error {
  readonly code = 'ERR_SANDBOX_SHUT_DOWN';

  constructor(operation: string) {
    super(
      `The plugin sandbox was stopped for this process; ${operation} will not bring it back. ` +
        'A shutdown is terminal: nothing here restarts a sandbox that has been reaped.',
    );
    this.name = 'SandboxShutdownError';
  }
}

/** How long after an exit the child is started again. */
const AUTO_RESTART_DELAY_MS = 1000;
/** Automatic starts per window, failed ones included. After that the child stays down as described below. */
export const AUTO_RESTART_LIMIT = 3;
const AUTO_RESTART_WINDOW_MS = 10 * 60 * 1000;

let autoRestarts: number[] = [];
let autoRestartTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Bring a child back that exited while nobody was waiting for it.
 *
 * NOT AFTER AN EXIT THAT A CALL WAS WAITING ON. That call may be what ended the child, its outcome is
 * unknown, and a sandbox that is back at once invites the caller to send it again. Bounded, so that a
 * plugin that crashes on its own timer cannot keep the host spawning processes. A child that stays
 * down comes back with the next activation of a routed plugin, as it always did.
 */
function onSandboxExit({ idle }: { idle: boolean }): void {
  if (!idle) {
    logger.warn(
      'The plugin sandbox is not restarted automatically, because a call was in flight or it broke a limit. ' +
        'Deactivate and activate one of its plugins to restart it',
      { plugins: [...routedIds] },
    );
    return;
  }
  scheduleAutoRestart();
}

function scheduleAutoRestart(): void {
  if (sandboxShutdown || autoRestartTimer) {
    return;
  }
  const now = Date.now();
  autoRestarts = autoRestarts.filter((startedAt) => now - startedAt < AUTO_RESTART_WINDOW_MS);
  if (autoRestarts.length >= AUTO_RESTART_LIMIT) {
    logger.error(
      `The plugin sandbox is not restarted again: ${AUTO_RESTART_LIMIT} automatic restarts in ` +
        `${AUTO_RESTART_WINDOW_MS / 60000} minutes. Deactivate and activate one of its plugins to restart it`,
      { plugins: [...routedIds] },
    );
    return;
  }
  autoRestarts.push(now);
  autoRestartTimer = setTimeout(() => {
    autoRestartTimer = null;
    if (sandboxShutdown || routedIds.size === 0 || !supervisor || supervisor.running) {
      return;
    }
    logger.info('Restarting the plugin sandbox, which exited with no call in flight', {
      attempt: autoRestarts.length,
      limit: AUTO_RESTART_LIMIT,
    });
    ensureSupervisor().catch((error: unknown) => {
      logger.error('The plugin sandbox could not be restarted', {
        error: error instanceof Error ? error.message : String(error),
      });
      scheduleAutoRestart();
    });
  }, AUTO_RESTART_DELAY_MS);
  // A host with nothing else to do may exit.
  autoRestartTimer.unref();
}

function cancelAutoRestart(): void {
  if (autoRestartTimer) {
    clearTimeout(autoRestartTimer);
    autoRestartTimer = null;
  }
  autoRestarts = [];
}

async function ensureSupervisor(): Promise<SandboxSupervisor> {
  // THE FIRST LINE, AND ABOVE THE `supervisorStartup` join. A caller that arrives after the reap
  // must not be handed a spawn, must not join one, and must not start one — see `sandboxShutdown`.
  if (sandboxShutdown) {
    throw new SandboxShutdownError('this activation');
  }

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
    const epoch = stopEpoch;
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

    // A shutdown may have landed during the respawn. The restart brought a live child up; if the
    // module handle has since been dropped, nothing points at it and it must not be handed out.
    if (await reapIfStoppedDuring(existing, epoch, 'crashed sandbox restarted on demand')) {
      throw new Error('The plugin sandbox was stopped while a crashed child was being restarted');
    }

    // AFTER the startup claim is cleared, and that ordering is load-bearing rather than tidy.
    // Reconciliation re-activates plugins, which re-enters produce() and therefore this function;
    // with `supervisorStartup` still pointing at the promise we are inside, that re-entry would
    // await its own caller and the host would hang. Cleared first, the re-entry finds a supervisor
    // that is running and returns immediately.
    await runRestartReconciliation(result, 'crashed sandbox restarted on demand', epoch);
    return existing;
  }

  const deps = sharedDeps;
  if (!deps) {
    // Unreachable: produce() is only reached through tierRuntimeFor, which stashes them.
    throw new Error('The shared sandbox tier was asked to produce before its deployment root was known');
  }

  // Before the child exists, and on every path that creates the first one. A restart needs no second
  // call: the guard is for the life of this process.
  guardDebugSignal();

  const epoch = stopEpoch;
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
      onUnexpectedExit: onSandboxExit,
    });
    await created.start();
    // The fence, checked BEFORE the module handle is assigned. A shutdown that ran during the spawn
    // has already cleared `supervisor`; assigning here would resurrect the very thing it reaped.
    if (await reapIfStoppedDuring(created, epoch, 'sandbox spawned during a shutdown')) {
      throw new Error('The plugin sandbox was stopped while its child was starting');
    }
    supervisor = created;
    return created;
  })();

  supervisorStartup = startup;
  try {
    return await startup;
  } catch (error) {
    // Only when no stop has landed since this attempt began. Blanket-nulling would let a failed
    // spawn erase a handle a shutdown had already cleared and a later path had legitimately
    // re-established.
    if (stopEpoch === epoch) {
      supervisor = null;
    }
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
 *
 * The recovery gets its own short time-out: this runs while the server boots, and a child that did not
 * answer the activation will not answer this either.
 */
async function sandboxActivate(
  sup: SandboxSupervisor,
  pluginId: string,
  rootDir: string,
  policy: SandboxCapabilityPolicy,
): Promise<CapturedRegistrations> {
  try {
    return await sup.activate(pluginId, rootDir, policy);
  } catch (error) {
    await sup.deactivate(pluginId, SANDBOX_RECOVERY_TIMEOUT_MS).catch(() => undefined);
    throw error;
  }
}

const sharedSandboxRuntime: TierRuntime = {
  tier: 'shared-sandbox',

  produce: async ({ pluginId, manifest, rootDir, isBuiltin }) => {
    // The child reads the bundle itself out of a directory inside its own grant, so this is the
    // host's only chance to verify it. See verifyPluginBundle for what it does and does not cover.
    verifyPluginBundle(rootDir, manifest, { isBuiltin });
    // The child has no host binding (host-dependencies.ts binds in this process only), so a bundle
    // that declares one would die inside the child on its first require, attributed to nothing.
    assertNoHostDependencies(manifest, 'the shared sandbox child');

    const policy = capabilityPolicyFor(manifest, sharedDeps?.manifestsExcept(manifest.name) ?? []);
    const sup = await ensureSupervisor();
    const captured = await sandboxActivate(sup, pluginId, rootDir, policy);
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

    const epoch = stopEpoch;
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

    // ensureGrantsCurrent falls through to restart(), so this too can be holding a child that came
    // up after a shutdown began.
    if (await reapIfStoppedDuring(sup, epoch, 'grant set refreshed during a shutdown')) {
      return result;
    }

    await runRestartReconciliation(result, 'grant set refreshed', epoch);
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
 * REAP THE CHILD, FIRST AND WITHOUT WAITING ON IT.
 *
 * §4.4. The sandbox goes down BEFORE the host's transports stop accepting work, which is the
 * opposite of the intuitive order and is the whole point: no session may receive a proxied call
 * whose child is already gone. Stopping first gives every in-flight proxied call a DEFINED outcome
 * — ERR_SANDBOX_OUTCOME_UNKNOWN, raised by the supervisor's own `requireClient` — which is strictly
 * better than the other ordering, where a call completes and then finds its own session transport
 * closed underneath the reply.
 *
 * NO DRAIN. §4.4 refuses to wait on a sandboxed plugin, and this refuses with it. A plugin that
 * will not finish is exactly the plugin a shutdown must not be held hostage by, and the containment
 * argument does not survive an exception for well-behaved plugins: close the pipe, wait briefly,
 * SIGKILL.
 *
 * THE ORDER INSIDE THE FUNCTION IS ALSO LOAD-BEARING:
 *
 *   1. `stopEpoch` AND `sandboxShutdown` first, so neither a restart already in flight nor a caller
 *      that has not reached `ensureSupervisor` yet can install a child.
 *   2. the module handle and `routedIds` next, so nothing can lazily re-construct underneath us and
 *      so `sandboxStatus()` immediately stops claiming plugins are being proxied.
 *   3. `sup.pid` BEFORE `stop()`, because `stop()` nulls the transport the pid getter reads through.
 *
 * IT DOES NOT AWAIT `reconcileChain`, deliberately. A reconciliation re-activates plugins over IPC
 * into the very child being reaped, so fencing against one would make the host's shutdown depend on
 * the contained process finishing work — the thing §4.4 refuses. IT IS THE LATCH, NOT THE EPOCH,
 * THAT MAKES THAT SAFE. This comment used to credit the epoch counter, and that was measured false:
 * a reconciliation (or an operator activate) that reached `ensureSupervisor` after the reap had
 * finished read the already-incremented epoch, compared it against itself, and spawned a child the
 * host would never reap. `sandboxShutdown` refuses such a caller outright; its host-side half then
 * degrades to the sweep it already performs when a re-activation fails.
 *
 * IDEMPOTENT AND TOTAL. Calling it twice is a no-op with `hadSupervisor: false`; calling it with
 * routing off never had a supervisor to stop and costs one comparison. It never throws — see
 * reapSupervisor.
 */
export async function stopPluginSandbox(): Promise<SandboxStopOutcome> {
  const startedAt = Date.now();
  const deadline = startedAt + SANDBOX_STOP_TIMEOUT_MS;
  stopEpoch += 1;
  // Latched here, alongside the epoch and before anything else, for the same reason the epoch is:
  // from this instant no path may bring a child up. See `sandboxShutdown`.
  sandboxShutdown = true;
  cancelAutoRestart();

  const sup = supervisor;
  supervisor = null;
  routedIds.clear();

  // A SPAWN IN FLIGHT IS STILL THIS HOST'S CHILD, and this is the mid-boot case made deterministic.
  // `installProcessHandlers` runs before `startServer`, so a SIGTERM can arrive while the child is
  // still coming up — at which point `supervisor` is null and there is, literally, nothing to stop.
  // Measured without this join: the host exited cleanly and the child lived on for another 1261ms,
  // until it finished booting and noticed its own stdin had closed. No permanent orphan, but a
  // window in which a contained process outlives the host that is answerable for it.
  //
  // So join the spawn, bounded. The startup's OWN epoch fence does the reaping — it comes up, sees
  // the epoch has moved, and reaps the child it just brought up — and all this wait does is refuse
  // to return until that has happened. Bounded by the same deadline as everything else here,
  // because a spawn that will not finish is not a reason to hold a shutdown open.
  let awaitedPendingSpawn = false;
  const pendingSpawn = supervisorStartup;
  if (pendingSpawn) {
    awaitedPendingSpawn = true;
    let joinTimer: ReturnType<typeof setTimeout> | undefined;
    const joinBound = new Promise<void>((resolve) => {
      joinTimer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
    });
    try {
      await Promise.race([
        pendingSpawn.then(
          () => undefined,
          () => undefined,
        ),
        joinBound,
      ]);
    } finally {
      if (joinTimer) {
        clearTimeout(joinTimer);
      }
    }
  }

  if (!sup) {
    lastStopOutcome = {
      hadSupervisor: false,
      pid: null,
      stopSettled: true,
      killedByPid: false,
      awaitedPendingSpawn,
      startedAt,
      finishedAt: Date.now(),
    };
    return { ...lastStopOutcome };
  }

  // Whatever is left of the budget. At zero the bound wins immediately and the child is signalled
  // rather than asked, which is the right answer for a shutdown that has already been patient. The
  // deactivation hooks have a limit of their own, and take no time when no plugin has one.
  const budget = deadline - Date.now();
  await sup.runDeactivationHooks();
  const outcome = await reapSupervisor(sup, budget);
  lastStopOutcome = { ...outcome, awaitedPendingSpawn, startedAt };
  return { ...lastStopOutcome };
}
