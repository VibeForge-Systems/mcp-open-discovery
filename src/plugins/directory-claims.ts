import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import { assertContainedIn } from './manifest-identity';

// EXCLUSIVE, CROSS-PROCESS OWNERSHIP OF ONE DIRECTORY NAME UNDER A ROOT.
//
// WHY THIS EXISTS. Two sweeps in this codebase delete directories they did not create in this
// process: sweepStagingRoot() (a blind prefix delete, run at EVERY boot) and sweepExtractionRoot()
// (the reclaim of install directories stranded by pre-fix uninstalls and by update()). Both race
// live work, and the race is CROSS-PROCESS, not just cross-task: the systemd unit
// (scripts/install_ubuntu.sh) sets Restart=on-failure, so a process can be booting — and sweeping
// — while another is part way through an import. Measured shape for staging: process B boots,
// sweepStagingRoot() rm -rf's `mcpod-plugin-XXXX`, and process A's copyDirectory then fails
// mid-copy with ENOENT on a file that existed when it read the directory. install() has no
// concurrency control of any kind (`plugin-install-no-concurrency-limit`), so nothing else
// serialises them.
//
// WHY NOT "JUST CHECK THE DATABASE". For the EXTRACTION root a database reconcile is most of the
// answer and is implemented alongside this — performInstall inserts the plugins row BEFORE
// copyDirectory creates the directory, so a directory that exists always has a row. But that
// safety is an ORDERING ARGUMENT about two statements in another function, invisible at the delete
// site and silently reversible by any future edit. For the STAGING root there is no argument at
// all to make: a staging directory has no database row, by design, so a reconcile cannot protect
// it and the blind delete is the whole control. One primitive covers both, and makes the
// extraction case structural rather than argued.
//
// WHY A LOCK FILE AND NOT flock(2). Node exposes no advisory file lock without a native addon, and
// this repo will not add one for a boot-time sweep. `open(..., 'wx')` is O_CREAT|O_EXCL, which IS
// atomic on every filesystem this ships on, so exactly one caller wins the create. What O_EXCL
// does not give is release-on-death, so the record carries who holds it and staleness is decided
// explicitly below — a lock nobody can break is worse than the leak it prevents, because it wedges
// the sweep FOREVER after a single SIGKILL, and SIGKILL (OOM, exit 137) is this process's
// documented failure mode.
//
// THE CLAIM FILE IS NOT A SECURITY BOUNDARY. It serialises cooperating instances of THIS service
// against each other. Anything that can write into the root can also just delete the directory.
// The security property — never delete outside the root — is assertContainedIn at the delete site,
// and it is not weakened or replaced by anything here.

/** Directory, inside the root it protects, that holds the claim files. */
export const CLAIMS_DIR_NAME = '.claims';

const CLAIM_SUFFIX = '.claim';

/**
 * How long a claim is honoured when its holder cannot be shown to be alive.
 *
 * The pid check below is exact on the host that took the claim, and this age bound is the fallback
 * for the case it cannot answer: a container restart gives the new process a DIFFERENT
 * os.hostname(), so a claim left by the dead container is unattributable and only time can retire
 * it. Deliberately far longer than any legitimate operation — the largest thing a claim spans is a
 * copy of PLUGIN_MAX_ARCHIVE_TOTAL_BYTES (256 MiB), seconds on any volume this runs on — because
 * the two failure directions are not symmetric. Expiring a claim too EARLY deletes a live import's
 * bytes; expiring it too LATE defers one reclaim to the next boot.
 */
export const CLAIM_STALE_AFTER_MS = 15 * 60 * 1000;

export interface ClaimRecord {
  /** Distinguishes "still ours" from "ours was broken as stale and retaken". */
  token: string;
  pid: number;
  hostname: string;
  /** Human-readable, for the error a loser gets and for the journal. */
  operation: string;
  takenAt: string;
}

/** Thrown when a caller that requires the claim cannot have it. Never thrown by a sweep. */
export class DirectoryClaimBusyError extends Error {
  readonly code = 'DIRECTORY_CLAIM_BUSY';

  constructor(name: string, holder: string) {
    super(`${name} is busy: ${holder} is already in flight`);
    this.name = 'DirectoryClaimBusyError';
  }
}

/**
 * Claim files this process currently holds, keyed by claim-file path, valued by our token.
 *
 * Release consults it for two reasons: so a caller can release by NAME without carrying a handle
 * (removeStagingDir is handed a path by a `finally` three frames away), and so we never unlink a
 * claim file that is no longer ours — if we were declared stale and someone else retook the name,
 * their record has a different token and we must leave it alone.
 */
const heldTokens = new Map<string, string>();

function claimsDirectory(root: string): string {
  return path.join(path.resolve(root), CLAIMS_DIR_NAME);
}

/**
 * The claim file for one directory NAME under `root`.
 *
 * `name` is a single path component — a plugin id (`[a-z0-9-_]+@semver`, per manifest-identity) or
 * an mkdtemp basename. Anything else is a caller bug and is refused here rather than turned into a
 * path: this module writes and deletes files, so a name carrying `..` or a separator is the same
 * traversal primitive the rest of the plugin path handling exists to close.
 */
function claimFilePath(root: string, name: string): string {
  if (name === '' || name === '.' || name === '..' || name !== path.basename(name)) {
    throw new Error(`Invalid directory claim name: ${JSON.stringify(name)}`);
  }
  const directory = claimsDirectory(root);
  return assertContainedIn(directory, path.join(directory, `${name}${CLAIM_SUFFIX}`), 'Directory claim');
}

async function readClaim(file: string): Promise<ClaimRecord | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<ClaimRecord>;
    if (typeof parsed?.token !== 'string' || typeof parsed.takenAt !== 'string') {
      return null;
    }
    return {
      token: parsed.token,
      pid: typeof parsed.pid === 'number' ? parsed.pid : -1,
      hostname: typeof parsed.hostname === 'string' ? parsed.hostname : '',
      operation: typeof parsed.operation === 'string' ? parsed.operation : 'an operation',
      takenAt: parsed.takenAt,
    };
  } catch {
    // Missing, unreadable, or a torn write from a crash between create and write. All three mean
    // "no usable record", and a record we cannot read cannot be honoured.
    return null;
  }
}

/**
 * Can the holder still be running?
 *
 * Signal 0 does not deliver anything; it only asks the kernel whether the pid exists. EPERM means
 * it exists and belongs to another user, which is still ALIVE. The conservative direction is
 * deliberate: answering "alive" for a dead holder costs one deferred reclaim, answering "dead" for
 * a live one destroys its work. Pid reuse can only produce the harmless answer.
 *
 * A different hostname is unattributable — a pid from another machine, or from the container this
 * one replaced, means nothing here — so it is reported alive and CLAIM_STALE_AFTER_MS decides.
 */
function holderMayBeAlive(record: ClaimRecord): boolean {
  if (record.hostname !== os.hostname()) {
    return true;
  }
  if (!Number.isInteger(record.pid) || record.pid <= 0) {
    return false;
  }
  try {
    process.kill(record.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isStale(record: ClaimRecord | null): boolean {
  if (!record) {
    return true;
  }
  const takenAt = Date.parse(record.takenAt);
  if (!Number.isFinite(takenAt) || Date.now() - takenAt > CLAIM_STALE_AFTER_MS) {
    return true;
  }
  return !holderMayBeAlive(record);
}

export interface AcquireClaimOptions {
  /**
   * Break an existing claim on this name unconditionally.
   *
   * Only for a name the caller has just created and therefore provably owns — createStagingDir's
   * mkdtemp basename. Never for a name another process could legitimately hold.
   */
  takeOver?: boolean;
}

/**
 * Take the claim on `<root>/<name>`, or report that someone else holds it.
 *
 * Returns false rather than throwing: a sweep asking "may I delete this" is not in an error state
 * when the answer is no.
 */
export async function acquireDirectoryClaim(
  root: string,
  name: string,
  operation: string,
  options: AcquireClaimOptions = {},
): Promise<boolean> {
  const file = claimFilePath(root, name);
  await fs.mkdir(path.dirname(file), { recursive: true });

  // Bounded retries: each loop either wins the create or breaks exactly one stale record. Two
  // processes breaking the same stale claim at the same instant is the only way round two is
  // reached, and the loser of that round sees a fresh live record and gives up.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const record: ClaimRecord = {
      token: crypto.randomUUID(),
      pid: process.pid,
      hostname: os.hostname(),
      operation,
      takenAt: new Date().toISOString(),
    };

    let handle;
    try {
      handle = await fs.open(file, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      const existing = await readClaim(file);
      if (!options.takeOver && !isStale(existing)) {
        return false;
      }
      await fs.rm(file, { force: true });
      continue;
    }

    try {
      await handle.writeFile(JSON.stringify(record));
    } finally {
      await handle.close();
    }
    heldTokens.set(file, record.token);
    return true;
  }
  return false;
}

/** Give the claim back. A no-op unless this process still holds it, so it is safe in a `finally`. */
export async function releaseDirectoryClaim(root: string, name: string): Promise<void> {
  const file = claimFilePath(root, name);
  const token = heldTokens.get(file);
  if (token === undefined) {
    return;
  }
  heldTokens.delete(file);
  const existing = await readClaim(file);
  if (existing && existing.token !== token) {
    // Broken as stale and retaken by someone else while we ran. Their claim is live work; deleting
    // it here would hand a third party a directory that is in use.
    return;
  }
  await fs.rm(file, { force: true });
}

/** What the current holder says it is doing, for an error message. Never includes pid or host. */
export async function describeClaimHolder(root: string, name: string): Promise<string> {
  const record = await readClaim(claimFilePath(root, name));
  return record ? record.operation : 'another operation';
}

/** Run `operation` holding the claim, or throw DirectoryClaimBusyError without running it. */
export async function withDirectoryClaim<T>(
  root: string,
  name: string,
  operation: string,
  run: () => Promise<T>,
): Promise<T> {
  if (!(await acquireDirectoryClaim(root, name, operation))) {
    throw new DirectoryClaimBusyError(name, await describeClaimHolder(root, name));
  }
  try {
    return await run();
  } finally {
    // A release failure must never replace the caller's result or its error.
    await releaseDirectoryClaim(root, name).catch(() => undefined);
  }
}

/**
 * Delete claim files for directories that are gone, so the claims directory cannot grow forever.
 *
 * Without this, every SIGKILL leaves a ~150-byte file that nothing ever removes — a smaller
 * version of exactly the leak this whole change is about. A claim is pruned only when its subject
 * is absent AND the record is stale, so a claim taken microseconds before its directory is created
 * is never pruned out from under its holder.
 */
export async function pruneOrphanedClaims(root: string, presentNames: Set<string>): Promise<number> {
  const directory = claimsDirectory(root);
  let entries: string[];
  try {
    entries = await fs.readdir(directory);
  } catch {
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    if (!entry.endsWith(CLAIM_SUFFIX)) {
      continue;
    }
    const name = entry.slice(0, -CLAIM_SUFFIX.length);
    if (presentNames.has(name)) {
      continue;
    }
    const file = path.join(directory, entry);
    if (heldTokens.has(file) || !isStale(await readClaim(file))) {
      continue;
    }
    try {
      await fs.rm(file, { force: true });
      removed += 1;
    } catch {
      // A claim file we cannot remove is a byte of litter, not a boot failure.
    }
  }
  return removed;
}
