import fsSync from 'fs';
import path from 'path';

import type { PluginManifestV2 } from '../../types';
import {
  ARCHIVE_LIMIT_CODE,
  assertArchiveWithinLimits,
  createArchiveBudget,
  maxManifestBytes,
  openArchiveBounded,
  readEntryBounded,
} from '../integrity/archive-limits';
import { DistTreeError, parseDistHash, verifyDistHashString } from '../integrity/dist-hash-v2';
import {
  assertPluginRootLayout,
  classifyArchive,
  computeDistHash,
  extractArchiveWithDistHash,
  PLUGIN_MANIFEST_FILE,
} from '../integrity/hash-utils';
import { assertValidPluginIdentity } from '../manifest-identity';
import { assertValidManifest } from '../manifest-validation';
import { openLocalInstallSource } from './install-source';
import { createStagingDir, removeStagingDir } from './staging';

export interface LocalImportResult {
  manifest: PluginManifestV2;
  archiveData: Buffer;
  extractedPath: string;
  /**
   * Release whatever this import allocated on disk. Idempotent, safe in a finally, never throws
   * for the caller.
   *
   * OWNERSHIP TRAVELS WITH THE VALUE, and that is the whole point of the shape.
   * `extractedPath` is sometimes OWNED and sometimes BORROWED: importPluginFromDirectory returns
   * the CALLER'S own directory, which for a built-in is in-repo source that the plugin executes
   * from. A sink that inferred ownership from the path would rm -rf it. There is no undo for that.
   *
   * So the no-op is chosen HERE, at the site that knows it created nothing, rather than
   * reconstructed at the sink. A caller cannot get it wrong by construction; it can only forget
   * to call it, which leaks disk rather than destroying data.
   */
  cleanup(): Promise<void>;
}

/** The cleanup for a result that owns nothing. Named so its intent is not a mystery at the call site. */
async function noCleanup(): Promise<void> {
  // Deliberately empty: importPluginFromDirectory borrows the caller's directory.
}

export interface LocalImportOptions {
  // Built-in plugins are compiled from in-repo source at build time, so the committed
  // manifest.dist.hash is self-referential: a byte-identical build is not guaranteed across
  // toolchains/platforms, and the hash adds no security over trusting the source itself.
  // Skip the dist-hash checks (format, root layout, walk and equality) for first-party built-in
  // loads, whose root is an in-repo source tree with src/ and tsconfig.json beside dist/; keep
  // every one of them for third-party installs.
  verifyDistHash?: boolean;
  /**
   * Archives only. Runs once the bytes are known to be a plugin archive with a valid manifest, and
   * before anything is staged. The caller's checksum and signature are checked here: earlier, their
   * answer would describe a file that is not a plugin.
   */
  beforeStaging?: () => void;
}

/** Parse mcp-plugin.json and refuse anything that is not a v2 manifest object. */
function parseManifest(content: Buffer, notV2: string): PluginManifestV2 {
  const manifest = JSON.parse(content.toString('utf8')) as PluginManifestV2 | null;
  if (manifest?.manifestVersion !== '2') {
    throw new Error(notV2);
  }
  // The choke point. manifest.name and manifest.version are the only inputs to the plugin
  // id, and the id is joined onto a filesystem root to pick the install directory — so they
  // are validated here, at the earliest moment untrusted bytes have become a manifest object
  // and before anything expensive or filesystem-touching happens.
  assertValidPluginIdentity(manifest);
  return manifest;
}

/**
 * The refusal of a retired v1 dist hash at install, before anything is staged, any row is written or
 * any signature is checked. The signature covers the exact dist.hash string, so a v1 release can
 * only ever be fixed by its publisher re-hashing and re-signing it.
 */
function assertInstallableDistHash(manifest: PluginManifestV2): void {
  parseDistHash(manifest.dist?.hash, {
    subject: `${manifest.name}@${manifest.version}`,
    v1Remedy: 'This server accepts only mcpod-dist-v2; install the re-signed release from the marketplace.',
  });
}

// O_NOFOLLOW: a manifest swapped for a symlink after the root layout check is refused, not followed.
// O_NONBLOCK: one swapped for a FIFO does not hang the open; fstat then refuses it.
const MANIFEST_OPEN_FLAGS =
  fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0) | (fsSync.constants.O_NONBLOCK ?? 0);
const MANIFEST_READ_CHUNK = 64 * 1024;

function manifestNotRegular(cause?: unknown): DistTreeError {
  return new DistTreeError(
    'NOT_REGULAR_FILE',
    `${PLUGIN_MANIFEST_FILE} is not a regular file (symlinks are refused).`,
    cause === undefined ? undefined : { cause },
  );
}

function manifestTooLarge(limit: number): Error & { code: string } {
  const error = new Error(
    `Plugin manifest ${PLUGIN_MANIFEST_FILE} is larger than the ${limit}-byte limit; refusing to read it. ` +
      'The limit comes from PLUGIN_MAX_MANIFEST_BYTES (a byte count).',
  ) as Error & { code: string };
  error.code = ARCHIVE_LIMIT_CODE;
  return error;
}

/**
 * A directory's mcp-plugin.json, read under the archive path's bound: at most maxManifestBytes()
 * bytes, through an O_NOFOLLOW descriptor that must be a regular file. The read stops one chunk past
 * the limit, so a file that grows after its fstat is refused rather than read whole.
 */
function readDirectoryManifest(manifestPath: string): Buffer {
  const limit = maxManifestBytes();
  let fd: number;
  try {
    fd = fsSync.openSync(manifestPath, MANIFEST_OPEN_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ELOOP') {
      throw manifestNotRegular(error);
    }
    if (code === 'ENOENT') {
      throw new Error('Plugin directory is missing mcp-plugin.json', { cause: error });
    }
    throw error;
  }
  try {
    const stats = fsSync.fstatSync(fd);
    if (!stats.isFile()) {
      throw manifestNotRegular();
    }
    if (stats.size > limit) {
      throw manifestTooLarge(limit);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(MANIFEST_READ_CHUNK);
      const read = fsSync.readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) {
        break;
      }
      total += read;
      if (total > limit) {
        throw manifestTooLarge(limit);
      }
      chunks.push(chunk.subarray(0, read));
    }
    return Buffer.concat(chunks, total);
  } finally {
    fsSync.closeSync(fd);
  }
}

export async function importPluginFromDirectory(
  directoryPath: string,
  options: LocalImportOptions = {},
): Promise<LocalImportResult> {
  const verify = options.verifyDistHash !== false;
  // A non-built-in root holds exactly mcp-plugin.json and dist/, checked with lstat BEFORE the
  // manifest is read, so a symlinked manifest is refused rather than followed and parsed. The read
  // itself is bounded and does not follow a link either (readDirectoryManifest), so a manifest
  // swapped after that lstat is refused too.
  if (verify) {
    assertPluginRootLayout(directoryPath);
  }
  const manifestPath = path.join(directoryPath, PLUGIN_MANIFEST_FILE);
  if (!fsSync.existsSync(manifestPath)) {
    throw new Error('Plugin directory is missing mcp-plugin.json');
  }

  const manifest = parseManifest(readDirectoryManifest(manifestPath), 'Plugin directory must contain a v2 manifest');

  if (verify) {
    // Format first, then the walk, then exact equality. A v1 value is refused by name rather than
    // reported as a mismatch, and is never compared.
    assertInstallableDistHash(manifest);
    assertValidManifest(manifest);
    const computedHash = computeDistHash(path.join(directoryPath, 'dist')).hash;
    verifyDistHashString(manifest.dist.hash, computedHash);
  } else {
    assertValidManifest(manifest);
  }

  return {
    manifest,
    archiveData: Buffer.alloc(0),
    extractedPath: directoryPath,
    // NOTHING WAS CREATED, so nothing may be destroyed. `directoryPath` belongs to the caller: for a
    // built-in it is in-repo source under plugins/src/, which the plugin loads from on every activate.
    cleanup: noCleanup,
  };
}

/** Import from a local path: a plugin directory, or an archive that is read once and in full. */
export async function importPluginFromFile(
  filePath: string,
  options: LocalImportOptions = {},
): Promise<LocalImportResult> {
  const source = await openLocalInstallSource(filePath);
  return source.kind === 'directory'
    ? importPluginFromDirectory(source.path, options)
    : importPluginFromBuffer(source.bytes, options);
}

/** Import an archive already in memory. Every archive install, from a file or a URL, ends up here. */
export async function importPluginFromBuffer(
  archiveData: Buffer,
  options: LocalImportOptions = {},
): Promise<LocalImportResult> {
  // openArchiveBounded, NOT `new AdmZip(...)`. The constructor is lazy in adm-zip 0.6.0 (EOCD
  // only), but the very next line materialises the entry list — and a 150,000-entry central
  // directory costs 1.29 GB there. The factory applies the entry-COUNT bound using
  // getEntryCount(), the one accessor that does not materialise, so the bomb is refused before
  // the allocation rather than by a check that has to survive it. See archive-limits.ts.
  const zip = openArchiveBounded(archiveData, 'Plugin archive');
  // THE v2 CLASSIFIER, before any archive content is read. It takes every name from the raw
  // central directory and refuses, with a shared code, anything that is not mcp-plugin.json or a
  // dist/ file or directory under one optional wrapper folder W/ that holds W/mcp-plugin.json —
  // and every name, type, duplicate, case and encoding rule over what is left (hash-utils.ts
  // classifyArchiveEntries). Nothing below may read an entry the classifier did not accept.
  const classified = classifyArchive(zip, { archive: archiveData, allowWrapper: true });
  // Defence in depth behind the classifier, which already refuses every name these two refuse:
  // zip-slip shapes (a dot segment, an empty segment, a backslash, a drive prefix) and names that
  // differ only by case. Kept so the guarantee does not rest on one function.
  for (const entry of zip.getEntries()) {
    assertSafeZipEntry(entry.entryName);
  }
  assertNoCaseCollidingEntries(zip.getEntries().map((entry) => entry.entryName));
  const wrapper = classified.root.replace(/\/$/, '');
  const manifestEntry = classified.manifest;

  // The FIRST byte of archive content anyone reads — before identity validation, before the dist
  // hash, before every other limit — so it needs its own bound rather than inheriting one. A
  // declared-size-0 mcp-plugin.json carrying a real 900 MiB drove peak RSS to 1,935,892 KB and
  // was SIGKILLed (exit 137) under a 1200 MB cap when this was a plain getData().
  const manifestBytes = readEntryBounded(manifestEntry, maxManifestBytes(), 'Plugin manifest');
  // Both install paths funnel through here, the URL path and the local-file path, so this is the one
  // place identity has to be right. Deliberately BEFORE the dist hash and before extraction: it is
  // the earliest point the manifest exists. Nothing below may be moved above it.
  const manifest = parseManifest(manifestBytes, 'Plugin archive must contain a v2 manifest');
  // Right after identity and BEFORE staging: a retired v1 or malformed dist.hash is refused with
  // nothing staged, no row written and no signature checked.
  assertInstallableDistHash(manifest);
  assertValidManifest(manifest);
  options.beforeStaging?.();

  // ONE budget for the whole import, and each entry CHARGED ONCE against it. The second half of
  // that sentence is the part that was missing: hashing used to inflate every dist/ entry and
  // extraction then inflated the same bytes again, so a shared budget bounded 2D + N while
  // PLUGIN_MAX_ARCHIVE_TOTAL_BYTES documents D + N — and a 600,469-byte plugin was refused as a
  // decompression bomb at a 1,000,000-byte limit. extractArchiveWithDistHash hashes from the same
  // buffer it writes, so budget.used is now the true uncompressed payload.
  const budget = createArchiveBudget('Plugin archive');

  // Everything from here to the return is wrapped, because everything from here on WRITES.
  // Before this existed, a refusal mid-extraction left the partial write behind: measured, a
  // 612,884-byte archive with ten declared-0 60 MiB entries threw at assets/blob4.bin and left
  // 251,658,264 bytes across 6 files, with the directory itself surviving. The bug was never that
  // bytes touch disk — the budget already bounds how many — it is that they STAYED, on every path
  // including success, so N sequential rejected requests cost N x the budget.
  //
  // The staging directory is now created BEFORE the hash comparison rather than after it, because
  // the comparison happens once the dist bytes are already staged. That is safe — extraction runs
  // strictly before verifySignatures(manifest), so hash-before-write never stopped an attacker,
  // only wasted disk on a corrupt download — but it does mean a hash mismatch now leaves bytes
  // behind unless this catch reclaims them. It is why the single-pass change and the
  // symlink-aware staging cleanup belong in the same change: either alone is worse than both.
  const tempRoot = await createStagingDir('mcpod-plugin-');
  try {
    // Extraction is a separate hazard with a separate blast radius from hashing: it writes to
    // DISK. The classifier has already refused every entry outside mcp-plugin.json and dist/, so
    // nothing is written beside dist/ — but the dist/ bytes themselves still have to be bounded,
    // because a declared size is attacker text.
    //
    // assertArchiveWithinLimits is kept as the cheap fast path, but it reads declared sizes and a
    // bomb simply declares 0. extractArchiveWithDistHash is what actually holds: one bounded
    // inflate per entry against the cumulative budget above, refusing before it can allocate past
    // the limit and therefore before the write, then a length and CRC check against the central
    // directory. zip.extractAllTo cannot be made safe from out here — it calls entry.getData()
    // internally.
    assertArchiveWithinLimits(zip, 'Plugin archive');
    const { hash: computedHash } = extractArchiveWithDistHash(zip, tempRoot, 'Plugin archive', budget, {
      archive: archiveData,
      allowWrapper: true,
    });
    // Exact equality, after the format check above. No case folding: the signature covers the
    // exact string, so there is exactly one acceptable spelling.
    verifyDistHashString(manifest.dist.hash, computedHash);
  } catch (error) {
    // Release the partial write. Must wrap the EXTRACTION, not merely trail the function: the
    // ~250 MiB this reclaims is written before the throw, not after it.
    await removeStagingDir(tempRoot).catch(() => {
      // A cleanup failure must not replace the error that caused it.
    });
    throw error;
  }
  return {
    manifest,
    archiveData,
    extractedPath: wrapper ? path.join(tempRoot, wrapper) : tempRoot,
    // This import OWNS tempRoot, so this one really deletes. install() calls it in a finally,
    // after copyDirectory has taken what it needs — which is why the leak on the SUCCESS path
    // closes too, and a failure-only fix would have missed it.
    cleanup: () => removeStagingDir(tempRoot),
  };
}

// Reject an archive holding two entry names that differ only by case.
//
// DEFENCE IN DEPTH. The v2 classifier (hash-utils.ts classifyArchiveEntries) is the primary
// refusal: it reports CASE_COLLISION over every dist/ file, directory prefix and directory entry,
// and an entry such as `DIST/index.js` is ENTRY_OUTSIDE_DIST before case is ever considered. The
// hazard both guard is the same: on a case-insensitive filesystem — macOS and Windows by default —
// two names that differ only by case are ONE file, so the bytes that land on disk need not be the
// bytes that were hashed.
// REJECT, never rewrite, because a rewritten path differs from the path the integrity hash and the
// signature covered.
//
// This check spans every entry name, not only dist/ ones, and is strictly a superset of the
// exact-duplicate check. Rejecting is free on conforming input: all 7,077 entries across the 11
// committed builtins were scanned and contain zero case collisions.
export function assertNoCaseCollidingEntries(entryNames: string[]): void {
  const seen = new Map<string, string>();
  for (const name of entryNames) {
    const folded = name.toLowerCase();
    const previous = seen.get(folded);
    if (previous !== undefined) {
      throw new Error(
        `Unsafe zip entry (case-colliding paths ${JSON.stringify(previous)} and ${JSON.stringify(name)}): ` +
          'these are one file on a case-insensitive filesystem, so the integrity hash could cover ' +
          'one of them while the other is what lands on disk',
      );
    }
    seen.set(folded, name);
  }
}

// Guard against zip-slip. A crafted entry name (../../evil.js, an absolute path, or a Windows
// drive/backslash path) would let an extractor write OUTSIDE the extraction root. The extraction
// root is always a fresh temp dir, so safety reduces to: the entry is a relative, separator-clean
// path that does not traverse upward. Traversal is validated against a synthetic root so the
// result does not depend on the host platform.
//
// DEFENCE IN DEPTH since the v2 classifier: every shape refused here is already refused there (a
// "." or ".." segment as PATH_DOT_SEGMENT, a leading "/" as PATH_EMPTY_SEGMENT, a backslash or a
// drive colon as PATH_CHARSET), and resolveExtractionDest re-checks containment at the sink.
//
// This REJECTS where adm-zip would silently REWRITE — Utils.sanitize() quietly relocates an
// escaping path into the target root rather than erroring, so without this guard a hostile
// archive would install "successfully". Rejecting is the security property; containment alone
// is not, because a rewritten path still differs from the path the integrity hash covered.
export function assertSafeZipEntry(entryName: string): void {
  if (entryName === '') {
    throw new Error('Unsafe zip entry (empty entry name)');
  }
  // Reject a literal backslash outright rather than folding it to '/'. APPNOTE 4.4.17.1 mandates
  // '/' as the path separator, so a backslash is already non-conformant, and a reader that folds it
  // (adm-zip's Utils.canonical does, at extraction time) would place the entry at a different path
  // from the one the hash was computed under. The v2 classifier refuses it first, as PATH_CHARSET;
  // this stays as a second, independent refusal. Verified against all 11 committed built-in archives
  // (7077 entries): none contains a backslash, so rejecting it costs nothing on conforming input.
  if (entryName.includes('\\')) {
    throw new Error(`Unsafe zip entry (backslash path separator): ${entryName}`);
  }
  // Any `X:`-prefixed name, not just `X:/`. On Windows `C:evil.js` is DRIVE-RELATIVE — path.resolve
  // reads it against that drive's working directory, which is outside the extraction root.
  if (entryName.startsWith('/') || path.isAbsolute(entryName) || /^[a-zA-Z]:/.test(entryName)) {
    throw new Error(`Unsafe zip entry (absolute path / path traversal): ${entryName}`);
  }
  const syntheticRoot = path.resolve('/__mcpod_zip_root__');
  const dest = path.resolve(syntheticRoot, entryName);
  const rel = path.relative(syntheticRoot, dest);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel)) {
    throw new Error(`Unsafe zip entry (path traversal): ${entryName}`);
  }
}
