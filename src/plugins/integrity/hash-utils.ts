import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import type { IZipEntry } from 'adm-zip';

import {
  assertArchiveWithinLimits,
  assertExtractableEntryCount,
  createArchiveBudget,
  resolveExtractionDest,
  writeExtractedEntry,
  type ArchiveBudget,
} from './archive-limits';
import { comparePluginPaths } from './path-order';

export interface DistHashResult {
  hash: string;
  fileCount: number;
  totalBytes: number;
}

export interface DetailedDistHashResult extends DistHashResult {
  files: string[];
}

/**
 * What the on-disk walk calls itself in a refusal. Distinct from 'Plugin archive' so an operator
 * reading `... exceeds the N-byte budget` can tell which of the two sinks refused.
 */
const ON_DISK_WHAT = 'Plugin dist directory';

/**
 * Walk the tree, REFUSING as it goes rather than after it has read everything.
 *
 * THE HOLE THIS CLOSES. The zip half of the dist hash has been bounded since computeDistHashFromZip
 * took an ArchiveBudget; this half had no bound of any kind — it collected every file and
 * readFileSync'd every one of them. Two consequences, both reachable:
 *   - importPluginFromDirectory (../marketplace/local-import.ts) hashes an operator-supplied
 *     directory through here, so a directory install got NONE of the protection the archive path
 *     has;
 *   - plugin-loader re-hashes the EXTRACTED tree through here on every load, so an archive got the
 *     protection only until its bytes reached disk.
 *
 * THE CHARGE IS MADE FROM stat(), BEFORE THE READ, and the ordering is the whole point. Sizes are
 * charged during the walk and the content is read afterwards in buildHashHex, so an oversized tree
 * is refused with ZERO files opened rather than after the bytes are already in memory — the same
 * property the zip path gets from pushing the remaining allowance into zlib as maxOutputLength.
 *
 * Sizes are trusted here in a way a zip's declared sizes are NOT (readEntryBounded never reads
 * one): st_size for a regular file is what the kernel will hand readFileSync, not text an attacker
 * wrote into an archive header.
 *
 * The COUNT bound is not decoration either: a million empty files spends no budget bytes at all
 * while costing a million statSync calls and a million array entries. It reuses
 * assertExtractableEntryCount so the two sinks cannot end up enforcing different counts, and it is
 * applied per file during the walk rather than to the finished list, so it too fires early.
 *
 * Symlinks are skipped, unchanged: a Dirent reports d_type, so a symlink is neither isDirectory()
 * nor isFile() and never enters the walk — which is also what stops a symlink loop from making
 * this recursion unbounded in depth.
 */
function collectOrderedFiles(
  rootDir: string,
  budget: ArchiveBudget,
): Array<{ relativePath: string; absolutePath: string; bytes: number }> {
  const files: Array<{ relativePath: string; absolutePath: string; bytes: number }> = [];
  let seen = 0;

  function walk(currentDir: string): void {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const absolutePath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(absolutePath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }

      const stats = fs.statSync(absolutePath);
      const relativePath = path.relative(rootDir, absolutePath).replace(/\\/g, '/');
      seen += 1;
      assertExtractableEntryCount(seen, ON_DISK_WHAT);
      budget.charge(stats.size, relativePath);
      files.push({
        relativePath,
        absolutePath,
        bytes: stats.size,
      });
    }
  }

  walk(rootDir);
  // Pinned to en-US, not the host locale. See path-order.ts: a bare localeCompare() made this
  // hash depend on LC_ALL, producing five to six distinct digests per artifact across common
  // locales. The pinned collator reproduces every committed value exactly.
  files.sort((left, right) => comparePluginPaths(left.relativePath, right.relativePath));
  return files;
}

// The on-disk half. The zip half hashes incrementally in computeDistHashFromZip rather than
// calling through here, because it must not hold every entry's decompressed bytes at once —
// but it feeds this exact sequence (relativePath, '\n', content, in the same sorted order),
// so the two produce identical digests for identical content.
function buildHashHex(files: Array<{ relativePath: string; absolutePath: string }>): string {
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    hash.update(file.relativePath);
    hash.update('\n');
    hash.update(fs.readFileSync(file.absolutePath));
  }
  return hash.digest('hex');
}

/**
 * `budget` defaults to a FRESH one rather than to no budget at all, so every existing caller
 * becomes bounded without being edited — the same defaulting extractArchiveBounded uses. Pass one
 * in only to share an allowance with something else in the same import.
 */
export function computeDistHashDetailed(
  distDir: string,
  budget: ArchiveBudget = createArchiveBudget(ON_DISK_WHAT),
): DetailedDistHashResult {
  const files = collectOrderedFiles(distDir, budget);
  const totalBytes = files.reduce((total, file) => total + file.bytes, 0);
  const hashHex = buildHashHex(files);
  return {
    hash: `sha256:${hashHex}`,
    fileCount: files.length,
    totalBytes,
    files: files.map((file) => file.relativePath),
  };
}

export function computeDistHash(distDir: string, budget?: ArchiveBudget): DistHashResult {
  const { hash, fileCount, totalBytes } = computeDistHashDetailed(distDir, budget);
  return { hash, fileCount, totalBytes };
}

/** One dist/ entry, paired with the path the integrity hash covers it under. */
export interface SelectedDistEntry {
  relativePath: string;
  entry: IZipEntry;
}

/**
 * WHICH entries the dist hash covers, under WHAT names, in WHAT order.
 *
 * THE SINGLE DEFINITION, and it is factored out for one reason: there are now two callers —
 * computeDistHashFromZip below and extractArchiveWithDistHash beneath it — and a second copy of
 * this filter/relative-path/sort logic is the one way a change here can silently move a published
 * hash. Sharing the selection is what makes "the two produce the same digest" provable rather
 * than hopeful. A wrong hash invalidates every signed plugin, so the structure has to carry that
 * guarantee, not a comment.
 *
 * Takes the already-materialised entry array rather than the AdmZip, so both callers can work
 * from ONE getEntries() call and compare entries by object identity without depending on adm-zip
 * returning the same objects twice.
 *
 * Match dist/ entries whether the archive is flat (`dist/...`) or wrapped under a single
 * top-level directory (`plugin@1.0.0/dist/...`). Without prefix-awareness a wrapped archive
 * would match nothing, yield an empty file set, and produce the empty-set hash — silently
 * bypassing content integrity. The relativePath is taken from the segment AFTER `dist/`.
 *
 * THE MARKER IS CASE-SENSITIVE, AND THAT IS A REAL EDGE, closed elsewhere rather than here.
 * Reproduced: {dist/index.js: benign} and {dist/index.js: benign, DIST/index.js: EVIL} both
 * hash to sha256:18d96289990d2f9a0c604e05621b5e5564ba2bed92f01909bd0931af95971012, while
 * extraction writes BOTH names — which on a case-insensitive filesystem (macOS, Windows,
 * ciopfs) is one file, and the unhashed one wins. Same family as the `dist\index.js` backslash
 * bypass, and closed the same way: by REJECTING the archive at import
 * (assertNoCaseCollidingEntries in ../marketplace/local-import.ts) rather than by folding case
 * here. Folding here would silently change which bytes are hashed, and a rewrite that differs
 * from what the signature covered is exactly what the backslash finding warned against.
 *
 * What this still does NOT bound, unchanged and recorded in
 * docs/archive/LAUNCH_READINESS_AUDIT_2026-07.md under `dist-hash-format-defects`: content OUTSIDE
 * dist/ is extracted onto Node's require() path without being hashed at all, and the marker
 * matches `/dist/` at ANY depth. Neither is fixed by anything here — and the second of those is
 * exactly why hashing the EXTRACTED directory instead of the archive is not an option: a walk of
 * `<root>/dist` misses `vendor/dist/b.js`, which this marker covers, so the two digests differ
 * on the same archive.
 */
export function selectDistEntries(entries: readonly IZipEntry[]): SelectedDistEntry[] {
  const distMarker = /(?:^|\/)dist\//;
  return (
    entries
      .filter((entry) => !entry.isDirectory && distMarker.test(entry.entryName))
      .map((entry) => {
        const match = entry.entryName.match(/(?:^|\/)dist\/(.*)$/);
        return {
          relativePath: match?.[1] ?? entry.entryName,
          entry,
        };
      })
      // Pinned to en-US. See path-order.ts — bare localeCompare made this digest depend on LC_ALL.
      .sort((left, right) => comparePluginPaths(left.relativePath, right.relativePath))
  );
}

/** The refusal every dist-hash caller shares when an archive carries no dist/ content at all. */
const NO_DIST_ENTRIES = 'Archive contains no dist/ files to hash; refusing to compute an empty-set integrity hash';

export function computeDistHashFromZip(zip: AdmZip, budget?: ArchiveBudget): string {
  const files = selectDistEntries(zip.getEntries());

  if (files.length === 0) {
    throw new Error(NO_DIST_ENTRIES);
  }

  // Cheap fast path only: refuses an archive that is HONEST about being huge without spending
  // CPU inflating it. It reads header.size, which is attacker text, so nothing below may assume
  // it saw the truth. See archive-limits.ts.
  assertArchiveWithinLimits(zip, 'Plugin archive');

  // STREAM, against a bound we own. sha256 is incremental, so only one entry's bytes need to be
  // live at a time — and budget.read() pushes the remaining allowance into zlib as
  // maxOutputLength, so an oversized entry is refused before it can allocate more than the limit
  // rather than after the whole payload exists. entry.getData() cannot do that: adm-zip disables
  // its own cap when the entry declares size 0, and a 1 GiB payload behind a declared 0 drove
  // peak RSS to 2,190,968 KB here (SIGKILL under a 1200 MB cap) before any check could run.
  // Through budget.read() the same archive is refused in 168 ms at peak RSS 138,884 KB.
  //
  // NOT THE IMPORT PATH ANY MORE, and the reason is a bug this shape cannot avoid. Sharing one
  // budget with extraction charged every dist/ entry TWICE — once here, once when
  // extractArchiveBounded re-inflated the same bytes — so PLUGIN_MAX_ARCHIVE_TOTAL_BYTES bounded
  // 2D + N rather than the D + N it documents, and an honest 600,469-byte plugin was refused as a
  // decompression bomb at a 1,000,000-byte limit. importPluginFromFile now calls
  // extractArchiveWithDistHash below, which inflates once. This entry point remains for callers
  // that want the digest and nothing else (mcp_od_store_verify, the integrity suites); passing a
  // budget is still supported and still shares the allowance, it just no longer double-charges
  // because nothing re-reads these entries afterwards.
  //
  // The hash VALUE is unchanged. readEntryBounded returns byte-identical output to getData()
  // for every archive that is allowed through, and buildHashHex fed exactly
  // relativePath + '\n' + content in this same sorted order — so an already-published,
  // already-signed plugin still verifies. Pinned by the GOLDEN_DIST_HASH constant in
  // testing/test_integrity_dist_hash.js, including a fixture that declares 0 on every entry,
  // and by every committed builtin against its OWN embedded manifest hash.
  const readBudget = budget ?? createArchiveBudget('Plugin archive');
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    const content = readBudget.read(file.entry);
    hash.update(file.relativePath);
    hash.update('\n');
    hash.update(content);
  }

  return `sha256:${hash.digest('hex')}`;
}

export interface ExtractedDistHash {
  /** `sha256:<hex>` over the dist/ entries, identical to computeDistHashFromZip on the same zip. */
  hash: string;
  /** Uncompressed bytes charged to the budget by this call. */
  bytes: number;
}

/**
 * Extract EVERY entry and compute the dist hash in ONE pass, inflating each entry exactly once.
 *
 * WHY THIS EXISTS. importPluginFromFile used to hash and then extract, which inflated every dist/
 * entry twice. With a per-sink budget that made PLUGIN_MAX_ARCHIVE_TOTAL_BYTES bound 2x what it
 * documented; with the single shared budget introduced to fix that, it made the same limit bound
 * 2D + N for D dist bytes and N non-dist bytes. Proven against the compiled build: a 1,125-byte
 * archive holding one 600,000-byte dist/index.js, a valid v2 manifest and a CORRECT dist hash was
 * refused at PLUGIN_MAX_ARCHIVE_TOTAL_BYTES=1000000 — 40% under the limit — with
 * `entry dist/index.js exceeds the 399531-byte budget (decompression bomb)`, where 399,531 is
 * 1,000,000 minus the already-charged payload. Legitimate plugins failing to install and being
 * reported as attacks is a worse failure than the ceiling being loose.
 *
 * REUSE IS SOUND BECAUSE THE EXTRACTED SET IS A STRICT SUPERSET OF THE HASHED SET. Extraction
 * writes every entry; hashing covers only dist/ ones. So every byte hashed is a byte that was
 * going to be written anyway, and the only thing removed is the second inflate. Phase B below
 * must still write the non-dist entries — a bomb parked in `assets/` is invisible to the
 * dist-only hash and is exactly the case extractArchiveBounded was introduced for.
 *
 * THE HASH VALUE IS UNCHANGED, structurally: this and computeDistHashFromZip share
 * selectDistEntries, so the file set, the relative paths and the sort order are one definition,
 * and the update sequence (relativePath, '\n', content) is the same. Verified empirically as well
 * — identical digest AND identical extracted tree on all 11 committed builtins.
 *
 * THE HASH CHECK NOW HAPPENS AFTER dist BYTES ARE STAGED. That is a deliberate and bounded
 * change, not an oversight:
 *   - It is not an authentication boundary. Extraction already runs strictly BEFORE
 *     verifySignatures(manifest) in install() (see archive-limits.ts), and the manifest is
 *     attacker-controlled at this point, so an attacker simply publishes the correct hash of
 *     their own payload. Hash-before-write stops no attacker; it only avoids wasted disk on a
 *     corrupt download.
 *   - assertValidPluginIdentity — the check the commit history documents as load-bearing — still
 *     runs before any of this, untouched.
 *   - The bytes are reclaimed: the only caller stages into a directory it owns and destroys it on
 *     any throw. THAT is why this must not ship without the staging-cleanup fix beside it; with
 *     cleanup no-opping, a hash-mismatch flood would leak staging.
 */
export function extractArchiveWithDistHash(
  zip: AdmZip,
  targetPath: string,
  what: string,
  budget: ArchiveBudget = createArchiveBudget(what),
): ExtractedDistHash {
  // ONE getEntries() call feeds both phases, so `hashed` below can compare by object identity
  // without assuming adm-zip hands back the same objects on a second call.
  const entries = zip.getEntries();
  assertExtractableEntryCount(entries.length, what);

  const files = selectDistEntries(entries);
  if (files.length === 0) {
    throw new Error(NO_DIST_ENTRIES);
  }
  // Object identity, not name. Safe because the caller has already rejected duplicate and
  // case-colliding names (assertNoCaseCollidingEntries), and exact because both sets come from
  // the single `entries` array above.
  const hashed = new Set<IZipEntry>(files.map((file) => file.entry));

  // PHASE A — the hashed entries, in the hash's own sorted order. sha256 is incremental, so only
  // one entry's bytes are live at a time, and each buffer is written straight to disk after it is
  // folded into the digest.
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    const content = budget.read(file.entry);
    hash.update(file.relativePath);
    hash.update('\n');
    hash.update(content);
    writeExtractedEntry(targetPath, file.entry, content);
  }

  // PHASE B — everything else, in central-directory order, exactly as extractArchiveBounded does
  // it. Directories are materialised here even when phase A already created them implicitly;
  // mkdir recursive is idempotent, so the resulting tree is identical either way.
  for (const entry of entries) {
    if (hashed.has(entry)) {
      continue;
    }
    const dest = resolveExtractionDest(targetPath, entry.entryName);
    if (entry.isDirectory) {
      fs.mkdirSync(dest, { recursive: true });
      continue;
    }
    writeExtractedEntry(targetPath, entry, budget.read(entry));
  }

  return { hash: `sha256:${hash.digest('hex')}`, bytes: budget.used };
}

/**
 * A budget refusal is NOT a hash mismatch and must not be reported as one: it propagates, so the
 * caller (plugin-loader) fails the load with the refusal that names the limit rather than with
 * `dist hash mismatch`, which would send an operator hunting for a corrupted plugin.
 */
export function verifyDistHash(distDir: string, expectedHash: string, budget?: ArchiveBudget): boolean {
  return computeDistHash(distDir, budget).hash.toLowerCase() === expectedHash.toLowerCase();
}
