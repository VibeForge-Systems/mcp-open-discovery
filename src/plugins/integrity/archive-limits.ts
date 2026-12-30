import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import AdmZip from 'adm-zip';
import type { IZipEntry } from 'adm-zip';

// Bounds on what a plugin archive is allowed to EXPAND to, and on how many objects it may
// create along the way.
//
// PLUGIN_MAX_DOWNLOAD_BYTES and PLUGIN_MAX_ARCHIVE_FILE_BYTES (50 MiB each) bound the
// COMPRESSED bundle only. Deflate reaches ~1000:1 on compressible input, so a bundle well
// inside them expands to tens of gigabytes.
//
// This matters pre-AUTHENTICATION. For an http(s) source, loadInstallArtifact hands the
// downloaded bytes to importPluginFromBuffer, which reads the manifest, computes
// the dist hash and extracts — all strictly BEFORE verifySignatures(manifest) in install().
// So an unauthenticated remote party picks the bytes that drive the allocation.
//
// THE BOUND HAS TO BE OURS. An earlier version of this file trusted adm-zip to cap the
// inflate at the entry's declared uncompressed size. It does not, at the one value that
// matters: node_modules/adm-zip/methods/inflater.js applies maxOutputLength only when
// `expectedLength > 0`, so an entry declaring size 0 inflates UNBOUNDED. Measured on this
// build (adm-zip 0.6.0, node v22.22.1): a 1,043,885-byte archive with one dist/ deflate
// entry declaring 0 and carrying a real 1 GiB drove peak RSS to 2,190,968 KB via
// entry.getData(), and under `systemd-run -p MemoryMax=1200M -p MemorySwapMax=0` the
// process was SIGKILLed (exit 137) before any post-hoc check could run. A check that needs
// the allocation to survive in order to fire is not a check.
//
// So readEntryBounded below never reads a declared size. It takes the raw compressed bytes
// — the one length an attacker cannot inflate, because Buffer.slice clamps it to the real
// archive — and pushes OUR budget into zlib as maxOutputLength, which refuses before
// allocating more than the limit.
//
// THAT LAST CLAUSE IS DELIBERATE AND WAS WRONG HERE FOR THREE ROUNDS. zlibBufferSync
// accumulates output chunks and throws once their running total passes maxOutputLength, so
// up to `limit` bytes ARE allocated before the refusal. What is prevented is exceeding the
// limit, not allocating at all. The distinction is the whole reason the per-entry cap has to
// be a number a host can survive rather than merely "smaller than the bomb".
//
// Defaults are chosen to sit far above real plugin content and far below anything that
// threatens a host. Measured across the 11 committed builtins: largest single entry
// 9,391,389 B (7x headroom under the 64 MiB per-entry cap), largest archive total
// 16,777,296 B, largest CENTRAL-DIRECTORY entry count 969 (20x under 20000).
//
// WHAT AN ACCEPTED WORST CASE ACTUALLY COSTS, measured rather than derived — because the
// derived figure that used to sit here ("~140 MB", and "~114 MiB" in the design notes) was
// arithmetic on the cap alone and was low by a factor of two. Driving a max-budget hostile
// archive through the real import path, node v22.22.1, varying ONLY the per-entry cap:
//
//     per-entry cap      peak RSS
//     10 MiB             120,868 KB
//     30 MiB             194,572 KB
//     64 MiB (default)   262,052 KB
//
// Peak scales with the PER-ENTRY cap and is FLAT in the number of entries — 60 MiB x4 and
// 60 MiB x10 both peak at ~258 MB — which is the one-entry-live streaming bound doing its
// job. It sits at roughly 3.3x the cap rather than 1x because zlib accumulates output chunks
// before concatenating and the allocator does not return freed multi-megabyte pages promptly.
// Plan hosts on ~3.3x the per-entry cap plus ~60 MB of baseline; scripts/install_ubuntu.sh
// sets MemoryMax=1G against the measured 262 MB.
//
// TRANSIENT DISK is bounded separately and by a different number: maxTotalBytes, measured at
// a peak of 251,658,436 staging bytes for the same archive, released to 0 on the refusal.
//
// ONE BUDGET SPANS AN ENTIRE IMPORT, AND EACH ENTRY IS CHARGED ONCE AGAINST IT. Both halves are
// needed for maxTotalBytes to mean what LIMIT_SPECS says it means — "largest total uncompressed
// payload per import" — and each half was got wrong on its own way here first:
//
//   Two budgets, one per sink, let a single import inflate 2x maxTotalBytes: a real 512 MiB
//   ceiling documented as 256 MiB. Over-permissive, so an operator sized a host from the wrong
//   number.
//
//   One shared budget with hashing and extraction each inflating the SAME dist/ entries charged
//   D twice, so the true constraint became 2D + N for D dist bytes and N non-dist bytes. Over-
//   restrictive, and worse: an honest 600,469-byte plugin with a correct dist hash was refused
//   at a 1,000,000-byte limit — 40% under it — as a decompression bomb. Legitimate plugins
//   failing to install and being REPORTED AS ATTACKS is a worse failure than a loose ceiling.
//
// The import now makes one budget in importPluginFromBuffer and inflates each entry exactly once,
// through extractArchiveWithDistHash (../integrity/hash-utils.ts), which folds each buffer into
// the dist digest and writes it in the same step. budget.used is therefore the true uncompressed
// payload: verified equal to the bytes on disk, and equal to the 16,777,296 B "largest archive
// total" quoted above, for the largest committed builtin.

interface LimitSpec {
  fallback: number;
  /** Hard ceiling. An operator may loosen a limit; they may not remove it. */
  ceiling: number;
  unit: 'bytes' | 'entries' | 'segments' | 'segment-bytes' | 'milliseconds' | 'rows';
  note: string;
}

/** `entries` -> `entry`, everything else drops a trailing `s`. Used only in refusal messages. */
function singularUnit(unit: LimitSpec['unit']): string {
  return unit === 'entries' ? 'entry' : unit.replace(/s$/, '');
}

// EVERY knob here is a security control, so none of them may be silently disabled.
//
// Two failure modes were live before this table existed, both reproduced:
//   PLUGIN_MAX_ARCHIVE_ENTRY_BYTES=8589934592  was ACCEPTED and restored the unbounded
//     inflate the rest of this file exists to prevent — an 8 GiB per-entry allowance on a
//     host with no MemoryMax is the original CVE with extra steps.
//   PLUGIN_MAX_ARCHIVE_ENTRY_BYTES=64MiB       parsed to 64 (Number.parseInt stops at the
//     first non-digit), bricking every install with `entry dist/a.js exceeds the 64-byte
//     budget` — a message naming neither the variable the operator set nor the unit it
//     wanted. A silent unit misparse on a security limit is worse than a refusal.
//
// So: decimal digits only, no suffixes, a floor of 1 and a ceiling per knob. A value outside
// the range is REFUSED rather than clamped — clamping would let an operator believe a limit
// is in force at a value it is not.
// `satisfies` rather than an annotation, deliberately: `Record<string, LimitSpec>` is an INDEX
// SIGNATURE, so under `noUncheckedIndexedAccess` (tsconfig.strict.json) every lookup would widen
// to `LimitSpec | undefined` and invite an unreachable `if (!spec) throw` — a guard that exists
// only to satisfy the checker and that a reader has to evaluate. Keeping the four keys literal
// means the lookup is total by construction and `LimitName` below is derived from the table
// rather than restated beside it.
const LIMIT_SPECS = {
  // THE FIRST THREE BOUND WHAT AN INSTALL READS, before any of it is parsed.
  PLUGIN_MAX_DOWNLOAD_BYTES: {
    fallback: 50 * 1024 * 1024,
    ceiling: 512 * 1024 * 1024,
    unit: 'bytes',
    note: 'largest archive a URL install downloads, held in memory while it is checked',
  },
  PLUGIN_MAX_ARCHIVE_FILE_BYTES: {
    // Unset, it is whatever PLUGIN_MAX_DOWNLOAD_BYTES is: see maxArchiveFileBytes.
    fallback: 50 * 1024 * 1024,
    ceiling: 512 * 1024 * 1024,
    unit: 'bytes',
    note: 'largest archive file a local install reads, held in memory while it is checked',
  },
  PLUGIN_DOWNLOAD_TIMEOUT_MS: {
    fallback: 5 * 60 * 1000,
    ceiling: 60 * 60 * 1000,
    unit: 'milliseconds',
    note: 'total time one plugin download may take, every redirect and the body included',
  },
  // Not an archive limit. It is here for the one strict reading of a number this table gives.
  PLUGIN_AUDIT_MAX_ROWS: {
    fallback: 10_000,
    ceiling: 1_000_000,
    unit: 'rows',
    note: 'entries kept in the plugin audit log; older ones are counted in one summary entry',
  },
  PLUGIN_MAX_ARCHIVE_ENTRY_BYTES: {
    fallback: 64 * 1024 * 1024,
    ceiling: 512 * 1024 * 1024,
    unit: 'bytes',
    note: 'largest single uncompressed entry; also the peak memory one inflate may reach',
  },
  PLUGIN_MAX_ARCHIVE_TOTAL_BYTES: {
    fallback: 256 * 1024 * 1024,
    ceiling: 2 * 1024 * 1024 * 1024,
    unit: 'bytes',
    note: 'largest total uncompressed payload per import; also bounds peak staging disk',
  },
  PLUGIN_MAX_ARCHIVE_ENTRIES: {
    // 65535 is not an arbitrary round number. It is the value a classic EOCD holds when the
    // real count lives in a ZIP64 record, so a raised limit above it would let the ZIP64
    // escape sentinel through the pre-flight as if it were a literal count.
    fallback: 20000,
    ceiling: 65535,
    unit: 'entries',
    note: 'central-directory record count, directories included',
  },
  PLUGIN_MAX_MANIFEST_BYTES: {
    fallback: 4 * 1024 * 1024,
    ceiling: 64 * 1024 * 1024,
    unit: 'bytes',
    note: 'largest mcp-plugin.json, read before every other check',
  },
  // THE THREE BELOW BOUND ENTRY-NAME SHAPE, and they exist because the entry-COUNT bound above
  // is bypassable from inside adm-zip. readEntries() (zipFile.js:85) calls makeTemporaryFolders()
  // AFTER its bounded loop; that synthesises one ZipEntry per distinct path PREFIX across all
  // entry names, pushes them onto entryList/entryTable, then hides them again — `get entries()`
  // returns `entryList.filter((e) => !temporary.has(e))` (zipFile.js:157). So every count adm-zip
  // will report is invariant under the free variable: getEntryCount() is diskEntries before
  // materialisation, getEntries().length excludes the synthesised objects after it.
  //
  // Measured on this build: 62 declared records each carrying a distinct 194-segment path — a
  // 270,322-byte archive declaring 372 uncompressed bytes — is accepted by the count pre-flight
  // in 1.6 ms and then allocates 12,028 hidden objects and 158.8 MB on the first getEntries().
  // Scaling the same shape to 500 records x 200 segments (2,246,802 bytes, 3,000 declared
  // uncompressed bytes) ABORTS the process on a V8 heap OOM (exit 134) under
  // `systemd-run -p MemoryMax=1200M -p MemorySwapMax=0`.
  //
  // Bounding this requires accounting for distinct path prefixes, not entries, and doing it
  // BEFORE adm-zip materialises them. See assertArchivePathShapeBounded.
  PLUGIN_MAX_ARCHIVE_PATH_DEPTH: {
    fallback: 64,
    ceiling: 256,
    unit: 'segments',
    note: 'path segments in one entry name; adm-zip synthesises one object per segment',
  },
  PLUGIN_MAX_ARCHIVE_PATH_PREFIXES: {
    fallback: 16384,
    ceiling: 32768,
    unit: 'entries',
    note: 'distinct directory prefixes across all entry names; each costs ~10 KB of heap',
  },
  PLUGIN_MAX_ARCHIVE_PATH_WORK: {
    fallback: 33554432,
    ceiling: 268435456,
    unit: 'segment-bytes',
    note: 'sum of depth x name length; bounds the CPU adm-zip spends building prefixes',
  },
} satisfies Record<string, LimitSpec>;

type LimitName = keyof typeof LIMIT_SPECS;

// `raw` is passed in rather than read as process.env[name] on purpose. A dynamic index is
// invisible to every grep-based auditor, including this repo's own test_env_docs_parity gate,
// which scans for `process.env.NAME` and would have reported all four of these as undocumented
// ghosts while they were in fact both documented and read. A security limit whose read cannot be
// found by searching for its name is a limit that drops out of the next audit.
function parseLimit(name: LimitName, raw: string | undefined): number {
  const spec: LimitSpec = LIMIT_SPECS[name];
  if (raw === undefined || raw.trim() === '') {
    return spec.fallback;
  }
  const text = raw.trim();
  // Digits ONLY. Rejecting `64MiB`, `64 MB`, `0x40`, `6.4e7`, `-1` and `Infinity` alike is
  // the point: Number.parseInt accepts the first four as 64, 64, 0 and 6, and the operator
  // never finds out.
  if (!/^\d+$/.test(text)) {
    throw new Error(
      `${name} must be a plain decimal integer number of ${spec.unit} with no unit suffix ` +
        `(${spec.note}); got ${JSON.stringify(raw)}. ` +
        `The default is ${spec.fallback} ${spec.unit}.`,
    );
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(
      `${name} must be at least 1 ${singularUnit(spec.unit)} and below 2^53; got ${JSON.stringify(raw)}.`,
    );
  }
  if (value > spec.ceiling) {
    throw new Error(
      `${name}=${value} exceeds the maximum accepted value of ${spec.ceiling} ${spec.unit}. ` +
        `This limit is a security control (${spec.note}); it may be tuned, not removed.`,
    );
  }
  return value;
}

/** Largest archive a URL install downloads. Enforced while the body arrives. */
export function maxDownloadBytes(): number {
  return parseLimit('PLUGIN_MAX_DOWNLOAD_BYTES', process.env.PLUGIN_MAX_DOWNLOAD_BYTES);
}

/** Largest archive file a local install reads. Unset, it follows PLUGIN_MAX_DOWNLOAD_BYTES. */
export function maxArchiveFileBytes(): number {
  const raw = process.env.PLUGIN_MAX_ARCHIVE_FILE_BYTES;
  return raw === undefined || raw.trim() === '' ? maxDownloadBytes() : parseLimit('PLUGIN_MAX_ARCHIVE_FILE_BYTES', raw);
}

/** Entries the plugin audit log keeps, the summary of older ones included. */
export function auditMaxRows(): number {
  return parseLimit('PLUGIN_AUDIT_MAX_ROWS', process.env.PLUGIN_AUDIT_MAX_ROWS);
}

/** Total time one plugin download may take. */
export function downloadTimeoutMs(): number {
  return parseLimit('PLUGIN_DOWNLOAD_TIMEOUT_MS', process.env.PLUGIN_DOWNLOAD_TIMEOUT_MS);
}

/** Largest single uncompressed entry. Enforced as an inflate bound, so it caps peak memory. */
export function maxEntryBytes(): number {
  return parseLimit('PLUGIN_MAX_ARCHIVE_ENTRY_BYTES', process.env.PLUGIN_MAX_ARCHIVE_ENTRY_BYTES);
}

/** Largest total uncompressed payload. Bounds disk written by extraction and cumulative work. */
export function maxTotalBytes(): number {
  return parseLimit('PLUGIN_MAX_ARCHIVE_TOTAL_BYTES', process.env.PLUGIN_MAX_ARCHIVE_TOTAL_BYTES);
}

/** Largest entry count. A million 1-byte entries costs nothing in bytes and everything in syscalls. */
export function maxEntryCount(): number {
  return parseLimit('PLUGIN_MAX_ARCHIVE_ENTRIES', process.env.PLUGIN_MAX_ARCHIVE_ENTRIES);
}

/**
 * Largest mcp-plugin.json. Read before identity validation and before every other limit, so it
 * needs its own bound. The largest committed builtin manifest is 1,744 bytes — 2400x headroom.
 */
export function maxManifestBytes(): number {
  return parseLimit('PLUGIN_MAX_MANIFEST_BYTES', process.env.PLUGIN_MAX_MANIFEST_BYTES);
}

/** Deepest single entry name. Measured across the 11 committed builtins: 8. */
export function maxArchivePathDepth(): number {
  return parseLimit('PLUGIN_MAX_ARCHIVE_PATH_DEPTH', process.env.PLUGIN_MAX_ARCHIVE_PATH_DEPTH);
}

/** Distinct directory prefixes across all entry names. Measured across the builtins: 105. */
export function maxArchivePathPrefixes(): number {
  return parseLimit('PLUGIN_MAX_ARCHIVE_PATH_PREFIXES', process.env.PLUGIN_MAX_ARCHIVE_PATH_PREFIXES);
}

/** Sum of depth x name length. Bounds prefix-building CPU. Measured across the builtins: 207,812. */
export function maxArchivePathWork(): number {
  return parseLimit('PLUGIN_MAX_ARCHIVE_PATH_WORK', process.env.PLUGIN_MAX_ARCHIVE_PATH_WORK);
}

const STORED = 0;
const DEFLATED = 8;

/** Marks a refusal that came from a size budget rather than a malformed archive. */
export const ARCHIVE_LIMIT_CODE = 'ERR_ARCHIVE_ENTRY_TOO_LARGE';

function overBudget(what: string, entryName: string, limit: number, varName: string): Error & { code: string } {
  const error = new Error(
    `${what} entry ${entryName} exceeds the ${limit}-byte budget (decompression bomb); ` +
      `refusing to expand it. The budget comes from ${varName} (a byte count).`,
  ) as Error & { code: string };
  error.code = ARCHIVE_LIMIT_CODE;
  return error;
}

// Raw ZIP structure constants, named exactly as adm-zip's util/constants.js names them so the
// replication below can be diffed against it field by field.
const CENSIG = 0x02014b50; // "PK\001\002" central-directory file header
const CENHDR = 46; // its fixed size
const CENNAM = 28; // uint16 file-name length
const CENEXT = 30; // uint16 extra-field length
const CENCOM = 32; // uint16 file-comment length
const ENDSIG = 0x06054b50; // "PK\005\006" end of central directory
const ENDHDR = 22;
const ENDOFF = 16; // uint32 offset of first CEN header
const END64SIG = 0x07064b50; // "PK\006\007" ZIP64 locator
const END64HDR = 20;
const ZIP64SIG = 0x06064b50; // "PK\006\006" ZIP64 end of central directory
const ZIP64HDR = 56;
const ZIP64OFF = 48; // uint64 offset of first CEN header
const SLASH = 0x2f;

/**
 * Where adm-zip will start reading central-directory records.
 *
 * DERIVED BY REPLICATING adm-zip's readMainHeader() (zipFile.js:88-131) rather than by
 * re-deriving it from APPNOTE, and the difference is not pedantry. adm-zip does NOT decide
 * ZIP64-ness from the 0xFFFF / 0xFFFFFFFF escape sentinels the spec defines; it SCANS backwards
 * and uses whichever record it physically finds, widening its window when it sees a ZIP64
 * locator signature and taking the ZIP64 EOCD if one turns up. A sentinel-driven parser — the
 * obvious way to write this — disagrees with it on exactly the archives that carry a ZIP64
 * record without sentinels, and on one whose locator signature is corrupt. Since this function
 * exists to predict what adm-zip is about to allocate, agreeing with adm-zip is the whole
 * requirement.
 *
 * Only ever reached after `new AdmZip(buffer)` has already returned, which means adm-zip ran this
 * same scan and found a record; a disagreement here therefore surfaces as a CEN-signature
 * mismatch in the caller and fails closed.
 */
function findCentralDirectoryOffset(buffer: Buffer, what: string): number {
  let i = buffer.length - ENDHDR;
  const max = Math.max(0, i - 0xffff);
  let n = max;
  let endOffset = -1;
  let isZip64 = false;

  for (; i >= n; i--) {
    if (buffer[i] !== 0x50) {
      continue;
    }
    const signature = buffer.readUInt32LE(i);
    if (signature === ENDSIG) {
      endOffset = i;
      isZip64 = false;
      n = i - END64HDR;
      continue;
    }
    if (signature === END64SIG) {
      n = max;
      continue;
    }
    if (signature === ZIP64SIG) {
      endOffset = i;
      isZip64 = true;
      break;
    }
  }

  if (endOffset === -1) {
    throw new Error(`${what}: no end-of-central-directory record`);
  }
  if (isZip64) {
    if (endOffset + ZIP64HDR > buffer.length) {
      throw new Error(`${what}: ZIP64 end-of-central-directory record is truncated`);
    }
    // Same arithmetic as adm-zip's Utils.readBigUInt64LE: hi * 2^32 + lo, as a Number.
    const offset =
      buffer.readUInt32LE(endOffset + ZIP64OFF + 4) * 0x100000000 + buffer.readUInt32LE(endOffset + ZIP64OFF);
    if (!Number.isSafeInteger(offset)) {
      throw new Error(`${what}: unreadable ZIP64 central-directory offset`);
    }
    return offset;
  }
  return buffer.readUInt32LE(endOffset + ENDOFF);
}

/**
 * Visit the raw name of each of the first `declared` central-directory records, in order, as a
 * (start, length) slice of `buffer`. Decodes and allocates nothing.
 *
 * It starts where adm-zip starts (findCentralDirectoryOffset), requires the CEN signature at every
 * record, and throws on the first record that runs past the end of the buffer. So any disagreement
 * with adm-zip about where the central directory starts, or about how far a record extends, fails
 * CLOSED.
 */
function forEachCentralDirectoryName(
  buffer: Buffer,
  declared: number,
  what: string,
  visit: (record: number, nameStart: number, nameLength: number) => void,
): void {
  let index = findCentralDirectoryOffset(buffer, what);
  for (let record = 0; record < declared; record += 1) {
    if (index < 0 || index + CENHDR > buffer.length) {
      throw new Error(`${what}: central-directory record ${record} of ${declared} runs past the end of the archive`);
    }
    if (buffer.readUInt32LE(index) !== CENSIG) {
      throw new Error(
        `${what}: central-directory record ${record} of ${declared} has no PK\\x01\\x02 signature ` +
          `at offset ${index}; refusing to guess at the archive layout`,
      );
    }
    const nameLength = buffer.readUInt16LE(index + CENNAM);
    const extraLength = buffer.readUInt16LE(index + CENEXT);
    const commentLength = buffer.readUInt16LE(index + CENCOM);
    const nameStart = index + CENHDR;
    if (nameStart + nameLength > buffer.length) {
      throw new Error(`${what}: central-directory record ${record} of ${declared} has a truncated entry name`);
    }
    visit(record, nameStart, nameLength);
    index = nameStart + nameLength + extraLength + commentLength;
  }
}

/**
 * The raw name of each of the first `declared` central-directory records, in central-directory
 * order, each read as latin1 so that byte i is unit i.
 *
 * No UTF-8 or CP437 decode is applied, so two records whose bytes differ never come back as one
 * name. `declared` is what openArchiveBounded checked: zip.getEntryCount() read before the entry
 * list is materialised.
 */
export function readRawEntryNames(buffer: Buffer, declared: number, what: string): string[] {
  const names: string[] = [];
  forEachCentralDirectoryName(buffer, declared, what, (_record, start, length) => {
    names.push(buffer.toString('latin1', start, start + length));
  });
  return names;
}

/**
 * Refuse an archive whose entry-name SHAPE would make adm-zip allocate far more objects than it
 * declares records — before adm-zip is given the chance to allocate them.
 *
 * THE HOLE THIS CLOSES. Every count adm-zip exposes is blind to the objects it is about to
 * create. readEntries() bounds its loop by mainHeader.diskEntries and then calls
 * makeTemporaryFolders(), which walks every entry name, accumulates every distinct directory
 * PREFIX into a Set, and allocates one ZipEntry per prefix — pushed onto entryList and
 * entryTable, then filtered back out of `get entries()` via the `temporary` Set. So:
 * getEntryCount() reads diskEntries before materialisation (62) and entryList.length after it
 * (12,090); getEntries().length reads 62 both times. The bound has to be on the free variable,
 * which is name shape, and it has to fire before the first getEntries().
 *
 * THREE BOUNDS, ALL LOAD-BEARING, each catching a shape the others miss — measured, not assumed:
 *   DEPTH     one entry at 29,000 segments is a 116 KB archive, ONE declared record, ONE
 *             uncompressed byte, and a central directory SMALLER than every builtin's. It
 *             refutes bounding by entry count, by central-directory bytes and by archive size in
 *             a single fixture, and nothing but a depth bound sees it.
 *   PREFIXES  10,000 records at depth 4 with short names is a perfectly ordinary-looking archive
 *             and 40,000 synthesised objects. Depth never fires; the object count is what hurts.
 *   WORK      makeTemporaryFolders pays a slice().join() per (entry, segment) pair REGARDLESS of
 *             dedup, so 2,000 entries sharing ONE deep chain keep the prefix set tiny while the
 *             cost stays quadratic in depth. Measured on the prototype for this fix: 2,000
 *             entries under a depth-500 chain = 500 distinct prefixes and 10.2 s inside
 *             getEntries(), synchronous and pre-authentication. A prefix-only bound ships that
 *             DoS. WORK also bounds phase 2 below, so this check cannot itself become the bomb.
 *
 * WHY A SECOND RAW PARSER IS NOT THE THING openArchiveBounded's comment argues against. That
 * argument is specifically that a second parser may read the wrong COUNT field and so disagree
 * with adm-zip about how much it will allocate. This one does not decide the count: it consumes
 * adm-zip's own getEntryCount() and walks exactly that many records, requires the CEN signature
 * at each, and throws on the first mismatch. Any disagreement about where the central directory
 * starts, or about how far a record extends, fails CLOSED.
 *
 * The counts are exact rather than approximate where it matters and conservative where it does
 * not:
 *   - depth == the number of 0x2F bytes in the raw name. makeTemporaryFolders does split('/')
 *     then pop(), which yields the separator count for "a/b/f" and "a/b/" alike. UTF-8 is
 *     self-synchronising, so 0x2F can only ever be '/' — no decode, no allocation, no drift from
 *     the decoded name adm-zip actually keys on.
 *   - prefixes counts DISTINCT prefixes across all names, including ones that are themselves
 *     declared entries (adm-zip skips allocating those) and including names that repeat (adm-zip
 *     dedups them through entryTable first). Both make this an over-count, i.e. fail-closed, and
 *     both are bounded anyway: the Set itself is a real allocation adm-zip makes.
 */
function assertArchivePathShapeBounded(buffer: Buffer, declared: number, what: string): void {
  if (declared === 0) {
    return;
  }
  const depthLimit = maxArchivePathDepth();
  const prefixLimit = maxArchivePathPrefixes();
  const workLimit = maxArchivePathWork();

  // PHASE 1 — allocation-free. Exactly `declared` records, no name decoded, nothing retained but
  // a (start, length) pair per record.
  const names: Array<{ start: number; length: number }> = [];
  let work = 0;
  forEachCentralDirectoryName(buffer, declared, what, (record, nameStart, nameLength) => {
    let depth = 0;
    for (let at = nameStart; at < nameStart + nameLength; at += 1) {
      if (buffer[at] === SLASH) {
        depth += 1;
      }
    }
    if (depth > depthLimit) {
      throw new Error(
        `${what} central-directory record ${record} names a path ${depth} segments deep, ` +
          `exceeding the limit of ${depthLimit} (PLUGIN_MAX_ARCHIVE_PATH_DEPTH, a count of path ` +
          `segments). adm-zip allocates one hidden entry object per distinct segment prefix, so a ` +
          `deep name costs far more than the one record it declares.`,
      );
    }
    work += depth * nameLength;
    if (work > workLimit) {
      throw new Error(
        `${what} entry names reach ${work} segment-bytes of prefix-building work by record ` +
          `${record}, exceeding the limit of ${workLimit} (PLUGIN_MAX_ARCHIVE_PATH_WORK, a sum of ` +
          `depth x name length). This bounds the CPU adm-zip spends synthesising directory ` +
          `entries, which it pays per entry even when the prefixes are shared.`,
      );
    }
    names.push({ start: nameStart, length: nameLength });
  });

  // PHASE 2 — bounded above by PLUGIN_MAX_ARCHIVE_PATH_WORK, which is why it is safe to run at
  // all. A verbatim replication of makeTemporaryFolders' first loop (zipFile.js:30-41): the same
  // split, the same pop, the same slice().join() + '/'. Approximating it would reintroduce the
  // disagreement this whole file exists to avoid; total segments, for instance, over-counts a
  // realistic 5,000-file archive by more than 3x and would reject honest plugins.
  //
  // THE CHECK IS INSIDE THE ADD LOOP, NOT AFTER IT, and the refusal SAYS SO — it reports the
  // prefix count it stopped at and the record it stopped on. Both numbers are the same kind of
  // operator-facing detail the depth and work refusals already carry ("record N of M"), and they
  // are the only externally observable statement of this check's OWN cost: hoisting the size test
  // out of the inner loop leaves a refusal that still throws, still names the variable, and still
  // costs under 10 MB of RSS, while building every one of the archive's prefixes first — measured
  // on the 10,000 x 4 fixture at 40,000 prefixes and 3.7x the wall time. Nothing outside this
  // function could tell those two implementations apart until the count was in the message.
  //
  // `names.entries()` rather than an index, deliberately: under noUncheckedIndexedAccess
  // (tsconfig.strict.json) `names[record]` widens to `| undefined` and would invite an
  // unreachable guard, exactly as LIMIT_SPECS above avoids for the same reason.
  const prefixes = new Set<string>();
  for (const [record, { start, length }] of names.entries()) {
    // Same decode as adm-zip's default decoder (util/decoder.js: data.toString("utf8")).
    const elements = buffer.toString('utf8', start, start + length).split('/');
    elements.pop();
    for (let i = 0; i < elements.length; i += 1) {
      prefixes.add(elements.slice(0, i + 1).join('/') + '/');
      if (prefixes.size > prefixLimit) {
        throw new Error(
          `${what} entry names span more than ${prefixLimit} distinct directory prefixes ` +
            `(PLUGIN_MAX_ARCHIVE_PATH_PREFIXES, a count of directory prefixes); refused after ` +
            `building ${prefixes.size} prefixes, at central-directory record ${record} of ` +
            `${names.length}. adm-zip allocates one hidden entry object per prefix — measured at ` +
            `~10 KB each — and reports none of them in getEntryCount() or getEntries().length.`,
        );
      }
    }
  }
}

/**
 * The bytes each archive opened through openArchiveBounded was parsed from.
 *
 * The dist-hash classifier (hash-utils.ts) has to read every entry's LOCAL header extra field as
 * well as the central-directory one, and adm-zip exposes the local extra bytes through no public
 * accessor. Keeping the buffer beside the zip it produced, rather than threading it through every
 * caller, means a zip from this factory can always be classified completely. A WeakMap, so the
 * buffer lives exactly as long as the zip does.
 */
const ARCHIVE_BYTES = new WeakMap<AdmZip, Buffer>();

/** The bytes `zip` was parsed from, when it came from openArchiveBounded; otherwise undefined. */
export function archiveBytesOf(zip: AdmZip): Buffer | undefined {
  return ARCHIVE_BYTES.get(zip);
}

/**
 * Construct an AdmZip over untrusted bytes with the entry-COUNT bound already applied.
 *
 * THE ONLY SUPPORTED WAY TO PARSE AN UNTRUSTED ARCHIVE. Every other entry point in this file
 * takes an already-built AdmZip, which means a free-standing assert could always be skipped by
 * a future caller; a factory that owns construction cannot be.
 *
 * WHY THIS IS NOT A HAND-ROLLED EOCD PARSER, and why that matters more than it looks:
 *
 *   adm-zip 0.6.0 defaults `readEntries: false` (adm-zip.js:14), so `new AdmZip(buffer)` parses
 *   the EOCD trailer and nothing else. Measured on a 60,000-entry archive (5,797,802 bytes):
 *   construction +0 KB RSS in 1 ms, getEntryCount() +0 KB in 0 ms, getEntries() +507,192 KB in
 *   2,080 ms. The allocation is in getEntries(), not the constructor — which is why
 *   assertArchiveWithinLimits could not be the place this is caught: its own first statement is
 *   zip.getEntries(), so the check detonated the bomb it existed to find.
 *
 *   getEntryCount() is the SOLE accessor that does not call readEntries(). Everything else —
 *   getEntries, getEntry, forEach, deleteFile, getEntryChildren, compressToBuffer,
 *   toAsyncBuffer — materialises the list first.
 *
 *   AND IT IS AN UPPER BOUND ON DECLARED RECORDS, NEVER ON OBJECTS ALLOCATED. That distinction
 *   was missing here and it was exploitable: readEntries() calls makeTemporaryFolders() AFTER
 *   its bounded loop, which allocates one further ZipEntry per distinct path prefix and then
 *   hides them from `get entries()`. 62 declared records reached 12,090 objects and 158.8 MB.
 *   assertArchivePathShapeBounded above is the bound on THAT, and it runs here, before the
 *   first materialising accessor can be called on the returned zip.
 *
 *   And adm-zip allocates on the EOCD's THIS-VOLUME entry count (`new Array(mainHeader.diskEntries)`,
 *   zipFile.js:64), not the total-entries field beside it. A parser reading total-entries would be
 *   confidently wrong on exactly the attack it is for: measured with 20,000 real central-directory
 *   records and a forged EOCD, `vol=20000 tot=1` yields getEntryCount() === 20000 and 20,000 parsed
 *   entries, while a total-entries reader sees 1 and waves it through. Asking adm-zip what it is
 *   about to allocate cannot disagree with adm-zip; a second parser can, and the natural one does.
 *
 * A SMALL LIE IS SELF-LIMITING, and that is what makes the declared count sound as an upper
 * bound on WORK. readEntries() sizes and bounds its loop by the same diskEntries field, so records
 * physically present beyond that count are never read, never allocated, never returned by
 * getEntries(), and therefore never hashed and never extracted. Measured: `vol=1` over 20,000 real
 * records parses exactly 1 entry at +0 KB.
 *
 * IT IS AN EARLY REJECT, NEVER A LICENCE TO TRUST. Nothing downstream may treat the declared count
 * as truth about content, and nothing may relax the BYTE budget because this passed. The count
 * bound caps object count and syscalls; readEntryBounded/createArchiveBudget cap expansion. Neither
 * substitutes for the other, and collapsing them restores the original CVE.
 *
 * Malformed or absent EOCD does not fall through: verified four ways (EOCD truncated off, EOCD
 * signature corrupted, empty buffer, 16 bytes of junk) — all throw
 * `ADM-ZIP: Invalid or unsupported zip format` from the CONSTRUCTOR, before getEntryCount() runs.
 */
export function openArchiveBounded(buffer: Buffer, what: string): AdmZip {
  // Lazy by construction in 0.6.0: EOCD only. If a future adm-zip flips readEntries to true by
  // default, testEntryCountPreflightRunsBeforeMaterialisation fails on the RSS assertion rather
  // than this silently becoming a no-op.
  const zip = new AdmZip(buffer);
  ARCHIVE_BYTES.set(zip, buffer);
  const declared = zip.getEntryCount();
  const limit = maxEntryCount();
  if (!Number.isFinite(declared) || declared < 0) {
    throw new Error(`${what}: unreadable central-directory entry count`);
  }
  if (declared > limit) {
    throw new Error(
      `${what} declares ${declared} entries, exceeding the limit of ${limit} ` +
        `(PLUGIN_MAX_ARCHIVE_ENTRIES, a count of central-directory records including directories)`,
    );
  }
  // The declared count is now known to be small. That says nothing about how many objects the
  // first getEntries() will create, so bound the name shape too — still without materialising.
  assertArchivePathShapeBounded(buffer, declared, what);
  return zip;
}

/**
 * Reject an archive whose DECLARED expansion exceeds the limits, without decompressing.
 *
 * A CHEAP FAST PATH, NOT A SECURITY BOUNDARY. The central directory states each entry's
 * uncompressed size, so an archive that is honest about being huge is refused here without
 * spending CPU on it. The declared size is attacker text and may say anything — 0, most
 * usefully — so nothing downstream may assume this pass saw the truth. What actually bounds
 * the expansion is readEntryBounded/createArchiveBudget below, which never reads this field.
 *
 * The entry-COUNT check here is now DEFENCE IN DEPTH behind openArchiveBounded, which catches the
 * same thing before the entry list is materialised. It is kept because this function stays
 * exported and reachable with a caller-supplied zip, and it counts DIRECTORIES — the filter that
 * used to exclude them let 6,000 `d<i>/` entries plus one 1-byte file pass a limit of 2,000 while
 * creating 6,002 inodes for one byte of budget. The central directory does not distinguish files
 * from directories and neither may this.
 */
export function assertArchiveWithinLimits(zip: AdmZip, what: string): void {
  const allEntries = zip.getEntries();
  const entryLimit = maxEntryCount();
  if (allEntries.length > entryLimit) {
    throw new Error(
      `${what} declares ${allEntries.length} entries, exceeding the limit of ${entryLimit} ` +
        `(PLUGIN_MAX_ARCHIVE_ENTRIES, a count of central-directory records including directories)`,
    );
  }

  const perEntry = maxEntryBytes();
  const total = maxTotalBytes();
  let declaredTotal = 0;
  for (const entry of allEntries) {
    if (entry.isDirectory) {
      continue;
    }
    const declared = entry.header.size;
    if (declared > perEntry) {
      throw new Error(
        `${what} entry ${entry.entryName} declares ${declared} uncompressed bytes, ` +
          `exceeding the per-entry limit of ${perEntry} ` +
          `(PLUGIN_MAX_ARCHIVE_ENTRY_BYTES, a byte count)`,
      );
    }
    declaredTotal += declared;
    if (declaredTotal > total) {
      throw new Error(
        `${what} declares more than ${total} uncompressed bytes in total ` +
          `(decompression bomb); refusing to expand it. ` +
          `The budget comes from PLUGIN_MAX_ARCHIVE_TOTAL_BYTES (a byte count).`,
      );
    }
  }
}

/**
 * Decompress ONE entry, refusing before it can allocate more than `limit` bytes.
 *
 * The wording is exact and was not, for three rounds. zlib.inflateRawSync accumulates output
 * chunks and throws once the running total passes maxOutputLength, so an entry that would expand
 * to 1 GiB does allocate up to `limit` before being refused — it never allocates the gigabyte.
 * "Refuses before the output buffer is allocated" was false and made the per-entry cap read like
 * a free check rather than the memory ceiling it actually is.
 *
 * A drop-in replacement for entry.getData() that produces byte-identical output on every archive
 * that is allowed through — verified against all 7,077 non-directory entries of the 11 committed
 * builtins, read both as `new AdmZip(path)` and `new AdmZip(readFileSync(path))`, plus a fixture
 * matrix for the branches real archives do not reach (every builtin STORED entry is zero-length,
 * so only fixtures enter the STORED decode below). The four cases mirror adm-zip's zipEntry.js
 * decompress() exactly:
 *
 *   DEFLATED  adm-zip calls zlib.inflateRawSync(raw, opt); so do we, with OUR limit in place of
 *             the declared size. maxOutputLength never alters the output bytes — it only decides
 *             whether the call returns or throws — so whenever both return they return the same
 *             buffer.
 *   STORED    no inflation happens, so the output length IS raw.length and the check is exact.
 *             Same allocate-then-copy as adm-zip.
 *   empty     adm-zip returns a zero-length payload before reaching any CRC check
 *             (zipEntry.js:65). Replicated so the two readers agree on the shape where it is
 *             observable: an entry with compressedSize 0 and a NONZERO declared CRC, which
 *             adm-zip accepts and a CRC-checking reader would reject. Note this is NOT what
 *             keeps the golden fixture's `dist/empty.js` hashing — that entry declares CRC 0,
 *             which matches crc32 of no bytes, so it survives the check either way. Verified by
 *             mutation rather than assumed.
 *   changed   an in-memory addFile()/setData() entry holds its bytes already; those are never
 *             attacker archive bytes, and getData() just hands them back.
 *
 * `limit` bounds the bytes returned, not the bytes read: raw is a zero-copy view into the archive
 * buffer adm-zip already holds (measured RSS delta 0 on a 1 GiB bomb).
 */
export function readEntryBounded(
  entry: IZipEntry,
  limit: number,
  what: string,
  limitVar = 'PLUGIN_MAX_ARCHIVE_ENTRY_BYTES',
): Buffer {
  const header = entry.header as IZipEntry['header'] & { changed?: boolean };

  if (entry.isDirectory) {
    return Buffer.alloc(0);
  }

  if (header.changed) {
    const data = entry.getData();
    if (data.length > limit) {
      throw overBudget(what, entry.entryName, limit, limitVar);
    }
    return data;
  }

  if (header.encrypted) {
    throw new Error(`${what} entry ${entry.entryName}: encrypted entries are not supported`);
  }

  // Also populates header.localHeader, which the CRC source selection below reads. That is why
  // the expected-CRC expression must be evaluated AFTER this call and not hoisted above it:
  // localHeader.crc is undefined until loadLocalHeaderFromBinary has run.
  const raw = entry.getCompressedData();
  if (raw.length === 0) {
    return raw;
  }
  // An exhausted budget, stated explicitly. Belt-and-braces rather than load-bearing: zlib also
  // rejects `maxOutputLength: 0` on its own (ERR_OUT_OF_RANGE, "must be >= 1"), and the STORED
  // branch below would fail its own length check. Kept so the refusal does not depend on a
  // dependency's argument validation — that dependence is what produced this bug the first time.
  if (limit <= 0) {
    throw overBudget(what, entry.entryName, limit, limitVar);
  }

  let data: Buffer;
  switch (header.method) {
    case STORED:
      if (raw.length > limit) {
        throw overBudget(what, entry.entryName, limit, limitVar);
      }
      // Allocate-then-copy rather than Buffer.from, mirroring adm-zip's STORED branch verbatim.
      // The bytes are identical either way, but staying literal keeps the allocation observable to
      // the Buffer.alloc watcher in testDecompressionBombDoesNotPreallocate, which is how that
      // test proves the read path actually ran.
      data = Buffer.alloc(raw.length);
      raw.copy(data);
      break;
    case DEFLATED:
      try {
        data = zlib.inflateRawSync(raw, { maxOutputLength: limit });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        // zlib refused to grow past maxOutputLength — that is the bomb, not a malformed stream.
        // Anything else (a truncated or corrupt deflate stream) is a different failure and must
        // keep its own message.
        if (code === 'ERR_BUFFER_TOO_LARGE' || code === 'ERR_OUT_OF_RANGE') {
          throw overBudget(what, entry.entryName, limit, limitVar);
        }
        throw error;
      }
      break;
    default:
      throw new Error(`${what} entry ${entry.entryName}: unsupported compression method ${header.method}`);
  }

  // Same source selection adm-zip's crc32OK uses: when the data-descriptor flag is set the local
  // header holds placeholder zeros, so the central-directory crc is authoritative.
  const localHeader = header.localHeader as { crc?: number; flags_desc?: boolean };
  const expectedCrc = header.flags_desc || localHeader.flags_desc ? header.crc : (localHeader.crc ?? 0);
  if (zlib.crc32(data) >>> 0 !== expectedCrc >>> 0) {
    throw new Error(`${what} entry ${entry.entryName}: CRC32 mismatch`);
  }
  return data;
}

export interface ArchiveBudget {
  /** Decompress one entry against the remaining budget. Throws before exceeding it. */
  read(entry: IZipEntry): Buffer;
  /**
   * Charge `bytes` of content that is NOT a zip entry — a file already on disk that is about to
   * be read — against the same allowance, with the same refusal.
   *
   * WHY THE ON-DISK PATH NEEDS THIS AT ALL. The zip half of the dist hash is bounded through read();
   * the on-disk half (computeDistHashDetailed in ../integrity/hash-utils.ts) once walked the tree
   * and read every file with no bound of any kind. So a plugin imported as a DIRECTORY got none of
   * the protection the archive path has, and an archive install got it only until its bytes reached
   * disk — after which plugin-loader re-hashes the extracted tree through the same walk on every
   * load.
   *
   * CHARGE BEFORE THE READ, NOT AFTER. The caller passes the lstat size of a regular file, which is
   * exactly the length its reader allocates (the reader refuses a file whose size has moved since) —
   * so a refusal here lands before the allocation rather than after it, which is the same property
   * readEntryBounded gets by pushing the remaining allowance into zlib. Note the asymmetry with a
   * zip: an entry's declared size is attacker text and may say anything (see readEntryBounded, which
   * never reads it), while st_size for a regular file is what the kernel will hand over.
   */
  charge(bytes: number, name: string): void;
  /** Bytes expanded so far. */
  readonly used: number;
}

/**
 * A cumulative budget across an archive, enforced as an inflate bound rather than a running sum.
 *
 * The subtlety worth stating: the remaining total is pushed DOWN into maxOutputLength, so no
 * arrangement of per-entry sizes can exceed the total and the refusal lands before the offending
 * allocation can grow past it. Measured: six 50 MiB declared-0 entries, each individually inside
 * the 64 MiB per-entry cap, against the 256 MiB total — entries 1-5 expand, then entry 6 is
 * offered min(64 MiB, 256 MiB - 250 MiB) = 6,291,456 bytes and zlib itself refuses.
 *
 * ONE BUDGET SPANS AN ENTIRE IMPORT, AND EACH ENTRY IS CHARGED ONCE. Those are two requirements,
 * and satisfying only the first is a regression rather than a fix. importPluginFromFile used to
 * inflate every dist/ entry to hash it and then inflate the same bytes again to extract them;
 * with two independent budgets that made PLUGIN_MAX_ARCHIVE_TOTAL_BYTES bound 2x what it said,
 * and with one shared budget it made the same limit bound 2D + N for D dist bytes and N non-dist
 * bytes — so an honest 600,469-byte plugin was refused as a decompression bomb at a 1,000,000-byte
 * limit. extractArchiveWithDistHash (hash-utils.ts) inflates each entry exactly once and hashes
 * from the same buffer it writes, which makes budget.used equal the true uncompressed payload.
 */
export function createArchiveBudget(what: string): ArchiveBudget {
  const perEntry = maxEntryBytes();
  const total = maxTotalBytes();
  let used = 0;
  // ONE definition of "what is this read allowed to produce, and which knob said so", shared by
  // both sinks below. Two copies is how the zip path and the on-disk path end up naming different
  // variables in their refusals for the same limit.
  function allowance(): { limit: number; limitVar: string } {
    const remaining = total - used;
    return {
      limit: Math.min(perEntry, remaining),
      // Name the variable that is actually binding, so an operator who tuned one of them can tell
      // which one refused. Ties go to the per-entry cap, which is the one that also caps memory.
      limitVar: perEntry <= remaining ? 'PLUGIN_MAX_ARCHIVE_ENTRY_BYTES' : 'PLUGIN_MAX_ARCHIVE_TOTAL_BYTES',
    };
  }
  return {
    read(entry: IZipEntry): Buffer {
      const { limit, limitVar } = allowance();
      const data = readEntryBounded(entry, limit, what, limitVar);
      used += data.length;
      return data;
    },
    charge(bytes: number, name: string): void {
      const { limit, limitVar } = allowance();
      if (bytes > limit) {
        throw overBudget(what, name, limit, limitVar);
      }
      used += bytes;
    },
    get used(): number {
      return used;
    },
  };
}

/**
 * Extract every entry, one bounded read at a time, into `targetPath`.
 *
 * Replaces zip.extractAllTo(targetPath, true). Bounding extraction from OUTSIDE adm-zip is not
 * possible: extractAllTo calls entry.getData() per entry internally (adm-zip.js:784), so the
 * unbounded inflate happens where no caller can reach it.
 *
 * PARTIAL WRITES ARE THE CALLER'S TO CLEAN UP, and this function does not pretend otherwise.
 * Bytes written before a refusal stay written — measured, a 612,884-byte archive with ten
 * declared-0 60 MiB entries left 251,658,264 bytes across 6 files when the budget fired at
 * assets/blob4.bin. The fix is not to unwind here (a rollback that throws leaves worse state);
 * it is that the only production caller stages into a directory it OWNS and destroys the whole
 * directory on any throw. See LocalImportResult.cleanup in ../marketplace/local-import.ts.
 *
 * `budget` may be supplied so one allowance spans hashing AND extraction of the same import.
 * Omitting it creates a fresh one, which is only correct for a caller that is the sole sink.
 *
 * Behaviourally this is extractAllTo(targetPath, true) with keepOriginalPermission=false —
 * directories created, parent directories created, best-effort utimes — except for the file mode,
 * which is 0644 under the umask, never a chmodded 0666 (see writeExtractedEntry). Parity of
 * file count, relative paths, bytes and mtime was verified against extractAllTo on all 11 committed
 * builtins. Not on the install path: imports go through extractArchiveWithDistHash, which writes
 * only mcp-plugin.json and dist/ files.
 */
export function extractArchiveBounded(
  zip: AdmZip,
  targetPath: string,
  what: string,
  budget: ArchiveBudget = createArchiveBudget(what),
): number {
  const entries = zip.getEntries();
  assertExtractableEntryCount(entries.length, what);
  for (const entry of entries) {
    // Resolved here as well as inside writeExtractedEntry, so an unsafe name is refused BEFORE
    // its inflate is paid for rather than after.
    const dest = resolveExtractionDest(targetPath, entry.entryName);
    if (entry.isDirectory) {
      fs.mkdirSync(dest, { recursive: true });
      continue;
    }
    writeExtractedEntry(targetPath, entry, budget.read(entry));
  }
  return budget.used;
}

/**
 * The entry-count bound as extraction states it. Directories included: a directory costs zero
 * budget bytes and one inode, so counting only files let 6,000 `d<i>/` entries create 6,002
 * filesystem objects for 1 byte of allowance.
 *
 * Shared with extractArchiveWithDistHash (hash-utils.ts) rather than restated there, so the two
 * extraction sinks cannot end up enforcing different counts.
 */
export function assertExtractableEntryCount(count: number, what: string): void {
  const entryLimit = maxEntryCount();
  if (count > entryLimit) {
    throw new Error(
      `${what} declares ${count} entries, exceeding the limit of ${entryLimit} ` +
        `(PLUGIN_MAX_ARCHIVE_ENTRIES, a count of central-directory records including directories)`,
    );
  }
}

/**
 * Where one entry lands, with containment re-checked AT THE SINK.
 *
 * The caller validates entry names up front (assertSafeZipEntry); restating it here means the
 * guarantee does not depend on that call still being there.
 */
export function resolveExtractionDest(targetPath: string, entryName: string): string {
  const dest = path.join(targetPath, entryName);
  const rel = path.relative(targetPath, dest);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Unsafe zip entry: ${entryName}`);
  }
  return dest;
}

/**
 * Write ONE already-inflated entry, with extractAllTo(target, true) semantics exactly.
 *
 * Factored out rather than duplicated because there are two extraction sinks — this one and
 * extractArchiveWithDistHash in hash-utils.ts — and file mode and mtime feed loadAndRegisterPlugin.
 * Two hand-copied write loops is precisely how one of them silently drifts.
 *
 * MODE 0644, CREATED THAT WAY AND SUBJECT TO THE UMASK. adm-zip's keepOriginalPermission=false
 * writes 0666 and then chmods 0666, which ignores the umask, so its extractor is not used here.
 * Files are created 0644 (the umask can only narrow it) and never chmodded wider; parent directories
 * are created 0755 the same way. `flag: 'wx'` refuses to write over an existing file: the
 * classifier has already refused duplicate names, so an existing file here means something else
 * wrote into a staging tree this import owns. Best-effort utimes, unchanged.
 */
export function writeExtractedEntry(targetPath: string, entry: IZipEntry, content: Buffer): void {
  const dest = resolveExtractionDest(targetPath, entry.entryName);
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o755 });
  fs.writeFileSync(dest, content, { mode: 0o644, flag: 'wx' });
  try {
    fs.utimesSync(dest, entry.header.time, entry.header.time);
  } catch {
    // best-effort: an invalid archive date must not fail extraction of already-written content
  }
}
