import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';

import { assertArchiveWithinLimits, createArchiveBudget, type ArchiveBudget } from './archive-limits';
import { comparePluginPaths } from './path-order';

export interface DistHashResult {
  hash: string;
  fileCount: number;
  totalBytes: number;
}

export interface DetailedDistHashResult extends DistHashResult {
  files: string[];
}

function collectOrderedFiles(rootDir: string): Array<{ relativePath: string; absolutePath: string; bytes: number }> {
  const files: Array<{ relativePath: string; absolutePath: string; bytes: number }> = [];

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
      files.push({
        relativePath: path.relative(rootDir, absolutePath).replace(/\\/g, '/'),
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

export function computeDistHashDetailed(distDir: string): DetailedDistHashResult {
  const files = collectOrderedFiles(distDir);
  const totalBytes = files.reduce((total, file) => total + file.bytes, 0);
  const hashHex = buildHashHex(files);
  return {
    hash: `sha256:${hashHex}`,
    fileCount: files.length,
    totalBytes,
    files: files.map((file) => file.relativePath),
  };
}

export function computeDistHash(distDir: string): DistHashResult {
  const { hash, fileCount, totalBytes } = computeDistHashDetailed(distDir);
  return { hash, fileCount, totalBytes };
}

export function computeDistHashFromZip(zip: AdmZip, budget?: ArchiveBudget): string {
  // Match dist/ entries whether the archive is flat (`dist/...`) or wrapped under a single
  // top-level directory (`plugin@1.0.0/dist/...`). Without prefix-awareness a wrapped archive
  // would match nothing, yield an empty file set, and produce the empty-set hash — silently
  // bypassing content integrity. The relativePath is taken from the segment AFTER `dist/`.
  //
  // THE MARKER IS CASE-SENSITIVE, AND THAT IS A REAL EDGE, closed elsewhere rather than here.
  // Reproduced: {dist/index.js: benign} and {dist/index.js: benign, DIST/index.js: EVIL} both
  // hash to sha256:18d96289990d2f9a0c604e05621b5e5564ba2bed92f01909bd0931af95971012, while
  // extraction writes BOTH names — which on a case-insensitive filesystem (macOS, Windows,
  // ciopfs) is one file, and the unhashed one wins. Same family as the `dist\index.js` backslash
  // bypass, and closed the same way: by REJECTING the archive at import
  // (assertNoCaseCollidingEntries in ../marketplace/local-import.ts) rather than by folding case
  // here. Folding here would silently change which bytes are hashed, and a rewrite that differs
  // from what the signature covered is exactly what the backslash finding warned against.
  //
  // What this function still does NOT bound, unchanged and recorded in
  // docs/LAUNCH_READINESS_AUDIT_2026-07.md under `dist-hash-format-defects`: content OUTSIDE
  // dist/ is extracted onto Node's require() path without being hashed at all, and the marker
  // matches `/dist/` at ANY depth. Neither is fixed by anything above.
  const distMarker = /(?:^|\/)dist\//;
  const files = zip
    .getEntries()
    .filter((entry) => !entry.isDirectory && distMarker.test(entry.entryName))
    .map((entry) => {
      const match = entry.entryName.match(/(?:^|\/)dist\/(.*)$/);
      return {
        relativePath: match?.[1] ?? entry.entryName,
        entry,
      };
    })
    // Pinned to en-US. See path-order.ts — bare localeCompare made this digest depend on LC_ALL.
    .sort((left, right) => comparePluginPaths(left.relativePath, right.relativePath));

  if (files.length === 0) {
    throw new Error('Archive contains no dist/ files to hash; refusing to compute an empty-set integrity hash');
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
  // The budget is SHARED with extraction when the caller supplies one. importPluginFromFile
  // inflates every dist/ entry here and then inflates the same bytes again in
  // extractArchiveBounded; with two independent budgets PLUGIN_MAX_ARCHIVE_TOTAL_BYTES bounded
  // 2x what it claimed (a real 512 MiB ceiling documented as 256 MiB). A caller that is the sole
  // sink may omit it and get a fresh one.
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

export function verifyDistHash(distDir: string, expectedHash: string): boolean {
  return computeDistHash(distDir).hash.toLowerCase() === expectedHash.toLowerCase();
}