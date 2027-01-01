import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AsyncLocalStorage } from 'async_hooks';
import crypto from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';

import type {
  MarketplacePlugin,
  PluginActivateOptions,
  PluginActivateResult,
  PluginCapabilityGateFailure,
  PluginCapabilityGateResult,
  PluginCapabilityKind,
  PluginDeactivateResult,
  PluginHotSwapResult,
  PluginInstallOptions,
  PluginInstallResult,
  PluginManifestV2,
  PluginRecord,
  PluginRegistrationRemovalFailure,
  PluginSummary,
  PluginUninstallResult,
} from '../types';
import {
  auditLog,
  auditRefusedCall,
  auditRefusedInstall,
  deleteExtractionRecords,
  copyDisabledCapabilities,
  deletePlugin,
  getAllExtractionPaths,
  getAllPlugins,
  getCurrentExtraction,
  getCapabilityStates,
  getDb,
  getDisabledCapabilities,
  getLastServedPlugin,
  getPlugin,
  insertPlugin,
  reconcilePluginCapabilities,
  saveExtractionRecord,
  setCapabilityRowEnabled,
  setPluginCapabilityActiveState,
  setPluginLifecycleState,
  UNRECORDED_LAST_ERROR,
} from './db/plugin-db';
import {
  applyCapturedRegistrations,
  createAppliedRegistrations,
  createCaptureProxy,
  type AppliedRegistrations,
  type CapturedRegistrations,
  type ToolCallGuard,
  type TrackedRegistration,
} from './plugin-loader';
import { singleLine } from './manifest-validation';
import { describeActivationFailure } from './activation-failure';
import { booleanEnv } from '../runtime/boolean-env';
import { BUILTIN_SOURCE_ROOT, APP_ROOT, resolvePluginsRoot } from '../runtime/app-root';
import { createLogger } from '../utils';
import {
  acquireDirectoryClaim,
  pruneOrphanedClaims,
  releaseDirectoryClaim,
  withDirectoryClaim,
} from './directory-claims';
import { getDiscoveryClaimSink, registerDiscoveryClaimToolsOn } from '../discovery-claims/runtime';
import type { CallerLevelSource } from '../tool-levels/caller';
import { createToolCallGuard, type RefusedCall } from '../tool-levels/guard';
import { LEVEL_SCOPES } from '../tool-levels/levels';
import { requiredLevelOfHostTool, requiredLevelsOf, type RequiredLevel } from '../tool-levels/table';
import { primeCapabilityHandlers } from './capability-priming';
import { assertContainedIn, pluginId, PLUGIN_ID_MAX_LENGTH } from './manifest-identity';
import type { SandboxRestartResult } from '../sandbox/supervisor';
import { resolvePluginTier } from './plugin-tier';
import { setSandboxRestartReconciler, tierRuntimeFor, tierRuntimeForActive } from './plugin-tier-runtime';
import { verifySignatures } from './integrity/signature-verifier';
import { MarketplaceClient } from './marketplace/marketplace-client';
import { assertPluginRootLayout } from './integrity/hash-utils';
import { assertExtractableEntryCount, createArchiveBudget, type ArchiveBudget } from './integrity/archive-limits';
import { downloadPluginArchive } from './marketplace/archive-download';
import { openLocalInstallSource, readExactly } from './marketplace/install-source';
import { importPluginFromBuffer, importPluginFromDirectory } from './marketplace/local-import';
import { createStagingDir, realpathNearestExisting, removeStagingDir } from './marketplace/staging';
import {
  publishPromptsListChanged,
  publishResourcesListChanged,
  publishToolsListChanged,
} from '../runtime/notifications';

const logger = createLogger('PLUGIN_MANAGER');

// The template server holds the canonical registration state. It is never bound
// to a transport: the MCP SDK refuses to connect one server to two transports,
// which is the shared-instance reuse its advisories describe.
let mcpServerRef: McpServer | null = null;

// One server per live connection. Registrations are replayed onto each on
// attach, and activate/deactivate fan out to all of them so a plugin toggled at
// runtime reaches sessions that are already connected.
const sessionServers = new Set<McpServer>();

const activeRegistrations = new Map<string, CapturedRegistrations>();

// The level each active plugin's tools need, and where each session server gets its callers' levels.
// A server with no entry is one nothing checks: the template, or a session attached with null.
const requiredLevels = new Map<string, RequiredLevel>();
const callerLevels = new WeakMap<McpServer, CallerLevelSource>();

// The reverse of activeRegistrations: what each server would have to be told to
// forget. Keyed by server first because a handle only removes a capability from
// the server that issued it — the same plugin applied to three servers yields
// three independent sets. A WeakMap so a session that goes away takes its
// handles with it and cannot be resurrected by a later lookup.
const appliedRegistrations = new WeakMap<McpServer, Map<string, AppliedRegistrations>>();

// Both from ../runtime/app-root, which derives them from the install rather than the working
// directory. PLUGINS_ROOT stays operator-overridable; the builtin tree does not, because it is part
// of the install and not a place anything is written.
const PLUGINS_ROOT = resolvePluginsRoot();
const EXTRACT_ROOT = path.join(PLUGINS_ROOT, '.installed');

/**
 * The deployment root: the app root, from the same module that derives the builtin tree.
 *
 * The sandbox's grant set and the child's entry point both resolve against this, and the whole
 * point of `ComputeGrantsOptions.repoRoot` being required rather than defaulted is that two
 * independent derivations agree only by coincidence: the day they disagreed the child would be
 * granted one tree and sent a path in another, surfacing as a permission refusal that reads like a
 * sandbox bug. BUILTIN_SOURCE_ROOT is `<APP_ROOT>/plugins/src` in ../runtime/app-root, so the
 * grant root and the builtin root are the same tree BY CONSTRUCTION.
 */
export function getDeploymentRoot(): string {
  return APP_ROOT;
}

interface InstalledArtifact {
  manifest: PluginManifestV2;
  bundle: Buffer;
  extractedPath: string;
  payloadChecksumVerified: boolean;
  payloadSignatureVerified: boolean;
  sourceUrl: string | null;
  sourceType: 'marketplace' | 'local';
  /**
   * Release the disk this artifact allocated. Carried FROM the importer, never reconstructed here.
   *
   * `extractedPath` is borrowed for a built-in: it is in-repo source, and install() records it as the
   * extraction root. Keying cleanup off the path would rm -rf it. The importer returns a no-op in
   * that case; this field just carries it.
   */
  cleanup(): Promise<void>;
}

interface RegistrationRemovalOutcome {
  removed: number;
  failures: PluginRegistrationRemovalFailure[];
}

/**
 * What `unregisterCaptured` took away, plus WHAT it took away.
 *
 * The captured set is carried out rather than looked up again because by the time the caller wants
 * it — to decide which capability lists actually moved — it has already been deleted from
 * `activeRegistrations`. Undefined when the plugin held no registrations at all, which is exactly
 * the case where no list moved.
 */
interface CapturedRemovalOutcome extends RegistrationRemovalOutcome {
  captured: CapturedRegistrations | undefined;
}

// A fresh object each time: the failures array is handed straight to the caller
// and out through the tool result, so it must never be a shared constant.
function noRemovals(): RegistrationRemovalOutcome {
  return { removed: 0, failures: [] };
}

// Sessions have no name of their own; the ordinal is positional within one call
// and exists so a partial-failure report can point at a specific connection
// rather than saying "some session".
function describeTarget(server: McpServer): string {
  if (server === mcpServerRef) {
    return 'template';
  }
  let index = 0;
  for (const candidate of sessionServers) {
    if (candidate === mcpServerRef) {
      continue;
    }
    index += 1;
    if (candidate === server) {
      return `session-${index}`;
    }
  }
  return 'session-detached';
}

// Claim the handle table for (server, plugin) BEFORE a single registration is
// made, then let applyCapturedRegistrations fill it in place. Claiming first is
// what makes a partial application reversible: if the apply throws half way
// through, the handles that did land are already reachable from here.
//
// The claim is EXCLUSIVE, and returns null when the pair is already claimed. A
// plugin is applied to a server at most once — the table is the single record of
// that application, and it is what deactivate sweeps. Replacing an existing
// table meant discarding the live handles it held: attachSessionServer adds to
// sessionServers, and a Set visits elements appended while it is being iterated,
// so a session attaching DURING activate()'s fan-out was applied twice. The
// second claim threw the first application's handles away, the duplicate
// registerTool then threw 'already registered', and the empty table left behind
// made deactivate report complete success while that client kept the tool. The
// claim is made synchronously, before any await, so the two racers cannot both
// win it.
function beginTracking(server: McpServer, pluginIdValue: string): AppliedRegistrations | null {
  let byPlugin = appliedRegistrations.get(server);
  if (!byPlugin) {
    byPlugin = new Map();
    appliedRegistrations.set(server, byPlugin);
  }
  if (byPlugin.has(pluginIdValue)) {
    return null;
  }
  const applied = createAppliedRegistrations();
  byPlugin.set(pluginIdValue, applied);
  return applied;
}

// Hand every registration in `applied` back to the server that issued it.
// One handle refusing must not strand the rest, so every remove() is attempted
// and the failures are returned rather than thrown — the caller reports them.
// The lists are emptied as we go, so a second sweep of the same table is a no-op.
function removeApplied(
  applied: AppliedRegistrations,
  pluginIdValue: string,
  target: string,
): RegistrationRemovalOutcome {
  const groups: Array<[PluginRegistrationRemovalFailure['kind'], TrackedRegistration[]]> = [
    ['tool', applied.tools],
    ['resource', applied.resources],
    ['prompt', applied.prompts],
  ];

  const failures: PluginRegistrationRemovalFailure[] = [];
  let removed = 0;

  const reportFailure = (kind: PluginRegistrationRemovalFailure['kind'], name: string, message: string): void => {
    failures.push({ target, kind, name, error: message });
    // Same precedent as the fan-out: this server is now out of step with its
    // peers — it is still serving a capability the others have dropped — and
    // only this log and the returned failure record say so.
    logger.warn('Failed to remove a plugin registration from a live server', {
      pluginId: pluginIdValue,
      target,
      kind,
      name,
      error: message,
    });
  };

  for (const [kind, tracked] of groups) {
    for (const { name, handle } of tracked) {
      // No handle means the registration is live and there is nothing to call to
      // take it back off. That is a removal FAILURE, not a non-event: reporting
      // it through removalFailures is the only way a caller learns the
      // capability is still being served. Left silent, it showed up solely as an
      // undercount in registrationsRemoved — the same silence that hid a whole
      // discarded handle table.
      if (!handle) {
        reportFailure(
          kind,
          name,
          'Registration returned no removal handle; the capability is still served by this target',
        );
        continue;
      }
      try {
        handle.remove();
        removed += 1;
      } catch (error) {
        reportFailure(kind, name, error instanceof Error ? error.message : String(error));
      }
    }
    tracked.length = 0;
  }

  return { removed, failures };
}

// Remove one plugin from ONE server. Deletes the table before touching a handle
// so a concurrent sweep cannot remove the same registration twice.
function removeTracked(server: McpServer, pluginIdValue: string): RegistrationRemovalOutcome {
  const byPlugin = appliedRegistrations.get(server);
  const applied = byPlugin?.get(pluginIdValue);
  if (!byPlugin || !applied) {
    return noRemovals();
  }
  byPlugin.delete(pluginIdValue);
  return removeApplied(applied, pluginIdValue, describeTarget(server));
}

// Which tracked list holds a given kind, so the gate code can walk one kind at a time without
// three near-identical branches.
function trackedListFor(applied: AppliedRegistrations, kind: PluginCapabilityKind): TrackedRegistration[] {
  if (kind === 'tool') return applied.tools;
  if (kind === 'resource') return applied.resources;
  return applied.prompts;
}

/**
 * Switch one kind's matching registrations on or off on ONE server.
 *
 * Every match is toggled, not the first: a name is not a unique key (see AppliedRegistrations —
 * the SDK keys static resources by URI, so one plugin may legally register 'report' twice and
 * again as a template). Disabling only the first would leave the others live under a name the
 * operator believes is off.
 *
 * A handle with no disable() is a FAILURE, not a non-event, for exactly the reason a handle with
 * no remove() is: the capability is still being served and nothing else would say so.
 */
function gateOnServer(
  server: McpServer,
  pluginIdValue: string,
  kind: PluginCapabilityKind,
  names: Iterable<string>,
  isEnabled: boolean,
): { gated: number; failures: PluginCapabilityGateFailure[] } {
  const applied = appliedRegistrations.get(server)?.get(pluginIdValue);
  const failures: PluginCapabilityGateFailure[] = [];
  let gated = 0;
  if (!applied) {
    return { gated, failures };
  }

  const target = describeTarget(server);
  const wanted = new Set(names);

  for (const { name, handle } of trackedListFor(applied, kind)) {
    if (!wanted.has(name)) {
      continue;
    }
    const toggle = isEnabled ? handle?.enable : handle?.disable;
    if (!handle || typeof toggle !== 'function') {
      failures.push({
        target,
        kind,
        name,
        error: isEnabled
          ? 'Registration exposes no enable(); this target is still withholding the capability'
          : 'Registration exposes no disable(); this target is still serving the capability',
      });
      logger.warn('A live server cannot honour a capability gate change', {
        pluginId: pluginIdValue,
        target,
        kind,
        name,
      });
      continue;
    }
    try {
      toggle.call(handle);
      gated += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push({ target, kind, name, error: message });
      logger.warn('Failed to change a capability gate on a live server', {
        pluginId: pluginIdValue,
        target,
        kind,
        name,
        error: message,
      });
    }
  }

  return { gated, failures };
}

/**
 * Re-apply the operator's gates to a server that has just received a plugin.
 *
 * THE REPLAY PROBLEM, and the whole reason this exists. A registration handle belongs to the
 * server that issued it, and every fresh application — the fan-out to a live session, the replay
 * onto a session that connects later, a re-activation — creates brand-new handles that default to
 * ENABLED. Disabling only the servers that happened to be connected when the operator acted means
 * the tool silently comes back for the next client, which is indistinguishable from the gate never
 * having worked.
 *
 * So the database is the authority and this is consulted at every apply, not only when someone
 * flips a switch.
 */
function applyCapabilityGates(server: McpServer, pluginIdValue: string): void {
  const disabled = getDisabledCapabilities(pluginIdValue);
  if (!disabled.tools.length && !disabled.resources.length && !disabled.prompts.length) {
    return;
  }

  for (const [kind, names] of [
    ['tool', disabled.tools],
    ['resource', disabled.resources],
    ['prompt', disabled.prompts],
  ] as Array<[PluginCapabilityKind, string[]]>) {
    if (names.length > 0) {
      gateOnServer(server, pluginIdValue, kind, names, false);
    }
  }
}

/**
 * The check for one plugin's tools on one session server, or undefined where nothing is checked. A
 * plugin whose levels are not known needs the highest.
 */
function toolCallGuardFor(server: McpServer, pluginIdValue: string): ToolCallGuard | undefined {
  const callerLevel = callerLevels.get(server);
  return (
    callerLevel &&
    createToolCallGuard(callerLevel, requiredLevels.get(pluginIdValue) ?? (() => 'manage'), (call) =>
      recordRefusedCall(call, pluginIdValue),
    )
  );
}

/** Log and audit a refused call. It stays refused when the audit cannot be written. */
function recordRefusedCall({ toolName, actor, needed, caller }: RefusedCall, pluginIdValue: string | null): void {
  const detail = {
    tool: toolName,
    needed: LEVEL_SCOPES[needed],
    held: caller.level ? LEVEL_SCOPES[caller.level] : 'none',
    decidedBy: caller.decidedBy,
  };
  logger.warn('Refused a tool call: the caller lacks the permission level', { ...detail, actor });
  try {
    auditRefusedCall(pluginIdValue === null ? undefined : getPlugin(pluginIdValue), actor, detail);
  } catch (error) {
    logger.error('Could not record a refused tool call in the audit log', {
      tool: toolName,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// Apply a captured set to one server and keep the handles that reverse it.
async function applyTracked(server: McpServer, pluginIdValue: string, captured: CapturedRegistrations): Promise<void> {
  const applied = beginTracking(server, pluginIdValue);
  if (!applied) {
    // Someone else already applied this plugin to this server — the fan-out and
    // a concurrent attach both reach a session that joined mid-activation, and
    // activeRegistrations is likewise a Map the attach may still be iterating
    // when a new plugin lands in it. Applying again would throw 'already
    // registered' at best; the real damage is that it would leave the losing
    // table installed while the winning one's handles go unreferenced. Whoever
    // claimed the table owns the registrations and will be the one to reverse
    // them, so there is nothing left to do here.
    logger.debug('Skipping a plugin application to a server that already has one', {
      pluginId: pluginIdValue,
      target: describeTarget(server),
    });
    return;
  }
  try {
    // THE ONE SITE THAT WIRES THE CLAIMS SINK. applyTracked is reached by both routes to a
    // client-serving server — the activation fan-out and a session attaching later — while the
    // other two callers of applyCapturedRegistrations register onto the TEMPLATE server, which is
    // never connected to a transport and therefore could never emit anything. The sandbox child
    // calls that function with three arguments and so is handed no sink at all, which is what
    // makes observing a routed tool call happen exactly once, in this process.
    await applyCapturedRegistrations(
      server,
      captured,
      applied,
      getDiscoveryClaimSink(pluginIdValue),
      toolCallGuardFor(server, pluginIdValue),
    );
    // Before this server can serve anyone: these registrations are brand new and default to
    // enabled, so a capability the operator gated off would otherwise be live here.
    applyCapabilityGates(server, pluginIdValue);
  } finally {
    // A deactivation that ran while this apply was in flight swept a table that
    // was still being filled, so it only saw part of the set. It also detached
    // the table, which is how we detect that here: anything registered after the
    // sweep is live, untracked, and ours to take back off.
    if (appliedRegistrations.get(server)?.get(pluginIdValue) !== applied) {
      removeApplied(applied, pluginIdValue, describeTarget(server));
    }
  }
}

// Replay a captured registration set onto every live session. The template has
// already received it by the tier runtime, on both paths — the host tier registers
// as it captures, and the sandbox tier's set is applied to the template explicitly
// — so it is skipped here to avoid registering the same tool twice on one server.
async function fanOutCaptured(pluginIdValue: string, captured: CapturedRegistrations): Promise<void> {
  for (const server of sessionServers) {
    if (server === mcpServerRef) {
      continue;
    }
    try {
      await applyTracked(server, pluginIdValue, captured);
    } catch (error) {
      // One session failing must not abort the others or the activation itself,
      // but it must not be invisible either: this session's tool list now
      // differs from its peers', and only this log records it.
      logger.warn('Failed to apply plugin registrations to a live session', {
        pluginId: pluginIdValue,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

// Template first so its state stays authoritative for later attaches.
function registrationTargets(): McpServer[] {
  const targets: McpServer[] = [];
  if (mcpServerRef) {
    targets.push(mcpServerRef);
  }
  for (const server of sessionServers) {
    if (server !== mcpServerRef) {
      targets.push(server);
    }
  }
  return targets;
}

/**
 * Tell every connected client which of its capability lists just moved (§3.6).
 *
 * FROM WHAT RECONCILED, NOT FROM WHAT WAS DECLARED. `captured` is the set that actually registered
 * — in this process on the host path, and over the pipe on the sandbox path — and it is the only
 * honest answer to "did the tool list change?". The manifest is the fallback for the one case where
 * there is no captured set to speak of: activation with no template server, where nothing
 * registered anywhere and the declaration is all there is.
 *
 * NAMED BEHAVIOUR DELTA, ON BOTH PATHS. A manifest that declares a prompt the plugin never
 * registers used to provoke a `prompts/list_changed` that no client could act on; now it does not.
 * That is a correction on the host path as much as the sandbox one, and it is deliberate rather
 * than incidental — see the two lists diverging for real on the sandbox path, where
 * `SandboxSupervisor.sandboxCaptured` skips a resource advertising neither `uri` nor `uriTemplate`.
 *
 * WHAT IS PUBLISHED IS ALWAYS THE HOST'S OWN NOTIFICATION. Nothing here relays anything a child
 * sent; the child's own announcements are counted and dropped in `installChildNotificationSinks`.
 */
async function publishCapabilityListChanged(
  manifest: PluginManifestV2,
  captured?: CapturedRegistrations | undefined,
): Promise<void> {
  const tasks: Array<Promise<boolean>> = [];

  if ((captured ? captured.tools.length : (manifest.capabilities?.tools?.length ?? 0)) > 0) {
    tasks.push(publishToolsListChanged());
  }
  if ((captured ? captured.resources.length : (manifest.capabilities?.resources?.length ?? 0)) > 0) {
    tasks.push(publishResourcesListChanged());
  }
  if ((captured ? captured.prompts.length : (manifest.capabilities?.prompts?.length ?? 0)) > 0) {
    tasks.push(publishPromptsListChanged());
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}

async function ensureDirectory(directoryPath: string): Promise<void> {
  await fs.mkdir(directoryPath, { recursive: true });
}

/**
 * The refusal a symlink in a staged bundle gets. Greppable, and named in the suite that pins it.
 */
const SYMLINK_IN_BUNDLE = 'Refusing to install plugin bundle: symbolic link';

/**
 * Materialise a staged bundle into the install root — and REFUSE, loudly, to materialise a
 * symbolic link.
 *
 * WHY THE SYMLINK BRANCH IS HERE AT ALL, since it is the one thing in this function that is not
 * about copying. `--allow-fs-read` matches the REQUESTED path lexically: Node resolves neither the
 * pattern nor the path, so a symlink INSIDE a granted subtree is a read grant on its target. That
 * is measured, not inferred — testing/test_sandbox_grant_reachability.js reads a file through a
 * link out of a granted directory that is refused at its real path. No grant computation can
 * prevent it; the permission model never sees the link. So any directory granted to a sandbox
 * tenant may not contain a link, and the only way to hold that for a tree assembled from somebody
 * else's bytes is to refuse the link where the tree is written. This loop is that place.
 *
 * AT WHAT ALTITUDE, stated exactly, because the tree this writes is NOT granted to anything today
 * and a comment claiming otherwise would be the overstatement this project treats as a defect. The
 * output here is `plugins/.installed/<id>`. resolvePluginTier (plugin-tier.ts) refuses to route a
 * non-builtin at all — "installed bundles resolve outside the shared tier grant" — and every tree
 * the shared tier's computed grant set names is either first-party or a package manager's own
 * output: dist-ts/src and plugins/src/<name> on one side, whatever it grants under node_modules on
 * the other. It never names .installed. So this refusal is doing two real jobs and not a third:
 *   - it is the precondition src/plugins/manifest-identity.ts states out loud, TODAY: that guard
 *     resolves lexically and a pre-existing link at its target still redirects a write, and its
 *     stated reason for not caring is that a bundle cannot deliver one;
 *   - it is what makes "grant an installed tree as a subtree" a change somebody CAN make later.
 *     docs/adr/ADR-installed-plugin-containment.md (option C) rejects exactly that alternative on
 *     exactly this ground, and per-file grants are chosen instead precisely because a subtree
 *     grant inherits it.
 * It is NOT the filesystem boundary of a tier that has no tenant in this tree. Do not promote it
 * to one in a comment before some code promotes it in fact.
 *
 * IT USED TO BE DECIDED BY ACCIDENT. The loop handled isDirectory() and isFile() and nothing else,
 * and a symlink is neither — so it was silently skipped, and the security property fell out of a
 * type filter that was written to copy files. src/plugins/manifest-identity.ts already cites that
 * accident as a stated precondition of its containment guard. An invariant an unrelated guard
 * depends on must be one this function knows it provides, or the next person to "improve" the copy
 * by preserving links removes it without ever seeing what it was holding up. Note how quiet that
 * removal would be: fs.copyFile FOLLOWS a symlink, so a bare `else await fs.copyFile(...)` here
 * does not merely preserve the link — it materialises the TARGET'S BYTES inside the installed tree,
 * under an innocuous name, with nothing left on disk that looks like a link at all.
 *
 * WHY THIS STATS THE PATH INSTEAD OF ASKING THE DIRENT, which is not a style choice. A Dirent's
 * type comes from the directory entry (`d_type`); Node only falls back to lstat when the filesystem
 * answers DT_UNKNOWN. Filesystems that emulate symlinks in a regular file — CIFS/SMB with
 * `mfsymlinks`, which is what this project is developed on — answer DT_REG instead, so
 * `entry.isSymbolicLink()` is FALSE for a real link and `entry.isFile()` is TRUE. A refusal decided
 * from the dirent therefore fails OPEN on exactly such a mount, straight into the copyFile branch
 * above: measured, with nothing mutated, by running testing/test_plugin_install_symlink_refusal.js
 * with TMPDIR on that mount. Both roots involved are operator-pointed ($DATA_DIR/plugin-staging via
 * marketplace/staging.ts, $PLUGINS_ROOT/.installed here), so neither is guaranteed to be a mount
 * that reports the type. lstat is authoritative on every filesystem, and it is what all three
 * branches below read — one syscall per entry, on an install, to buy a decision that does not
 * depend on the filesystem. fs.copyFile has no O_NOFOLLOW, so the file is opened with O_NOFOLLOW
 * instead, and a link created in the window BETWEEN that lstat and the read is refused at the open
 * (see the last paragraph of this header).
 *
 * REFUSE RATHER THAN SKIP-AND-LOG, which is the choice this branch makes and the one worth
 * justifying:
 *   - It matches the precedent set for the routed tier, where credentials and proxmox are refused
 *     by code rather than defaulted off. Silently demoting containment is the worst failure
 *     available; a refusal is the second worst and is visible.
 *   - A bundle carrying a symlink is ALREADY broken today — the entry vanished and the plugin
 *     loaded without it, failing at the first tool call that needed it. Surfacing that at install
 *     is strictly better than at first use.
 *   - It breaks nothing that installs today, and that was measured before it was written: none of
 *     the eleven committed builtin archives declares a symlink entry (0 of 7,092 entries), and an
 *     archive cannot deliver one anyway — an entry whose external attributes say S_IFLNK is
 *     extracted as a REGULAR FILE holding the target text (pinned by
 *     testSymlinkEntryIsNotMaterialised in testing/test_plugin_security.js). A DIRECTORY install
 *     comes through here twice, once from the operator's directory into staging and once from there
 *     into the install root. The importer's walk has already refused a link in it by then.
 *
 * WHAT IS READ IS BOUNDED, because the first copy of a directory install reads a tree another process
 * can still be writing to: every entry counts towards the archive entry limit, every file is charged
 * to one budget before it is read, and exactly its size is read (readExactly).
 *
 * SO WHAT IS ACTUALLY LEFT TO REFUSE? A link planted into the staging tree between extraction and
 * this copy — the same cross-process window directory-claims.ts documents, in which install() has
 * no concurrency control of any kind and other processes write into these roots — and any future
 * change to the extractor that starts honouring an archive's symlink attributes. Both are caught
 * here, at the sink, which is why the refusal is NOT hoisted to a pre-scan before insertPlugin: a
 * scan that ran earlier would not close the only window that is actually reachable, and would cost
 * a second walk of every staged bundle to close none.
 *
 * WHAT THE REFUSAL COSTS, stated rather than hidden: it throws AFTER insertPlugin has written the
 * plugins row, so a refused install leaves that row and a partial directory behind, exactly as
 * every other mid-copy failure does today (see the ENOENT race in testing/test_install_root_sweep.js).
 * The operator uninstalls it. Nothing here changes that shape, and nothing here should be read as
 * claiming a refused install is transactional.
 *
 * Entries that are neither file, directory nor symlink — sockets, FIFOs, devices — are still
 * skipped in silence here. None of them widens a grant and none can occur in a tree this process
 * extracted; the activation walk (hash-utils.ts) refuses one as NOT_REGULAR_FILE wherever it is.
 *
 * THE ROOT INVARIANT, asserted before anything is copied: the staged root holds exactly
 * mcp-plugin.json and dist/ (assertPluginRootLayout). The archive classifier already refuses every
 * other entry, so this is the sink re-checking what it is about to make permanent; activation
 * checks the same invariant on the installed copy every time it loads it.
 *
 * MODES: AT MOST 0644 AND 0755, NARROWED BY THE UMASK, NEVER WIDENED. fs.copyFile keeps the source's
 * mode, so it is not used: installed plugin code must not be writable by another local user between
 * activation re-hashes. Each file is read through an O_NOFOLLOW descriptor (which also closes the lstat-to-read window named earlier in
 * this header: a link swapped in after the lstat is refused, not followed) and created 0644, and
 * each directory is created 0755. ONE RULE FOR BOTH, the same one staging extraction follows
 * (archive-limits.ts writeExtractedEntry): the mode is requested at creation, so the process umask
 * narrows files and directories alike, and nothing is ever chmodded wider. A file or directory that
 * already exists at the destination keeps only the bits it has within that ceiling (narrowMode), so
 * a wider mode left there by something else is narrowed rather than inherited. An existing file is
 * narrowed before its new content is written, so no open made after that point gets a write the
 * ceiling does not allow. What narrowing cannot do is revoke a descriptor opened before it: a
 * process that already held the old, wider file open for writing can still write to it. So a
 * narrowed destination is not proof that nobody else can write it. The activation re-hash of the
 * installed tree is what checks its bytes. The one bit kept
 * beyond the ceiling is a directory's set-group-ID, inherited from a set-group-ID parent: it decides
 * group inheritance, not access. A destination directory that is a symlink is refused rather than
 * followed.
 */
async function copyDirectory(sourceDir: string, destinationDir: string): Promise<void> {
  assertPluginRootLayout(sourceDir);
  await copyTree(sourceDir, destinationDir, { budget: createArchiveBudget(COPIED_TREE), entries: 0 });
}

const COPIED_TREE = 'Plugin directory';

/** What one copy has read so far, shared by the whole tree. */
interface CopyAllowance {
  budget: ArchiveBudget;
  entries: number;
}

const OPEN_SOURCE_NOFOLLOW =
  fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0) | (fsSync.constants.O_NONBLOCK ?? 0);
const OPEN_DESTINATION_NOFOLLOW =
  fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT | fsSync.constants.O_TRUNC | (fsSync.constants.O_NOFOLLOW ?? 0);
const OPEN_DIRECTORY_NOFOLLOW =
  fsSync.constants.O_RDONLY | (fsSync.constants.O_DIRECTORY ?? 0) | (fsSync.constants.O_NOFOLLOW ?? 0);

/** The widest mode an installed file or directory may have. The umask can only narrow it. */
const INSTALLED_FILE_MODE = 0o644;
const INSTALLED_DIRECTORY_MODE = 0o755;
/**
 * Set-group-ID on a directory, which a new directory inherits from a set-group-ID parent. It
 * decides which group new entries get, not who may read or write them, so it is kept rather than
 * cleared: clearing it would change the group of everything copied beneath it.
 */
const DIRECTORY_SETGID = 0o2000;

/**
 * Clear every permission bit of an open file or directory that lies outside `ceiling` (and
 * `keep`), and add none. An entry this copy created was requested at `ceiling`, so the umask has
 * already narrowed it and it is left exactly as created; one that already existed keeps only the
 * bits it had within the ceiling. Through the descriptor (fchmod), so the entry checked is the
 * entry changed.
 */
async function narrowMode(handle: fs.FileHandle, ceiling: number, keep = 0): Promise<void> {
  const current = (await handle.stat()).mode & 0o7777;
  const narrowed = current & (ceiling | keep);
  if (narrowed !== current) {
    await handle.chmod(narrowed);
  }
}

/** narrowMode for a destination directory, opened without following a symlink. */
async function narrowDirectoryMode(directoryPath: string): Promise<void> {
  let directory: fs.FileHandle;
  try {
    directory = await fs.open(directoryPath, OPEN_DIRECTORY_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ELOOP' || code === 'ENOTDIR') {
      throw new Error(
        `Refusing to install plugin bundle: ${directoryPath} already exists in the install root and is not a ` +
          'directory (a symlinked directory is refused, not followed). Uninstall the plugin and install it again.',
        { cause: error },
      );
    }
    throw error;
  }
  try {
    await narrowMode(directory, INSTALLED_DIRECTORY_MODE, DIRECTORY_SETGID);
  } finally {
    await directory.close();
  }
}

function symlinkRefusal(sourcePath: string): Error {
  return new Error(
    `${SYMLINK_IN_BUNDLE} at ${sourcePath}. Repackage the bundle without it: an installed tree ` +
      'is copied rather than followed, and a link inside a directory handed to a sandbox tier ' +
      'as a subtree is a read grant on whatever it points at.',
  );
}

async function copyTree(sourceDir: string, destinationDir: string, allowance: CopyAllowance): Promise<void> {
  await fs.mkdir(destinationDir, { recursive: true, mode: INSTALLED_DIRECTORY_MODE });
  await narrowDirectoryMode(destinationDir);
  for (const entry of await fs.readdir(sourceDir, { withFileTypes: true })) {
    allowance.entries += 1;
    assertExtractableEntryCount(allowance.entries, COPIED_TREE);
    const sourcePath = path.join(sourceDir, entry.name);
    const destinationPath = path.join(destinationDir, entry.name);
    // The dirent names the entry; lstat says what it IS. See the header: the dirent lies about a
    // symlink on any filesystem that emulates one in a regular file, and this decision may not
    // depend on which filesystem the operator pointed the staging root at.
    const kind = await fs.lstat(sourcePath);
    if (kind.isSymbolicLink()) {
      throw symlinkRefusal(sourcePath);
    }
    if (kind.isDirectory()) {
      await copyTree(sourcePath, destinationPath, allowance);
      continue;
    }
    if (kind.isFile()) {
      await copyRegularFile(sourcePath, destinationPath, allowance.budget);
    }
  }
}

async function copyRegularFile(sourcePath: string, destinationPath: string, budget: ArchiveBudget): Promise<void> {
  let source: fs.FileHandle;
  try {
    source = await fs.open(sourcePath, OPEN_SOURCE_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ELOOP') {
      throw symlinkRefusal(sourcePath);
    }
    throw error;
  }
  try {
    const stats = await source.stat();
    if (!stats.isFile()) {
      throw new Error(`Refusing to install plugin bundle: ${sourcePath} is no longer a regular file`);
    }
    budget.charge(stats.size, path.basename(sourcePath));
    const content = await readExactly(source, stats.size);
    const destination = await fs.open(destinationPath, OPEN_DESTINATION_NOFOLLOW, INSTALLED_FILE_MODE);
    try {
      // A file that already existed keeps its old mode through O_CREAT, so narrow it BEFORE the new
      // content is written, never after. A new one was created 0644 under the umask and is left as
      // the umask made it, like its directory.
      await narrowMode(destination, INSTALLED_FILE_MODE);
      await destination.writeFile(content);
    } finally {
      await destination.close();
    }
  } finally {
    await source.close();
  }
}

// The READ-side twin of the install-target traversal. This is reached from
// resolvePluginRoot for EVERY plugin (not only builtins) and from loadBuiltinManifest with
// the `name` column read back out of the DB — and whatever it returns becomes the rootDir
// that loadAndRegisterPlugin executes code from. A row written before manifest identity was
// validated still carries an unchecked name, so validation alone does not cover this.
//
// Returns null rather than throwing on a hostile name: "not a builtin" is the truthful
// answer, and it keeps such a pre-existing row resolvable through its extraction record
// (exactly as today) while denying it the escape.
//
// EXPORTED FOR TEST, and that is not a compromise — it is the fix for a test that was lying.
// testFindBuiltinRootIsNotAnEscape printed "ok builtin-root lookup cannot escape plugins/src"
// while never calling this function: it asserted on assertContainedIn directly, so reverting
// THIS body to its unguarded form left every suite green. A guard whose test does not call it is
// not covered, however carefully the primitive underneath is exercised.
export function findBuiltinPluginRoot(pluginName: string): string | null {
  let candidate: string;
  try {
    candidate = assertContainedIn(
      BUILTIN_SOURCE_ROOT,
      path.join(BUILTIN_SOURCE_ROOT, pluginName),
      'Builtin plugin root',
    );
  } catch {
    return null;
  }
  return fsSync.existsSync(candidate) ? candidate : null;
}

function loadBuiltinManifest(pluginName: string): PluginManifestV2 | null {
  const builtinRoot = findBuiltinPluginRoot(pluginName);
  if (!builtinRoot) {
    return null;
  }

  const manifestPath = path.join(builtinRoot, 'mcp-plugin.json');
  if (!fsSync.existsSync(manifestPath)) {
    return null;
  }

  return JSON.parse(fsSync.readFileSync(manifestPath, 'utf8')) as PluginManifestV2;
}

function resolvePluginRoot(pluginIdValue: string, manifest: PluginManifestV2, isBuiltin: boolean): string {
  if (isBuiltin) {
    const builtinRoot = findBuiltinPluginRoot(manifest.name);
    if (builtinRoot) {
      return builtinRoot;
    }
  }

  const extraction = getCurrentExtraction(pluginIdValue);
  if (extraction?.extraction_path && fsSync.existsSync(extraction.extraction_path)) {
    return extraction.extraction_path;
  }

  const builtinRoot = findBuiltinPluginRoot(manifest.name);
  if (builtinRoot) {
    return builtinRoot;
  }

  throw new Error(`No plugin root available for ${pluginIdValue}`);
}

// Take a plugin back off every server that is serving it. The lifecycle row and
// the next boot are not the point: a client connected RIGHT NOW keeps a tool in
// its list, and can still call it, until the handle the SDK returned from
// registerTool is removed on that client's own server.
//
// Tools, resources AND prompts. All three come back from the SDK with the same
// remove(), and a deactivate that withdrew tools while leaving prompts and
// resources answering is the same defect with a smaller blast radius.
function unregisterCaptured(pluginIdValue: string): CapturedRemovalOutcome {
  const captured = activeRegistrations.get(pluginIdValue);
  if (!captured) {
    return { ...noRemovals(), captured: undefined };
  }

  // Delete FIRST. attachSessionServer replays whatever is in activeRegistrations,
  // so a session attaching while this runs would otherwise be handed the very
  // plugin being deactivated — and, because the entry is gone by the time it
  // finishes, could never have it removed again.
  activeRegistrations.delete(pluginIdValue);
  requiredLevels.delete(pluginIdValue);

  // Targets are read after the delete so sessions that attached during it are
  // included rather than missed by a stale snapshot. The sweep itself never
  // yields, so no session can attach part way through it.
  const failures: PluginRegistrationRemovalFailure[] = [];
  let removed = 0;
  for (const target of registrationTargets()) {
    const outcome = removeTracked(target, pluginIdValue);
    removed += outcome.removed;
    failures.push(...outcome.failures);
  }

  // The swept set travels out with the counts so the caller can publish list_changed for the kinds
  // that actually moved. Read at the top, before the delete — nothing here re-reads the map.
  return { removed, failures, captured };
}

/** Hex characters in a digest of each checksum algorithm an install accepts. */
const CHECKSUM_HEX_LENGTHS: ReadonlyMap<string, number> = new Map([
  ['sha256', 64],
  ['sha512', 128],
]);

/**
 * The algorithm and digest of a caller's checksum: `<hex>`, or `<algorithm>:<hex>`. Read before
 * anything is fetched, so a checksum nothing can match is refused without an install starting.
 */
function parsePayloadChecksum(checksum: string, algorithm?: string): { algorithm: string; digest: string } {
  const separator = checksum.indexOf(':');
  const prefix = separator === -1 ? undefined : checksum.slice(0, separator).trim().toLowerCase();
  const digest = checksum
    .slice(separator + 1)
    .trim()
    .toLowerCase();
  const named = algorithm?.trim().toLowerCase();
  if (named !== undefined && prefix !== undefined && named !== prefix) {
    throw new Error('checksumAlgorithm and the prefix of checksum name different algorithms');
  }
  const resolved = named ?? prefix ?? 'sha256';
  const length = CHECKSUM_HEX_LENGTHS.get(resolved);
  if (length === undefined) {
    throw new Error('Unsupported checksum algorithm: use sha256 or sha512');
  }
  if (digest.length !== length || !/^[0-9a-f]+$/.test(digest)) {
    throw new Error(`checksum must be a ${resolved} digest: ${length} hexadecimal characters`);
  }
  return { algorithm: resolved, digest };
}

/**
 * The refusal says that the checksum does not match and not what the file hashes to: `source` can name
 * any file this process can read. The computed digest goes to the server's log.
 */
function verifyPayloadChecksum(bundle: Buffer, checksum: string, algorithm?: string): void {
  const expected = parsePayloadChecksum(checksum, algorithm);
  const computed = crypto.createHash(expected.algorithm).update(bundle).digest('hex');
  if (computed !== expected.digest) {
    logger.warn('Plugin archive does not match the checksum it was to be installed with', {
      algorithm: expected.algorithm,
      expected: expected.digest,
      computed,
    });
    throw new Error(
      `Payload checksum verification failed: the archive does not have this ${expected.algorithm} digest`,
    );
  }
}

function verifyPayloadSignature(
  bundle: Buffer,
  signature: string,
  publicKeyPem: string,
  algorithm: NonNullable<PluginInstallOptions['signatureAlgorithm']> = 'RSA-SHA256',
): boolean {
  const signatureBuffer = Buffer.from(signature, 'base64');
  if (algorithm === 'Ed25519') {
    if (!crypto.verify(null, bundle, publicKeyPem, signatureBuffer)) {
      throw new Error('Payload signature verification failed');
    }
    return true;
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(bundle);
  verifier.end();
  if (!verifier.verify(publicKeyPem, signatureBuffer)) {
    throw new Error('Payload signature verification failed');
  }
  return true;
}

function validateInstallOverrideShape(options: PluginInstallOptions): void {
  if (options.signature && !options.publicKey) {
    throw new Error('publicKey is required when signature is provided');
  }
  if (options.publicKey && !options.signature) {
    throw new Error('signature is required when publicKey is provided');
  }
  if (options.signatureAlgorithm && !options.signature) {
    throw new Error('signature is required when signatureAlgorithm is provided');
  }
  if (options.checksumAlgorithm && !options.checksum) {
    throw new Error('checksum is required when checksumAlgorithm is provided');
  }
  if (options.checksum) {
    parsePayloadChecksum(options.checksum, options.checksumAlgorithm);
  }
}

/** Import archive bytes, checking them against the caller's checksum and signature on the way. */
async function importArchive(
  bundle: Buffer,
  options: PluginInstallOptions,
  url: string | null,
): Promise<InstalledArtifact> {
  let payloadSignatureVerified = false;
  const imported = await importPluginFromBuffer(bundle, {
    beforeStaging: () => {
      if (options.checksum) {
        verifyPayloadChecksum(bundle, options.checksum, options.checksumAlgorithm);
      }
      if (options.signature && options.publicKey) {
        const holds = verifyPayloadSignature(
          bundle,
          options.signature,
          options.publicKey,
          options.signatureAlgorithm ?? 'RSA-SHA256',
        );
        // Signature TRUST is established later by verifySignatures(manifest), which checks the
        // manifest's signatures against keys in the trusted-key store (getTrustedSigningKey). A
        // caller-supplied publicKey proves only that the caller signed their own bundle with their own
        // key, which is not trust. For a download it is checked for self-consistency and NOT reported
        // as verified.
        payloadSignatureVerified = holds && url === null;
      }
    },
  });
  return {
    manifest: imported.manifest,
    bundle: imported.archiveData,
    extractedPath: imported.extractedPath,
    payloadChecksumVerified: Boolean(options.checksum),
    payloadSignatureVerified,
    sourceUrl: url,
    sourceType: url === null ? 'local' : 'marketplace',
    cleanup: imported.cleanup,
  };
}

/**
 * Import a plugin directory through a private copy of it. The operator's directory is checked, copied
 * into staging, and the copy is checked again. Everything after that, the signature check included,
 * works on the copy, so writing to the directory during or after the install changes nothing that runs.
 *
 * The first check is what refuses a symlink, a FIFO or an oversized tree with the importer's own codes.
 */
async function importDirectoryCopy(sourcePath: string): Promise<InstalledArtifact> {
  await importPluginFromDirectory(sourcePath);
  const staged = await createStagingDir('mcpod-plugin-');
  const cleanup = () => removeStagingDir(staged);
  try {
    await copyDirectory(sourcePath, staged);
    const imported = await importPluginFromDirectory(staged);
    return localDirectoryArtifact(imported.manifest, staged, cleanup);
  } catch (error) {
    await cleanup().catch(() => {
      // Never mask the import error with a cleanup error.
    });
    throw error;
  }
}

function localDirectoryArtifact(
  manifest: PluginManifestV2,
  extractedPath: string,
  cleanup: () => Promise<void>,
): InstalledArtifact {
  return {
    manifest,
    bundle: Buffer.alloc(0),
    extractedPath,
    payloadChecksumVerified: false,
    payloadSignatureVerified: false,
    sourceUrl: null,
    sourceType: 'local',
    cleanup,
  };
}

async function loadInstallArtifact(source: string, options: PluginInstallOptions = {}): Promise<InstalledArtifact> {
  validateInstallOverrideShape(options);

  if (/^https?:\/\//i.test(source)) {
    return importArchive(await downloadPluginArchive(source), options, source);
  }

  // Built-in first-party plugins are compiled from in-repo source; their committed
  // manifest.dist.hash is self-referential and not byte-stable across build environments, and
  // their root is a source tree (src/, tsconfig.json beside dist/). So the dist-hash checks —
  // format, root layout, walk and exact equality — are skipped for builtins, and they load in place.
  if (options.isBuiltin) {
    const imported = await importPluginFromDirectory(path.resolve(source), { verifyDistHash: false });
    return localDirectoryArtifact(imported.manifest, imported.extractedPath, imported.cleanup);
  }

  const local = await openLocalInstallSource(source);
  if (local.kind === 'archive') {
    return importArchive(local.bytes, options, null);
  }
  if (options.checksum || options.signature) {
    throw new Error(
      'Checksum and signature install overrides are supported for plugin archives, not directory installs',
    );
  }
  return importDirectoryCopy(local.path);
}

/**
 * ONE LIFECYCLE OPERATION PER PLUGIN NAME AT A TIME.
 *
 * THE WINDOW THIS CLOSES, which exists today and is widened by routing. There is no lock spanning
 * `activatePluginCapabilities`'s beginTracking claim and its `activeRegistrations.set`, so a
 * deactivate landing in the middle of an activate sweeps a set the activation then re-installs
 * behind it: the plugin is serving, the lifecycle row says inactive, and the audit log records a
 * deactivation that did not stick. In-process that window is a module import wide. Routed, it is an
 * IPC round trip. "It was already broken" is not an answer for a change that widens it.
 *
 * KEYED ON THE PLUGIN NAME, NOT THE ID, so update()'s outgoing and incoming versions — two
 * different ids — share one claim. That is the correct key because the thing that actually collides
 * is the TOOL NAME, and tool names are a property of the plugin name, not of the version.
 *
 * A FAILED PREDECESSOR MUST NOT POISON THE QUEUE: `previous.then(run, run)` runs the next operation
 * on either settlement, and the promise parked in the map has its rejection swallowed so an
 * unhandled rejection cannot be manufactured by nobody awaiting a queued failure.
 *
 * RE-ENTRANCY IS EXPLICIT, via AsyncLocalStorage rather than a module-scoped flag. update() holds
 * the claim for a name and then activates (or, on failure, uninstalls) the new version under that
 * SAME name; a queue with no re-entrancy check deadlocks there — the inner activate waits on the
 * outer update's own promise. A plain boolean would be wrong for the opposite reason: it cannot
 * distinguish "this call is nested inside the holder" from "this call arrived from elsewhere while
 * the holder was awaiting", and would let the second one straight through. The async context is the
 * only thing that actually knows which of the two it is.
 *
 * A NAME LEAVES THE MAP WHEN ITS LAST OPERATION SETTLES, and only a plugin that exists gets one
 * (lifecycleClaimKey), so the map holds what is in progress and nothing a caller can make it keep.
 */
const pluginOperations = new Map<string, Promise<unknown>>();
const lifecycleClaims = new AsyncLocalStorage<ReadonlySet<string>>();

function withPluginLifecycleClaim<T>(pluginName: string, op: () => Promise<T>): Promise<T> {
  const held = lifecycleClaims.getStore();
  if (held?.has(pluginName)) {
    return op();
  }

  const nextHeld = new Set(held ?? []);
  nextHeld.add(pluginName);
  const run = () => lifecycleClaims.run(nextHeld, op);

  const previous = pluginOperations.get(pluginName) ?? Promise.resolve();
  const next = previous.then(run, run);
  const settled: Promise<void> = next
    .then(
      () => {},
      () => {},
    )
    .then(() => {
      if (pluginOperations.get(pluginName) === settled) {
        pluginOperations.delete(pluginName);
      }
    });
  pluginOperations.set(pluginName, settled);
  return next;
}

/** Plugin names with a lifecycle operation running or waiting. Exposed for tests and diagnostics. */
export function getPendingLifecycleOperationCount(): number {
  return pluginOperations.size;
}

function pluginNotFound(idOrName: string): Error {
  return new Error(`Plugin not found: ${String(idOrName).slice(0, PLUGIN_ID_MAX_LENGTH)}`);
}

/** The plugin NAME a lifecycle call is about, for the claim. Refuses an id nothing is installed under. */
function lifecycleClaimKey(pluginIdValue: string): string {
  const plugin = getPlugin(pluginIdValue);
  if (!plugin) {
    throw pluginNotFound(pluginIdValue);
  }
  return plugin.name;
}

export function setMcpServer(server: McpServer): void {
  mcpServerRef = server;
}

/**
 * Register a per-connection server and bring it up to date.
 *
 * Every plugin already active is replayed onto it, so a session that connects
 * after startup sees the same tools as one that connected before. Safe to call
 * more than once for the same server: the set de-duplicates, and the replay is
 * skipped when it is already known.
 *
 * `callerLevel` says what the caller of each tool call may do. It is a required argument so that every
 * place in this server that opens a session has to decide; null checks nothing.
 */
export async function attachSessionServer(server: McpServer, callerLevel: CallerLevelSource | null): Promise<void> {
  if (sessionServers.has(server)) {
    return;
  }
  // First: a plugin that activates while this runs reaches the server through the set.
  if (callerLevel) {
    callerLevels.set(server, callerLevel);
  }
  sessionServers.add(server);

  if (server === mcpServerRef) {
    return;
  }

  // PRIME ALL THREE KINDS WHILE THIS SERVER IS STILL DISCONNECTED, whatever the replay below is
  // about to register. The fix already existed inside this branch, applied to the wrong side of the
  // boundary: `child-host.ts` primes for exactly this SDK constraint, and the host's session
  // servers were assumed exempt because they replay before connecting.
  //
  // THEY ARE NOT EXEMPT, AND ROUTING WIDENED THE WINDOW ~40x. A session that connects DURING an
  // activation replays an `activeRegistrations` map the activating plugin is not in yet — so it
  // connects having registered nothing of that plugin's kinds — and `fanOutCaptured` then reaches
  // it moments later, where the SDK throws `Cannot register capabilities after connecting to
  // transport`. `fanOutCaptured` logs and continues, so the session is SILENTLY degraded for its
  // whole life. Measured: sessions attached at 22/38/41/44/123/302/703/1103/1502 ms into a routed
  // activation permanently lacked the plugin (`-32601 Method not found`), against a host-tier
  // activation of 32 ms where every equivalent attach succeeded. Bounded honestly: only kinds
  // where the activating plugin is the SOLE provider are lost — but in the shipped set `prompts`
  // is the only prompt provider and it routes by default.
  //
  // See capability-priming.ts for why registering and immediately removing is safe here, and why a
  // kind that cannot be primed is reported rather than thrown or swallowed.
  const unprimed = primeCapabilityHandlers(server);
  if (unprimed.length > 0) {
    logger.debug('Could not prime capability handlers on a new session server', {
      target: describeTarget(server),
      kinds: unprimed,
    });
  }

  // The claims verbs are HOST capabilities: they read a store that lives in this process and they
  // open an outbound connection, neither of which is a plugin's business. Registered per session
  // for the same reason the priming above is, and a no-op until claims are configured.
  //
  // Captured and applied like a plugin's, so they pass the same permission check.
  const reportClaimTools = (message: string): void =>
    logger.warn('Could not register the discovery-claim tools on a new session server', {
      target: describeTarget(server),
      error: message,
    });
  const claimTools: CapturedRegistrations = { tools: [], resources: [], prompts: [] };
  if (registerDiscoveryClaimToolsOn(createCaptureProxy(server, claimTools), reportClaimTools) === 'registered') {
    const guard =
      callerLevel && createToolCallGuard(callerLevel, requiredLevelOfHostTool, (call) => recordRefusedCall(call, null));
    try {
      await applyCapturedRegistrations(server, claimTools, undefined, undefined, guard ?? undefined);
      logger.debug('Registered the discovery-claim tools on a new session server', {
        target: describeTarget(server),
      });
    } catch (error) {
      reportClaimTools(error instanceof Error ? error.message : String(error));
    }
  }

  for (const [pluginIdValue, captured] of activeRegistrations) {
    try {
      await applyTracked(server, pluginIdValue, captured);
    } catch (error) {
      // A failure here must not stop the remaining plugins registering, but the
      // session is now missing capabilities its peers have — log it.
      logger.warn('Failed to replay plugin registrations onto a new session', {
        pluginId: pluginIdValue,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** Stop tracking a per-connection server once its transport has closed. */
export function detachSessionServer(server: McpServer): void {
  sessionServers.delete(server);
  // Its registrations died with the connection; the handles cannot remove
  // anything from a server nobody is talking to, and keeping them would make a
  // later deactivate report removals that did not matter.
  appliedRegistrations.delete(server);
}

/** Number of live per-connection servers. Exposed for tests and diagnostics. */
export function getSessionServerCount(): number {
  return sessionServers.size;
}

/**
 * Whether a plugin must wait for an operator before it runs: an unsigned bundle from the network,
 * on a deployment that did not opt in with PLUGIN_ALLOW_NETWORK_AUTOACTIVATE.
 */
function awaitsNetworkReview(isNetwork: boolean, signatureVerified: boolean): boolean {
  return isNetwork && !signatureVerified && !booleanEnv('PLUGIN_ALLOW_NETWORK_AUTOACTIVATE');
}

const BUILTIN_SOURCE_REFUSAL =
  "An install flagged isBuiltin must come from the built-in's own directory under the built-in source root";

/**
 * Refuse an install flagged `isBuiltin` unless its source is `<BUILTIN_SOURCE_ROOT>/<manifest name>`.
 *
 * The flag waives the signature check and the dist-hash checks, and it writes `is_builtin`, which
 * the tier decision reads. bootstrapBuiltinPlugins is the only caller that sets it, with a
 * directory it found under BUILTIN_SOURCE_ROOT. This holds any other caller to the rule
 * findBuiltinPluginRoot states, by calling it. The comparison is lexical, like that resolver's.
 *
 * Checked twice: the source before anything is read or fetched, and the manifest's name once it is
 * known. A URL is refused outright.
 */
function assertBuiltinInstallSource(source: string, manifest?: PluginManifestV2): void {
  if (/^https?:\/\//i.test(source)) {
    throw new Error(BUILTIN_SOURCE_REFUSAL);
  }
  const resolved = path.resolve(source);
  if (path.dirname(resolved) !== path.resolve(BUILTIN_SOURCE_ROOT)) {
    throw new Error(BUILTIN_SOURCE_REFUSAL);
  }
  if (manifest && findBuiltinPluginRoot(manifest.name) !== resolved) {
    throw new Error(BUILTIN_SOURCE_REFUSAL);
  }
}

export async function install(source: string, options: PluginInstallOptions = {}): Promise<PluginInstallResult> {
  if (options.isBuiltin) {
    assertBuiltinInstallSource(source);
  }
  let artifact: InstalledArtifact;
  try {
    artifact = await loadInstallArtifact(source, options);
  } catch (error) {
    recordRefusedInstall(source, undefined, options, error);
    throw error;
  }
  try {
    if (options.isBuiltin) {
      assertBuiltinInstallSource(source, artifact.manifest);
    }
    // An install that also activates decides by which version of the name is serving, so no other
    // operation on that name may change it before the activation. Taken after the download, so
    // nothing waits for that.
    if (options.autoActivate && !options.isBuiltin) {
      return await withPluginLifecycleClaim(artifact.manifest.name, () => performInstall(artifact, options));
    }
    return await performInstall(artifact, options);
  } catch (error) {
    recordRefusedInstall(source, artifact.manifest, options, error);
    throw error;
  } finally {
    // Release the staging directory on EVERY path — success, refusal, or throw. Placed here, at
    // the end of the whole body, because the consumers are inside it: copyDirectory reads from
    // extractedPath, and activate() below it loads through resolvePluginRoot. A finally any
    // earlier — or an early `return` added inside performInstall later — deletes the tree out
    // from under a consumer and produces a load-time ENOENT on a plugin that installed
    // "successfully".
    //
    // Safe for a BUILT-IN because artifact.cleanup is the importer's no-op there, not an rm -rf of
    // artifact.extractedPath: the extraction record of a built-in points AT ITS SOURCE, which the
    // plugin executes from forever after.
    await releaseArtifact(artifact);
  }
}

/** Errors of an install whose failure is in the audit log already, as a failed activation. */
const auditedInstallFailures = new WeakSet<object>();

/** Where an install came from, without what may be private in it: a URL's origin, or a path's last part. */
function describeInstallSource(source: string): string {
  if (/^https?:\/\//i.test(source)) {
    try {
      return new URL(source).origin;
    } catch {
      return 'an unreadable URL';
    }
  }
  return path.basename(source);
}

/** One audit entry for an install that did not happen, with who asked for it. Never throws. */
function recordRefusedInstall(
  source: string,
  manifest: PluginManifestV2 | undefined,
  options: PluginInstallOptions,
  error: unknown,
): void {
  // A built-in that does not install is the boot's to report, and it does (plugin-registry).
  if (options.isBuiltin || (error instanceof Object && auditedInstallFailures.has(error))) {
    return;
  }
  const failure = describeActivationFailure(error, 'INSTALL_REFUSED');
  try {
    auditRefusedInstall(
      manifest && { id: pluginId(manifest), name: manifest.name, version: manifest.version },
      options.actor ?? 'system',
      { source: describeInstallSource(source), code: failure.code, reason: failure.message },
    );
  } catch (auditError) {
    logger.error('Could not write the audit entry of a refused install', {
      error: describeActivationFailure(auditError).message,
    });
  }
}

async function releaseArtifact(artifact: InstalledArtifact): Promise<void> {
  await artifact.cleanup().catch((error: unknown) => {
    logger.warn('Failed to release plugin staging directory', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

/** Whether this deployment lets a plugin run that no trusted key signed. */
function unsignedPluginsPermitted(): boolean {
  // Every name is read before any is used, so an unrecognised value of one is refused even when another
  // has already decided.
  const requireSignaturesPrimary = booleanEnv('REQUIRE_SIGNATURES');
  const requireSignaturesAlias = booleanEnv('PLUGIN_REQUIRE_SIGNED');
  const allowUnsignedNetwork = booleanEnv('PLUGIN_ALLOW_UNSIGNED_NETWORK');
  return allowUnsignedNetwork && !requireSignaturesPrimary && !requireSignaturesAlias;
}

class PluginSignatureError extends Error {
  constructor(
    readonly code: 'PLUGIN_UNSIGNED' | 'PLUGIN_SIGNATURE_WITHDRAWN',
    message: string,
  ) {
    super(message);
    this.name = 'PluginSignatureError';
  }
}

/**
 * Refuse to run an installed plugin that this deployment would not install today. Asked at every
 * activation, boot included, before any of the plugin's code is read.
 *
 * What the row says decides, and by default nothing is checked again: a plugin installed under a key
 * that has since been revoked still runs, and boot warns about it (warnAboutWithdrawnSigners).
 * PLUGIN_REVERIFY_AT_ACTIVATION checks the stored manifest against the trust store as it is now, and
 * then a signature that no longer holds is refused even where unsigned plugins are permitted: the
 * operator took that key back.
 */
function assertSignatureAllowsActivation(plugin: PluginRecord): void {
  if (plugin.is_builtin) {
    return;
  }
  const reverify = booleanEnv('PLUGIN_REVERIFY_AT_ACTIVATION');
  if (!plugin.signature_verified) {
    if (!unsignedPluginsPermitted()) {
      throw new PluginSignatureError(
        'PLUGIN_UNSIGNED',
        `${plugin.id} was installed without a verified signature, and this server does not run unsigned plugins. ` +
          'Install a signed release, or set PLUGIN_ALLOW_UNSIGNED_NETWORK=true with REQUIRE_SIGNATURES off.',
      );
    }
    return;
  }
  if (reverify) {
    const status = verifySignatures(JSON.parse(plugin.manifest_json) as PluginManifestV2);
    if (!status.verified) {
      throw new PluginSignatureError(
        'PLUGIN_SIGNATURE_WITHDRAWN',
        `The signature of ${plugin.id} does not hold any more: ${status.error ?? 'no valid signature found'}`,
      );
    }
  }
}

async function performInstall(
  artifact: InstalledArtifact,
  options: PluginInstallOptions,
): Promise<PluginInstallResult> {
  const manifest = artifact.manifest;
  const id = pluginId(manifest);
  if (options.pluginId && options.pluginId !== id) {
    throw new Error(`Installed plugin ID mismatch: expected ${options.pluginId}, got ${id}`);
  }
  if (getPlugin(id)) {
    throw new Error(`Plugin already installed: ${id}`);
  }

  const signatureStatus = verifySignatures(manifest);
  const isNetwork = artifact.sourceType === 'marketplace' && artifact.sourceUrl !== null;
  // EVERY NON-BUILTIN INSTALL IS SIGNATURE-CHECKED. There is exactly one way to install a bundle
  // that does not verify, and the next line is all of it: a NETWORK source, on a deployment that
  // explicitly set PLUGIN_ALLOW_UNSIGNED_NETWORK and did not set REQUIRE_SIGNATURES /
  // PLUGIN_REQUIRE_SIGNED over the top of it. Network semantics are exactly what they were.
  //
  // A LOCAL PATH HAS NO SUCH DOOR, and no environment variable opens one: `isNetwork &&` guards
  // the whole exemption, so `unsignedInstallPermitted` is false for a directory or an archive
  // whatever the environment says. That is a REMOVAL, not a flipped default, and it is deliberate.
  // `source` on mcp_od_registry_install and mcp_od_store_install is an unvalidated string, so
  // "local path" means "any bundle this process can read", and an installed bundle runs in the
  // host tier (plugin-tier.ts). A default was the wrong shape of control for that: a default is
  // off on every deployment that never heard of the flag, which is all of them.
  //
  // Built-in first-party plugins stay exempt: they are compiled from in-repo source (the same
  // rationale as the dist-hash exemption at loadInstallArtifact), enforcement must not brick their
  // bootstrap, and the eleven install unsigned on every boot. `isBuiltin` is set by
  // plugin-registry.ts and never by anything a bundle can reach, and install() refuses it for any
  // source but a built-in's own directory (assertBuiltinInstallSource). verifySignatures still runs
  // for them and classifies the dist.hash first; its verdict is recorded, not enforced.
  const unsignedInstallPermitted = isNetwork && unsignedPluginsPermitted();
  const requireSignatures = !options.isBuiltin && !unsignedInstallPermitted;
  if (requireSignatures && !signatureStatus.verified) {
    throw new Error(
      `Signature verification failed for plugin ${id}: ${signatureStatus.error ?? 'No valid signature found'}`,
    );
  }

  // Do not silently auto-activate remote code. For an unsigned network install (only reachable
  // when the operator opted out of signature enforcement), require an explicit opt-in before
  // activation; otherwise the plugin is installed but left inactive for manual review.
  //
  // Decided BEFORE the row is written, because the row records the outcome. It was decided after,
  // so a blocked install was written 'active' and then never activated: a row claiming to serve
  // capabilities nothing had registered.
  const autoActivate = Boolean(options.autoActivate) && !awaitsNetworkReview(isNetwork, signatureStatus.verified);

  // A server holds each name once, so a second version of a plugin cannot start beside the one that
  // is serving. activate() replaces a built-in. A release the operator installed is replaced by
  // update() only, and is refused here, before anything is written: installing first and failing to
  // activate would leave this id installed, and update() then refuses the same source.
  const serving = autoActivate && !options.isBuiltin ? getServingVersion(manifest.name) : undefined;
  if (serving && !serving.is_builtin) {
    throw new Error(
      `${serving.id} is active, and an install does not replace it. To move to ${id}, call ` +
        `mcp_od_registry_update with plugin_name "${manifest.name}" and the same source.`,
    );
  }

  // Belt and braces. assertValidPluginIdentity in local-import already makes an escaping id
  // unreachable, but this is the sink, and a future change to how the id is built must not be
  // able to silently reopen the hole. Asserted HERE — before ensureDirectory and before
  // insertPlugin — rather than immediately before copyDirectory, so a rejected install leaves
  // no DB row behind.
  const installTarget = assertContainedIn(EXTRACT_ROOT, path.join(EXTRACT_ROOT, id), 'Plugin install target');
  await ensureDirectory(EXTRACT_ROOT);

  // ONE EXCLUSIVE CLAIM OVER <EXTRACT_ROOT>/<id>, spanning the row, the bytes and the extraction
  // record — the whole window in which this id's directory exists but the database has not yet
  // finished describing it.
  //
  // Two things can otherwise touch that directory while this runs. sweepExtractionRoot() deletes
  // directories the database does not account for, and uninstall()'s reclaim rm -rf's the
  // directory for an id whose row it has ALREADY deleted — so an uninstall and a reinstall of the
  // same id interleave into a plugins row with no bytes behind it, which fails at the next
  // activate with `No plugin root available`. The database reconcile in the sweep happens to close
  // its half today because insertPlugin runs before copyDirectory, but that is an ordering
  // argument about two statements over in another function, invisible from the delete site and
  // reversible by any future edit. The claim is the same guarantee made structurally, and it is
  // the only guarantee available against uninstall, which legitimately holds no row at all.
  await withDirectoryClaim(EXTRACT_ROOT, id, 'an install', async () => {
    // Re-check under the claim. The check at the top of this function is the fast path and keeps
    // the existing error ordering; THIS one is the one that cannot be raced by a second install of
    // the same id that passed the same check a microsecond earlier.
    if (getPlugin(id)) {
      throw new Error(`Plugin already installed: ${id}`);
    }

    insertPlugin({
      id,
      name: manifest.name,
      version: manifest.version,
      manifest_json: JSON.stringify(manifest),
      dist_hash: manifest.dist.hash,
      bundle_size_bytes: artifact.bundle.byteLength,
      signature_data: manifest.signatures ? JSON.stringify(manifest.signatures) : null,
      signature_verified: signatureStatus.verified ? 1 : 0,
      signer_key_id: signatureStatus.keyId,
      signer_type: signatureStatus.keyType,
      // 'installed' while the built-in it replaces is still serving: two 'active' rows of one name
      // is what a boot after a crash could not start.
      lifecycle_state: autoActivate && !serving ? 'active' : 'installed',
      is_builtin: options.isBuiltin ? 1 : 0,
      installed_at: new Date().toISOString(),
      installed_by: options.actor ?? 'system',
      source_url: artifact.sourceUrl,
      source_type: artifact.sourceType,
    });

    // Every plugin runs from a copy this server made, except a built-in, which runs in place.
    if (options.isBuiltin) {
      saveExtractionRecord(id, artifact.extractedPath, manifest.dist.hash);
    } else {
      await copyDirectory(artifact.extractedPath, installTarget);
      saveExtractionRecord(id, installTarget, manifest.dist.hash);
    }
  });

  // A built-in ships inside this repository, whose own LICENSE covers it.
  const licenseMissing = !options.isBuiltin && !manifest.license?.trim();
  const warnings = licenseMissing
    ? [`${id} declares no license: its manifest does not say on what terms it may be used`]
    : [];
  for (const warning of warnings) {
    logger.warn(warning);
  }

  let replacedVersion: string | undefined;
  if (autoActivate) {
    try {
      takeOverDisabledCapabilities(id, manifest.name);
      ({ replacedVersion } = await activate(id, { actor: options.actor }));
      // The row was written 'active', so activate() did not record when. Which version of a name
      // served last decides what boot activates (getReleaseReplacingBuiltin).
      setPluginLifecycleState(id, 'active');
    } catch (error) {
      // The row was written 'active' above, so activate() took its already-active branch, and that
      // branch has no state of its own to undo. What it registered is withdrawn: by activate() when
      // that threw, and here when the write after it did. Left 'active', the row claimed capabilities
      // nothing served, and the next boot would try to activate it again. Measured on the live
      // server: an update left exactly that row behind.
      await withdrawRegistrations(id);
      setPluginLifecycleState(id, 'installed');
      auditLog(id, manifest.name, manifest.version, 'activation_failed', options.actor ?? 'system', {
        reason: describeActivationFailure(error).message,
      });
      if (error instanceof Object) {
        auditedInstallFailures.add(error);
      }
      throw error;
    }
  }

  return {
    pluginId: id,
    manifest,
    signatureVerified: signatureStatus.verified,
    payloadChecksumVerified: artifact.payloadChecksumVerified,
    payloadSignatureVerified: artifact.payloadSignatureVerified,
    ...(replacedVersion ? { replacedVersion } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

// Bring a plugin's capabilities into existence — IN THIS PROCESS OR IN THE CHILD — then put them
// on the template and replay them onto every live session. The handle table is claimed before the
// producer runs so a production that throws part way through — a duplicate tool name, say — does
// not strand the registrations it already made on a server nothing can now reverse.
//
// NAMED FOR WHAT IT DOES, not for one of the two things it does. It was `registerOnTemplate` while
// the template was the only place capabilities could come from; keeping that name once a routed
// plugin's capabilities are produced over a pipe is how the next reader builds the wrong model of
// where a tool actually lives.
//
// BOTH activate() BRANCHES FUNNEL HERE — the warm one, which plugin-registry.initialize takes for
// every already-active row on every restart, and the cold one. Routing inserted only into the cold
// branch would route a fresh database and route NOTHING on a restart of a live deployment.
async function activatePluginCapabilities(
  template: McpServer,
  pluginIdValue: string,
  manifest: PluginManifestV2,
  isBuiltin: boolean,
): Promise<CapturedRegistrations> {
  const rootDir = resolvePluginRoot(pluginIdValue, manifest, isBuiltin);

  // The decision, then the producer. findBuiltinPluginRoot is passed by reference rather than
  // wrapped: it is the same function the sandbox's grant set is computed with, which is what makes
  // "the root we send" and "the root the child was granted" the same answer rather than two.
  const decision = resolvePluginTier({
    manifest,
    isBuiltin,
    rootDir,
    builtinRootFor: findBuiltinPluginRoot,
  });
  logger.info('Plugin tier resolved', {
    pluginId: pluginIdValue,
    tier: decision.tier,
    reason: decision.reason,
  });
  const runtime = tierRuntimeFor(decision, {
    repoRoot: getDeploymentRoot(),
    builtinRootFor: findBuiltinPluginRoot,
    manifestsExcept: (name) =>
      getAllPlugins()
        .filter((plugin) => plugin.name !== name)
        .flatMap((plugin) => getPlugin(plugin.id) ?? [])
        .map((plugin) => JSON.parse(plugin.manifest_json) as PluginManifestV2),
  });

  const applied = beginTracking(template, pluginIdValue);
  if (!applied) {
    // The template already holds this plugin's handles, so producing it again
    // would register duplicate names and — worse — the failure cleanup below
    // would remove the handles of the production that is already live. Refuse instead
    // of silently proceeding: unlike a session, there is exactly one template
    // and a second application onto it is never something the caller wanted.
    throw new Error(`Plugin ${pluginIdValue} is already registered on the template server`);
  }

  let produced;
  try {
    produced = await runtime.produce({
      template,
      pluginId: pluginIdValue,
      manifest,
      rootDir,
      isBuiltin,
      applied,
    });
  } catch (error) {
    removeTracked(template, pluginIdValue);
    throw error;
  }

  // THE TEMPLATE KEEPS A COPY, even for a routed plugin whose real handlers live in the child.
  //
  // It costs one in-memory application of N proxy closures against a server that is never bound to
  // a transport, and it keeps four things true by construction rather than by argument: the
  // registrationsRemoved arithmetic (template + every live session), the registrationsGated
  // arithmetic, the applyCapabilityGates bookkeeping just below, and the double-activation guard
  // above. Skipping it is cheaper and leaves both of those suites GREEN on synthetic fixtures while
  // the integers they encode silently stop describing the shared tier — the dangerous kind of green.
  //
  // A FAILURE HERE HAS TO UNDO THE PRODUCTION TOO, which is why this is not simply the next
  // statement. On the host path the production and the template application were one call, so the
  // catch above covered both. Split apart, a template apply that throws — a name already taken on
  // the template — would otherwise leave the child holding an activated plugin and `routedIds`
  // claiming it, with the template's guard refusing every retry: activation fails permanently and
  // the only cure is a restart.
  if (!produced.registeredOnTemplate) {
    try {
      await applyCapturedRegistrations(template, produced.captured, applied);
    } catch (error) {
      removeTracked(template, pluginIdValue);
      await runtime.withdraw(pluginIdValue);
      throw error;
    }
  }

  // The template receives its registrations outside applyTracked, so the gate has to be re-applied
  // here too or activation would leave its handles disagreeing with the database.
  //
  // Consistency of the canonical state, NOT the mechanism that gates clients — no client is served
  // from the template. It is never connected to a transport, and every transport (stdio, HTTP,
  // AMQP) builds its own session server; attachSessionServer replays from activeRegistrations,
  // which holds the CAPTURED set, not the template's handles. Sessions are covered by the
  // applyCapabilityGates call in applyTracked. This line is what keeps the server that
  // registrationTargets() reports as 'template' from being the one target out of step.
  applyCapabilityGates(template, pluginIdValue);

  // SEED THE SUPERVISOR'S GATE FROM THE DATABASE (§6.1), with no await between the production and
  // this loop.
  //
  // The supervisor's `disabled` set is a fresh in-memory Set per host process that activate() never
  // writes to. Without this, the FIRST activation after every host restart has a gated SDK handle
  // and an OPEN supervisor gate — and for a resource TEMPLATE the supervisor gate is the only gate
  // there is: measured on SDK 1.30.0, disable() on a RegisteredResourceTemplate sets enabled=false
  // and reports success, while resources/templates/list does not filter on it and the template
  // branch of resources/read does not check it.
  //
  // The position is the point: after the template apply, before activeRegistrations.set — the last
  // instant before a session can obtain a proxy closure — and with nothing that yields in between.
  //
  // BOTH DIRECTIONS, NOT JUST `false`. This seed used to iterate `getDisabledCapabilities` alone
  // and could only ever gate OFF, which made the supervisor's gate a RATCHET: it never opened
  // again. §6.1 says "the database is the authority: the manager re-asserts every gate at
  // activation" — and a seed that can only close is not re-asserting, it is
  // accumulating.
  //
  // THE STUCK-CLOSED SEQUENCE, REPRODUCED. Disable a routed capability, deactivate the plugin,
  // re-enable it (`mcp_od_registry_enable_capability` permits that while the plugin is inactive,
  // and the row duly flips back), then re-activate. `SandboxSupervisor.disabled` is deliberately
  // never cleared by deactivate, and `tierRuntimeForActive()` returns the INERT host runtime once
  // the id has left `routedIds`, so the re-enable's `gate(..., true)` went nowhere at all.
  // Measured after re-activation: the database said nothing was disabled, every session — old and
  // new — listed the tool, and every call to it came back
  // `structuredContent.sandbox = {code:'ERR_SANDBOX_CAPABILITY_WITHHELD', reason:'disabled'}`. The
  // only recovery was an off/on toggle while the plugin was active. Host-tier plugins were never
  // affected, because the host's `gate` is a no-op and the SDK handles are rebuilt by the replay.
  //
  // So seed from the CAPTURED set — what actually registered, which for a routed plugin is the
  // child's own advertisement — and assert each name to whatever the database currently says.
  const disabled = getDisabledCapabilities(pluginIdValue);
  const seedGate = (kind: PluginCapabilityKind, names: readonly string[], disabledNames: readonly string[]): void => {
    const off = new Set(disabledNames);
    for (const name of names) {
      runtime.gate(pluginIdValue, kind, name, !off.has(name));
    }
    // A row the database disables but the plugin no longer advertises still has to be closed. The
    // capture cannot name it, and an unnamed capability that later comes back must not come back
    // open.
    for (const name of off) {
      if (!names.includes(name)) {
        runtime.gate(pluginIdValue, kind, name, false);
      }
    }
  };
  seedGate(
    'tool',
    produced.captured.tools.map((tool) => tool.name),
    disabled.tools,
  );
  seedGate(
    'resource',
    produced.captured.resources.map((resource) => resource.name),
    disabled.resources,
  );
  seedGate(
    'prompt',
    produced.captured.prompts.map((prompt) => prompt.name),
    disabled.prompts,
  );

  requiredLevels.set(
    pluginIdValue,
    requiredLevelsOf({ manifest, isBuiltin, toolNames: produced.captured.tools.map((tool) => tool.name) }, (problem) =>
      logger.warn(`Permission levels of plugin ${pluginIdValue}: ${singleLine(problem)}`),
    ),
  );
  activeRegistrations.set(pluginIdValue, produced.captured);
  await fanOutCaptured(pluginIdValue, produced.captured);

  // Bring the database in line with what actually registered. Doing it here, rather than at
  // install time from the manifest, is the whole point: this is the only moment the real set is
  // known, and it is reached on every activation including an upgrade of an existing builtin. For
  // a routed plugin the real set is the CHILD's own advertisement, which is better evidence than
  // the manifest ever was.
  //
  // Bookkeeping, so a write that fails (a full disk) is logged and the plugin serves: the operator's
  // gates are read from these rows, not written here.
  recordCapabilityState(pluginIdValue, () => {
    const changed = reconcilePluginCapabilities(pluginIdValue, {
      tools: produced.captured.tools.map((tool) => tool.name),
      resources: produced.captured.resources.map((resource) => resource.name),
      prompts: produced.captured.prompts.map((prompt) => prompt.name),
    });
    if (changed.toolsAdded.length || changed.toolsRemoved.length) {
      logger.info('Reconciled plugin capability rows against what actually registered', {
        pluginId: pluginIdValue,
        added: changed.toolsAdded,
        removed: changed.toolsRemoved,
      });
    }
  });

  return produced.captured;
}

/** Run a write that only records what is being served. The plugin serves either way, so it never throws. */
function recordCapabilityState(pluginIdValue: string, write: () => void): void {
  try {
    write();
  } catch (error) {
    logger.error('Could not record the capabilities of a plugin that is being served', {
      pluginId: pluginIdValue,
      error: describeActivationFailure(error).message,
    });
  }
}

// What registered, falling back to what was declared only when there is no server to register
// onto. Reporting the declared count as though it were the real one is how a plugin could claim
// five tools while serving two.
function capabilityCounts(
  captured: CapturedRegistrations | undefined,
  manifest: PluginManifestV2,
): { toolCount?: number | undefined; resourceCount?: number | undefined; promptCount?: number | undefined } {
  return {
    toolCount: captured ? captured.tools.length : manifest.capabilities?.tools?.length,
    resourceCount: captured ? captured.resources.length : manifest.capabilities?.resources?.length,
    promptCount: captured ? captured.prompts.length : manifest.capabilities?.prompts?.length,
  };
}

/** The version of this name that is serving, if one is. */
function getServingVersion(name: string): PluginRecord | undefined {
  const last = getLastServedPlugin(name);
  return last?.lifecycle_state === 'active' ? last : undefined;
}

/**
 * The built-in an activation of this release has to replace, if there is one.
 *
 * Only for a release in 'installed' or 'inactive', which is what an operator activates. Boot goes
 * through activate() too, with rows in 'active', 'updating' and 'error'. A release in 'error' beside
 * a serving built-in is one the operator turned away from, and a restart must not bring it back.
 */
function getBuiltinToReplace(release: PluginRecord): PluginRecord | undefined {
  if (release.is_builtin || !['installed', 'inactive'].includes(release.lifecycle_state)) {
    return undefined;
  }
  const serving = getServingVersion(release.name);
  return serving?.is_builtin ? serving : undefined;
}

/** Activate one version. A built-in of the same name that is serving is replaced by it. */
export async function activate(
  pluginIdValue: string,
  options: PluginActivateOptions = {},
): Promise<PluginActivateResult> {
  return withPluginLifecycleClaim(lifecycleClaimKey(pluginIdValue), async () => {
    const plugin = getPlugin(pluginIdValue);
    const builtin = plugin ? getBuiltinToReplace(plugin) : undefined;
    if (!plugin || !builtin) {
      return activateInner(pluginIdValue, options);
    }
    // Before the built-in is withdrawn, not after.
    assertSignatureAllowsActivation(plugin);
    auditLog(builtin.id, builtin.name, builtin.version, 'hot_swap_started', options.actor ?? 'system');
    const activated = await swapVersions(builtin, plugin, options, 'keep');
    return { ...activated, replacedVersion: builtin.id };
  });
}

/** Activate one version and replace nothing: what swapVersions() does with either of its two. */
async function activateVersion(pluginIdValue: string, options: PluginActivateOptions): Promise<PluginActivateResult> {
  return withPluginLifecycleClaim(lifecycleClaimKey(pluginIdValue), () => activateInner(pluginIdValue, options));
}

/**
 * Bring the host's advertised capability set back in line with a sandbox that has just been
 * replaced, then emit the host's OWN list-changed notifications (§3.6, §4.3).
 *
 * THE BOUNDARY THIS DEFENDS. The child re-announces its lists on every restart — one notification
 * per registration — and forwarding any of them would let the CONTAINED process tell every
 * connected client what the server now serves, including a capability the operator's gate has
 * switched off. `SandboxSupervisor.installChildNotificationSinks` counts those and drops them all.
 * This function is the other half: the host works out for itself what the set now is, re-applies
 * its own gate along the way, and publishes its own notification for the kinds that actually moved.
 * Nothing here is ever a relay.
 *
 * THREE OUTCOMES, AND THEY ARE NOT THE SAME OUTCOME.
 *
 *   `capabilitiesChanged` — the plugin came back advertising a DIFFERENT set of names. The host's
 *     replayed closures now describe capabilities the child may no longer have. Only a full
 *     deactivate/activate cycle can fix it: `restart()` throws every fresh `CapturedRegistrations`
 *     away as it re-activates, and no supervisor API hands them back — deliberately, because adding
 *     one would put a second, subtly different capture path beside the one every other activation
 *     uses. So the plugin is swept host-side, withdrawn from the child, and re-activated through
 *     `activatePluginCapabilities`, which re-verifies the bundle, re-seeds the gate from the
 *     database, re-applies to the template, re-fans-out to every live session and re-reconciles the
 *     capability rows. §4.3's "capabilities changed" notification falls out of that path rather
 *     than being a second mechanism beside it.
 *
 *   `failed` — the plugin did not come back at all. It is WITHDRAWN: swept host-side and marked
 *     inactive. Leaving it registered would leave `withholdReason` answering 'deactivated' forever
 *     for a tool that is still in every client's list, which sends an operator to re-enable
 *     something that was never disabled.
 *
 *   `reactivated` with no change — NOTHING HAPPENS, and that is the design working rather than a
 *     case left unhandled. A proxy closure reads the connection off the supervisor at CALL time
 *     instead of closing over it, so a child that came back serving the same names is already being
 *     served correctly by the registrations the sessions already hold.
 *
 * DOWN IS NOT FAILED. A plugin whose sandbox is merely down stays registered and stays listed, and
 * every call to it returns ERR_SANDBOX_OUTCOME_UNKNOWN; nothing in this function withdraws it. The
 * distinction is what is KNOWN. "The process died" is transient, and making `tools/list` a function
 * of process state would have client capability lists flapping with the child — the exact asymmetry
 * §6 refuses for the disable case. "This plugin threw when asked to come back" is a fact about the
 * plugin, and withdrawing on it is what a failed activation at boot already does.
 *
 * NO LIFECYCLE CLAIM IS TAKEN, and that is a considered omission with a cost. This runs from inside
 * `ensureSupervisor`, which is itself reached from inside some other plugin's activation and
 * therefore from inside that plugin's claim; queueing behind a second name from there is a
 * deadlock the AsyncLocalStorage re-entrancy check cannot see, because the operation being waited
 * on belongs to a different name. Concurrency between this and an operator-driven
 * activate/deactivate of the SAME plugin is instead bounded by serialising reconciliations against
 * each other (`runRestartReconciliation`) and by the fact that both restart entry points are
 * themselves serialised by the supervisor's startup claim.
 */
export interface SandboxReconcileOutcome {
  /** Plugins re-registered from the fresh child because their advertised names had changed. */
  reconciled: string[];
  /** Plugins withdrawn: they did not come back, or they threw on the way back. */
  withdrawn: string[];
  /** Plugins that came back unchanged and were deliberately left alone. */
  unchanged: string[];
  /** The kinds the host published a list-changed for. Its own notification, never a relay. */
  published: { tools: boolean; resources: boolean; prompts: boolean };
}

/** Which of the three lists two capture sets disagree about. Absent counts as empty. */
function capturedKindsThatDiffer(
  before: CapturedRegistrations | undefined,
  after: CapturedRegistrations | undefined,
): { tools: boolean; resources: boolean; prompts: boolean } {
  const names = (entries: ReadonlyArray<{ name: string }> | undefined): string =>
    JSON.stringify([...(entries ?? [])].map((entry) => entry.name).sort());
  return {
    tools: names(before?.tools) !== names(after?.tools),
    resources: names(before?.resources) !== names(after?.resources),
    prompts: names(before?.prompts) !== names(after?.prompts),
  };
}

export async function reconcileAfterSandboxRestart(result: SandboxRestartResult): Promise<SandboxReconcileOutcome> {
  const outcome: SandboxReconcileOutcome = {
    reconciled: [],
    withdrawn: [],
    unchanged: [],
    published: { tools: false, resources: false, prompts: false },
  };
  if (!result.restarted) {
    return outcome;
  }

  const changed = new Set(result.capabilitiesChanged);
  outcome.unchanged = result.reactivated.filter((pluginIdValue) => !changed.has(pluginIdValue));

  const moved = { tools: false, resources: false, prompts: false };
  const markMoved = (kinds: { tools: boolean; resources: boolean; prompts: boolean }): void => {
    moved.tools ||= kinds.tools;
    moved.resources ||= kinds.resources;
    moved.prompts ||= kinds.prompts;
  };

  // Swept host-side, withdrawn from the child, then produced again. Same order as deactivate: the
  // withdrawal is STARTED before the synchronous sweep so the supervisor's gate is armed before the
  // first handle goes, and awaited after so unregisterCaptured stays a region that never yields.
  const withdrawHost = (pluginIdValue: string): { withdrawal: Promise<void>; removal: CapturedRemovalOutcome } => {
    const withdrawal = tierRuntimeForActive(pluginIdValue).withdraw(pluginIdValue);
    const removal = unregisterCaptured(pluginIdValue);
    return { withdrawal, removal };
  };

  for (const pluginIdValue of result.capabilitiesChanged) {
    const plugin = getPlugin(pluginIdValue);
    const { withdrawal, removal } = withdrawHost(pluginIdValue);
    await withdrawal;

    if (!plugin || !mcpServerRef) {
      // No row to re-read the manifest from, or no template to register onto. Either way the
      // sweep above has already made this plugin unserved; recording it as withdrawn is the
      // truthful report, not a silent skip.
      markMoved(capturedKindsThatDiffer(removal.captured, undefined));
      if (plugin) {
        setPluginLifecycleState(pluginIdValue, 'inactive');
      }
      outcome.withdrawn.push(pluginIdValue);
      logger.warn('A plugin whose sandbox capabilities changed could not be re-registered', {
        pluginId: pluginIdValue,
        reason: plugin ? 'no template server' : 'no plugin row',
      });
      continue;
    }

    const manifest = plugin.is_builtin
      ? (loadBuiltinManifest(plugin.name) ?? (JSON.parse(plugin.manifest_json) as PluginManifestV2))
      : (JSON.parse(plugin.manifest_json) as PluginManifestV2);

    try {
      const fresh = await activatePluginCapabilities(mcpServerRef, pluginIdValue, manifest, Boolean(plugin.is_builtin));
      markMoved(capturedKindsThatDiffer(removal.captured, fresh));
      outcome.reconciled.push(pluginIdValue);
      auditLog(plugin.id, plugin.name, plugin.version, 'activated', 'system', {
        reason: 'sandbox restart: the child came back advertising a different capability set',
        tools: fresh.tools.length,
        resources: fresh.resources.length,
        prompts: fresh.prompts.length,
      });
    } catch (error) {
      // It came back inside the child but would not come back on the host. Same treatment as a
      // plugin that never came back: withdrawn, not left half-registered.
      await tierRuntimeForActive(pluginIdValue).withdraw(pluginIdValue);
      unregisterCaptured(pluginIdValue);
      setPluginLifecycleState(pluginIdValue, 'inactive');
      markMoved(capturedKindsThatDiffer(removal.captured, undefined));
      outcome.withdrawn.push(pluginIdValue);
      const reason = error instanceof Error ? error.message : String(error);
      auditLog(plugin.id, plugin.name, plugin.version, 'activation_failed', 'system', {
        reason: `sandbox restart reconciliation failed: ${describeActivationFailure(error).message}`,
      });
      logger.error('Re-registering a plugin after a sandbox restart failed; it has been withdrawn', {
        pluginId: pluginIdValue,
        error: reason,
      });
    }
  }

  for (const failure of result.failed) {
    const pluginIdValue = failure.pluginId;
    const plugin = getPlugin(pluginIdValue);
    const { withdrawal, removal } = withdrawHost(pluginIdValue);
    if (plugin) {
      setPluginLifecycleState(pluginIdValue, 'inactive');
      auditLog(plugin.id, plugin.name, plugin.version, 'activation_failed', 'system', {
        reason: `did not come back after a sandbox restart: ${describeActivationFailure(failure.reason).message}`,
        registrationsRemoved: removal.removed,
      });
    }
    await withdrawal;
    markMoved(capturedKindsThatDiffer(removal.captured, undefined));
    outcome.withdrawn.push(pluginIdValue);
  }

  // ONE HOST-BUILT NOTIFICATION PER KIND THAT ACTUALLY MOVED. Not one per plugin, and never the
  // child's own: what a client is told is a statement about the host's advertised set, made by the
  // host, after it has finished deciding what that set is.
  const tasks: Array<Promise<unknown>> = [];
  if (moved.tools) {
    outcome.published.tools = true;
    tasks.push(publishListChangedFor('tool'));
  }
  if (moved.resources) {
    outcome.published.resources = true;
    tasks.push(publishListChangedFor('resource'));
  }
  if (moved.prompts) {
    outcome.published.prompts = true;
    tasks.push(publishListChangedFor('prompt'));
  }
  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }

  logger.info('Reconciled the host after a sandbox restart', {
    reconciled: outcome.reconciled,
    withdrawn: outcome.withdrawn,
    unchanged: outcome.unchanged.length,
    published: outcome.published,
  });
  return outcome;
}

// Registered at module load, and this is the whole of the coupling between the two modules:
// plugin-tier-runtime owns the supervisor and knows WHEN a restart happened; this file owns the
// registration state and knows what to do about it. A callback rather than an import back, so the
// pair does not become circular.
setSandboxRestartReconciler(reconcileAfterSandboxRestart);

/** A version that has never run starts with the capabilities switched off that were off on the one that served. */
function takeOverDisabledCapabilities(pluginIdValue: string, name: string): void {
  const served = getLastServedPlugin(name, pluginIdValue);
  if (served && served.lifecycle_state !== 'installed') {
    copyDisabledCapabilities(served.id, pluginIdValue);
  }
}

/** Take back everything a plugin registered, on the template, on every session and in the sandbox child. */
async function withdrawRegistrations(pluginIdValue: string): Promise<CapturedRemovalOutcome> {
  // Started before the sweep and awaited after it, for the reasons in deactivateInner.
  const withdrawal = tierRuntimeForActive(pluginIdValue).withdraw(pluginIdValue);
  const removal = unregisterCaptured(pluginIdValue);
  await withdrawal;
  return removal;
}

async function activateInner(
  pluginIdValue: string,
  options: PluginActivateOptions = {},
): Promise<PluginActivateResult> {
  const plugin = getPlugin(pluginIdValue);
  if (!plugin) {
    throw pluginNotFound(pluginIdValue);
  }
  assertSignatureAllowsActivation(plugin);
  const manifest = plugin.is_builtin
    ? (loadBuiltinManifest(plugin.name) ?? (JSON.parse(plugin.manifest_json) as PluginManifestV2))
    : (JSON.parse(plugin.manifest_json) as PluginManifestV2);

  if (plugin.lifecycle_state === 'active') {
    let captured = activeRegistrations.get(pluginIdValue);
    if (mcpServerRef && !captured) {
      captured = await activatePluginCapabilities(mcpServerRef, pluginIdValue, manifest, Boolean(plugin.is_builtin));
    }

    recordCapabilityState(pluginIdValue, () => setPluginCapabilityActiveState(pluginIdValue, true));

    return {
      activated: true,
      pluginId: pluginIdValue,
      ...capabilityCounts(captured, manifest),
      alreadyActive: true,
    };
  }

  // Here and not in update(), because an operator can also activate a new version by hand: after a
  // review, or after a plain install.
  //
  // Also a version that was tried and has never served: it stands in 'error' beside the version that
  // serves, whose switches can have changed since the first try.
  if (plugin.lifecycle_state === 'installed' || !plugin.last_activated) {
    takeOverDisabledCapabilities(pluginIdValue, plugin.name);
  }

  let captured: CapturedRegistrations | undefined;
  if (mcpServerRef) {
    captured = await activatePluginCapabilities(mcpServerRef, pluginIdValue, manifest, Boolean(plugin.is_builtin));
  }
  try {
    // Both writes or neither, so a plugin that is not served is not left 'active'.
    getDb().transaction(() => {
      setPluginLifecycleState(pluginIdValue, 'active');
      auditLog(plugin.id, plugin.name, plugin.version, 'activated', options.actor ?? 'system');
    })();
  } catch (error) {
    // The caller reports the plugin as not served, so it must not be.
    await withdrawRegistrations(pluginIdValue);
    throw error;
  }
  // What actually registered. `captured` is undefined only when there was no template server to
  // register onto, and then the manifest is genuinely all there is to go on.
  await publishCapabilityListChanged(manifest, captured);
  return {
    activated: true,
    pluginId: pluginIdValue,
    ...capabilityCounts(captured, manifest),
  };
}

/**
 * Serve, or stop serving, ONE named capability without disturbing its plugin.
 *
 * The gap this closes: activate/deactivate is all-or-nothing per plugin, so silencing a single
 * risky tool meant withdrawing the ten beside it. The SDK has always supported the finer control —
 * RegisteredTool/RegisteredResource/RegisteredPrompt each carry enable()/disable(), and the SDK
 * enforces the flag on tools/list AND tools/call, so this is a real gate rather than hiding a row.
 *
 * The database write comes FIRST and is the authority. Toggling only the live handles would work
 * until the next session connected, replayed the plugin onto a fresh server and got enabled
 * handles back; persisting first means applyCapabilityGates can re-apply the decision at every
 * subsequent apply, replay and re-activation. It is also what makes the gate survive a restart,
 * which is the behaviour an operator who disabled a dangerous tool is entitled to expect.
 *
 * A name with no row is refused rather than recorded. Rows are reconciled against what actually
 * registered on every activation, so a name that has none is a name this plugin does not serve —
 * accepting it would let a typo report success while the real tool stayed live.
 */
export async function setCapabilityEnabled(
  pluginIdValue: string,
  kind: PluginCapabilityKind,
  name: string,
  isEnabled: boolean,
  options: PluginActivateOptions = {},
): Promise<PluginCapabilityGateResult> {
  const plugin = getPlugin(pluginIdValue);
  if (!plugin) {
    throw pluginNotFound(pluginIdValue);
  }

  if (!setCapabilityRowEnabled(pluginIdValue, kind, name, isEnabled)) {
    throw new Error(
      `${kind} '${name}' is not registered by ${pluginIdValue}. ` +
        'Capability rows are reconciled against what the plugin actually registers, so a name with no row is not served.',
    );
  }

  // THE MOST FRAGILE LINE IN THE ROUTING, and it is one call.
  //
  // SUPERVISOR FIRST IN BOTH DIRECTIONS, one rule. Disabling: the proxy path closes before the SDK
  // delists, so there is no instant where a client can still see the tool and the host will still
  // forward it. Enabling: the supervisor opens while the SDK still hides it, so a client acting on
  // the list_changed below cannot get ERR_SANDBOX_CAPABILITY_WITHHELD for a tool just advertised.
  // Row → gate → handles is one uninterrupted synchronous region; an await inserted anywhere in it
  // reopens exactly the window this ordering closes.
  //
  // TRIGGERED BY PLUGIN MEMBERSHIP, NEVER BY gateFailures BEING EMPTY. It is tempting to read the
  // supervisor as a backstop for handles that could not be gated, and reach for it only when
  // gateOnServer reported a failure. Measured on SDK 1.30.0 that is wrong: disable() on a
  // RegisteredResourceTemplate sets enabled=false, reports NO failure and is counted as gated
  // below, while resources/templates/list does not filter on the flag and the template branch of
  // resources/read does not check it. For a routed plugin the supervisor gate is the ONLY thing
  // stopping a disabled template being read into the child — and the supervisor rebuilds sandboxed
  // templates as real ResourceTemplates, so the child would serve it. Every kind, every time.
  //
  // It does NOT grow registrationsGated or gateFailures: those count registrationTargets(), the
  // supervisor is not one, and both integers are pinned literals in the suites. The write is a Set
  // mutation and cannot fail.
  tierRuntimeForActive(pluginIdValue).gate(pluginIdValue, kind, name, isEnabled);

  const failures: PluginCapabilityGateFailure[] = [];
  let registrationsGated = 0;
  for (const server of registrationTargets()) {
    const outcome = gateOnServer(server, pluginIdValue, kind, [name], isEnabled);
    registrationsGated += outcome.gated;
    failures.push(...outcome.failures);
  }

  auditLog(
    plugin.id,
    plugin.name,
    plugin.version,
    isEnabled ? 'capability_enabled' : 'capability_disabled',
    options.actor ?? 'system',
    { kind, name },
  );

  // The SDK's update() already fires a list-changed notification on each server it touched, but
  // only on servers that HAD a handle. Publishing here covers the ones that did not.
  await publishListChangedFor(kind);

  return {
    pluginId: pluginIdValue,
    kind,
    name,
    enabled: isEnabled,
    registrationsGated,
    gateFailures: failures,
    disabled: getDisabledCapabilities(pluginIdValue),
  };
}

async function publishListChangedFor(kind: PluginCapabilityKind): Promise<void> {
  if (kind === 'tool') {
    await publishToolsListChanged();
    return;
  }
  if (kind === 'resource') {
    await publishResourcesListChanged();
    return;
  }
  await publishPromptsListChanged();
}

export async function deactivate(
  pluginIdValue: string,
  options: PluginActivateOptions = {},
): Promise<PluginDeactivateResult> {
  return withPluginLifecycleClaim(lifecycleClaimKey(pluginIdValue), () => deactivateInner(pluginIdValue, options));
}

async function deactivateInner(
  pluginIdValue: string,
  options: PluginActivateOptions = {},
): Promise<PluginDeactivateResult> {
  const plugin = getPlugin(pluginIdValue);
  if (!plugin) {
    throw pluginNotFound(pluginIdValue);
  }

  // START THE WITHDRAWAL, DO NOT AWAIT IT YET — and note that everything that makes it true has
  // already happened by the time this line returns. `supervisor.deactivate` drops the plugin from
  // its own `active` map as its FIRST statement, synchronously, and from that instant every proxy
  // closure refuses; what remains behind the promise is housekeeping the child is told about.
  //
  // Starting before the sweep means the supervisor's gate is armed before the first handle is
  // removed, which covers the handleless-registration case gateOnServer already reports as a
  // FAILURE and cannot itself fix. Awaiting after means unregisterCaptured stays a fully
  // synchronous region — an await between its delete and its target loop would reopen the
  // attach-during-deactivate window its delete-first ordering exists to close.
  const withdrawal = tierRuntimeForActive(pluginIdValue).withdraw(pluginIdValue);

  const removal = unregisterCaptured(pluginIdValue);
  setPluginLifecycleState(pluginIdValue, 'inactive');
  auditLog(plugin.id, plugin.name, plugin.version, 'deactivated', options.actor ?? 'system', {
    registrationsRemoved: removal.removed,
    removalFailures: removal.failures.length,
  });
  // Tolerant by construction: withdraw() catches the child's refusal and never rejects, so this
  // cannot turn a deactivation that fully succeeded into a thrown one.
  await withdrawal;
  // The set that was swept, not the set that was declared: a manifest over-declaring a prompt must
  // not provoke a prompts/list_changed on a deactivation that removed no prompt.
  await publishCapabilityListChanged(JSON.parse(plugin.manifest_json) as PluginManifestV2, removal.captured);
  return {
    deactivated: true,
    pluginId: pluginIdValue,
    registrationsRemoved: removal.removed,
    removalFailures: removal.failures,
  };
}

/**
 * Put a row back in the state it had before a failed update, and, for 'error', the message it had.
 * update() is the only caller. It used to restore 'error' with no message, which left last_error
 * NULL on the row.
 */
function restoreLifecycleState(previous: PluginRecord): void {
  if (previous.lifecycle_state === 'error') {
    setPluginLifecycleState(previous.id, 'error', previous.last_error ?? UNRECORDED_LAST_ERROR);
  } else {
    setPluginLifecycleState(previous.id, previous.lifecycle_state);
  }
}

export async function update(
  pluginName: string,
  newSource: string,
  options: PluginActivateOptions = {},
): Promise<PluginHotSwapResult> {
  const actor = options.actor ?? 'system';
  const outgoing = getLastServedPlugin(pluginName);
  if (!outgoing) {
    throw pluginNotFound(pluginName);
  }
  auditLog(outgoing.id, outgoing.name, outgoing.version, 'hot_swap_started', actor);

  // FETCHED AND CHECKED BEFORE THE CLAIM IS TAKEN, so nothing waits for a download: turning the plugin
  // off is what an operator may want to do while one is running.
  let artifact: InstalledArtifact;
  try {
    artifact = await loadInstallArtifact(newSource, options);
    if (artifact.manifest.name !== outgoing.name) {
      const name = artifact.manifest.name;
      await releaseArtifact(artifact);
      throw new Error(
        `This source is the plugin ${JSON.stringify(name)}, not ${JSON.stringify(outgoing.name)}, so nothing was ` +
          `updated. To add ${JSON.stringify(name)}, install it.`,
      );
    }
  } catch (error) {
    auditUpdateInstallFailure(outgoing, actor, error);
    throw error;
  }
  try {
    return await withPluginLifecycleClaim(outgoing.name, () => updateInner(outgoing.name, artifact, options));
  } finally {
    await releaseArtifact(artifact);
  }
}

function auditUpdateInstallFailure(outgoing: PluginRecord, actor: string, error: unknown): void {
  auditLog(outgoing.id, outgoing.name, outgoing.version, 'hot_swap_failed', actor, {
    stage: 'install',
    reason: describeActivationFailure(error).message,
  });
}

async function updateInner(
  pluginName: string,
  artifact: InstalledArtifact,
  options: PluginActivateOptions = {},
): Promise<PluginHotSwapResult> {
  // The version being replaced is the one SERVING, not merely the newest row of the name. A version
  // left installed for review is newer and serves nothing; treating it as the previous version would
  // leave the serving one registered for the new one to collide with. When none is serving, it is the
  // one that served last. Read again under the claim: it may have changed during the download.
  const previous = getLastServedPlugin(pluginName);
  if (!previous) {
    throw pluginNotFound(pluginName);
  }
  const actor = options.actor ?? 'system';
  const previousState = previous.lifecycle_state;

  // Only a version that is serving. If this process dies, the next boot activates an 'updating' row,
  // and one the operator had turned off must stay off.
  if (previousState === 'active') {
    setPluginLifecycleState(previous.id, 'updating');
  }

  // INSTALL, THEN WITHDRAW THE OLD VERSION, THEN ACTIVATE THE NEW ONE, on every tier. The order is
  // not a preference: it is the only one that works.
  //
  // Both versions register the same names, and a server holds each name once. install(autoActivate)
  // used to activate the new version while the old one was still registered, which cannot succeed.
  // - The routed tier hit it first: its child has one McpServer for the whole tier.
  // - The host tier hit it on the live server on 2026-10-25 ('Tool prometheus_query is already
  //   registered'), in a branch whose comment said it was unaffected.
  // So every update of a plugin that kept its names failed part way, leaving the old version
  // 'updating' but still serving, and the new one 'active' with nothing registered.
  //
  // The install comes first and activates nothing. Everything that can fail without touching what
  // is serving (the download and hash before this, the signature and the copy here) has already failed or
  // passed before the old version is withdrawn. The capabilities are absent only between the
  // withdrawal and the activation.
  let installed: PluginInstallResult;
  try {
    installed = await performInstall(artifact, { actor: options.actor });
  } catch (error) {
    restoreLifecycleState(previous);
    auditUpdateInstallFailure(previous, actor, error);
    throw error;
  }
  const current = getPlugin(installed.pluginId);
  if (!current) {
    throw new Error(`Installed plugin not found after update: ${installed.pluginId}`);
  }

  // An install that completed without a verified signature can only have come from the network (see
  // performInstall), and it waits for an operator. Swapping it in would run unreviewed code. The old
  // order withdrew the previous version anyway, which left nothing serving. Instead, the previous
  // version keeps serving and the new one stays installed for review.
  if (awaitsNetworkReview(true, installed.signatureVerified)) {
    restoreLifecycleState(previous);
    auditLog(previous.id, previous.name, previous.version, 'hot_swap_failed', actor, {
      stage: 'review',
      newVersion: current.id,
    });
    throw new Error(
      `${current.id} is installed but was not activated: it is unsigned and came from the network, so it ` +
        `waits for review (PLUGIN_ALLOW_NETWORK_AUTOACTIVATE allows it). ${previous.id} is still ${previousState}.`,
    );
  }

  await swapVersions(previous, current, options, 'remove');
  return {
    hotSwapped: true,
    previousVersion: previous.id,
    newVersion: current.id,
  };
}

/**
 * Withdraw one version of a plugin and activate another that is installed, or put the first one back.
 * The caller holds the lifecycle claim and has written 'hot_swap_started'.
 *
 * `previous` is the row as it was before the caller changed it: its state says what to go back to.
 * `whenItFails` is what becomes of `current` when it does not activate. update() installed it a moment
 * ago and removes it. activate() was given it, and keeps it.
 */
async function swapVersions(
  previous: PluginRecord,
  current: PluginRecord,
  options: PluginActivateOptions,
  whenItFails: 'remove' | 'keep',
): Promise<PluginActivateResult> {
  const actor = options.actor ?? 'system';
  const previousState = previous.lifecycle_state;

  await deactivateInner(previous.id, options);
  // Until the new version is active, the old one is still what a boot after a crash has to serve.
  if (previousState === 'active') {
    setPluginLifecycleState(previous.id, 'updating');
  }
  const copied = getDisabledCapabilities(previous.id);
  let activated: PluginActivateResult;
  try {
    // What the operator switched off on the old version stays off on the new one. Copied after the
    // withdrawal, so a switch changed while the new version was downloading counts, and before the
    // activation, which reads these rows. A version that has served before keeps its own switches.
    if (current.lifecycle_state === 'installed' || !current.last_activated) {
      copyDisabledCapabilities(previous.id, current.id);
    }
    activated = await activateVersion(current.id, options);
  } catch (error) {
    // PUT BACK WHAT WAS SERVING, THEN REMOVE WHAT FAILED. activatePluginCapabilities has already
    // withdrawn whatever the new version registered before it threw. Removing the new version, rather
    // than leaving it installed, keeps a failed update from changing anything. It also keeps the next
    // update from finding the failed version as the newest row, and the same source from being
    // refused as already installed.
    const reason = error instanceof Error ? error.message : String(error);
    let previousOutcome: string = previousState;
    if (previousState === 'active') {
      try {
        await activateVersion(previous.id, options);
        previousOutcome = 'active again';
      } catch (restoreError) {
        previousOutcome = `inactive: re-activating it failed: ${
          restoreError instanceof Error ? restoreError.message : String(restoreError)
        }`;
      }
    } else {
      restoreLifecycleState(previous);
    }
    let newVersionOutcome = whenItFails === 'remove' ? 'was removed' : 'is installed but not active';
    if (whenItFails === 'remove') {
      try {
        await uninstall(current.id, options);
      } catch (removeError) {
        newVersionOutcome = `is still installed: removing it failed: ${
          removeError instanceof Error ? removeError.message : String(removeError)
        }`;
      }
    }
    auditLog(previous.id, previous.name, previous.version, 'hot_swap_failed', actor, {
      stage: 'activate',
      newVersion: current.id,
      reason: describeActivationFailure(error).message,
      previous: describeActivationFailure(previousOutcome).message,
      newVersionRemoved: newVersionOutcome === 'was removed',
    });
    throw new Error(
      `Update of ${previous.name} to ${current.id} failed: ${reason}. ${previous.id} is ${previousOutcome}, and ` +
        `${current.id} ${newVersionOutcome}.`,
      { cause: error },
    );
  }

  if (previousState === 'active') {
    setPluginLifecycleState(previous.id, 'inactive');
  }
  // A capability switched off on the old version WHILE the new one was activating missed the copy.
  // setCapabilityEnabled takes no lifecycle claim, so that switching something off never waits for a
  // download.
  const switchedOffSince = getDisabledCapabilities(previous.id);
  const nowServed = new Set(
    getCapabilityStates([current.id])
      .filter((row) => row.enabled)
      .map((row) => `${row.kind}:${row.name}`),
  );
  for (const [kind, names, before] of [
    ['tool', switchedOffSince.tools, copied.tools],
    ['resource', switchedOffSince.resources, copied.resources],
    ['prompt', switchedOffSince.prompts, copied.prompts],
  ] as Array<[PluginCapabilityKind, string[], string[]]>) {
    for (const name of names) {
      if (!before.includes(name) && nowServed.has(`${kind}:${name}`)) {
        await setCapabilityEnabled(current.id, kind, name, false, options);
      }
    }
  }

  // GIVE THE SUPERSEDED VERSION'S BYTES BACK. Every update used to leak exactly one extraction
  // directory: update() installs the new version under its own id (`name@version`, so a new
  // version is always a new directory) and DEACTIVATES the old one rather than uninstalling it, so
  // nothing ever touched `<EXTRACT_ROOT>/<previous.id>` again. Ten upgrades of a 200 MB plugin
  // stranded 2 GB on the one volume ProtectSystem=strict leaves writable.
  //
  // Read the path BEFORE dropping the rows, for the same reason uninstall() does: the extraction
  // record is the only thing that knows where the bytes are.
  //
  // A previous version that an earlier release installed from a directory records the operator's own
  // source directory, which fails the ownership check in reclaimExtractionDirectory and is reported, not deleted. That is
  // also the case where the two versions can share a path, and its rows MUST survive: they name
  // bytes that are not ours and that nothing should ever reclaim.
  //
  // A DEFERRED RECLAIM ALSO RELEASES THE ROWS, and this is the difference between update() and
  // uninstall() that the first version of this change got wrong. `in-use` means the bytes are ours
  // and are garbage, but another process held the claim at this instant, so the delete is left to
  // the next boot's sweep. For uninstall() that costs nothing: it has already deleted the plugins
  // row AND its extraction rows, so nothing accounts for the directory and the sweep reclaims it.
  // update() deactivates the previous version rather than uninstalling it, so previous.id's plugins
  // row SURVIVES — and while its extraction row also survives, the sweep reads the directory as
  // still accounted for and protects it. Every boot, forever: measured, two consecutive sweeps
  // reclaimed 0 with the holder long gone. Dropping the rows here is what makes `in-use` a
  // deferral rather than a permanent strand, and it is honest — after this line the database no
  // longer claims to know where those bytes are, which is exactly the state that entitles the
  // sweep to reclaim them.
  const supersededPath = getCurrentExtraction(previous.id)?.extraction_path;
  const supersededReclaimed = await reclaimExtractionDirectory(previous.id, supersededPath, 'an update');
  if (supersededReclaimed === 'removed' || supersededReclaimed === 'in-use') {
    deleteExtractionRecords(previous.id);
  }

  auditLog(current.id, current.name, current.version, 'hot_swap_completed', options.actor ?? 'system', {
    previousVersion: previous.id,
    // Read after the activation. It can name one that the new version did not register: the switch is kept.
    keptDisabled: getDisabledCapabilities(current.id),
    // Outcome only, never the path: this column is returned verbatim by mcp_od_registry_audit_log.
    supersededExtractionReclaimed: supersededReclaimed,
  });
  return activated;
}

/**
 * What a reclaim did with the bytes on disk. Reported in the audit log, never thrown.
 *
 * `in-use` was added with the install-root sweep: the reclaim takes the same per-id claim install()
 * holds, and declines rather than deleting when work on that id is in flight.
 *
 * WHAT `in-use` COSTS, stated precisely, because the first version of this comment asserted a
 * property the code did not have ("the directory is not leaked by that outcome — the row is gone").
 * That is true of uninstall(), which has already deleted the plugins row and every extraction row
 * before it gets here, so nothing accounts for the directory and the next boot's
 * sweepExtractionRoot() reclaims it. It was NOT true of update(), which deactivates the previous
 * version and leaves its plugins row in place: the sweep saw a directory the database still
 * accounted for and skipped it on every boot, forever. Both callers now leave the directory
 * unaccounted-for when they defer, which is what makes this a deferral rather than a strand.
 */
type ExtractionReclaim = 'removed' | 'none' | 'not-owned' | 'in-use';

/**
 * Give an uninstalled plugin's extracted bytes back to the filesystem — and REFUSE to delete
 * anything that is not strictly inside EXTRACT_ROOT.
 *
 * THE LEAK. uninstall() called unregisterCaptured and deletePlugin and nothing else, so the
 * extracted tree under plugins/.installed/<id> survived every uninstall, permanently, at the full
 * size of the plugin. Nothing else ever removed it: reinstalling the same id copies OVER the
 * directory rather than replacing it, so stale files from the old version also survive.
 *
 * WHY THE CONTAINMENT CHECK IS THE LOAD-BEARING HALF, and why it is not merely defensive against a
 * tampered database. extraction_path is a plain TEXT column, and it legitimately holds a path
 * OUTSIDE the install root: a built-in's is its in-repo source, and earlier releases recorded the
 * CALLER'S OWN directory for any `install('/srv/my-plugin')`. An unchecked `fs.rm(row.extraction_path, {recursive:true})`
 * therefore deletes the operator's own plugin source on a perfectly ordinary uninstall — before
 * anyone reaches for the database as an attack surface. There is no undo for that.
 *
 * So the shape is exactly staging.ts's removeStagingDir: resolve BOTH sides through
 * realpathNearestExisting, decide containment on the RESOLVED paths with assertContainedIn, and
 * delete only what survives. Resolving both matters twice over — a symlinked DATA_DIR/PLUGINS_ROOT
 * would otherwise make every reclaim fail closed and restore the leak in full (measured for
 * staging, same failure available here), while a symlink planted INSIDE the install root pointing
 * out still resolves out of it and is still refused.
 *
 * A refusal is REPORTED, NOT THROWN. The borrowed-directory case above is legitimate and common,
 * so failing the uninstall on it would make directory-installed plugins un-uninstallable; the DB
 * rows are gone either way and the outcome lands in the audit log.
 *
 * NARROWED WITH THE INSTALL-ROOT SWEEP, in two ways.
 *
 * 1. Containment is no longer the whole test: the resolved path must be EXACTLY the directory
 *    install() would have created for this id, `<EXTRACT_ROOT>/<id>`. Containment alone accepts a
 *    poisoned `extraction_path` naming a DIFFERENT plugin's directory — `a@1.0.0`'s row pointed at
 *    `.installed/b@1.0.0` passes every check in the paragraphs above, and uninstalling `a` then
 *    deletes `b`'s bytes while `b` stays installed and active. Equality is also exactly the
 *    "reconcile against the database" rule the sweep follows, expressed for a single id, and it
 *    costs the legitimate paths nothing because install() only ever writes that one path.
 * 2. The delete happens under the per-id claim, so it cannot interleave with an install() of the
 *    same id. Taken AFTER the containment decision, so an uninstall of a directory-installed
 *    plugin does not create a claims directory it will never use.
 */
async function reclaimExtractionDirectory(
  pluginIdValue: string,
  extractionPath: string | undefined,
  operation: string,
): Promise<ExtractionReclaim> {
  if (!extractionPath || extractionPath.trim() === '') {
    return 'none';
  }

  const root = await realpathNearestExisting(EXTRACT_ROOT);
  const resolved = await realpathNearestExisting(extractionPath);
  try {
    assertContainedIn(root, resolved, 'Plugin extraction directory');
    if (resolved !== path.join(root, pluginIdValue)) {
      throw new Error(
        `Plugin extraction directory is not ${pluginIdValue}'s own: ${resolved} is not ${path.join(root, pluginIdValue)}`,
      );
    }
  } catch (error) {
    logger.warn('Refusing to delete a plugin extraction directory this plugin does not own', {
      pluginId: pluginIdValue,
      extractionPath,
      reason: error instanceof Error ? error.message : String(error),
    });
    return 'not-owned';
  }

  // A claim that cannot be TAKEN and a claim that cannot be WRITTEN are the same answer here:
  // defer. An uninstall must not fail because the volume is full or the claims directory is not
  // writable — the rows are already gone by this point, and deleting without the claim is the
  // interleaving this reclaim was given a claim to prevent.
  let claimed: boolean;
  try {
    claimed = await acquireDirectoryClaim(EXTRACT_ROOT, pluginIdValue, operation);
  } catch (error) {
    logger.warn('Deferring a plugin extraction reclaim: the claim could not be written', {
      pluginId: pluginIdValue,
      reason: error instanceof Error ? error.message : String(error),
    });
    return 'in-use';
  }
  if (!claimed) {
    logger.warn('Deferring a plugin extraction reclaim: the install directory is claimed', {
      pluginId: pluginIdValue,
    });
    return 'in-use';
  }
  try {
    await fs.rm(resolved, { recursive: true, force: true });
    return 'removed';
  } finally {
    await releaseDirectoryClaim(EXTRACT_ROOT, pluginIdValue).catch(() => undefined);
  }
}

export async function uninstall(
  pluginIdValue: string,
  options: PluginActivateOptions = {},
): Promise<PluginUninstallResult> {
  return withPluginLifecycleClaim(lifecycleClaimKey(pluginIdValue), () => uninstallInner(pluginIdValue, options));
}

async function uninstallInner(
  pluginIdValue: string,
  options: PluginActivateOptions = {},
): Promise<PluginUninstallResult> {
  const plugin = getPlugin(pluginIdValue);
  if (!plugin) {
    throw pluginNotFound(pluginIdValue);
  }
  // Refused before anything below runs. The withdrawal, the unregister and the 'uninstalling' state
  // cannot be undone here, so a refusal any later leaves the built-in off every session until the
  // next boot. deletePlugin refuses a built-in too, and stays the guard in front of the disk.
  if (plugin.is_builtin) {
    throw new Error(`Cannot uninstall built-in plugin: ${pluginIdValue}`);
  }

  // Read the extraction row BEFORE deletePlugin: it is the only record of where the bytes are, and
  // deletePlugin takes it with it (explicitly, and again via ON DELETE CASCADE).
  const extractionPath = getCurrentExtraction(pluginIdValue)?.extraction_path;

  // Read before the rows go: the audit entry is what is left of the operator's switches.
  const switchedOff = getDisabledCapabilities(pluginIdValue);

  // Same shape as deactivate: start before the synchronous sweep, await after. See there.
  const withdrawal = tierRuntimeForActive(pluginIdValue).withdraw(pluginIdValue);

  const removal = unregisterCaptured(pluginIdValue);
  setPluginLifecycleState(pluginIdValue, 'uninstalling');
  // deletePlugin before anything touches disk: it refuses a builtin as well, and a builtin's
  // recorded extraction path is in-repo plugin SOURCE.
  deletePlugin(pluginIdValue);
  // BEFORE the bytes go away. The child holds the loaded module and a rootDir; a withdrawal still
  // in flight when the directory is reclaimed leaves the sandbox holding a plugin whose bundle no
  // longer exists, and the next restart re-issues sandbox/activate against a path that is gone.
  await withdrawal;
  const extractionReclaimed = await reclaimExtractionDirectory(pluginIdValue, extractionPath, 'an uninstall');
  auditLog(plugin.id, plugin.name, plugin.version, 'uninstalled', options.actor ?? 'system', {
    registrationsRemoved: removal.removed,
    removalFailures: removal.failures.length,
    // The OUTCOME only. The path itself stays in the server-side warn log: this detail column is
    // handed verbatim to any client that can call mcp_od_registry_audit_log, and an absolute
    // filesystem path is exactly the disclosure `error-message-leakage` is about.
    extractionReclaimed,
    ...(Object.values(switchedOff).some((names: string[]) => names.length > 0) ? { switchedOff } : {}),
  });
  // Same as deactivate: publish from what was swept.
  await publishCapabilityListChanged(JSON.parse(plugin.manifest_json) as PluginManifestV2, removal.captured);
  return {
    uninstalled: true,
    pluginId: pluginIdValue,
    registrationsRemoved: removal.removed,
    removalFailures: removal.failures,
  };
}

/** What one pass of sweepExtractionRoot() did. Logged at boot; returned for tests. */
export interface ExtractionSweepResult {
  /** Directories deleted because nothing in the database accounts for them. */
  reclaimed: number;
  /** Candidates left alone: still installed, claimed by live work, or not ours to touch. */
  skipped: number;
  /** Candidates that failed a safety check, or an rm that failed. Each one is logged. */
  refused: number;
}

/**
 * Reclaim install directories that no plugin owns any more.
 *
 * WHAT IS STRANDED AND WHY. `uninstall-never-reclaims-extraction` made uninstall() delete its own
 * extraction directory, but only from that point forward. Every uninstall that ran on a deployment
 * BEFORE that fix left its tree under `plugins/.installed/<id>` with the row that named it already
 * gone — up to PLUGIN_MAX_ARCHIVE_TOTAL_BYTES (256 MiB) each, on the single volume
 * ProtectSystem=strict + ReadWritePaths=${DATA_DIR} leaves writable. Nothing has ever removed
 * them: reinstalling the same id copies OVER the directory rather than replacing it, so they are
 * not even reused. Same for a SIGKILL between an install's copy and its extraction record.
 *
 * THE RACE THIS HAD TO SOLVE BEFORE IT COULD EXIST, and the reason it was filed as follow-up
 * rather than bolted onto that fix: a boot-time rm -rf under the install root races install(),
 * which has no concurrency control at all (`plugin-install-no-concurrency-limit`). Under
 * Restart=on-failure, "a process is booting" and "another process is part way through an install"
 * are routine simultaneous states. Two independent guards, in this order:
 *
 *   1. THE CLAIM, taken per candidate and held ACROSS the reconcile and the delete. An install of
 *      that id cannot start while we hold it, and we cannot start while it holds it, so the
 *      database read below is taken at a moment when no install of that id is mid-flight. Without
 *      it, ANY check here is a check-then-act: read, install lands, delete. It NARROWS that race
 *      rather than closing it — ./directory-claims.ts states exactly what the primitive does and
 *      does not guarantee — which is why guard 2 is independent rather than decorative.
 *   2. THE DATABASE RECONCILE, done fresh under the claim. A directory is protected when the
 *      database says where those bytes are: an extraction row resolving to it, or a plugins row
 *      for that id that still has a current extraction record. That covers a plugin which is
 *      installed but not yet activated, and it deliberately does NOT cover a plugins row with no
 *      extraction record at all — which is what a SIGKILL between an install's copy and its
 *      extraction record leaves, and what update() leaves when it has decided the superseded
 *      version's bytes are garbage but could not take the claim to delete them. Protecting on the
 *      plugins row ALONE made that second case permanent: the row survives an update forever, so
 *      the directory could never be reclaimed by any later boot.
 *
 * ONLY REAL DIRECTORIES NAMED LIKE A PLUGIN ID, and only when the path resolves to exactly the
 * child of the root it was read from. readdir reports symlinks as symlinks, so a link planted in
 * the install root is skipped without ever being followed; and the equality check refuses anything
 * whose resolution moved it, which is the same property that makes uninstall()'s reclaim safe.
 * Dotfiles are skipped entirely — `.claims` lives there, plugin ids cannot start with `.`, and an
 * operator's notes are not ours to delete.
 *
 * TOTAL BY CONSTRUCTION, like sweepStagingRoot: bootstrapBuiltinPlugins awaits this with nothing
 * between it and the server's startup promise, so a rejection here is a server that does not boot.
 * Taking a claim WRITES (the .claims directory and a file in it), and an unwritable or full volume
 * therefore has to degrade — reproduced as `EACCES: permission denied, mkdir '<root>/.claims'`
 * propagating out of bootstrap on a mode 0555 install root. A candidate whose claim cannot be taken
 * is skipped, which is both the safe answer and the same one given for a candidate someone else
 * holds. Reclaiming disk is never worth a failed boot.
 *
 * Best-effort: a boot must not fail because one directory could not be reclaimed.
 */
export async function sweepExtractionRoot(): Promise<ExtractionSweepResult> {
  const result: ExtractionSweepResult = { reclaimed: 0, skipped: 0, refused: 0 };
  if (!fsSync.existsSync(EXTRACT_ROOT)) {
    return result;
  }

  let entries;
  try {
    entries = await fs.readdir(EXTRACT_ROOT, { withFileTypes: true });
  } catch (error) {
    logger.warn('Could not read the plugin install root; skipping the sweep', {
      reason: error instanceof Error ? error.message : String(error),
    });
    return result;
  }

  const root = await realpathNearestExisting(EXTRACT_ROOT);
  // Resolving a path is stable for the length of one sweep, and doing it once per DISTINCT path
  // rather than once per (candidate, row) pair is what makes re-reading the rows under every claim
  // affordable. The rows are what must be fresh; where a given string points is not.
  const resolvedPaths = new Map<string, string>();
  const recordedPaths = async (): Promise<Set<string>> => {
    const recorded = new Set<string>();
    for (const row of getAllExtractionPaths()) {
      if (!row.extraction_path || row.extraction_path.trim() === '') {
        continue;
      }
      let resolved = resolvedPaths.get(row.extraction_path);
      if (resolved === undefined) {
        // Resolved, so a symlinked PLUGINS_ROOT compares equal instead of protecting nothing.
        resolved = await realpathNearestExisting(row.extraction_path);
        resolvedPaths.set(row.extraction_path, resolved);
      }
      recorded.add(resolved);
    }
    return recorded;
  };

  const present = new Set<string>();
  for (const entry of entries) {
    const name = entry.name;
    if (name.startsWith('.')) {
      continue;
    }
    present.add(name);
    if (!entry.isDirectory()) {
      // A file, or a symlink to anywhere. Not something this code created, so not its to remove.
      result.skipped += 1;
      continue;
    }

    // The claim could not be written at all (EACCES, ENOSPC). Skipping costs one deferred reclaim;
    // propagating would cost the boot.
    const claimed = await acquireDirectoryClaim(EXTRACT_ROOT, name, 'the install-root sweep').catch((error) => {
      logger.warn('Skipping an install-root candidate: its claim could not be taken', {
        candidate: name,
        reason: error instanceof Error ? error.message : String(error),
      });
      return false;
    });
    if (!claimed) {
      result.skipped += 1;
      continue;
    }
    try {
      // Fresh, and under the claim: this is the read the whole guard rests on. A row naming this
      // exact directory protects it whoever owns the row; failing that, an id that is still
      // installed protects its own directory as long as the database still records where its bytes
      // are. A plugins row with no extraction record names no bytes and protects nothing — see the
      // second guard in the doc above.
      const canonical = path.join(root, name);
      if ((await recordedPaths()).has(canonical) || (getPlugin(name) && getCurrentExtraction(name))) {
        result.skipped += 1;
        continue;
      }
      const resolved = await realpathNearestExisting(path.join(EXTRACT_ROOT, name));
      if (resolved !== canonical) {
        logger.warn('Refusing to reclaim an install directory that does not resolve inside the root', {
          candidate: name,
        });
        result.refused += 1;
        continue;
      }
      await fs.rm(resolved, { recursive: true, force: true });
      result.reclaimed += 1;
    } catch (error) {
      logger.warn('Could not reclaim an orphaned plugin install directory', {
        candidate: name,
        reason: error instanceof Error ? error.message : String(error),
      });
      result.refused += 1;
    } finally {
      await releaseDirectoryClaim(EXTRACT_ROOT, name).catch(() => undefined);
    }
  }

  await pruneOrphanedClaims(EXTRACT_ROOT, present).catch(() => undefined);
  return result;
}

export function list(filter?: { state?: string }): PluginSummary[] {
  return getAllPlugins(filter?.state ? { state: filter.state as PluginSummary['lifecycle_state'] } : undefined);
}

export async function listAvailableFromMarketplace(): Promise<MarketplacePlugin[]> {
  const baseUrl = process.env.MARKETPLACE_URL;
  if (!baseUrl) {
    // Returning [] here rendered as "Available from Marketplace (0)" — indistinguishable from a
    // marketplace that is reachable and empty, and from one whose token has expired. An operator who
    // never set the variable got the same answer as one whose catalogue really is empty.
    throw new Error(
      'MARKETPLACE_URL is not set, so there is no marketplace to list. Set it to the marketplace ' +
        'origin plus any mount prefix, NOT including /api (for example https://marketplace.example.com).',
    );
  }

  const client = new MarketplaceClient({
    baseUrl,
    token: process.env.MARKETPLACE_TOKEN ?? null,
  });
  return client.listAvailable();
}

export function getMcpServer(): McpServer | null {
  return mcpServerRef;
}

export function getActiveRegistrations(): Map<string, CapturedRegistrations> {
  return activeRegistrations;
}
