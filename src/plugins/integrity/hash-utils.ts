import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';

import { assertArchiveWithinLimits, createArchiveBudget } from './archive-limits';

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

  // Cheap fast path only: refuses an archive that is HONEST about being huge without spending
  // CPU inflating it. It reads header.size, which is attacker text, so nothing below may assume
  // it saw the truth. See archive-limits.ts.
  assertArchiveWithinLimits(zip, 'Plugin archive');

  // STREAM, against a bound we own. sha256 is incremental, so only one entry's bytes need to be
  // live at a time — and budget.read() pushes the remaining allowance into zlib as
  // maxOutputLength, so an oversized entry is refused BEFORE its output buffer is allocated
  // rather than after. entry.getData() cannot do that: adm-zip disables its own cap when the
  // entry declares size 0, and a 1 GiB payload behind a declared 0 drove peak RSS to
  // 2,190,968 KB here (SIGKILL under a 1200 MB cap) before any check could run. Through
  // budget.read() the same archive is refused in 168 ms at peak RSS 138,884 KB.
  //
  // The hash VALUE is unchanged. readEntryBounded returns byte-identical output to getData()
  // for every archive that is allowed through, and buildHashHex fed exactly
  // relativePath + '\n' + content in this same sorted order — so an already-published,
  // already-signed plugin still verifies. Pinned by the GOLDEN_DIST_HASH constant in
  // testing/test_integrity_dist_hash.js, including a fixture that declares 0 on every entry.
  const budget = createArchiveBudget('Plugin archive');
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    const content = budget.read(file.entry);
    hash.update(file.relativePath);
    hash.update('\n');
    hash.update(content);
  }

  return `sha256:${hash.digest('hex')}`;
}

export function verifyDistHash(distDir: string, expectedHash: string): boolean {
  return computeDistHash(distDir).hash.toLowerCase() === expectedHash.toLowerCase();
}