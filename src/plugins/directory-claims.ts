import crypto from 'crypto';
import fsSync from 'fs';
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
// this repo will not add one for a boot-time sweep. Creating a name that does not yet exist IS
// atomic on every filesystem this ships on, so exactly one caller wins the create. What the
// filesystem does not give is release-on-death, so the record carries who holds it and staleness is
// decided explicitly below — a lock nobody can break is worse than the leak it prevents, because it
// wedges the sweep FOREVER after a single SIGKILL, and SIGKILL (OOM, exit 137) is this process's
// documented failure mode.
//
// WHAT THIS IS AND IS NOT — read this before relying on it for anything new. It is NOT a mutex. It
// is a cooperative claim that NARROWS a wide race to a much smaller one, and the residual is stated
// here rather than in a commit message, because the previous revision of this file claimed the race
// was "closed" and it measurably was not:
//
//   * ACQUIRING an unheld or expired name is atomic and correct. The record is published by
//     link(2)ing a fully-written temp file into place, so the claim file NEVER exists empty and a
//     second process can never mistake a claim that is being taken for debris. (The first revision
//     used open(...,'wx') then write, which left a 0-byte window: measured, two processes both
//     returned true for the same name, because the loser read an unparseable record, called it
//     stale and broke it.) On a filesystem without hard links the older publish is used and the
//     window reappears — bounded, and covered by CLAIM_INCOMPLETE_GRACE_MS below.
//   * BREAKING a stale claim is single-winner but not perfectly serialised. The break is a
//     rename(2) of the claim aside, so of N processes that judge the same claim stale exactly ONE
//     removes it and the rest see ENOENT and re-read. What remains is a check-then-act between
//     reading a record and renaming it: a third process can take the name in that gap and have its
//     LIVE claim renamed aside. That is detected by token comparison and the claim is put back
//     (see breakStaleClaim), but the restore is best-effort, and for the microseconds it is away a
//     fourth process could take the name. Reaching that state needs a claim that is ALREADY stale
//     — a SIGKILLed holder or a 15-minute-old record — plus three processes and precise timing.
//   * There is therefore no guarantee that at most one process believes it holds a name across a
//     stale-break. Do not build anything on this that is unsafe when two processes act at once;
//     what it buys the sweeps is that a HEALTHY, live holder is never overridden, which is the
//     failure that was destroying live imports.
//
// THE CLAIM FILE IS NOT A SECURITY BOUNDARY. It serialises cooperating instances of THIS service
// against each other. Anything that can write into the root can also just delete the directory.
// The security property — never delete outside the root — is assertContainedIn at the delete site,
// and it is not weakened or replaced by anything here.

/** Directory, inside the root it protects, that holds the claim files. */
export const CLAIMS_DIR_NAME = '.claims';

const CLAIM_SUFFIX = '.claim';

/** Fully-written record waiting to be link()ed into place, and a claim renamed aside to break it. */
const PUBLISH_SUFFIX = '.publishing';
const BROKEN_SUFFIX = '.broken';

/**
 * link(2) is not available everywhere. Only these codes fall back to the windowed publish.
 *
 * Deliberately a closed list: an unexpected error while taking a claim must surface, not quietly
 * downgrade the primitive. EXDEV cannot happen (the temp file is created in the same directory) and
 * is listed only so a filesystem that reports it for its own reasons is not turned into a boot
 * failure.
 */
const LINK_UNSUPPORTED = new Set(['ENOSYS', 'EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'EXDEV', 'EMLINK']);

/**
 * How long a claim file carrying NO usable record is honoured before it is treated as debris.
 *
 * A claim published through link(2) is complete the instant it is visible, so within this module
 * the only ways to see an unreadable record are a filesystem without hard links (the fallback
 * publish below has a sub-millisecond window in which the file exists and is empty) and a claim
 * file written by an older build that always had that window. Both are answered by age: a file
 * younger than this may be a claim mid-publication and is left alone; an older one is debris and
 * may be broken. A minute is far longer than any publish and far shorter than
 * CLAIM_STALE_AFTER_MS, so the cost of the conservative direction is one deferred reclaim.
 */
export const CLAIM_INCOMPLETE_GRACE_MS = 60 * 1000;

/** How often a held claim's file is touched, so its age says when its holder was last there. */
const CLAIM_REFRESH_MS = 60 * 1000;

/**
 * How long a claim is honoured when its holder cannot be shown to be alive or dead.
 *
 * A holder this process can identify is judged by whether it runs, however old its claim is. This age
 * bound is the fallback for one it cannot. A live holder touches its claim every CLAIM_REFRESH_MS, so
 * only a claim nobody is behind gets this old: a container restart gives the new process a DIFFERENT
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
  /** The kernel boot and pid namespace the pid belongs to. Empty where the system does not say. */
  pidScope: string;
  /** When that pid started, in the kernel's own units: a pid is used again, a pid and its start are not. */
  pidStart: string;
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

let refreshTimer: NodeJS.Timeout | null = null;

/** Touch every claim this process holds from time to time, for as long as it holds one. */
function keepClaimsFresh(): void {
  refreshTimer ??= setInterval(() => {
    if (heldTokens.size === 0 && refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
      return;
    }
    const now = new Date();
    for (const file of heldTokens.keys()) {
      // A claim that is gone has nothing to keep fresh, and its holder finds out when it releases it.
      fs.utimes(file, now, now).catch(() => undefined);
    }
  }, CLAIM_REFRESH_MS).unref();
}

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
      pidScope: typeof parsed.pidScope === 'string' ? parsed.pidScope : '',
      pidStart: typeof parsed.pidStart === 'string' ? parsed.pidStart : '',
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

/** The boot of this kernel and the pid namespace of this process, or '' when either cannot be read. */
function currentPidScope(): string {
  try {
    const boot = fsSync.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return `${boot} ${fsSync.readlinkSync('/proc/self/ns/pid')}`;
  } catch {
    return '';
  }
}

/** Field 22 of /proc/<pid>/stat, or '' when there is no such process or no /proc. */
function pidStartTime(pid: number): string {
  try {
    const stat = fsSync.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Counted from the last ')': the command name before it may hold spaces and parentheses.
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
  } catch {
    return '';
  }
}

/**
 * Whether the holder runs, or null when that cannot be told: a claim from another host, container or
 * boot, from a system without /proc, or from a release that did not record what this needs.
 */
function holderIsRunning(record: ClaimRecord): boolean | null {
  if (!record.pidScope || !record.pidStart || record.pidScope !== currentPidScope()) {
    return null;
  }
  return pidStartTime(record.pid) === record.pidStart;
}

/**
 * May this claim file be broken?
 *
 * Takes the PATH as well as the record because "no usable record" is not on its own an answer: it
 * is also what a claim being published on a link-less filesystem looks like for a fraction of a
 * millisecond, and treating that as debris is exactly how two processes both came to believe they
 * held the same name. An unreadable record is therefore decided by the file's own age.
 */
async function isStaleClaim(file: string, record: ClaimRecord | null): Promise<boolean> {
  if (!record) {
    try {
      const stats = await fs.stat(file);
      return Date.now() - stats.mtimeMs > CLAIM_INCOMPLETE_GRACE_MS;
    } catch {
      // Gone between the read and the stat. Nothing to honour.
      return true;
    }
  }
  const running = holderIsRunning(record);
  if (running !== null) {
    return !running;
  }
  const takenAt = Date.parse(record.takenAt);
  if (!Number.isFinite(takenAt)) {
    return true;
  }
  const touchedAt = await fs.stat(file).then(
    (stats) => stats.mtimeMs,
    () => 0,
  );
  if (Date.now() - Math.max(takenAt, touchedAt) > CLAIM_STALE_AFTER_MS) {
    return true;
  }
  return !holderMayBeAlive(record);
}

/**
 * Put the record at `file`, atomically, or report that the name is already taken.
 *
 * The claim is written to a private temp file FIRST and then link(2)ed into place, so the claim
 * file is complete the instant any other process can see it. link fails with EEXIST when the name
 * exists, which is the same exclusion `open(..., 'wx')` gives, without its window: the earlier
 * version created the file and then wrote it, and a second process that read the file inside that
 * window saw an unparseable record, called the claim stale and broke it while its holder was very
 * much alive.
 */
async function publishClaim(file: string, record: ClaimRecord): Promise<boolean> {
  const temp = path.join(path.dirname(file), `.${crypto.randomUUID()}${PUBLISH_SUFFIX}`);
  const payload = JSON.stringify(record);
  await fs.writeFile(temp, payload, { flag: 'wx' });
  try {
    await fs.link(temp, file);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (code === 'EEXIST') {
      return false;
    }
    if (!LINK_UNSUPPORTED.has(code)) {
      throw error;
    }
    // No hard links on this filesystem. Fall back to the windowed publish; CLAIM_INCOMPLETE_GRACE_MS
    // is what keeps that window from being read as debris.
    let handle;
    try {
      handle = await fs.open(file, 'wx');
    } catch (openError) {
      if ((openError as NodeJS.ErrnoException).code === 'EEXIST') {
        return false;
      }
      throw openError;
    }
    try {
      await handle.writeFile(payload);
    } finally {
      await handle.close();
    }
    return true;
  } finally {
    await fs.rm(temp, { force: true }).catch(() => undefined);
  }
}

/**
 * Remove a claim judged stale, and say whether WE are the process that removed it.
 *
 * rename(2) rather than unlink, for two reasons. It makes the break single-winner: N processes that
 * judge the same claim stale all rename the same name, exactly one succeeds and the rest get ENOENT
 * and go back to re-read, so a stale-break can no longer end with two live claims because one
 * process's delete landed after another's create. And it lets us INSPECT what we removed: if the
 * file we renamed aside is not the record we judged — a third process took the name between our
 * read and our rename — we put it back rather than stealing a live claim.
 *
 * The restore is best-effort and is the honest residual of this whole primitive; see the header.
 */
async function breakStaleClaim(file: string, judged: ClaimRecord | null): Promise<boolean> {
  const aside = `${file}.${crypto.randomUUID()}${BROKEN_SUFFIX}`;
  try {
    await fs.rename(file, aside);
  } catch {
    // ENOENT: someone else broke it first, and their fresh claim (or an empty name) is what the
    // next round will see. Any other error means we cannot write here, which is equally "we did
    // not break it".
    return false;
  }

  const moved = await readClaim(aside);
  const stolen = moved !== null && moved.token !== judged?.token && !(await isStaleClaim(aside, moved));
  if (stolen) {
    try {
      // link, not rename: it fails with EEXIST if the name has been taken again, so restoring can
      // never clobber a claim newer than the one we moved.
      await fs.link(aside, file);
    } catch {
      // The name is occupied again, or links are unavailable. The current occupant is live work
      // either way, and we lose this round.
    }
  }
  await fs.rm(aside, { force: true }).catch(() => undefined);
  return !stolen;
}

/**
 * Take the claim on `<root>/<name>`, or report that someone else holds it.
 *
 * Returns false rather than throwing when the name is held: a sweep asking "may I delete this" is
 * not in an error state when the answer is no. It DOES throw when the claim directory cannot be
 * written at all (EACCES, ENOSPC) — the caller decides what that means, and every sweep in this
 * repo treats it as "skip this candidate", never as a reason to fail.
 */
export async function acquireDirectoryClaim(root: string, name: string, operation: string): Promise<boolean> {
  const file = claimFilePath(root, name);
  await fs.mkdir(path.dirname(file), { recursive: true });

  // Bounded retries: each round either publishes our record or breaks exactly one claim we have
  // shown to be stale. A round is only ever repeated because someone else moved first, and the
  // loser of that round sees a fresh live record and gives up.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const record: ClaimRecord = {
      token: crypto.randomUUID(),
      pid: process.pid,
      hostname: os.hostname(),
      pidScope: currentPidScope(),
      pidStart: pidStartTime(process.pid),
      operation,
      takenAt: new Date().toISOString(),
    };

    if (await publishClaim(file, record)) {
      heldTokens.set(file, record.token);
      keepClaimsFresh();
      return true;
    }

    const existing = await readClaim(file);
    if (!(await isStaleClaim(file, existing))) {
      return false;
    }
    await breakStaleClaim(file, existing);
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
 *
 * The publish and break temporaries are retired here too, by age alone: they belong to no
 * directory, so `presentNames` says nothing about them, and a SIGKILL between writing one and
 * linking it into place would otherwise leave the same accumulating litter one level down.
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
    const file = path.join(directory, entry);
    if (entry.endsWith(PUBLISH_SUFFIX) || entry.endsWith(BROKEN_SUFFIX)) {
      try {
        const stats = await fs.stat(file);
        if (Date.now() - stats.mtimeMs > CLAIM_STALE_AFTER_MS) {
          await fs.rm(file, { force: true });
          removed += 1;
        }
      } catch {
        // Already gone, or not ours to remove.
      }
      continue;
    }
    if (!entry.endsWith(CLAIM_SUFFIX)) {
      continue;
    }
    const name = entry.slice(0, -CLAIM_SUFFIX.length);
    if (presentNames.has(name)) {
      continue;
    }
    if (heldTokens.has(file) || !(await isStaleClaim(file, await readClaim(file)))) {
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
