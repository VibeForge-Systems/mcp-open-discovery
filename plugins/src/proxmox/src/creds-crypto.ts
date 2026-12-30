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
export type CredsSecretField = (typeof CREDS_SECRET_FIELDS)[number];

/**
 * Create DATA_DIR when it is missing, readable by this account only. A directory that is already
 * there keeps the mode its operator gave it.
 */
export function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  }
}

// AES-256 needs exactly 32 bytes.
const AES_256_KEY_BYTES = 32;

// 32 bytes in base64, in either alphabet. Buffer.from(x, 'base64') never throws: it drops what is not
// base64 and returns the rest, so without this a damaged value would be used as some other key.
const BASE64_KEY = /^[A-Za-z0-9+/_-]{43}=?$/;

/**
 * The key from MCP_CREDS_KEY, or undefined when it is not set. Throws on a value that is not exactly
 * one key. White space around it is allowed, because an environment file often leaves some. The
 * plugins call this when they start, so that a bad value is reported then and not at the first use.
 */
export function credsKeyFromEnvironment(): Buffer | undefined {
  const value = process.env.MCP_CREDS_KEY;
  if (!value) {
    return undefined;
  }
  if (!BASE64_KEY.test(value.trim())) {
    throw new Error(
      `MCP_CREDS_KEY must be ${AES_256_KEY_BYTES} bytes base64-encoded and nothing else: 43 or 44 characters, ` +
        `without quotes or spaces inside. This value has ${value.trim().length} characters and decoded to ` +
        `${Buffer.from(value, 'base64').length} bytes. Generate one with: openssl rand -base64 32.`,
    );
  }
  return Buffer.from(value.trim(), 'base64');
}

export function getCredsKey(): Buffer {
  const fromEnvironment = credsKeyFromEnvironment();
  if (fromEnvironment) {
    return fromEnvironment;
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
 * which: every value carries an authentication tag, and a tag that verifies under the new key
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

const warnedKeyFiles = new Set<string>();

/**
 * Say so, once per process and file, when a key file is open to other accounts. It is a warning and
 * not a refusal: a key restored from a backup with the wrong mode is still the only key that reads
 * the store. Windows has no such modes, so there is nothing to check there.
 */
function warnIfKeyFileIsExposed(file: string, stats: fs.Stats): void {
  if (process.platform === 'win32' || warnedKeyFiles.has(file)) {
    return;
  }
  const problems: string[] = [];
  if ((stats.mode & 0o077) !== 0) {
    problems.push(`its mode is 0${(stats.mode & 0o777).toString(8)}, so other accounts may open it`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && uid !== 0 && stats.uid !== 0 && stats.uid !== uid) {
    problems.push(`it belongs to uid ${stats.uid}, not to this process (uid ${uid})`);
  }
  if (problems.length === 0) {
    return;
  }
  warnedKeyFiles.add(file);
  console.error(
    `[credentials] WARNING: the credential key file ${file} is not private: ${problems.join('; ')}. ` +
      `Anyone who can read it can decrypt every stored credential. Set its owner and mode 0600, and ` +
      `rotate the key if another account may have read it.`,
  );
}

function readKeyFile(file: string): Buffer {
  const fd = fs.openSync(file, 'r');
  let key: Buffer;
  try {
    warnIfKeyFileIsExposed(file, fs.fstatSync(fd));
    key = fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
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
const TEMP_NAME = /\.tmp-\d+-[0-9a-f]{12}$/;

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
 *
 * The file is in one of two formats; see the section on record protection. The store returned
 * remembers which, and writeCredsStoreFile writes it back in the same one.
 */
export function readCredsStoreFile<T extends object = Record<string, unknown>>(): T {
  if (!fs.existsSync(CREDS_STORE_PATH)) {
    return Object.create(null) as T;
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
    const content = JSON.parse(raw) as unknown;
    const bound = isBoundStoreFile(content);
    const parsed = bound ? content[1] : content;
    // A JSON scalar or array parses fine and would then be indexed like a record, silently
    // behaving as an empty store — the same hole by another route.
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`expected a JSON object, got ${Array.isArray(parsed) ? 'an array' : typeof parsed}`);
    }
    // No prototype, so an id such as constructor names a record or nothing, never something every
    // object inherits. Look records up with ownCredsEntry all the same.
    const store = Object.assign(bound ? newBoundCredsStore() : (Object.create(null) as object), parsed);
    if (!bound) {
      // The migration stores the settings as fields, and a bound record is used exactly as written.
      for (const entry of Object.values(store)) {
        adoptLegacyNotesMarkers(entry);
      }
    }
    return store as T;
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

/** The record stored under exactly this id, or undefined. The only way to look a caller's id up. */
export function ownCredsEntry<V>(store: Record<string, V>, id: string): V | undefined {
  const entry = Object.hasOwn(store, id) ? store[id] : undefined;
  return entry && typeof entry === 'object' ? entry : undefined;
}

/** Every record with its id. A value that is not a record, in a file edited by hand, is passed over. */
export function credsEntries<V>(store: Record<string, V>): [string, V][] {
  return Object.entries(store).filter(([, entry]) => Boolean(entry) && typeof entry === 'object');
}

// ---------------------------------------------------------------------------------------------
// Where a secret is sent. The credentials plugin protects it and the proxmox plugin uses it, so both
// take it from here.
// ---------------------------------------------------------------------------------------------

export const PROXMOX_PORT = 8006;

/** Whether a record says it is for Proxmox, by the word in its id or its notes. */
export function saysProxmox(id: string, notes: unknown): boolean {
  return id.toLowerCase().includes('proxmox') || (typeof notes === 'string' && notes.toLowerCase().includes('proxmox'));
}

/** The port written in a url. The URL class cannot tell: it drops a port that is the default one. */
export function statedPort(url: string): number | undefined {
  const port = url.trim().match(/^[a-z][a-z0-9+.-]*:[\\/]*[^\\/?#]*:(\d+)(?:[\\/?#]|$)/i)?.[1];
  return port === undefined ? undefined : Number(port);
}

/**
 * Scheme, host and port a record's secret is sent to; undefined without a url. A url with no port
 * means the Proxmox port on a record that says it is for Proxmox, and the default port on any other.
 */
export function credsDestination(id: string, entry: { url?: unknown; notes?: unknown }): string | undefined {
  if (typeof entry.url !== 'string' || !entry.url) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(entry.url);
  } catch {
    // Not quoted, because it may hold anything.
    return 'unreadable';
  }
  const port = statedPort(entry.url) ?? (saysProxmox(id, entry.notes) ? PROXMOX_PORT : undefined);
  const isDefault = port === undefined || (url.protocol === 'https:' && port === 443);
  return `${url.protocol}//${url.hostname}${isDefault ? '' : `:${port}`}`;
}

interface NotesMarkerFields {
  notes?: unknown;
  realm?: unknown;
  verify_ssl?: unknown;
}

/** The settings that older versions read out of the free-text notes. */
export function legacyNotesMarkers(notes: unknown): { realm?: string; verify_ssl?: false } {
  if (typeof notes !== 'string') {
    return {};
  }
  const realm = notes.match(/realm:([^,]+)/i)?.[1]?.trim();
  return {
    ...(realm ? { realm } : {}),
    ...(notes.toLowerCase().includes('verify_ssl:false') ? { verify_ssl: false as const } : {}),
  };
}

/**
 * Turn a legacy notes marker into the real field, where the field is unset.
 *
 * Realm and verify_ssl were once read from the notes at the moment of use. They are fields now, and
 * nothing reads the notes for settings except this function, which every load of the store goes
 * through. So an old record keeps working, and every tool shows the setting that applies. The next
 * write of the store saves the fields.
 *
 * It must never act on notes written today, or a change to free text could turn certificate
 * verification off. The credentials store therefore pins both fields on every record it writes
 * whose notes hold a marker (pinNotesMarkers), and a set field always wins here.
 */
function adoptLegacyNotesMarkers(entry: unknown): void {
  if (!entry || typeof entry !== 'object') {
    return;
  }
  const fields = entry as NotesMarkerFields;
  const markers = legacyNotesMarkers(fields.notes);
  if (!fields.realm && markers.realm !== undefined) {
    fields.realm = markers.realm;
  }
  if (typeof fields.verify_ssl !== 'boolean' && markers.verify_ssl !== undefined) {
    fields.verify_ssl = markers.verify_ssl;
  }
}

/**
 * Give a record about to be written explicit values for whatever its notes seem to set, so the
 * notes stay text. Returns the names of the fields it had to set.
 */
export function pinNotesMarkers(entry: {
  notes?: unknown;
  realm?: string | undefined;
  verify_ssl?: boolean | undefined;
}): string[] {
  const markers = legacyNotesMarkers(entry.notes);
  const pinned: string[] = [];
  if (!entry.realm && markers.realm !== undefined) {
    entry.realm = 'pam';
    pinned.push('realm');
  }
  if (typeof entry.verify_ssl !== 'boolean' && markers.verify_ssl !== undefined) {
    entry.verify_ssl = true;
    pinned.push('verify_ssl');
  }
  return pinned;
}

/** Replace the store atomically, in its own format. Call it only while holding the lock (withCredsLock). */
export function writeCredsStoreFile(store: object): void {
  const content = isBoundCredsStore(store) ? [BOUND_STORE_FORMAT, store] : store;
  writeFileAtomicSync(CREDS_STORE_PATH, JSON.stringify(content, null, 2));
}

/**
 * Did a rotation to `key` replace the store? True when at least one value or record verifies under it.
 * Only a rotation to `key` writes anything under `key`, so one is proof; see resolveCredsKeyFiles for
 * why no stricter rule is safe. A store with nothing to verify reads the same under either key, and the
 * answer false keeps the old one.
 */
function rotatedStoreLanded(store: object, key: Buffer): boolean {
  const records = credsEntries(store as Record<string, StoredRecord>);
  if (isBoundCredsStore(store)) {
    return records.some(([id, entry]) => credsRecordIsIntact(store, id, entry, key));
  }
  return records.some(([id, entry]) => secretFieldsOf(entry).some((field) => opens(store, id, entry, field, key)));
}

/** How many encrypted values in `store` do not decrypt under `key`. */
function countUnreadable(store: object, key: Buffer): number {
  let unreadable = 0;
  for (const [id, entry] of credsEntries(store as Record<string, StoredRecord>)) {
    unreadable += secretFieldsOf(entry).filter((field) => !opens(store, id, entry, field, key)).length;
  }
  return unreadable;
}

function secretFieldsOf(entry: StoredRecord): CredsSecretField[] {
  return CREDS_SECRET_FIELDS.filter((field) => typeof entry[field] === 'string' && entry[field]);
}

function opens(store: object, id: string, entry: StoredRecord, field: CredsSecretField, key: Buffer): boolean {
  try {
    openCredsSecret(store, id, entry, field, key);
    return true;
  } catch {
    return false;
  }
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
/** A lock file with no usable record younger than this may be mid-publication; older is debris. */
export const CREDS_LOCK_INCOMPLETE_GRACE_MS = 5 * 1000;
/** How far ahead of this clock the time in a lock record may be. Hosts sharing a store differ a little. */
export const CREDS_LOCK_SKEW_MS = 5 * 1000;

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

/**
 * May the lock file `file`, last read as `record`, be broken?
 *
 * An absent file is NOT stale. It was released between the failed publish and the read, the name is
 * free, and the next publish settles who gets it. Calling it stale would send the caller on to
 * rename whatever is at the path by then, which can be a lock another process has just taken. A file
 * that cannot be examined for any other reason has not been shown to be stale either.
 *
 * A record dated further ahead than CREDS_LOCK_SKEW_MS would never grow old, so its date is not used.
 * The age of the file decides instead, as for a file with no record. It is not broken at once: another
 * host whose clock is wrong may hold it, and no operation holds the lock for as long as the grace.
 */
function lockIsStale(file: string, record: CredsLockRecord | null): boolean {
  const age = record ? Date.now() - record.takenAt : undefined;
  if (age === undefined || age < -CREDS_LOCK_SKEW_MS) {
    try {
      // The file can be dated ahead as well. The distance counts, in either direction.
      if (Math.abs(Date.now() - fs.statSync(file).mtimeMs) > CREDS_LOCK_INCOMPLETE_GRACE_MS) {
        return true;
      }
    } catch {
      return false;
    }
  } else if (age > CREDS_LOCK_STALE_MS) {
    return true;
  }
  return record !== null && holderMayBeAlive(record) === false;
}

// A process breaking a stale lock holds <lock>.break-<id>, where <id> names the one record it may
// remove. The record's token is hashed, because it is read from a file and must not shape a path.
const BREAK_MARKER = '.break-';

function breakMarkerPath(file: string, judged: CredsLockRecord | null): string {
  const id = crypto
    .createHash('sha256')
    .update(JSON.stringify([path.basename(file), judged?.token ?? null]))
    .digest('hex')
    .slice(0, 32);
  return `${CREDS_LOCK_PATH}${BREAK_MARKER}${id}`;
}

/**
 * Remove the lock at `file` that was judged stale. Returns whether this call removed it.
 *
 * Judging a lock and removing it are separate steps, and several processes can judge the same one.
 * If each then acted on its own judgement, a slow one would remove the lock the fast one had already
 * replaced it with. So the right to remove a given record is itself exclusive: the breaker takes the
 * marker for that record, reads the lock AGAIN, and removes it only if it is still that record and
 * still stale. A crashed holder does not release its lock and nobody else may remove it, so it cannot
 * change between that second read and the removal.
 *
 * A breaker can crash too. Its marker is an ordinary lock record, so it goes stale by the same rules
 * and is broken by the same steps, under a marker of its own.
 *
 * What stays open needs a process that is alive but outran CREDS_LOCK_STALE_MS, as holder or as
 * breaker, or a build without markers on the same store. For those the removal is a rename(2), not an
 * unlink: a record other than the judged one is noticed and put back without clobbering a newer lock,
 * though a third process can take the name while it is away.
 */
function breakStaleLock(file: string, judged: CredsLockRecord | null): boolean {
  const marker = breakMarkerPath(file, judged);
  const own = newLockRecord();
  if (!publishLockRecord(writeTempFileSync(CREDS_LOCK_PATH, JSON.stringify(own)), marker)) {
    const breaker = readLockRecord(marker);
    if (lockIsStale(marker, breaker)) {
      breakStaleLock(marker, breaker);
    }
    return false;
  }

  try {
    const current = readLockRecord(file);
    if (current?.token !== judged?.token || !lockIsStale(file, current)) {
      return false;
    }
    const aside = `${CREDS_LOCK_PATH}.stale-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    try {
      fs.renameSync(file, aside);
    } catch {
      return false;
    }
    const removed = readLockRecord(aside)?.token === judged?.token;
    if (!removed) {
      try {
        publishExclusive(aside, file);
      } catch {
        // It cannot be put back. Its holder finds the lock gone when it releases.
      }
    }
    removeQuietly(aside);
    return removed;
  } finally {
    releaseLockRecord(marker, own.token);
  }
}

function newLockRecord(): CredsLockRecord {
  return {
    token: crypto.randomBytes(16).toString('hex'),
    pid: process.pid,
    hostname: os.hostname(),
    takenAt: Date.now(),
  };
}

/** Publish the record in `temp` at `file` unless the name is taken, and remove `temp` either way. */
function publishLockRecord(temp: string, file: string): boolean {
  try {
    return publishExclusive(temp, file);
  } catch (error) {
    // The holder's finaliser removes lock temporaries, which it cannot tell from a crashed
    // process's debris; ours went with them. That only means this round was lost.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
    return false;
  } finally {
    removeQuietly(temp);
  }
}

/** What one try for the lock came to. The token is null where the directory cannot hold a lock at all. */
type LockAttempt = { token: string | null } | { retryNow: boolean };

function tryCredsLock(): LockAttempt {
  const record = newLockRecord();
  let temp: string;
  try {
    ensureDataDir();
    temp = writeTempFileSync(CREDS_LOCK_PATH, JSON.stringify(record));
  } catch (error) {
    if (LOCK_UNAVAILABLE.has((error as NodeJS.ErrnoException).code ?? '')) {
      return { token: null };
    }
    throw error;
  }
  if (publishLockRecord(temp, CREDS_LOCK_PATH)) {
    return { token: record.token };
  }
  const holder = readLockRecord(CREDS_LOCK_PATH);
  return {
    retryNow: lockIsStale(CREDS_LOCK_PATH, holder) && breakStaleLock(CREDS_LOCK_PATH, holder),
  };
}

/** Remove the record at `file` if it is still the one `token` names. */
function releaseLockRecord(file: string, token: string): void {
  // Anything else means ours was broken as stale while we ran. The name is then free or someone
  // else's live work, and a free name can be taken before an unlink reaches it, so leave both alone.
  if (readLockRecord(file)?.token === token) {
    removeQuietly(file);
  }
}

/**
 * Run `operation` holding the store lock, after finishing any rotation a crash interrupted.
 *
 * Every read-modify-write of the store, and every read that decrypts, runs inside this, in every
 * plugin that touches the store, so two writers cannot interleave their read and their write and
 * a reader cannot pair a store with the key of a rotation it raced. Re-entrant within a process.
 * Where the directory cannot take a lock at all (read-only), `operation` runs unlocked: nothing can
 * write there either, and key resolution needs no write.
 *
 * Only the wait for another process is asynchronous. From the moment the lock is taken until it is
 * released nothing here yields, and `operation` must not either: a second caller in this process would
 * find a lock that names its own process and no operation running, which is what a crash leaves, and
 * would break it. So the attempt and the operation are in one turn, and a promise is refused.
 */
export async function withCredsLock<T>(operation: () => T): Promise<T> {
  if (lockDepth > 0) {
    return runLocked(operation);
  }
  const deadline = Date.now() + CREDS_LOCK_WAIT_MS;
  for (let attempt = 0; ; attempt += 1) {
    const result = tryCredsLock();
    if ('token' in result) {
      const { token } = result;
      try {
        return runLocked(() => {
          if (token !== null) {
            finaliseInterruptedRotation();
          }
          return operation();
        });
      } finally {
        if (token !== null) {
          releaseLockRecord(CREDS_LOCK_PATH, token);
        }
      }
    }
    if (result.retryNow) {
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
    const pause = Math.min(5 + attempt * 5, 50) + crypto.randomInt(10);
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}

function runLocked<T>(operation: () => T): T {
  lockDepth += 1;
  try {
    const result = operation();
    if (result instanceof Promise) {
      result.catch(() => undefined);
      throw new Error('An operation under the credential store lock must not be asynchronous');
    }
    return result;
  } finally {
    lockDepth -= 1;
  }
}

// ---------------------------------------------------------------------------------------------
// Key rotation.
// ---------------------------------------------------------------------------------------------

/**
 * Remove what a crashed process left beside the store: temporaries of the store, the key, the
 * journal and the lock (any of which a SIGKILL can orphan, and one may hold a key), and what a
 * stale-break left: a lock file moved aside, and the breaker's marker. Runs under the lock, so no
 * writer is mid-write. A process that is mid-acquire may lose its lock temporary to this, and simply
 * retries. An aside or a marker is removed only once it is old, because a breaker may still be using
 * it. One that is merely slow loses nothing: the lock is held, so its second read finds a live record.
 */
function removeCrashedTemporaries(): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(DATA_DIR);
  } catch {
    return;
  }
  // By the start of the name and its end, because a preserved key or a backup of the store is written
  // through a temporary too, and its name goes on after that of the file it was made from.
  const names = [CREDS_STORE_PATH, CREDS_KEY_PATH, CREDS_LOCK_PATH].map((file) => path.basename(file));
  const breakPrefixes = ['.stale-', BREAK_MARKER].map((marker) => `${path.basename(CREDS_LOCK_PATH)}${marker}`);
  for (const entry of entries) {
    const file = path.join(DATA_DIR, entry);
    if (TEMP_NAME.test(entry) && names.some((name) => entry.startsWith(`${name}.`))) {
      removeQuietly(file);
    } else if (breakPrefixes.some((prefix) => entry.startsWith(prefix))) {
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

// ---------------------------------------------------------------------------------------------
// Record protection. The store has two formats, and every version of this module reads both.
//
//   plain   The file is an object of records. Each secret is gcm:<iv>:<tag>:<ciphertext>, which says
//           that the value was written under this key, not which record it belongs to.
//   bound   The file is an array: BOUND_STORE_FORMAT, then the object of records. Each secret is
//           gcm2:<iv>:<tag>:<ciphertext> and is tied to its id, field and type. Each record has a mac
//           over all of its fields and its id, so a change to any of them outside the server shows.
//
// A plain store stays plain until an operator runs the migration (scripts/creds-store.js), because
// the plugins that share the store are installed one by one and an older one cannot read a bound store.
// The bound file is an array for that reason: older versions refuse a store that is not an object, and
// refuse it before they write.
//
// What the mac does not show: a record that was removed, or a whole record or file put back from an
// older copy under the same key. Rotating the key makes older copies useless.
// ---------------------------------------------------------------------------------------------

const BOUND_STORE_FAMILY = 'mcp-od-creds-store/';
export const BOUND_STORE_FORMAT = `${BOUND_STORE_FAMILY}2`;

const boundStores = new WeakSet<object>();

type StoredRecord = Record<string, unknown>;

/** An empty store in the bound format. */
export function newBoundCredsStore(): Record<string, never> {
  const store = Object.create(null) as Record<string, never>;
  boundStores.add(store);
  return store;
}

/** Whether this store, from readCredsStoreFile or newBoundCredsStore, is in the bound format. */
export function isBoundCredsStore(store: object): boolean {
  return boundStores.has(store);
}

function isBoundStoreFile(content: unknown): content is [string, unknown] {
  if (!Array.isArray(content) || typeof content[0] !== 'string' || !content[0].startsWith(BOUND_STORE_FAMILY)) {
    return false;
  }
  if (content[0] !== BOUND_STORE_FORMAT || content.length !== 2) {
    throw new Error('it is in a format this version does not know, so a newer version wrote it');
  }
  return true;
}

const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

function sealGcm(prefix: string, text: string, key: Buffer, boundTo?: Buffer): string {
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_BYTES });
  if (boundTo) {
    cipher.setAAD(boundTo);
  }
  const encrypted = cipher.update(text, 'utf8', 'base64') + cipher.final('base64');
  return [prefix, iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted].join(':');
}

function openGcm(data: string, key: Buffer, boundTo?: Buffer): string {
  // Base64 contains no colon, so split is safe.
  const [, ivB64, tagB64, ciphertext, ...rest] = data.split(':');
  if (!ivB64 || !tagB64 || ciphertext === undefined || rest.length > 0) {
    throw new Error('Invalid encrypted data format');
  }
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  if (iv.length !== GCM_IV_BYTES || tag.length !== GCM_TAG_BYTES) {
    // A shorter tag would verify too, with less certainty the shorter it is.
    throw new Error(
      `Invalid encrypted data format: expected a ${GCM_IV_BYTES}-byte IV and a ${GCM_TAG_BYTES}-byte tag, ` +
        `got ${iv.length} and ${tag.length}`,
    );
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_BYTES });
  if (boundTo) {
    decipher.setAAD(boundTo);
  }
  decipher.setAuthTag(tag);
  // final throws if the tag does not verify.
  return decipher.update(ciphertext, 'base64', 'utf8') + decipher.final('utf8');
}

/** Encrypt one value of a plain store. */
export function encryptWith(text: string, key: Buffer): string {
  return sealGcm('gcm', text, key);
}

/** Decrypt one value of a plain store. */
export function decryptWith(data: string, key: Buffer): string {
  if (data.startsWith('gcm:')) {
    return openGcm(data, key);
  }
  const parts = data.split(':');
  if (parts.length < 2 || parts[0] === undefined) {
    throw new Error(
      'Unrecognised credential format: expected `gcm:<iv>:<tag>:<ciphertext>`, but the value contains no ' +
        'separator. This value was not written by this store.',
    );
  }
  const ivBytes = Buffer.from(parts[0], 'base64').length;
  if (parts.length === 2 && ivBytes === LEGACY_CBC_IV_BYTES) {
    throw new Error(
      'This value is in the format of an early version, which nothing protects against a change, so it is ' +
        'read only when the store is migrated: node scripts/creds-store.js migrate. Entering the secret ' +
        'again replaces it too.',
    );
  }
  throw new Error(
    `Unrecognised credential format: no \`gcm:\` prefix, and the first segment decodes to ${ivBytes} bytes. ` +
      `It is not merely encrypted with a different key, which would fail later with a decrypt error ` +
      `instead. Check that DATA_DIR resolves to the same store this credential was written to.`,
  );
}

// Early versions wrote <iv>:<ciphertext> with AES-256-CBC and a 16-byte IV.
const LEGACY_CBC_IV_BYTES = 16;

/** What a secret of a bound store is tied to. JSON, so that no two different lists read the same. */
function secretBinding(id: string, entry: object, field: CredsSecretField): Buffer {
  return Buffer.from(JSON.stringify([BOUND_STORE_FORMAT, id, field, (entry as StoredRecord).type]));
}

/** Encrypt `text` for this field of this record, in the format of `store`. Seal the record afterwards. */
export function sealCredsSecret(
  store: object,
  id: string,
  entry: object,
  field: CredsSecretField,
  text: string,
  key: Buffer = getCredsKey(),
): string {
  return isBoundCredsStore(store)
    ? sealGcm('gcm2', text, key, secretBinding(id, entry, field))
    : encryptWith(text, key);
}

/** Decrypt this field of this record; undefined when it holds none. In a bound store the mac is checked first. */
export function openCredsSecret(
  store: object,
  id: string,
  entry: object,
  field: CredsSecretField,
  key: Buffer = getCredsKey(),
): string | undefined {
  const value = (entry as StoredRecord)[field];
  if (typeof value !== 'string' || !value) {
    return undefined;
  }
  if (!isBoundCredsStore(store)) {
    return decryptWith(value, key);
  }
  assertCredsRecordIntact(store, id, entry, key);
  if (!value.startsWith('gcm2:')) {
    throw new Error('Invalid encrypted data format: this store holds only gcm2 values');
  }
  return openGcm(value, key, secretBinding(id, entry, field));
}

/** The mac of a record: over its id and every field it has, in one order, under a key of its own. */
function credsRecordMac(id: string, entry: object, key: Buffer): Buffer {
  const fields = Object.entries(entry)
    .filter(([name, value]) => name !== 'mac' && value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const macKey = Buffer.from(crypto.hkdfSync('sha256', key, '', 'mcp-od-creds record mac', 32));
  return crypto
    .createHmac('sha256', macKey)
    .update(JSON.stringify([BOUND_STORE_FORMAT, id, fields]))
    .digest();
}

/** Write the mac of a record that is complete. Every change to a record of a bound store ends with this. */
export function sealCredsRecord(store: object, id: string, entry: object, key?: Buffer): void {
  if (isBoundCredsStore(store)) {
    (entry as StoredRecord).mac = credsRecordMac(id, entry, key ?? getCredsKey()).toString('base64');
  }
}

/** Whether a record is as the server wrote it. A plain store cannot tell, and the answer is true. */
export function credsRecordIsIntact(store: object, id: string, entry: object, key?: Buffer): boolean {
  if (!isBoundCredsStore(store)) {
    return true;
  }
  const { mac } = entry as StoredRecord;
  const stated = Buffer.from(typeof mac === 'string' ? mac : '', 'base64');
  const expected = credsRecordMac(id, entry, key ?? getCredsKey());
  return stated.length === expected.length && crypto.timingSafeEqual(stated, expected);
}

/** Refuse a record that is not as the server wrote it. Call it before anything in the record is used. */
export function assertCredsRecordIntact(store: object, id: string, entry: object, key?: Buffer): void {
  if (!credsRecordIsIntact(store, id, entry, key)) {
    throw new Error(
      `Credential '${id.length > 128 ? `${id.slice(0, 128)}…` : id}' does not verify: it was changed outside the ` +
        `server, or the store was written under another key. It is not used. Restore the store and its key from ` +
        `a backup, or remove the credential and add it again.`,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// The audit log.
// ---------------------------------------------------------------------------------------------

/** The audit log is rotated when it reaches this size, */
export const AUDIT_LOG_MAX_BYTES = 10 * 1024 * 1024;
/** and this many rotated files are kept beside it, .1 the newest. */
export const AUDIT_LOG_KEEP = 5;
/** Longest string written into one audit field. An id a caller asked for can be any length. */
const AUDIT_FIELD_MAX = 256;

export interface CredsAuditEntry {
  action: string;
  id: string;
  type: string;
  /** Who asked, as actorFrom in caller.ts names them. */
  actor: string;
  /** The plugin writing the line. */
  plugin: string;
  /** Present when the operation did not happen: not-found, refused or failed. */
  outcome?: string;
  /** Where a secret was sent, as an origin. */
  destination?: string;
  [detail: string]: unknown;
}

function boundAuditValue(value: unknown): unknown {
  return typeof value === 'string' && value.length > AUDIT_FIELD_MAX ? `${value.slice(0, AUDIT_FIELD_MAX)}…` : value;
}

/**
 * A log from an older version may be open to every account. Group read is left alone: an operator may
 * have granted it to a log shipper.
 */
function closeAuditLogToOthers(stats: fs.Stats, chmod: (mode: number) => void): void {
  const mode = stats.mode & 0o777;
  if ((mode & 0o027) === 0) {
    return;
  }
  try {
    chmod(mode & ~0o027);
  } catch {
    // not the owner, or no modes here
  }
}

function rotateAuditLog(): void {
  let stats: fs.Stats;
  try {
    stats = fs.statSync(AUDIT_LOG_PATH);
  } catch {
    return;
  }
  if (!stats.isFile() || stats.size < AUDIT_LOG_MAX_BYTES) {
    return;
  }
  closeAuditLogToOthers(stats, (mode) => fs.chmodSync(AUDIT_LOG_PATH, mode));
  for (let index = AUDIT_LOG_KEEP - 1; index >= 1; index -= 1) {
    try {
      fs.renameSync(`${AUDIT_LOG_PATH}.${index}`, `${AUDIT_LOG_PATH}.${index + 1}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
  fs.renameSync(AUDIT_LOG_PATH, `${AUDIT_LOG_PATH}.1`);
}

/**
 * Append one line to the audit log. Returns whether it was written, and never throws.
 *
 * A caller about to do something that cannot be undone, which is to disclose a secret or to send it
 * somewhere, must check the answer and refuse when it is false. Anything else goes
 * on without its line, and the failure goes to stderr. It never goes into a tool result,
 * which would tell whoever caused it that nothing is being recorded.
 *
 * Called inside withCredsLock, so that two processes cannot both rotate the file.
 */
export function appendCredsAudit(entry: CredsAuditEntry): boolean {
  try {
    if (lockDepth === 0) {
      throw new Error('appendCredsAudit must run inside withCredsLock');
    }
    ensureDataDir();
    rotateAuditLog();
    const line: Record<string, unknown> = { timestamp: new Date().toISOString() };
    for (const [name, value] of Object.entries(entry)) {
      line[name] = boundAuditValue(value);
    }
    line.pid = process.pid;
    const fd = fs.openSync(AUDIT_LOG_PATH, 'a', 0o600);
    try {
      closeAuditLogToOthers(fs.fstatSync(fd), (mode) => fs.fchmodSync(fd, mode));
      fs.writeFileSync(fd, `${JSON.stringify(line)}\n`);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch (error) {
    console.error(
      `[${entry.plugin}] AUDIT WRITE FAILED for action='${entry.action}' id=${JSON.stringify(boundAuditValue(entry.id))}: ` +
        `${error instanceof Error ? error.message : String(error)}. ` +
        `The audit log at ${AUDIT_LOG_PATH} is not recording.`,
    );
    return false;
  }
}
