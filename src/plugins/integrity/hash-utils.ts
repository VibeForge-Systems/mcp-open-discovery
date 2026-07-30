import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';

import { assertArchiveWithinLimits, assertEntryWithinLimits } from './archive-limits';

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
  files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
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

export function computeDistHashFromZip(zip: AdmZip): string {
  // Match dist/ entries whether the archive is flat (`dist/...`) or wrapped under a single
  // top-level directory (`plugin@1.0.0/dist/...`). Without prefix-awareness a wrapped archive
  // would match nothing, yield an empty file set, and produce the empty-set hash — silently
  // bypassing content integrity. The relativePath is taken from the segment AFTER `dist/`.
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
    .sort((left, right) => left.relativePath.localeCompare(right.relativePath));

  if (files.length === 0) {
    throw new Error('Archive contains no dist/ files to hash; refusing to compute an empty-set integrity hash');
  }

  // Bound the expansion from the central directory FIRST, so an honest bomb is refused
  // without allocating one output byte. This runs before any getData() below.
  assertArchiveWithinLimits(zip, 'Plugin archive');

  // STREAM. The previous shape built the whole array — every dist/ entry's decompressed
  // Buffer — and only then hashed it, so peak memory was the sum of the archive's entire
  // expanded dist/ payload. sha256 is incremental, so nothing needs to be held: one entry's
  // bytes live at a time, and peak is bounded by the per-entry limit rather than the total.
  //
  // The hash VALUE is unchanged. buildHashHex fed exactly relativePath + '\n' + content in
  // this same sorted order, so an already-published, already-signed plugin still verifies —
  // pinned by the GOLDEN_DIST_HASH constant in testing/test_integrity_dist_hash.js.
  const hash = crypto.createHash('sha256');
  let expandedTotal = 0;
  for (const file of files) {
    const content = file.entry.getData();
    // header.size is attacker text, so the declared-size pass above can be lied to. Check
    // what actually came back, cumulatively, so an understated bomb is caught mid-stream.
    expandedTotal += content.length;
    assertEntryWithinLimits(file.entry, content.length, expandedTotal, 'Plugin archive');
    hash.update(file.relativePath);
    hash.update('\n');
    hash.update(content);
  }

  return `sha256:${hash.digest('hex')}`;
}

export function verifyDistHash(distDir: string, expectedHash: string): boolean {
  return computeDistHash(distDir).hash.toLowerCase() === expectedHash.toLowerCase();
}