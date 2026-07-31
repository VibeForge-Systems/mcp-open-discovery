import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';

import type { PluginManifestV2 } from '../../types';
import {
  assertArchiveWithinLimits,
  createArchiveBudget,
  maxManifestBytes,
  openArchiveBounded,
  readEntryBounded,
} from '../integrity/archive-limits';
import { computeDistHash, extractArchiveWithDistHash } from '../integrity/hash-utils';
import { assertValidPluginIdentity } from '../manifest-identity';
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
   * the CALLER'S own directory, which install() then records as the extraction root and the
   * plugin executes from forever after. A sink that inferred ownership from the path — or from
   * the `archiveData.byteLength > 0` heuristic install() already uses to decide whether to copy —
   * would rm -rf the operator's plugin source on a directory install, and in-repo plugin source
   * on the builtin/dev path. There is no undo for that.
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
  // Skip the equality check for first-party built-in loads; keep it for third-party installs.
  verifyDistHash?: boolean;
}

async function importPluginFromDirectory(
  directoryPath: string,
  options: LocalImportOptions = {},
): Promise<LocalImportResult> {
  const manifestPath = path.join(directoryPath, 'mcp-plugin.json');
  if (!fsSync.existsSync(manifestPath)) {
    throw new Error('Plugin directory is missing mcp-plugin.json');
  }

  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as PluginManifestV2;
  if (manifest.manifestVersion !== '2') {
    throw new Error('Plugin directory must contain a v2 manifest');
  }
  // The choke point. manifest.name and manifest.version are the only inputs to the plugin
  // id, and the id is joined onto a filesystem root to pick the install directory — so they
  // are validated here, at the earliest moment untrusted bytes have become a manifest object
  // and before anything expensive or filesystem-touching happens.
  assertValidPluginIdentity(manifest);

  const distDir = path.join(directoryPath, 'dist');
  if (options.verifyDistHash !== false) {
    const computedHash = computeDistHash(distDir).hash;
    if (computedHash.toLowerCase() !== manifest.dist.hash.toLowerCase()) {
      throw new Error(`dist hash mismatch: manifest=${manifest.dist.hash} computed=${computedHash}`);
    }
  }

  return {
    manifest,
    archiveData: Buffer.alloc(0),
    extractedPath: directoryPath,
    // NOTHING WAS CREATED, so nothing may be destroyed. `directoryPath` is the operator's own
    // plugin directory (or, for a builtin, in-repo source under plugins/src/), and install()
    // records it as the permanent extraction root — the plugin loads from it on every activate.
    cleanup: noCleanup,
  };
}

function findPluginRoot(entries: string[]): string {
  const topLevel = Array.from(new Set(entries.map((entry) => entry.split('/')[0]).filter(Boolean)));
  return topLevel.length === 1 ? (topLevel[0] ?? '') : '';
}

export async function importPluginFromFile(
  filePath: string,
  options: LocalImportOptions = {},
): Promise<LocalImportResult> {
  const stats = await fs.stat(filePath);
  if (stats.isDirectory()) {
    return importPluginFromDirectory(filePath, options);
  }

  const archiveData = await fs.readFile(filePath);
  // openArchiveBounded, NOT `new AdmZip(...)`. The constructor is lazy in adm-zip 0.6.0 (EOCD
  // only), but the very next line materialises the entry list — and a 150,000-entry central
  // directory costs 1.29 GB there. The factory applies the entry-COUNT bound using
  // getEntryCount(), the one accessor that does not materialise, so the bomb is refused before
  // the allocation rather than by a check that has to survive it. See archive-limits.ts.
  const zip = openArchiveBounded(archiveData, 'Plugin archive');
  // Reject zip-slip (path traversal / absolute-path) entries up front, before any archive
  // content is read or extracted, so a malicious archive is rejected before extraction.
  for (const entry of zip.getEntries()) {
    assertSafeZipEntry(entry.entryName);
  }
  const entryNames = zip.getEntries().map((entry) => entry.entryName);
  assertNoCaseCollidingEntries(entryNames);
  const rootPrefix = findPluginRoot(entryNames);
  const manifestEntry = zip.getEntry(rootPrefix ? `${rootPrefix}/mcp-plugin.json` : 'mcp-plugin.json');
  if (!manifestEntry) {
    throw new Error('Plugin archive is missing mcp-plugin.json');
  }

  // The FIRST byte of archive content anyone reads — before identity validation, before the dist
  // hash, before every other limit — so it needs its own bound rather than inheriting one. A
  // declared-size-0 mcp-plugin.json carrying a real 900 MiB drove peak RSS to 1,935,892 KB and
  // was SIGKILLed (exit 137) under a 1200 MB cap when this was a plain getData().
  const manifestBytes = readEntryBounded(manifestEntry, maxManifestBytes(), 'Plugin manifest');
  const manifest = JSON.parse(manifestBytes.toString('utf8')) as PluginManifestV2;
  if (manifest.manifestVersion !== '2') {
    throw new Error('Plugin archive must contain a v2 manifest');
  }
  // Both install paths funnel through here — the URL path (plugin-manager loadInstallArtifact
  // writes the download to a temp file and calls this) and the local-file path — so this is
  // the one place identity has to be right. Deliberately BEFORE the dist hash and before
  // extraction: it is the earliest point the manifest exists, and it precedes every expensive and
  // every filesystem operation. Nothing below may be moved above it.
  assertValidPluginIdentity(manifest);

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
    // DISK, and it writes EVERY entry, not just dist/ ones. A bomb parked in `assets/` is
    // invisible to the dist-only hashing loop, so an archive whose dist/ hash genuinely matches
    // its manifest still gets here with an arbitrary payload in tow — measured at 805,306,607
    // bytes written from a 783,417-byte bundle, with error=null.
    //
    // assertArchiveWithinLimits is kept as the cheap fast path, but it reads declared sizes and a
    // bomb simply declares 0. extractArchiveWithDistHash is what actually holds: one bounded
    // inflate per entry against the cumulative budget above, refusing before it can allocate past
    // the limit and therefore before the write. zip.extractAllTo cannot be made safe from out
    // here — it calls entry.getData() internally.
    assertArchiveWithinLimits(zip, 'Plugin archive');
    const { hash: computedHash } = extractArchiveWithDistHash(zip, tempRoot, 'Plugin archive', budget);
    if (computedHash.toLowerCase() !== manifest.dist.hash.toLowerCase()) {
      throw new Error(`dist hash mismatch: manifest=${manifest.dist.hash} computed=${computedHash}`);
    }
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
    extractedPath: rootPrefix ? path.join(tempRoot, rootPrefix) : tempRoot,
    // This import OWNS tempRoot, so this one really deletes. install() calls it in a finally,
    // after copyDirectory has taken what it needs — which is why the leak on the SUCCESS path
    // closes too, and a failure-only fix would have missed it.
    cleanup: () => removeStagingDir(tempRoot),
  };
}

// Reject an archive holding two entry names that differ only by case.
//
// THE HAZARD IS A COLLISION WITH A HASHED PATH, not case as such. computeDistHashFromZip matches
// `dist/` case-sensitively, so {dist/index.js: benign, DIST/index.js: EVIL} hashes byte-identically
// to the benign archive alone (reproduced: both
// sha256:18d96289990d2f9a0c604e05621b5e5564ba2bed92f01909bd0931af95971012) while extraction writes
// both names. On a case-insensitive filesystem — macOS and Windows by default — those are ONE file
// and the unhashed entry wins. Same shape as the `dist\index.js` backslash bypass and closed the
// same way: REJECT, never rewrite, because a rewritten path differs from the path the integrity
// hash and the signature covered.
//
// Rejecting is free on conforming input: all 7,077 entries across the 11 committed builtins were
// scanned and contain zero case collisions. It is also strictly a superset of the exact-duplicate
// check, which matters because the raw-zip writer this repo tests with emits duplicate names
// verbatim where AdmZip.addFile would have collapsed them.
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
// drive/backslash path) would let extractAllTo write OUTSIDE the extraction root. The extraction
// root is always a fresh temp dir, so safety reduces to: the entry is a relative, separator-clean
// path that does not traverse upward. Traversal is validated against a synthetic root so the
// result does not depend on the host platform.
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
  // '/' as the path separator, so a backslash is already non-conformant — and accepting it opens a
  // hash bypass: adm-zip's Utils.canonical folds '\' to '/' at EXTRACTION time, but the dist-hash
  // marker (/(?:^|\/)dist\//, hash-utils.ts) matches the RAW name. So `dist\index.js` is invisible
  // to the integrity hash yet lands on `<root>/dist/index.js`, where it overwrites the hashed
  // `dist/index.js` (extractAllTo writes with overwrite=true and the later entry wins). An archive
  // carrying both names therefore hashes byte-identically to the benign one while extracting
  // attacker-controlled bytes. Verified against all 11 committed built-in archives (7077 entries):
  // none contains a backslash, so rejecting it costs nothing on conforming input.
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
