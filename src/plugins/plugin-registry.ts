import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import fs from 'fs';
import path from 'path';

import type { PluginLoaderResult, PluginManifestV2, PluginRegistryStats } from '../types';
import {
  auditLog,
  getActivePlugins,
  getActiveToolNames,
  getBootActivationPlugins,
  getDb,
  getNonBuiltinDistHashes,
  getPlugin,
  getPromptCounts,
  getReleaseReplacingBuiltin,
  getTrustedKeyRecord,
  refreshBuiltinRecord,
  setPluginLifecycleState,
} from './db/plugin-db';
import type { ActivePluginRecord } from './db/plugin-db';
import { describeActivationFailure } from './activation-failure';
import { isDistTreeError, parseDistHash } from './integrity/dist-hash-v2';
import { pluginId as buildPluginId } from './manifest-identity';
import { activate, getActiveRegistrations, install, setMcpServer, sweepExtractionRoot } from './plugin-manager';
import { sweepStagingRoot } from './marketplace/staging';
import { BUILTIN_SOURCE_ROOT, APP_ROOT } from '../runtime/app-root';
import { createLogger } from '../utils';

export { describeActivationFailure };

const logger = createLogger('PLUGIN_REGISTRY');

let stats: PluginRegistryStats = {
  totalPlugins: 0,
  activePlugins: 0,
  activeTools: 0,
  activeResources: 0,
  activePrompts: 0,
};
let initialized = false;
/** The ids of the plugins that failed to activate at this boot, in either phase. */
const bootFailures = new Set<string>();

function refreshStats(): void {
  const database = getDb();
  stats = {
    totalPlugins: (database.prepare('SELECT COUNT(*) AS count FROM plugins').get() as { count: number }).count,
    activePlugins: (
      database.prepare("SELECT COUNT(*) AS count FROM plugins WHERE lifecycle_state = 'active'").get() as {
        count: number;
      }
    ).count,
    activeTools: getActiveToolNames().length,
    // is_enabled = 1 matches getActiveToolNames and getPromptCounts: these are counts of what is
    // SERVED, and a capability an operator gated off is not served.
    activeResources: (
      database
        .prepare('SELECT COUNT(*) AS count FROM plugin_resources WHERE is_active = 1 AND is_enabled = 1')
        .get() as { count: number }
    ).count,
    activePrompts: getPromptCounts(),
  };
}

/** A plugin row that is not a built-in and was installed under the retired v1 dist hash. */
export interface RetiredDistHashPlugin {
  id: string;
  name: string;
  version: string;
  lifecycleState: string;
}

/**
 * The installed plugins, other than built-ins, whose recorded dist hash is the retired v1 format.
 *
 * READ-ONLY by design: nothing is uninstalled, deactivated or rewritten. Each such plugin is refused
 * at activation (DIST_HASH_V1, plugin-loader validatePluginRoot) before any of its code runs, and the
 * fix is the operator's: uninstall it and install the re-signed release. A release with the same
 * name@version cannot be installed over the existing row, so the uninstall has to come first.
 * Built-in rows are not listed: bootstrap rewrites them from the shipped manifests
 * (refreshBuiltinRecord).
 */
export function findRetiredDistHashPlugins(): RetiredDistHashPlugin[] {
  return getNonBuiltinDistHashes()
    .filter((row) => {
      try {
        parseDistHash(row.dist_hash);
        return false;
      } catch (error) {
        return isDistTreeError(error, 'DIST_HASH_V1');
      }
    })
    .map((row) => ({ id: row.id, name: row.name, version: row.version, lifecycleState: row.lifecycle_state }));
}

/**
 * ONE boot-time summary of findRetiredDistHashPlugins, so an operator sees every affected plugin in
 * one line instead of reconstructing the list from a refusal per activation. Never throws: a
 * failure to report must not stop the server from booting.
 */
function logRetiredDistHashSummary(): void {
  try {
    const retired = findRetiredDistHashPlugins();
    if (retired.length === 0) {
      return;
    }
    logger.warn(
      `${retired.length} installed plugin(s) carry a retired v1 dist hash and will be refused at activation ` +
        'until each is uninstalled and its re-signed release installed',
      { plugins: retired.map((plugin) => ({ id: plugin.id, lifecycleState: plugin.lifecycleState })) },
    );
  } catch (error) {
    logger.warn('Could not list plugins installed under a retired dist-hash format', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Plugins named in the warning about withdrawn signers; any beyond this are counted. */
const WITHDRAWN_SIGNER_LOG_LIMIT = 20;

/**
 * Say which plugins run although the key they were installed under is no longer trusted. Revoking a key
 * does not stop what it signed unless PLUGIN_REVERIFY_AT_ACTIVATION is on, and an operator who revoked
 * one needs to hear that. Read-only, and never stops a boot.
 */
function warnAboutWithdrawnSigners(): void {
  try {
    const affected = getActivePlugins()
      .map((plugin) => getPlugin(plugin.id))
      .filter((plugin) => plugin !== undefined && !plugin.is_builtin && Boolean(plugin.signature_verified))
      .flatMap((plugin) => {
        const key = plugin?.signer_key_id ? getTrustedKeyRecord(plugin.signer_key_id) : undefined;
        return plugin && !key?.is_active
          ? [{ id: plugin.id, signedBy: plugin.signer_key_id, key: key ? 'revoked' : 'not in the trust store' }]
          : [];
      });
    if (affected.length === 0) {
      return;
    }
    logger.warn(
      `${affected.length} active plugin(s) were installed under a signing key this server no longer trusts, and ` +
        'still run. Remove or update each one, or set PLUGIN_REVERIFY_AT_ACTIVATION=true to refuse them',
      { plugins: affected.slice(0, WITHDRAWN_SIGNER_LOG_LIMIT) },
    );
  } catch (error) {
    logger.warn('Could not check whether the signers of active plugins are still trusted', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Boot activation failures logged one line each; any beyond this are counted in one more line. */
const BOOT_FAILURE_LOG_LIMIT = 20;
/**
 * Record on the plugin's row that it failed to activate at boot: lifecycle state 'error', the code
 * and message in last_error, and an `activation_failed` audit entry. setPluginLifecycleState also
 * marks its tools, resources and prompts inactive, so the registry counts, /health and
 * mcp_od_registry_list_plugins stop reporting as served a plugin that is not.
 *
 * Never throws: failing to record one failure must not stop the boot or hide the others.
 */
function recordBootActivationFailure(plugin: ActivePluginRecord, failure: { code: string; message: string }): void {
  const detail = failure.message.startsWith(`${failure.code}:`)
    ? failure.message
    : `${failure.code}: ${failure.message}`;
  try {
    setPluginLifecycleState(plugin.id, 'error', detail);
    auditLog(plugin.id, plugin.name, plugin.version, 'activation_failed', 'system_startup', {
      code: failure.code,
      reason: failure.message,
    });
  } catch (error) {
    logger.error('Could not record a boot activation failure on the plugin row', {
      pluginId: plugin.id,
      error: describeActivationFailure(error).message,
    });
  }
}

/**
 * One ERROR line per plugin that failed to activate at boot, up to BOOT_FAILURE_LOG_LIMIT, then one
 * line that counts the rest. Each line names the plugin and the error code, so a refusal is in the
 * log rather than only in a count that went down.
 */
function logBootActivationFailures(failed: PluginLoaderResult['failed']): void {
  failed.forEach((failure) => bootFailures.add(failure.id));
  for (const failure of failed.slice(0, BOOT_FAILURE_LOG_LIMIT)) {
    logger.error('Plugin failed to activate at boot and is not served', {
      pluginId: failure.id,
      code: failure.code,
      error: failure.error,
    });
  }
  if (failed.length > BOOT_FAILURE_LOG_LIMIT) {
    logger.error(
      `${failed.length - BOOT_FAILURE_LOG_LIMIT} more plugin(s) failed to activate at boot; ` +
        "mcp_od_registry_list_plugins with filter_state 'error' lists every one",
      { failed: failed.length },
    );
  }
}

export async function initialize(server: McpServer): Promise<PluginLoaderResult> {
  if (initialized) {
    refreshStats();
    return { loaded: [], failed: [] };
  }

  setMcpServer(server);
  logRetiredDistHashSummary();
  const bootPlugins = getBootActivationPlugins();
  const loaded: PluginLoaderResult['loaded'] = [];
  const failed: PluginLoaderResult['failed'] = [];

  for (const plugin of bootPlugins) {
    try {
      const activation = await activate(plugin.id, { actor: 'system_startup' });
      loaded.push({
        id: plugin.id,
        tools: activation.toolCount ?? 0,
        resources: activation.resourceCount ?? 0,
        prompts: activation.promptCount ?? 0,
      });
    } catch (error) {
      // The other plugins still boot. The failure is recorded on the row and logged here rather
      // than left to the caller: server.ts does not read this result, and a row left 'active'
      // would keep the plugin and its capabilities in every count of what is served.
      const failure = describeActivationFailure(error);
      failed.push({ id: plugin.id, code: failure.code, error: failure.message });
      recordBootActivationFailure(plugin, failure);
    }
  }

  logBootActivationFailures(failed);
  warnAboutWithdrawnSigners();
  refreshStats();
  initialized = true;

  return {
    loaded,
    failed,
    stats: {
      toolsRegistered: getActiveToolNames().length,
      resourcesRegistered: stats.activeResources,
      promptsRegistered: getPromptCounts(),
      invalidTools: 0,
      warnings: 0,
    },
  };
}

/**
 * Every built-in plugin directory under `root` that carries a manifest, in name order. FAILS CLOSED:
 * a missing root, or one with no manifest in it, throws instead of returning an empty list.
 *
 * WHY THIS REFUSES TO BOOT RATHER THAN WARN. The previous shape was `if (!existsSync(root)) return;`,
 * and an empty directory fell through the loop the same way. Either one produced a server that
 * completed `initialize` and served only the two host-registered claim tools, with nothing above
 * INFO in the log: an MCP client sees a working server with nothing in it, and has no way to tell
 * that from a server that was configured to serve nothing. No supported configuration ships
 * without built-in plugins (package.json `files` includes plugins/src/, and every launcher copies
 * it), so an empty tree is always an incomplete install, and a server that will not start is a
 * clearer answer than one that starts empty. The message names the directory that was searched,
 * the app root it was derived from and the working directory it was NOT derived from, which is
 * what an operator needs to tell a broken install from the old cwd confusion.
 *
 * The scan is sorted because readdirSync returns filesystem order; see the caller for why that
 * order is load-bearing.
 *
 * EXPORTED FOR TEST so the refusal can be driven against a synthetic tree without staging an install.
 */
export function discoverBuiltinPluginRoots(root: string): string[] {
  const refuse = (problem: string): never => {
    // Reported, never read from: naming the cwd is how an operator sees it was NOT consulted.
    const cwd = process.cwd();
    const context = { builtinSourceRoot: root, appRoot: APP_ROOT, cwd, problem };
    logger.error('No built-in plugins found; refusing to start', context);
    throw new Error(
      `No built-in plugins found: ${root} ${problem}. Built-in plugins are read from <app>/plugins/src ` +
        `(app root ${APP_ROOT}), never from the working directory (${cwd}). ` +
        'The install is incomplete: plugins/src/ must ship beside dist-ts/.',
    );
  };

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return refuse(code === 'ENOENT' ? 'does not exist' : `cannot be read (${code ?? String(error)})`);
  }

  const pluginRoots = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => path.join(root, name))
    .filter((pluginRoot) => fs.existsSync(path.join(pluginRoot, 'mcp-plugin.json')));

  if (pluginRoots.length === 0) {
    return refuse('contains no plugin directory with an mcp-plugin.json');
  }
  return pluginRoots;
}

/** Which release a built-in is off for, so a built-in missing from the lists is explained in the log. */
function logBuiltinKeptOff(pluginId: string, release: { id: string; lifecycle_state: string }): void {
  logger.info('A built-in stays inactive because an installed release replaced it', {
    pluginId,
    replacedBy: release.id,
    releaseState: release.lifecycle_state,
  });
}

/** Install a built-in the database does not hold yet, or refresh and activate the one it does. */
async function bootstrapBuiltin(pluginRoot: string, manifest: PluginManifestV2, pluginId: string): Promise<void> {
  const existing = getPlugin(pluginId);
  // An installed release of the same name registers the same names, so the built-in stays off while
  // one has taken over from it (mcp_od_registry_update leaves exactly that): activating both fails.
  const replacedBy = getReleaseReplacingBuiltin(manifest.name);

  if (!existing) {
    if (replacedBy) {
      await install(pluginRoot, { actor: 'system', isBuiltin: true, autoActivate: false });
      logBuiltinKeptOff(pluginId, replacedBy);
      return;
    }
    await install(pluginRoot, { actor: 'system', isBuiltin: true, autoActivate: true });
    return;
  }

  // An upgraded deployment keeps the row its first boot wrote, version and all, so the manifest
  // it records is the one shipped back then. Bring it up to date with what is on disk now; see
  // refreshBuiltinRecord for what is rewritten and why a non-builtin row never is.
  //
  // A failed refresh is logged, not thrown. The row is bookkeeping: activation reads a builtin's
  // manifest from disk either way, and mcp_od_store_verify reports a row left stale as a
  // dist.hash mismatch. Throwing here once crash-looped a live server on boot over that row.
  try {
    if (refreshBuiltinRecord(pluginId, manifest, pluginRoot)) {
      logger.info('Refreshed the stored manifest of an upgraded builtin', {
        pluginId,
        previousDistHash: existing.dist_hash,
        distHash: manifest.dist.hash,
      });
    }
  } catch (error) {
    logger.error('Could not refresh the stored manifest of an upgraded builtin; its row is left stale', {
      pluginId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // NOT an 'error' row. server.ts runs initialize() first. It passes over a built-in in 'error' that
  // a release has replaced, and tries every other 'error' row and records the ones that fail again as
  // 'error'. So a built-in in that state here is either replaced, or has already failed on this boot
  // against the same manifest and tree on disk, and would fail the same way again. The next boot's
  // initialize() tries it again.
  if (existing.lifecycle_state !== 'active' && existing.lifecycle_state !== 'error') {
    if (replacedBy) {
      logBuiltinKeptOff(pluginId, replacedBy);
      return;
    }
    await activate(pluginId, { actor: 'system_bootstrap' });
  }
}

/**
 * Refuse to start when plugins failed and none is served. Such a server answers `initialize` and
 * serves next to nothing, which a client cannot tell from one configured that way; see
 * discoverBuiltinPluginRoots, which refuses an empty built-in tree for the same reason. The cause is
 * then the deployment (a build without the plugins, a wrong MCPOD_SANDBOX_TIER), not one plugin.
 *
 * Decided by what is registered in this process, not by the rows: a failure that could not be
 * recorded leaves its row 'active'.
 */
function refuseToServeNothing(): void {
  if (getActiveRegistrations().size === 0 && bootFailures.size > 0) {
    throw new Error(
      `No plugin is active: ${bootFailures.size} plugin(s) failed to activate at boot. ` +
        'The ERROR lines above name each one and its cause.',
    );
  }
}

export async function bootstrapBuiltinPlugins(): Promise<void> {
  // Reclaim staging directories orphaned by a crash, BEFORE anything creates a new one.
  //
  // Not optional, and not a tidy-up. Plugin staging moved off /tmp to DATA_DIR so that transient
  // archive bytes are real disk rather than unreclaimable tmpfs RAM inside PrivateTmp — but
  // PrivateTmp was also what silently reclaimed an orphan when the unit stopped, and this
  // process's documented failure mode is OOM-kill (SIGKILL, exit 137), which no try/finally
  // survives. Without this sweep the move trades a RAM leak for a permanent disk leak.
  //
  // NEITHER SWEEP MAY FAIL A BOOT. Both are written to be total — every fallible call inside them
  // is contained, and a candidate whose claim cannot be written is skipped rather than deleted or
  // thrown on. These try/catch blocks are the second line, not the first: this function is awaited
  // from server.ts with nothing between it and the startup promise, so ANY rejection from here is
  // a server that does not start, and reclaiming disk is never worth that. The claim files added
  // with the install-root sweep are what made this reachable at all — a sweep that only reads
  // cannot fail on a read-only or full volume, and one that writes can.
  let reclaimed = 0;
  try {
    reclaimed = await sweepStagingRoot();
  } catch (error) {
    logger.warn('Could not sweep the plugin staging root; continuing boot', {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  if (reclaimed > 0) {
    // Worth a line in the journal: it means the previous run died mid-install.
    logger.warn('Reclaimed orphaned plugin staging directories', { count: reclaimed });
  }

  // The same sweep for the INSTALL root, and for the same reason: try/finally does not survive
  // SIGKILL, and — unlike staging — this root also holds trees stranded by every uninstall that
  // ran before uninstall() learned to reclaim its own directory, plus one per update() from before
  // update() learned to reclaim the version it superseded. Neither has a row that names it any
  // more, so nothing but a reconciling sweep can find them.
  //
  // Deliberately here, next to the staging sweep, and NOT before initialize(): the sweep only ever
  // removes directories the database does not account for, so it is order-independent with respect
  // to activation, and one place that reclaims plugin disk at boot is easier to keep honest than
  // two.
  let installRoot = { reclaimed: 0, refused: 0, skipped: 0 };
  try {
    installRoot = await sweepExtractionRoot();
  } catch (error) {
    logger.warn('Could not sweep the plugin install root; continuing boot', {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  if (installRoot.reclaimed > 0 || installRoot.refused > 0) {
    logger.warn('Reclaimed orphaned plugin install directories', {
      reclaimed: installRoot.reclaimed,
      refused: installRoot.refused,
      skipped: installRoot.skipped,
    });
  }

  // Sorted, because readdirSync returns filesystem order — ext4 hands back directory-hash order,
  // which is neither alphabetical nor reproducible across machines.
  //
  // This is load-bearing on a FRESH database specifically. server.ts runs initialize() before this
  // function, so on first boot initialize() finds nothing active and registers nothing; the loop
  // below is what installs, activates and therefore first registers every builtin, and the SDK
  // derives the tools/list order from that registration sequence. On a warm boot the reverse
  // holds: initialize() registers everything in getBootActivationPlugins() order and each plugin
  // here is already active, so activate() returns early without re-registering.
  //
  // The two paths agree only because every builtin's directory name equals its manifest name,
  // which makes this sort and getBootActivationPlugins' `name ASC` the same sequence.
  // testing/test_deterministic_capability_order.js asserts that, so the day someone renames a
  // directory without renaming the manifest, the split shows up as a failing test rather than as
  // a first-boot tool order that quietly differs from every subsequent boot.
  const pluginRoots = discoverBuiltinPluginRoots(BUILTIN_SOURCE_ROOT);

  // ONE BUILT-IN THAT FAILS DOES NOT TAKE THE OTHERS WITH IT. This function is awaited from server.ts
  // with nothing between it and the startup promise, so a throw from this loop is a server that does
  // not start. The failure is handled as initialize() handles one: an ERROR line, and the row in
  // 'error', which the next boot tries again. A built-in that failed before it had a row is in the log
  // only, and the next boot installs it.
  const failed: PluginLoaderResult['failed'] = [];
  for (const pluginRoot of pluginRoots) {
    let pluginId: string | null = null;
    try {
      const manifest = JSON.parse(
        fs.readFileSync(path.join(pluginRoot, 'mcp-plugin.json'), 'utf8'),
      ) as PluginManifestV2;
      // Must be the SAME construction install() uses. Reconstructing it inline here is how the
      // two drift: if this said `name@version` while install() said something else, every boot
      // would miss on getPlugin, reinstall, and then collide on the plugins.id PRIMARY KEY.
      pluginId = buildPluginId(manifest);
      await bootstrapBuiltin(pluginRoot, manifest, pluginId);
    } catch (error) {
      const directory = path.basename(pluginRoot);
      if (pluginId === null && [...bootFailures].some((id) => id.startsWith(`${directory}@`))) {
        // initialize() read the same manifest for the row it has, and has reported it.
        continue;
      }
      const failure = describeActivationFailure(error);
      failed.push({ id: pluginId ?? directory, code: failure.code, error: failure.message });
      const row = pluginId === null ? undefined : getPlugin(pluginId);
      if (row) {
        recordBootActivationFailure(row, failure);
      }
    }
  }
  logBootActivationFailures(failed);
  refuseToServeNothing();

  refreshStats();
}

export function getStats(): PluginRegistryStats {
  refreshStats();
  return stats;
}
