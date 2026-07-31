import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import AdmZip from 'adm-zip';
import type { IZipEntry } from 'adm-zip';

// Bounds on what a plugin archive is allowed to EXPAND to, and on how many objects it may
// create along the way.
//
// The only limit on this path today is PLUGIN_MAX_DOWNLOAD_BYTES (50 MiB), and that is on
// the COMPRESSED bundle. Deflate reaches ~1000:1 on compressible input, so a bundle well
// inside that limit expands to tens of gigabytes.
//
// This matters pre-AUTHENTICATION. For an http(s) source, loadInstallArtifact writes the
// bundle to a temp file and calls importPluginFromFile, which reads the manifest, computes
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
// ONE BUDGET SPANS AN ENTIRE IMPORT. Before this round, hashing and extraction each built
// their own, so a single import could inflate 2x maxTotalBytes — a real 512 MiB ceiling
// documented as 256 MiB. createArchiveBudget is now created once in importPluginFromFile and
// threaded through both sinks, which is what makes the documented number the true number.

interface LimitSpec {
  fallback: number;
  /** Hard ceiling. An operator may loosen a limit; they may not remove it. */
  ceiling: number;
  unit: 'bytes' | 'entries';
  note: string;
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
      `${name} must be at least 1 ${spec.unit === 'bytes' ? 'byte' : 'entry'} ` +
        `and below 2^53; got ${JSON.stringify(raw)}.`,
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
 * ONE BUDGET IS MEANT TO SPAN AN ENTIRE IMPORT, not one sink. importPluginFromFile inflates every
 * dist/ entry to hash it and then inflates the same bytes again to extract them, so two
 * independent budgets made PLUGIN_MAX_ARCHIVE_TOTAL_BYTES bound 2x what it says: the real
 * per-import ceiling was 512 MiB at a documented 256 MiB. Passing one budget through both sinks is
 * what makes the documented number the true number.
 */
export function createArchiveBudget(what: string): ArchiveBudget {
  const perEntry = maxEntryBytes();
  const total = maxTotalBytes();
  let used = 0;
  return {
    read(entry: IZipEntry): Buffer {
      const remaining = total - used;
      // Name the variable that is actually binding, so an operator who tuned one of them can tell
      // which one refused. Ties go to the per-entry cap, which is the one that also caps memory.
      const limitVar = perEntry <= remaining ? 'PLUGIN_MAX_ARCHIVE_ENTRY_BYTES' : 'PLUGIN_MAX_ARCHIVE_TOTAL_BYTES';
      const data = readEntryBounded(entry, Math.min(perEntry, remaining), what, limitVar);
      used += data.length;
      return data;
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
 * unbounded inflate happens where no caller can reach it. Reproduced against the compiled build
 * before this existed — a 783,417-byte bundle with an honest dist/ whose hash genuinely matched
 * its manifest, plus a declared-size-0 bomb in assets/, returned error=null from
 * importPluginFromFile and wrote 805,306,607 bytes to disk at peak RSS 1,666,116 KB. Nothing
 * hashes assets/, so the dist-only integrity check never sees it.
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
 * Behaviourally this is extractAllTo(targetPath, true) with keepOriginalPermission=false:
 * directories created, parent directories created, mode 0666, best-effort utimes. Parity
 * (file count, relative paths, bytes, mode, mtime) verified against extractAllTo on all 11
 * committed builtins.
 */
export function extractArchiveBounded(
  zip: AdmZip,
  targetPath: string,
  what: string,
  budget: ArchiveBudget = createArchiveBudget(what),
): number {
  const entries = zip.getEntries();
  const entryLimit = maxEntryCount();
  // Directories included. A directory costs zero budget bytes and one inode, so counting only
  // files let 6,000 `d<i>/` entries create 6,002 filesystem objects for 1 byte of allowance.
  if (entries.length > entryLimit) {
    throw new Error(
      `${what} declares ${entries.length} entries, exceeding the limit of ${entryLimit} ` +
        `(PLUGIN_MAX_ARCHIVE_ENTRIES, a count of central-directory records including directories)`,
    );
  }
  for (const entry of entries) {
    const dest = path.join(targetPath, entry.entryName);
    // Containment re-checked at the sink. The caller validates entry names up front; restating it
    // here means the guarantee does not depend on that call still being there.
    const rel = path.relative(targetPath, dest);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(`Unsafe zip entry: ${entry.entryName}`);
    }
    if (entry.isDirectory) {
      fs.mkdirSync(dest, { recursive: true });
      continue;
    }
    const content = budget.read(entry);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, { mode: 0o666 });
    // adm-zip chmods unconditionally after writing, so the result does not depend on umask.
    fs.chmodSync(dest, 0o666);
    try {
      fs.utimesSync(dest, entry.header.time, entry.header.time);
    } catch {
      // best-effort: an invalid archive date must not fail extraction of already-written content
    }
  }
  return budget.used;
}
