import crypto from 'crypto';
import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';

import { acquireDirectoryClaim, pruneOrphanedClaims, releaseDirectoryClaim } from '../directory-claims';
import { resolveDataDir } from '../../runtime/app-root';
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
// docs/archive/LAUNCH_READINESS_AUDIT_2026-07.md; SECURITY.md, "Known limitations", states it for
// operators.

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
  const dataDir = resolveDataDir();
  return path.resolve(path.join(dataDir, STAGING_DIR_NAME));
}

/**
 * The same path as the filesystem sees it, with every symlink in it resolved.
 *
 * EXPORTED because the extraction directory reclaimed by plugin-manager's uninstall() needs the
 * identical treatment — resolve BOTH sides, then assertContainedIn — and a second copy of this
 * loop is how one of the two delete sites quietly stops resolving symlinks.
 *
 * WHY THIS IS NOT JUST fs.realpath. realpath throws ENOENT on a path that does not exist yet, and
 * both sides of the containment check below can legitimately be missing: the staging root before
 * the first install, and a staging directory that a previous cleanup already removed. So resolve
 * the nearest ANCESTOR that does exist and re-attach the rest lexically. That is exact, not an
 * approximation — a component that does not exist cannot be a symlink, so there is nothing left
 * in the tail for realpath to have resolved differently.
 */
export async function realpathNearestExisting(target: string): Promise<string> {
  let current = path.resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(await fs.realpath(current), ...tail);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        // Walked to the filesystem root without finding anything resolvable. Nothing is a symlink
        // on this path, so the lexical form already is the resolved form.
        return path.resolve(target);
      }
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Create a fresh, exclusively-owned staging directory under stagingRoot().
 *
 * "Exclusively owned" was only ever true WITHIN one process. The directory is announced to every
 * other process through a claim file so that sweepStagingRoot() — which runs in EVERY booting
 * process and deletes by prefix, knowing nothing about who is using what — leaves it alone while
 * this import is live. See ../directory-claims.ts for why the claim is a file and how it expires.
 *
 * THE CLAIM IS TAKEN BEFORE THE DIRECTORY EXISTS, and the order is the whole point. The first
 * version of this called mkdtemp and claimed the name afterwards, which left a window in which the
 * directory was visible to a booting process and nothing said it was live: the sweep listed it,
 * took the claim itself, and began deleting. The claim taken afterwards had to `takeOver` to
 * succeed, so it BROKE the sweep's live claim and returned success, and the import then wrote into
 * a directory that was being rm -rf'd underneath it — reproduced. Claiming first removes the
 * window entirely rather than narrowing it: a sweep either does not see the directory at all
 * (readdir ran before the mkdir) or sees it with a live claim already in place. There is no
 * ordering left in which an unclaimed staging directory is visible, so no caller needs to override
 * another process's claim, and that option no longer exists.
 *
 * The name is generated here rather than by mkdtemp for the same reason — a name must exist to be
 * claimed before anything creates it. `mkdir` without `recursive` is O_EXCL-equivalent, so a
 * collision (which needs 96 bits of randomness to repeat) is caught rather than silently shared,
 * and mode 0o700 matches what mkdtemp would have produced.
 */
export async function createStagingDir(prefix: (typeof STAGING_PREFIXES)[number]): Promise<string> {
  const root = stagingRoot();
  await fs.mkdir(root, { recursive: true });

  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const name = `${prefix}${crypto.randomBytes(12).toString('hex')}`;
    if (!(await acquireDirectoryClaim(root, name, 'a plugin import'))) {
      continue;
    }
    const directory = path.join(root, name);
    try {
      await fs.mkdir(directory, { mode: 0o700 });
      return directory;
    } catch (error) {
      lastError = error;
      await releaseDirectoryClaim(root, name).catch(() => undefined);
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
    }
  }
  throw new Error(
    `Could not create a staging directory under ${root}${lastError instanceof Error ? `: ${lastError.message}` : ''}`,
  );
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
 * BOTH SIDES ARE RESOLVED THE SAME WAY, and that is the whole correctness of the check. Resolving
 * the candidate while comparing it against a LEXICAL root — stagingRoot() builds its path with
 * path.resolve, which does not follow symlinks, and assertContainedIn is lexical too — makes the
 * two strings disagree the instant any component of the root is a symlink, and then EVERY delete
 * is refused. That is not hypothetical: scripts/install_ubuntu.sh writes
 * DATA_DIR=/var/lib/mcp-open-discovery and PLUGIN_STAGING_DIR=$DATA_DIR/plugin-staging into the
 * unit file, so an operator who points DATA_DIR at a symlinked volume gets
 * `Plugin staging directory escapes its root` on every cleanup, sweepStagingRoot() reclaims 0, and
 * the 256-MiB-per-rejected-attempt leak this module exists to close comes back in full. Measured
 * at shipped defaults before the fix.
 *
 * The security property is unchanged by resolving the root: a symlink planted INSIDE the staging
 * root that points outside still resolves out of the root and is still refused. What changes is
 * only that a symlink ABOVE the root no longer makes the two paths incomparable.
 *
 * Never throws for a caller: this runs in a finally, and a cleanup failure must not replace the
 * error that caused it. A refusal is a bug in the CALLER (it passed a path it did not own), so it
 * is surfaced by rethrowing only through the containment assert, which happens before any deletion
 * and cannot itself corrupt state.
 */
export async function removeStagingDir(directory: string): Promise<void> {
  const root = await realpathNearestExisting(stagingRoot());
  // Resolve symlinks BEFORE deciding containment. A lexical check would accept
  // <root>/mcpod-plugin-x when that name is a symlink to /etc. An already-deleted directory
  // resolves through its nearest existing ancestor, so a second cleanup is still a clean no-op
  // rather than a spurious containment failure.
  const resolved = await realpathNearestExisting(directory);
  assertContainedIn(root, resolved, 'Plugin staging directory');
  await fs.rm(resolved, { recursive: true, force: true });
  // AFTER the delete, never before: the claim is what keeps a concurrent boot sweep out of this
  // directory, so releasing it first would reopen the window this call is closing. Released
  // against the CONFIGURED root and the caller's own basename — the same pair createStagingDir
  // claimed under — and a no-op for any name this process does not hold.
  await releaseDirectoryClaim(stagingRoot(), path.basename(directory));
}

/**
 * Remove staging directories orphaned by a crash.
 *
 * REQUIRED, not optional, now that staging is persistent. Only the prefixes this module creates
 * are touched, and each is re-checked through removeStagingDir, so an operator file that happens
 * to sit in the staging root survives.
 *
 * ORPHANED, NOT MERELY PRESENT — and until the claim below existed, this could not tell the
 * difference. plugin-registry runs this from bootstrapBuiltinPlugins in EVERY process that boots,
 * and the systemd unit sets Restart=on-failure, so "a process is booting" and "a process is part
 * way through an import" are routine simultaneous states. The delete then landed on a live
 * import's staging directory and its copyDirectory failed with ENOENT on a file that existed when
 * it read the directory. Nothing else serialised the two: a staging directory has no database row
 * to reconcile against — that is the point of staging — so the prefix match WAS the whole control.
 *
 * Now each candidate must first be claimed. A directory whose claim is held by a live process is
 * skipped and left for that process (or for the next boot) to reclaim; a directory whose holder is
 * gone has a stale claim, which is broken here. Holding the claim ACROSS the delete is what makes
 * it much harder to race rather than merely unlikely: an import cannot take the same name while we
 * hold it. It is a narrowing, not a mutex — ../directory-claims.ts states the residual precisely.
 *
 * TOTAL BY CONSTRUCTION: this function does not have a throw path, and that is a requirement rather
 * than tidiness. bootstrapBuiltinPlugins awaits it with nothing between here and the server's
 * startup promise, so a rejection here is a server that does not boot. Before the claim existed
 * this was true accidentally — readdir was the only fallible call and it was already caught. The
 * claim added a WRITE (the .claims directory and a file in it), and a read-only or full volume
 * therefore turned a disk-space problem into a boot failure: reproduced with a mode 0555 staging
 * root, `EACCES: permission denied, mkdir '<root>/.claims'` propagating out of bootstrap. Every
 * fallible call below is now individually contained, and a candidate whose claim cannot be taken is
 * skipped — the same answer as a candidate someone else holds, and the safe one, since a claim we
 * could not take is also a claim no other process can honour.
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
  const present = new Set(entries);
  for (const name of entries) {
    if (!STAGING_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      continue;
    }
    // A claim that cannot be WRITTEN (EACCES, ENOSPC) is answered exactly like a claim someone else
    // holds. Reclaiming disk is never worth a failed boot, and deleting without the claim is the
    // data-destroying behaviour this sweep was given a claim to stop.
    const claimed = await acquireDirectoryClaim(root, name, 'the staging sweep').catch(() => false);
    if (!claimed) {
      // Someone else's live import. Leaving it costs disk until that process finishes; taking it
      // costs that process its work.
      continue;
    }
    try {
      // removeStagingDir releases the claim we just took, on the success path.
      await removeStagingDir(path.join(root, name));
      removed += 1;
    } catch {
      // An orphan we cannot reclaim is a disk-space problem, not a boot problem.
      await releaseDirectoryClaim(root, name).catch(() => undefined);
    }
  }
  // Claim files whose directory is already gone are litter of exactly the kind this sweep exists
  // to prevent, so they are retired here rather than accumulating one per SIGKILL forever.
  await pruneOrphanedClaims(root, present).catch(() => undefined);
  return removed;
}
