import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import type AdmZip from 'adm-zip';
import type { IZipEntry } from 'adm-zip';

// Bounds on what a plugin archive is allowed to EXPAND to.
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
// archive — and pushes OUR budget into zlib as maxOutputLength, which refuses before the
// output buffer is allocated.
//
// Defaults are chosen to sit far above real plugin content and far below anything that
// threatens a host. Measured across the 11 committed builtins: largest single entry
// 9,391,389 B (7x headroom under the 64 MiB per-entry cap), largest archive total
// 16,777,296 B (16x under 256 MiB), largest entry count 969 (20x under 20000).

function envBytes(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Largest single uncompressed entry. Enforced as an inflate bound, so it caps peak memory. */
export function maxEntryBytes(): number {
  return envBytes('PLUGIN_MAX_ARCHIVE_ENTRY_BYTES', 64 * 1024 * 1024);
}

/** Largest total uncompressed payload. Bounds disk written by extraction and cumulative work. */
export function maxTotalBytes(): number {
  return envBytes('PLUGIN_MAX_ARCHIVE_TOTAL_BYTES', 256 * 1024 * 1024);
}

/** Largest entry count. A million 1-byte entries costs nothing in bytes and everything in syscalls. */
export function maxEntryCount(): number {
  return envBytes('PLUGIN_MAX_ARCHIVE_ENTRIES', 20000);
}

/**
 * Largest mcp-plugin.json. Read before identity validation and before every other limit, so it
 * needs its own bound. The largest committed builtin manifest is 1,744 bytes — 2400x headroom.
 */
export function maxManifestBytes(): number {
  return envBytes('PLUGIN_MAX_MANIFEST_BYTES', 4 * 1024 * 1024);
}

const STORED = 0;
const DEFLATED = 8;

/** Marks a refusal that came from a size budget rather than a malformed archive. */
export const ARCHIVE_LIMIT_CODE = 'ERR_ARCHIVE_ENTRY_TOO_LARGE';

function overBudget(what: string, entryName: string, limit: number): Error & { code: string } {
  const error = new Error(
    `${what} entry ${entryName} exceeds the ${limit}-byte budget (decompression bomb); refusing to expand it`,
  ) as Error & { code: string };
  error.code = ARCHIVE_LIMIT_CODE;
  return error;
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
 * The entry-COUNT check is the one bound that only exists here: the bounded reader caps bytes,
 * not syscalls.
 */
export function assertArchiveWithinLimits(zip: AdmZip, what: string): void {
  const entries = zip.getEntries().filter((entry) => !entry.isDirectory);
  const entryLimit = maxEntryCount();
  if (entries.length > entryLimit) {
    throw new Error(`${what} declares ${entries.length} entries, exceeding the limit of ${entryLimit}`);
  }

  const perEntry = maxEntryBytes();
  const total = maxTotalBytes();
  let declaredTotal = 0;
  for (const entry of entries) {
    const declared = entry.header.size;
    if (declared > perEntry) {
      throw new Error(
        `${what} entry ${entry.entryName} declares ${declared} uncompressed bytes, `
        + `exceeding the per-entry limit of ${perEntry}`,
      );
    }
    declaredTotal += declared;
    if (declaredTotal > total) {
      throw new Error(
        `${what} declares more than ${total} uncompressed bytes in total `
        + `(decompression bomb); refusing to expand it`,
      );
    }
  }
}

/**
 * Decompress ONE entry, refusing before the output buffer is allocated if it would exceed `limit`.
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
export function readEntryBounded(entry: IZipEntry, limit: number, what: string): Buffer {
  const header = entry.header as IZipEntry['header'] & { changed?: boolean };

  if (entry.isDirectory) {
    return Buffer.alloc(0);
  }

  if (header.changed) {
    const data = entry.getData();
    if (data.length > limit) {
      throw overBudget(what, entry.entryName, limit);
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
    throw overBudget(what, entry.entryName, limit);
  }

  let data: Buffer;
  switch (header.method) {
    case STORED:
      if (raw.length > limit) {
        throw overBudget(what, entry.entryName, limit);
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
          throw overBudget(what, entry.entryName, limit);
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
  if ((zlib.crc32(data) >>> 0) !== (expectedCrc >>> 0)) {
    throw new Error(`${what} entry ${entry.entryName}: CRC32 mismatch`);
  }
  return data;
}

export interface ArchiveBudget {
  /** Decompress one entry against the remaining budget. Throws before allocating if it does not fit. */
  read(entry: IZipEntry): Buffer;
  /** Bytes expanded so far. */
  readonly used: number;
}

/**
 * A cumulative budget across an archive, enforced as an inflate bound rather than a running sum.
 *
 * The subtlety worth stating: the remaining total is pushed DOWN into maxOutputLength, so no
 * arrangement of per-entry sizes can exceed the total and the refusal lands BEFORE the offending
 * allocation. Measured: six 50 MiB declared-0 entries, each individually inside the 64 MiB
 * per-entry cap, against the 256 MiB total — entries 1-5 expand, then entry 6 is offered
 * min(64 MiB, 256 MiB - 250 MiB) = 6,291,456 bytes and zlib itself refuses.
 */
export function createArchiveBudget(what: string): ArchiveBudget {
  const perEntry = maxEntryBytes();
  const total = maxTotalBytes();
  let used = 0;
  return {
    read(entry: IZipEntry): Buffer {
      const data = readEntryBounded(entry, Math.min(perEntry, total - used), what);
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
 * Behaviourally this is extractAllTo(targetPath, true) with keepOriginalPermission=false:
 * directories created, parent directories created, mode 0666, best-effort utimes. Parity
 * (file count, relative paths, bytes, mode, mtime) verified against extractAllTo on all 11
 * committed builtins.
 */
export function extractArchiveBounded(zip: AdmZip, targetPath: string, what: string): number {
  const budget = createArchiveBudget(what);
  for (const entry of zip.getEntries()) {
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
