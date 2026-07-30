import type AdmZip from 'adm-zip';
import type { IZipEntry } from 'adm-zip';

// Bounds on what a plugin archive is allowed to EXPAND to.
//
// The only limit on this path today is PLUGIN_MAX_DOWNLOAD_BYTES (50 MiB), and that is on
// the COMPRESSED bundle. Deflate reaches ~1000:1 on compressible input, so a bundle well
// inside that limit expands to tens of gigabytes. adm-zip 0.6.0 fixed the FORGED-declared-
// size variant (allocation driven by the header's claimed size, CVE-2026-39244); it does
// nothing about a genuine high-ratio bomb, whose entries decompress to exactly what they
// declare and carry correct CRCs. Measured on 0.6.0 against this repo's own build: a
// 1,223,482-byte archive with four real zero-filled dist/ entries hashed successfully and
// drove peak RSS to 1,623,108 KB — 1028:1, no exception.
//
// This matters pre-AUTHENTICATION. For an http(s) source, loadInstallArtifact writes the
// bundle to a temp file and calls importPluginFromFile, which computes the dist hash and
// extracts — all strictly BEFORE verifySignatures(manifest) in install(). So an unauthenticated
// remote party picks the bytes that drive the allocation.
//
// Defaults are chosen to sit far above real plugin content and far below anything that
// threatens a host: the largest committed built-in archive expands to a few MiB.

function envBytes(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Largest single uncompressed entry. Bounds peak memory, since hashing is streamed one entry at a time. */
export function maxEntryBytes(): number {
  return envBytes('PLUGIN_MAX_ARCHIVE_ENTRY_BYTES', 64 * 1024 * 1024);
}

/** Largest total uncompressed payload. Bounds disk written by extractAllTo and cumulative work. */
export function maxTotalBytes(): number {
  return envBytes('PLUGIN_MAX_ARCHIVE_TOTAL_BYTES', 256 * 1024 * 1024);
}

/** Largest entry count. A million 1-byte entries costs nothing in bytes and everything in syscalls. */
export function maxEntryCount(): number {
  return envBytes('PLUGIN_MAX_ARCHIVE_ENTRIES', 20000);
}

/**
 * Reject an archive whose DECLARED expansion exceeds the limits, without decompressing.
 *
 * The central directory states each entry's uncompressed size, so an over-large archive is
 * refused before a single output byte is allocated. The declared size is attacker text and
 * may understate the truth — that is why the hash path re-checks the bytes it actually gets
 * (see assertEntryWithinLimits) rather than trusting this. This pass is the cheap one that
 * stops the honest bomb; that pass is the one that stops the lying bomb.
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
 * Re-check an entry against the limits using the bytes that ACTUALLY came back.
 *
 * Called after getData() with a running total, because header.size is attacker-controlled
 * and a bomb that understates its size would otherwise walk straight past the declared-size
 * pass above.
 */
export function assertEntryWithinLimits(
  entry: Pick<IZipEntry, 'entryName'>,
  actualBytes: number,
  runningTotal: number,
  what: string,
): void {
  const perEntry = maxEntryBytes();
  if (actualBytes > perEntry) {
    throw new Error(
      `${what} entry ${entry.entryName} expanded to ${actualBytes} bytes, `
      + `exceeding the per-entry limit of ${perEntry}`,
    );
  }
  const total = maxTotalBytes();
  if (runningTotal > total) {
    throw new Error(
      `${what} expanded to more than ${total} bytes in total (decompression bomb); refusing to hash it`,
    );
  }
}
