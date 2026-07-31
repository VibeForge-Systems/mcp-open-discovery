import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';

import { assertContainedIn } from '../manifest-identity';

// Where a plugin import unpacks BEFORE it is copied to its install target, who owns those bytes,
// and what reclaims them.
//
// THE FINDING. Nothing in src/plugins/ contained a single fs.rm / rmSync / rmdir. Every
// importPluginFromFile call created an mkdtemp and left it, on failure AND on success. Measured
// on this build: three REJECTED imports of a 16 KB hostile bundle left three mcpod-plugin-* dirs
// and 12,601,081 bytes stranded (at a shrunk 8 MiB budget); a fourth, clean, SUCCEEDING import
// left a fourth directory. At shipped defaults the amplification is ~16 KB of request in to up to
// 256 MiB stranded per attempt, and it ACCUMULATES — N sequential rejected requests cost N x
// 256 MiB. Separately, loadInstallArtifact's mcpod-remote-* download directory leaked on every
// remote install regardless of outcome.
//
// WHY STAGING LIVES UNDER DATA_DIR AND NOT os.tmpdir(). The systemd unit
// (scripts/install_ubuntu.sh) sets PrivateTmp=yes, so /tmp is a per-unit tmpfs — RAM. Staging
// there means transient plugin bytes are unreclaimable memory, invisible to df, on a unit that
// had no MemoryMax. Under ProtectSystem=strict, DATA_DIR is the one writable volume, so moving
// staging there turns those bytes into real disk: visible, bounded by the volume, and reclaimed
// by unlink.
//
// THAT TRADE REQUIRES THE SWEEP BELOW, and is a regression without it. try/finally does not run
// under SIGKILL, and OOM-kill is precisely this process's documented failure mode (two prior
// reproductions at exit 137 are recorded in ../integrity/archive-limits.ts). PrivateTmp used to
// cover that accidentally — the tmpfs dies with the unit, and Restart=on-failure guarantees the
// unit stops. A persistent DATA_DIR removes that accident, so sweepStagingRoot() runs at
// bootstrap and is part of this change rather than a follow-up.
//
// NOT FIXED HERE, and not implied to be: there is no mutex, semaphore or queue on install().
// Cleanup stops ACCUMULATION across sequential attempts; K simultaneous attempts still peak at
// K x PLUGIN_MAX_ARCHIVE_TOTAL_BYTES of transient staging. An install concurrency limit is a
// separate, still-open control — see `plugin-install-no-concurrency-limit` in
// docs/LAUNCH_READINESS_AUDIT_2026-07.md.

const STAGING_DIR_NAME = 'plugin-staging';

/** Prefixes this module creates, and therefore the only ones the sweep will remove. */
export const STAGING_PREFIXES = ['mcpod-plugin-', 'mcpod-remote-'] as const;

/**
 * The directory every staging directory is created inside.
 *
 * Resolved per call rather than captured at module load so a test (or an operator) can point it
 * somewhere else without reloading the module — the same reason the limit getters in
 * ../integrity/archive-limits.ts are functions.
 */
export function stagingRoot(): string {
  const explicit = process.env.PLUGIN_STAGING_DIR;
  if (explicit && explicit.trim() !== '') {
    return path.resolve(explicit.trim());
  }
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
  return path.resolve(path.join(dataDir, STAGING_DIR_NAME));
}

/** Create a fresh, exclusively-owned staging directory under stagingRoot(). */
export async function createStagingDir(prefix: (typeof STAGING_PREFIXES)[number]): Promise<string> {
  const root = stagingRoot();
  await fs.mkdir(root, { recursive: true });
  return fs.mkdtemp(path.join(root, prefix));
}

/**
 * Delete a staging directory, refusing anything that is not strictly inside stagingRoot().
 *
 * rm -rf on a path derived from mkdtemp is safe; on anything else it is not, and there is no undo.
 * The guard is assertContainedIn — the same primitive the install target uses — so `/`, a sibling
 * temp directory, and the staging root ITSELF are all refused. Symlinks are not followed: the path
 * is real-pathed first and the containment decision is made on the resolved location, so a symlink
 * planted inside the staging root that points outside cannot redirect the delete.
 *
 * Never throws for a caller: this runs in a finally, and a cleanup failure must not replace the
 * error that caused it. A refusal is a bug in the CALLER (it passed a path it did not own), so it
 * is surfaced by rethrowing only through the containment assert, which happens before any deletion
 * and cannot itself corrupt state.
 */
export async function removeStagingDir(directory: string): Promise<void> {
  const root = stagingRoot();
  // Resolve symlinks BEFORE deciding containment. A lexical check would accept
  // <root>/mcpod-plugin-x when that name is a symlink to /etc.
  let resolved = path.resolve(directory);
  try {
    resolved = await fs.realpath(resolved);
  } catch {
    // Already gone, or a broken link. Nothing to delete; the containment assert below still runs
    // on the lexical path so a caller error is not silently swallowed.
  }
  assertContainedIn(root, resolved, 'Plugin staging directory');
  await fs.rm(resolved, { recursive: true, force: true });
}

/**
 * Remove staging directories orphaned by a crash.
 *
 * REQUIRED, not optional, now that staging is persistent. Only the prefixes this module creates
 * are touched, and each is re-checked through removeStagingDir, so an operator file that happens
 * to sit in the staging root survives.
 *
 * Best-effort by design: a boot must not fail because one orphan could not be removed. Returns the
 * number of directories reclaimed so a caller can log it.
 */
export async function sweepStagingRoot(): Promise<number> {
  const root = stagingRoot();
  if (!fsSync.existsSync(root)) {
    return 0;
  }
  let removed = 0;
  let entries: string[];
  try {
    entries = await fs.readdir(root);
  } catch {
    return 0;
  }
  for (const name of entries) {
    if (!STAGING_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      continue;
    }
    try {
      await removeStagingDir(path.join(root, name));
      removed += 1;
    } catch {
      // An orphan we cannot reclaim is a disk-space problem, not a boot problem.
    }
  }
  return removed;
}
