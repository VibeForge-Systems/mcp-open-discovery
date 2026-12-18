// CANONICAL credential-store crypto. This file is the single source of truth; the per-plugin
// plugins/src/<name>/src/creds-crypto.ts copies are generated from it by
// plugins/scripts/sync-shared.js. Do NOT edit the per-plugin copies directly — edit this file
// and run: node plugins/scripts/sync-shared.js. The sync is enforced by
// testing/test_shared_ts_sync.js.
//
// WHY THIS FILE EXISTS. The credentials plugin and the proxmox plugin each carried their own
// copy of this crypto. When the store moved from AES-256-CBC to authenticated AES-256-GCM, only
// the credentials copy was updated. The proxmox copy kept reading every value as CBC, so it
// split a gcm:<iv>:<tag>:<ciphertext> value on the colon, base64-decoded the literal text gcm
// into a 2-byte buffer, and handed that to createDecipheriv as an IV. Node rejected it with
// ERR_CRYPTO_INVALID_IV, surfacing as Invalid initialization vector, and EVERY proxmox tool was
// dead for EVERY credential — while the credentials plugin read the same records perfectly.
// Two implementations of one wire format is the bug; the drift was only how it showed up.
//
// Note for anyone editing the comments in this file: plugins/scripts/build-blessed-plugins.js
// scans the COMPILED output for module specifiers with a regex that does not skip comments, so
// a quoted phrase in a comment here is read as a dependency and the bundle fails to build with
// Cannot find module. Keep prose unquoted.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// DATA_DIR must be honoured, not assumed to be cwd/data. The systemd unit runs
// with WorkingDirectory=/opt/mcp-open-discovery under ProtectSystem=strict, so
// cwd is READ-ONLY and only DATA_DIR (/var/lib/mcp-open-discovery) is writable.
// Hardcoding cwd made every write here fail with EROFS on a hardened install.
export const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
export const CREDS_STORE_PATH = path.join(DATA_DIR, 'mcp_creds_store.json');
export const CREDS_KEY_PATH = path.join(DATA_DIR, 'mcp_creds_key');
export const AUDIT_LOG_PATH = path.join(DATA_DIR, 'mcp_creds_audit.log');
// The rotation journal: the NEW key, present only while a rotation is in flight or was interrupted.
// See rotateCredsStoreKey for the protocol and resolveCredsKeyFiles for how a reader uses it.
export const CREDS_KEY_NEXT_PATH = path.join(DATA_DIR, 'mcp_creds_key.next');
// One lock file honoured by every process that touches the store, reader or writer.
export const CREDS_LOCK_PATH = path.join(DATA_DIR, 'mcp_creds_store.lock');

// The fields whose values are encrypted at rest. In this module because key resolution after an
// interrupted rotation has to know which values to test, and a second list would drift.
export const CREDS_SECRET_FIELDS = ['password', 'apiKey', 'sshKey', 'oauthToken', 'certificate'] as const;

export function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

// AES-256 needs exactly 32 bytes. Buffer.from(x, 'base64') NEVER throws — it discards
// non-base64 characters and returns whatever it can — so a truncated value, or one that picked
// up a trailing newline from a systemd EnvironmentFile, silently yields a wrong-length key.
// Node then fails somewhere downstream with a message about the cipher rather than about the
// key, which is a long way from telling the operator their key is malformed.
const AES_256_KEY_BYTES = 32;

// AES-256-CBC used a 16-byte IV. Named so the legacy read path can state what it expected
// instead of letting Node reject the length with a message about the cipher.
const CBC_IV_BYTES = 16;

export function getCredsKey(): Buffer {
  if (process.env.MCP_CREDS_KEY) {
    const key = Buffer.from(process.env.MCP_CREDS_KEY, 'base64');
    if (key.length !== AES_256_KEY_BYTES) {
      throw new Error(
        `MCP_CREDS_KEY must be ${AES_256_KEY_BYTES} bytes base64-encoded, but decoded to ` +
          `${key.length}. Generate one with: openssl rand -base64 32. ` +
          `(A trailing newline or a truncated copy decodes to the wrong length without error.)`,
      );
    }
    return key;
  }

  if (!fs.existsSync(CREDS_KEY_PATH)) {
    createKeyFileExclusive();
  }
  return resolveCredsKeyFiles();
}

/**
 * The key file a reader must use, given what is on disk.
 *
 * Normally that is CREDS_KEY_PATH. While CREDS_KEY_NEXT_PATH exists a rotation is in flight or was
 * interrupted. The store on disk was written under the old key if the crash came before the
 * re-encrypted store replaced the old store, and under the new one after. The store itself says
 * which: every GCM value carries an authentication tag, and a tag that verifies under the new key
 * cannot have been written under any other (a false verify is a 2^-128 event). So ONE value that
 * verifies under the new key proves the re-encrypted store landed. Requiring EVERY value to verify
 * would be wrong: a value that is damaged, or was written under the old key by a process outside
 * the lock (an older build during a rolling upgrade), would then make recovery throw away the only
 * key every other credential is under. This needs no write, so a reader that cannot take the lock
 * still decrypts correctly; a writer then finalises the rotation under the lock
 * (finaliseInterruptedRotation).
 */
function resolveCredsKeyFiles(): Buffer {
  const current = readKeyFile(CREDS_KEY_PATH);
  if (!fs.existsSync(CREDS_KEY_NEXT_PATH)) {
    return current;
  }
  const next = readKeyFile(CREDS_KEY_NEXT_PATH);
  return rotatedStoreLanded(readCredsStoreFile(), next) ? next : current;
}

function readKeyFile(file: string): Buffer {
  const key = fs.readFileSync(file);
  if (key.length !== AES_256_KEY_BYTES) {
    throw new Error(
      `The credential key file at ${file} holds ${key.length} bytes, not ${AES_256_KEY_BYTES}. ` +
        `It was truncated or replaced; restore it from a backup. Refusing to use it, because ` +
        `encrypting under a wrong key leaves values nothing can read.`,
    );
  }
  return key;
}

/**
 * Create the key file, exactly once, even when two processes race to be first.
 *
 * The key is written to a private temporary file, fsynced, and then link(2)ed into place: link
 * fails with EEXIST if the name exists, so exactly one process publishes a key and every other one
 * reads the winner. A plain write here let two first writers each encrypt under their own key, and
 * the loser of the overwrite then held values no key on disk could read. A crash at any point
 * leaves either no key file or a complete one, never a short one.
 */
function createKeyFileExclusive(): void {
  ensureDataDir();
  const temp = writeTempFileSync(CREDS_KEY_PATH, crypto.randomBytes(AES_256_KEY_BYTES));
  try {
    publishExclusive(temp, CREDS_KEY_PATH);
  } finally {
    removeQuietly(temp);
  }
}

// Filesystems without hard links answer link(2) with one of these.
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EINVAL']);

/** Publish `temp` at `target` unless `target` exists. Returns whether this call published it. */
function publishExclusive(temp: string, target: string): boolean {
  try {
    fs.linkSync(temp, target);
    fsyncDirectory(path.dirname(target));
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (code === 'EEXIST') {
      return false;
    }
    if (!LINK_UNSUPPORTED.has(code)) {
      throw error;
    }
  }
  // No hard links here. An exclusive create still gives one winner; the bytes then land a moment
  // after the name, which CREDS_LOCK_INCOMPLETE_GRACE_MS covers for the lock file.
  let fd: number;
  try {
    fd = fs.openSync(target, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw error;
  }
  try {
    fs.writeFileSync(fd, fs.readFileSync(temp));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fsyncDirectory(path.dirname(target));
  return true;
}

// ---------------------------------------------------------------------------------------------
// Durable, atomic file replacement.
// ---------------------------------------------------------------------------------------------

// Every temporary this module creates is named <target><TEMP_MARKER><pid>-<random>, beside its
// target, so a rename never crosses a filesystem and a crashed writer's debris can be found.
const TEMP_MARKER = '.tmp-';

function writeTempFileSync(target: string, data: string | Buffer): string {
  const temp = `${target}${TEMP_MARKER}${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    removeQuietly(temp);
    throw error;
  }
  fs.closeSync(fd);
  try {
    // The create mode is filtered by the umask; this makes it exactly 0600 (no-op on Windows).
    fs.chmodSync(temp, 0o600);
  } catch {
    // best-effort; chmod is unsupported/irrelevant on some platforms
  }
  return temp;
}

/**
 * Make the directory entry changes durable: a rename is only on disk once its directory is.
 * Windows cannot open a directory and some filesystems refuse to fsync one; both are skipped,
 * because there is nothing further this process can do about them.
 */
function fsyncDirectory(directory: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(directory, 'r');
    fs.fsyncSync(fd);
  } catch {
    // unsupported here
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // already closed
      }
    }
  }
}

function removeQuietly(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    // already gone
  }
}

/**
 * Replace `target` with `data` so that a crash at any instant leaves the old file or the new one,
 * never a mix and never a truncated file: write a temporary beside it, fsync it, rename it over
 * the target (atomic on POSIX, and a replace on Windows), then fsync the directory.
 */
export function writeFileAtomicSync(target: string, data: string | Buffer): void {
  ensureDataDir();
  const temp = writeTempFileSync(target, data);
  try {
    fs.renameSync(temp, target);
  } catch (error) {
    removeQuietly(temp);
    throw error;
  }
  fsyncDirectory(path.dirname(target));
}

// ---------------------------------------------------------------------------------------------
// The store file.
// ---------------------------------------------------------------------------------------------

/**
 * ABSENT and UNREADABLE are not the same answer, and conflating them destroyed data.
 *
 * This used to return an empty store on any failure to read or parse, so a truncated write, a
 * permissions change or a half-synced file became indistinguishable from no credentials stored.
 * That is not merely a false report. It was a DATA-LOSS path: addCredential got an empty store
 * from a full one, the duplicate-id guard saw nothing, and the save wrote that empty store plus
 * one entry OVER the real file. Every stored credential gone, no error, and success returned.
 *
 * A missing file still legitimately means empty: that is a first run. A file that EXISTS and
 * cannot be understood is an error, and the only safe thing to do with it is refuse to proceed, so
 * a human looks at it before anything overwrites it. Every plugin that reads the store reads it
 * through here, so none of them can answer an unreadable store with an empty list.
 */
export function readCredsStoreFile<T extends object = Record<string, unknown>>(): T {
  if (!fs.existsSync(CREDS_STORE_PATH)) {
    return {} as T;
  }

  let raw: string;
  try {
    raw = fs.readFileSync(CREDS_STORE_PATH, 'utf8');
  } catch (error) {
    // `cause` carries the ERRNO, and the errno is the whole diagnosis: EACCES is a permissions
    // change, EISDIR is a bind mount that created a directory where the file should be, EIO is
    // failing storage. describePermissionDenial (plugins/scripts/shared-canonical.ts) matches on
    // `code` ALONE, so a caller classifying a refused read needs the original object reachable.
    throw new Error(
      `The credential store at ${CREDS_STORE_PATH} exists but could not be read: ` +
        `${error instanceof Error ? error.message : String(error)}. ` +
        `Refusing to continue — treating an unreadable store as empty would let the next write ` +
        `overwrite every credential in it.`,
      { cause: error },
    );
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    // A JSON scalar or array parses fine and would then be indexed like a record, silently
    // behaving as an empty store — the same hole by another route.
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`expected a JSON object, got ${Array.isArray(parsed) ? 'an array' : typeof parsed}`);
    }
    return parsed as T;
  } catch (error) {
    // The SyntaxError carries the byte offset of the first bad character, which distinguishes a
    // truncated write (offset at the very end) from corruption in the middle.
    throw new Error(
      `The credential store at ${CREDS_STORE_PATH} exists but is not valid JSON: ` +
        `${error instanceof Error ? error.message : String(error)}. ` +
        `Refusing to continue so the file is not overwritten. Move it aside to start fresh, ` +
        `or restore it from a backup.`,
      { cause: error },
    );
  }
}

/** Replace the store atomically. Call it only while holding the lock (withCredsLock). */
export function writeCredsStoreFile(store: object): void {
  writeFileAtomicSync(CREDS_STORE_PATH, JSON.stringify(store, null, 2));
}

/** Every encrypted value in the store, as written: the input to key resolution. */
function encryptedValues(store: object): string[] {
  const values: string[] = [];
  for (const entry of Object.values(store as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    for (const field of CREDS_SECRET_FIELDS) {
      const value = (entry as Record<string, unknown>)[field];
      if (typeof value === 'string' && value) {
        values.push(value);
      }
    }
  }
  return values;
}

/**
 * Did a rotation to `key` replace the store? True when at least one GCM value verifies under it.
 * Only a rotation to `key` writes values under `key`, so one authenticated value is proof; see
 * resolveCredsKeyFiles for why no stricter rule is safe. A store with no GCM value reads the same
 * under either key, and the answer false keeps the old one.
 */
function rotatedStoreLanded(store: object, key: Buffer): boolean {
  return encryptedValues(store).some((value) => {
    if (!value.startsWith('gcm:')) {
      return false;
    }
    try {
      decryptWith(value, key);
      return true;
    } catch {
      return false;
    }
  });
}

/** How many encrypted values in `store` do not decrypt under `key`. */
function countUnreadable(store: object, key: Buffer): number {
  let unreadable = 0;
  for (const value of encryptedValues(store)) {
    try {
      decryptWith(value, key);
    } catch {
      unreadable += 1;
    }
  }
  return unreadable;
}

// ---------------------------------------------------------------------------------------------
// The lock.
// ---------------------------------------------------------------------------------------------

/** How long a caller waits for a live holder before giving up with an error naming the lock. */
export const CREDS_LOCK_WAIT_MS = 15 * 1000;
/**
 * How long a lock is honoured when its holder cannot be shown to be alive (another host, or a pid
 * this process cannot query), and the ceiling for a holder that looks alive, against pid reuse.
 * Every operation under the lock is a few file reads and writes; a rotation of a large store takes
 * well under a second.
 */
export const CREDS_LOCK_STALE_MS = 2 * 60 * 1000;
/** A lock file with no readable record younger than this may be mid-publication; older is debris. */
export const CREDS_LOCK_INCOMPLETE_GRACE_MS = 5 * 1000;

// Answers that mean the directory cannot take a lock at all: a read-only volume or a permission
// grant without write. A reader then proceeds unlocked; a writer fails on its own write.
const LOCK_UNAVAILABLE = new Set(['EROFS', 'EACCES', 'EPERM']);

interface CredsLockRecord {
  token: string;
  pid: number;
  hostname: string;
  takenAt: number;
}

let lockDepth = 0;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readLockRecord(file: string): CredsLockRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<CredsLockRecord>;
    if (typeof parsed.token === 'string' && typeof parsed.pid === 'number' && typeof parsed.takenAt === 'number') {
      return parsed as CredsLockRecord;
    }
  } catch {
    // unreadable or absent; the caller decides by age
  }
  return null;
}

function holderMayBeAlive(record: CredsLockRecord): boolean | undefined {
  if (record.hostname !== os.hostname()) {
    return undefined;
  }
  if (record.pid === process.pid) {
    // This process does not hold the lock (lockDepth is zero when we get here), so a record naming
    // it was left behind by an earlier holder in this process that did not release.
    return false;
  }
  try {
    process.kill(record.pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ESRCH' ? false : code === 'EPERM' ? true : undefined;
  }
}

function lockIsStale(record: CredsLockRecord | null): boolean {
  if (!record) {
    try {
      return Date.now() - fs.statSync(CREDS_LOCK_PATH).mtimeMs > CREDS_LOCK_INCOMPLETE_GRACE_MS;
    } catch {
      return true;
    }
  }
  if (Date.now() - record.takenAt > CREDS_LOCK_STALE_MS) {
    return true;
  }
  return holderMayBeAlive(record) === false;
}

/**
 * Remove a lock judged stale. rename(2), not unlink: of N processes breaking the same stale lock
 * exactly one rename succeeds, and the winner can inspect what it moved. If that is not the record
 * it judged (a live process took the name in between), it is put back with link(2), which cannot
 * clobber a newer lock.
 */
function breakStaleLock(judged: CredsLockRecord | null): void {
  const aside = `${CREDS_LOCK_PATH}.stale-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.renameSync(CREDS_LOCK_PATH, aside);
  } catch {
    return;
  }
  const moved = readLockRecord(aside);
  if (moved && moved.token !== judged?.token) {
    try {
      fs.linkSync(aside, CREDS_LOCK_PATH);
    } catch {
      // The name is taken again; that holder is live and this round is lost.
    }
  }
  removeQuietly(aside);
}

/** Take the lock and return its token, or null when this directory cannot hold a lock at all. */
function acquireCredsLock(): string | null {
  try {
    ensureDataDir();
  } catch (error) {
    if (LOCK_UNAVAILABLE.has((error as NodeJS.ErrnoException).code ?? '')) {
      return null;
    }
    throw error;
  }

  const deadline = Date.now() + CREDS_LOCK_WAIT_MS;
  for (let attempt = 0; ; attempt += 1) {
    const record: CredsLockRecord = {
      token: crypto.randomBytes(16).toString('hex'),
      pid: process.pid,
      hostname: os.hostname(),
      takenAt: Date.now(),
    };
    let temp: string;
    try {
      temp = writeTempFileSync(CREDS_LOCK_PATH, JSON.stringify(record));
    } catch (error) {
      if (LOCK_UNAVAILABLE.has((error as NodeJS.ErrnoException).code ?? '')) {
        return null;
      }
      throw error;
    }
    try {
      if (publishExclusive(temp, CREDS_LOCK_PATH)) {
        return record.token;
      }
    } catch (error) {
      // The holder's finaliser removes lock temporaries, which it cannot tell from a crashed
      // process's debris; ours went with them. That only means this round was lost.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    } finally {
      removeQuietly(temp);
    }

    const holder = readLockRecord(CREDS_LOCK_PATH);
    if (lockIsStale(holder)) {
      breakStaleLock(holder);
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `The credential store is locked by another process (lock file ${CREDS_LOCK_PATH}) and it ` +
          `was not released within ${CREDS_LOCK_WAIT_MS / 1000}s. If no other process is using the ` +
          `store, the lock is released automatically once it is ${CREDS_LOCK_STALE_MS / 1000}s old.`,
      );
    }
    // Short and jittered, so waiting processes do not retry in step.
    sleepSync(Math.min(5 + attempt * 5, 50) + crypto.randomInt(10));
  }
}

function releaseCredsLock(token: string): void {
  const holder = readLockRecord(CREDS_LOCK_PATH);
  if (holder && holder.token !== token) {
    // Broken as stale and retaken while we ran; that lock is someone else's live work.
    return;
  }
  removeQuietly(CREDS_LOCK_PATH);
}

/**
 * Run `operation` holding the store lock, after finishing any rotation a crash interrupted.
 *
 * Every read-modify-write of the store, and every read that decrypts, runs inside this, in every
 * plugin that touches the store, so two writers cannot interleave their read and their write and
 * a reader cannot pair a store with the key of a rotation it raced. Re-entrant within a process.
 * Where the directory cannot take a lock at all (read-only), `operation` runs unlocked: nothing can
 * write there either, and key resolution needs no write.
 */
export function withCredsLock<T>(operation: () => T): T {
  if (lockDepth > 0) {
    lockDepth += 1;
    try {
      return operation();
    } finally {
      lockDepth -= 1;
    }
  }

  const token = acquireCredsLock();
  lockDepth += 1;
  try {
    if (token !== null) {
      finaliseInterruptedRotation();
    }
    return operation();
  } finally {
    lockDepth -= 1;
    if (token !== null) {
      releaseCredsLock(token);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Key rotation.
// ---------------------------------------------------------------------------------------------

/**
 * Remove what a crashed process left beside the store: temporaries of the store, the key, the
 * journal and the lock (any of which a SIGKILL can orphan, and one may hold a key), and lock files
 * a stale-break moved aside. Runs under the lock, so no writer is mid-write. A process that is
 * mid-acquire may lose its lock temporary to this, and simply retries. An aside is removed only
 * once it is old, because a breaker may still be inspecting it.
 */
function removeCrashedTemporaries(): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(DATA_DIR);
  } catch {
    return;
  }
  const prefixes = [CREDS_STORE_PATH, CREDS_KEY_PATH, CREDS_KEY_NEXT_PATH, CREDS_LOCK_PATH].map(
    (file) => `${path.basename(file)}${TEMP_MARKER}`,
  );
  const asidePrefix = `${path.basename(CREDS_LOCK_PATH)}.stale-`;
  for (const entry of entries) {
    const file = path.join(DATA_DIR, entry);
    if (prefixes.some((prefix) => entry.startsWith(prefix))) {
      removeQuietly(file);
    } else if (entry.startsWith(asidePrefix)) {
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > CREDS_LOCK_INCOMPLETE_GRACE_MS) {
          removeQuietly(file);
        }
      } catch {
        // already gone
      }
    }
  }
}

/**
 * Complete or undo a rotation a crash interrupted. Runs under the lock, so no writer is mid-flight
 * and every temporary present is debris (one may hold a key, so it must not linger).
 *
 * The journal exists. If the re-encrypted store landed (rotatedStoreLanded), the new key is
 * promoted; otherwise the store was never replaced and the new key is set aside. NO KEY FILE IS
 * DELETED on this path, because recovery runs after something already went wrong and a value
 * under the other key may still exist: a discarded journal is renamed to
 * mcp_creds_key.next.discarded-<time>, and before a promotion the old key is hard-linked to
 * mcp_creds_key.superseded-<time> (a link, so mcp_creds_key itself never goes missing, even for an
 * instant). Values the promoted key cannot read are counted on stderr, so the operator knows to
 * look at the preserved file. Both names hold a key and are as sensitive as the key file.
 */
export function finaliseInterruptedRotation(): void {
  removeCrashedTemporaries();
  if (process.env.MCP_CREDS_KEY || !fs.existsSync(CREDS_KEY_NEXT_PATH)) {
    return;
  }
  const next = readKeyFile(CREDS_KEY_NEXT_PATH);
  const store = readCredsStoreFile();
  const stamp = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  if (rotatedStoreLanded(store, next)) {
    const superseded = `${CREDS_KEY_PATH}.superseded-${stamp}`;
    if (fs.existsSync(CREDS_KEY_PATH)) {
      try {
        fs.linkSync(CREDS_KEY_PATH, superseded);
      } catch (error) {
        if (!LINK_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? '')) {
          throw error;
        }
        writeFileAtomicSync(superseded, fs.readFileSync(CREDS_KEY_PATH));
      }
    }
    fs.renameSync(CREDS_KEY_NEXT_PATH, CREDS_KEY_PATH);
    const unreadable = countUnreadable(store, next);
    if (unreadable > 0) {
      console.error(
        `[credentials] An interrupted key rotation was completed, but ${unreadable} stored value(s) ` +
          `do not decrypt under the new key. The previous key is preserved at ${superseded}.`,
      );
    }
  } else {
    fs.renameSync(CREDS_KEY_NEXT_PATH, `${CREDS_KEY_NEXT_PATH}.discarded-${stamp}`);
  }
  fsyncDirectory(DATA_DIR);
}

/**
 * Re-encrypt the store under a fresh key, in an order that survives a crash at any instant.
 *
 *   1. Write the new key to the journal, CREDS_KEY_NEXT_PATH (atomic).
 *        Crash before or during: the store and the key are untouched.
 *   2. Replace the store with the re-encrypted one (atomic).
 *        Crash before: the journal exists and the store is under the OLD key; it is discarded.
 *   3. Rename the journal over CREDS_KEY_PATH (atomic).
 *        Crash before: the journal exists and the store is under the NEW key; it is promoted.
 *
 * In every window a reader resolves the right key from what is on disk (resolveCredsKeyFiles),
 * and the next locked operation finalises (finaliseInterruptedRotation). The old order wrote the
 * key first and the store second, so a crash between them left every credential under a key that
 * was no longer on disk.
 *
 * `reencrypt` receives the old and new keys and returns the store to write. Must be called inside
 * withCredsLock.
 */
export function rotateCredsStoreKey(reencrypt: (oldKey: Buffer, newKey: Buffer) => object): void {
  if (lockDepth === 0) {
    throw new Error('rotateCredsStoreKey must run inside withCredsLock');
  }
  const oldKey = getCredsKey();
  const newKey = crypto.randomBytes(AES_256_KEY_BYTES);
  const rotated = reencrypt(oldKey, newKey);
  writeFileAtomicSync(CREDS_KEY_NEXT_PATH, newKey);
  writeCredsStoreFile(rotated);
  fs.renameSync(CREDS_KEY_NEXT_PATH, CREDS_KEY_PATH);
  fsyncDirectory(DATA_DIR);
}

// AES-256-GCM (authenticated) with a version prefix so ciphertext tampering is detected.
// Format: gcm:<iv_b64>:<authTag_b64>:<ciphertext_b64>. Base64 contains no ':', so split is safe.
export function encryptWith(text: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let encrypted = cipher.update(text, 'utf8', 'base64');
  encrypted += cipher.final('base64');
  const authTag = cipher.getAuthTag();
  return `gcm:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted}`;
}

export function encrypt(text: string): string {
  return encryptWith(text, getCredsKey());
}

export function decryptWith(data: string, key: Buffer): string {
  // New authenticated format.
  if (data.startsWith('gcm:')) {
    const [, ivB64, tagB64, ciphertext] = data.split(':');
    if (!ivB64 || !tagB64 || ciphertext === undefined) {
      throw new Error('Invalid encrypted data format');
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    let plain = decipher.update(ciphertext, 'base64', 'utf8');
    plain += decipher.final('utf8'); // throws if the auth tag does not verify (tamper detected)
    return plain;
  }

  // Legacy AES-256-CBC format (iv_b64:ciphertext_b64) — read for back-compat; values are
  // re-encrypted as GCM on the next write/rotate. No re-entry required.
  //
  // This branch used to be a CATCH-ALL: anything without a gcm: prefix was assumed to be CBC.
  // Because Buffer.from(x, 'base64') never throws, a value in neither format decoded to some
  // arbitrary length and createDecipheriv rejected it with Node's verbatim
  // Invalid initialization vector — a message describing this fallback's assumption rather
  // than the actual fault. So: validate the shape here and say what was actually wrong.
  const parts = data.split(':');
  if (parts.length < 2 || parts[0] === undefined) {
    throw new Error(
      'Unrecognised credential format: expected `gcm:<iv>:<tag>:<ciphertext>` (current) or ' +
        '`<iv>:<ciphertext>` (legacy CBC), but the value contains no separator. ' +
        'This value was not written by this store.',
    );
  }
  const iv = Buffer.from(parts[0], 'base64');
  if (iv.length !== CBC_IV_BYTES) {
    throw new Error(
      `Unrecognised credential format: no \`gcm:\` prefix, so this was read as legacy CBC, but ` +
        `its first segment decodes to ${iv.length} bytes rather than ${CBC_IV_BYTES}. ` +
        `The value is in neither supported format — it is not merely encrypted with a ` +
        `different key, which would fail later with a decrypt error instead. Check that ` +
        `DATA_DIR resolves to the same store this credential was written to.`,
    );
  }
  const encrypted = parts.slice(1).join(':');
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  let plain = decipher.update(encrypted, 'base64', 'utf8');
  plain += decipher.final('utf8');
  return plain;
}

export function decrypt(data: string): string {
  return decryptWith(data, getCredsKey());
}
