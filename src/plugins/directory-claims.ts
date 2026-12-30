import crypto from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { setTimeout as sleep } from 'timers/promises';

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
//   * BREAKING a stale claim is exclusive per record. Judging a claim and removing it are separate
//     steps and several processes can judge the same one, so the breaker first takes a marker named
//     after the record it judged, reads the claim again, and removes it only if it is still that
//     record and still stale (see breakStaleClaim).
//   * What stays open: a holder or breaker that is alive but cannot be shown to be (no /proc, or
//     another container) and has been still for CLAIM_STALE_AFTER_MS; on a filesystem without hard
//     links, a publish that stalls for CLAIM_INCOMPLETE_GRACE_MS; and an older build without markers
//     on the same root. A claim taken in the way is then noticed and put back, but a third process
//     can take the name while it is away. Do not build anything on this that is unsafe when two
//     processes act at once.
//
// THE CLAIM FILE IS NOT A SECURITY BOUNDARY. It serialises cooperating instances of THIS service
// against each other. Anything that can write into the root can also just delete the directory.
// The security property — never delete outside the root — is assertContainedIn at the delete site,
// and it is not weakened or replaced by anything here.

/** Directory, inside the root it protects, that holds the claim files. */
export const CLAIMS_DIR_NAME = '.claims';

const CLAIM_SUFFIX = '.claim';

/** Fully-written record waiting to be link()ed into place, a claim renamed aside, and a breaker's marker. */
const PUBLISH_SUFFIX = '.publishing';
const BROKEN_SUFFIX = '.broken';
const BREAKING_SUFFIX = '.breaking';

/** Rounds one acquire makes, and the pause after a round in which another process was breaking the claim. */
const ACQUIRE_ATTEMPTS = 5;
const BREAK_WAIT_MS = 20;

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

type ClaimState = 'held' | 'stale' | 'absent';

/** What a failed stat of a claim says. Only ENOENT shows that it is gone; nothing shows it is stale. */
const stateWithoutStat = (error: unknown): ClaimState =>
  (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'held';

/**
 * May this claim file be broken? Only when it is 'stale'.
 *
 * Takes the PATH as well as the record because "no usable record" is not on its own an answer: it
 * is also what a claim being published on a link-less filesystem looks like for a fraction of a
 * millisecond, and treating that as debris is exactly how two processes both came to believe they
 * held the same name. An unreadable record is therefore decided by the file's own age.
 *
 * An absent file is NOT stale. It was released after the failed publish, the name is free, and the
 * next publish settles who gets it. Breaking it would rename whatever is at the path by then, which
 * can be a claim another process has just taken.
 */
async function judgeClaim(file: string, record: ClaimRecord | null): Promise<ClaimState> {
  if (record) {
    const running = holderIsRunning(record);
    if (running !== null) {
      return running ? 'held' : 'stale';
    }
  }
  let touchedAt: number;
  try {
    touchedAt = (await fs.stat(file)).mtimeMs;
  } catch (error) {
    return stateWithoutStat(error);
  }
  if (!record) {
    return Date.now() - touchedAt > CLAIM_INCOMPLETE_GRACE_MS ? 'stale' : 'held';
  }
  const takenAt = Date.parse(record.takenAt);
  if (!Number.isFinite(takenAt) || Date.now() - Math.max(takenAt, touchedAt) > CLAIM_STALE_AFTER_MS) {
    return 'stale';
  }
  return holderMayBeAlive(record) ? 'held' : 'stale';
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

/** The marker a process holds while it breaks one given record. Hashed: a token is read from a file. */
function breakMarkerPath(file: string, judged: ClaimRecord | null): string {
  const id = crypto
    .createHash('sha256')
    .update(JSON.stringify([path.basename(file), judged?.token ?? null]))
    .digest('hex')
    .slice(0, 32);
  return path.join(path.dirname(file), `.${id}${BREAKING_SUFFIX}`);
}

/**
 * Remove the claim at `file` that was judged stale, and say whether WE are the process that did.
 *
 * If every process acted on its own judgement, a slow one would remove the claim a fast one had
 * already put in the stale one's place. So the right to remove a given record is itself exclusive:
 * the breaker takes the marker for that record, reads the claim AGAIN, and removes it only if it is
 * still that record and still stale. A crashed holder does not release its claim and nobody else may
 * remove it, so it cannot change between the second read and the removal.
 *
 * A breaker can crash too. Its marker is an ordinary claim record, so it goes stale by the same rules
 * and is broken by the same steps, under a marker of its own.
 *
 * The removal is a rename(2), not an unlink, for the cases the header lists as open: what was moved
 * is inspected, and a record other than the judged one is put back without clobbering a newer claim.
 */
async function breakStaleClaim(file: string, judged: ClaimRecord | null): Promise<boolean> {
  const marker = breakMarkerPath(file, judged);
  const own = newClaimRecord('breaking a stale claim');
  if (!(await publishClaim(marker, own))) {
    const breaker = await readClaim(marker);
    if ((await judgeClaim(marker, breaker)) === 'stale') {
      await breakStaleClaim(marker, breaker);
    }
    return false;
  }

  try {
    const current = await readClaim(file);
    if (current?.token !== judged?.token || (await judgeClaim(file, current)) !== 'stale') {
      return false;
    }
    const aside = `${file}.${crypto.randomUUID()}${BROKEN_SUFFIX}`;
    try {
      await fs.rename(file, aside);
    } catch {
      // Gone, or we cannot write here. Either way we did not break it.
      return false;
    }
    const moved = await readClaim(aside);
    const removed = moved?.token === judged?.token;
    if (!removed) {
      await putBack(aside, file, moved);
    }
    await fs.rm(aside, { force: true }).catch(() => undefined);
    return removed;
  } finally {
    await removeOwnClaim(marker, own.token).catch(() => undefined);
  }
}

/** Return a claim that was moved aside to its name, unless the name has been taken again. */
async function putBack(aside: string, file: string, moved: ClaimRecord | null): Promise<void> {
  try {
    await fs.link(aside, file);
  } catch {
    if (moved) {
      // The name is taken, or there are no hard links here; publishClaim refuses the first and
      // handles the second. If it fails, the holder finds its claim gone when it releases it.
      await publishClaim(file, moved).catch(() => false);
    }
  }
}

/** Remove the record at `file` if it is still the one `token` names. */
async function removeOwnClaim(file: string, token: string): Promise<void> {
  // Anything else means ours was broken as stale while we ran. The name is then free or someone
  // else's live work, and a free name can be taken before an unlink reaches it, so leave both alone.
  if ((await readClaim(file))?.token === token) {
    await fs.rm(file, { force: true });
  }
}

function newClaimRecord(operation: string): ClaimRecord {
  return {
    token: crypto.randomUUID(),
    pid: process.pid,
    hostname: os.hostname(),
    pidScope: currentPidScope(),
    pidStart: pidStartTime(process.pid),
    operation,
    takenAt: new Date().toISOString(),
  };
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

  // Bounded: a round is repeated only when the name turned out to be free, or a stale claim is being
  // broken by us or by someone else. A live record ends it.
  for (let attempt = 0; attempt < ACQUIRE_ATTEMPTS; attempt += 1) {
    const record = newClaimRecord(operation);
    if (await publishClaim(file, record)) {
      heldTokens.set(file, record.token);
      keepClaimsFresh();
      return true;
    }

    const existing = await readClaim(file);
    const state = await judgeClaim(file, existing);
    if (state === 'held') {
      return false;
    }
    if (state === 'stale' && !(await breakStaleClaim(file, existing))) {
      await sleep(BREAK_WAIT_MS);
    }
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
  await removeOwnClaim(file, token);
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
    // A marker is left only by a breaker that crashed, and belongs to no directory either.
    const isMarker = entry.endsWith(BREAKING_SUFFIX);
    if (!isMarker && !entry.endsWith(CLAIM_SUFFIX)) {
      continue;
    }
    if (heldTokens.has(file) || (!isMarker && presentNames.has(entry.slice(0, -CLAIM_SUFFIX.length)))) {
      continue;
    }
    try {
      // Not a plain delete: the claim may have been broken and retaken since it was judged.
      const record = await readClaim(file);
      if ((await judgeClaim(file, record)) === 'stale' && (await breakStaleClaim(file, record))) {
        removed += 1;
      }
    } catch {
      // A claim file we cannot remove is a byte of litter, not a boot failure.
    }
  }
  return removed;
}
