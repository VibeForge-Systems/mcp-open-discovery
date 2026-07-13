import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';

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

function buildHashHex(files: Array<{ relativePath: string; absolutePath?: string; bytes: number; content?: Buffer }>): string {
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    hash.update(file.relativePath);
    hash.update('\n');
    hash.update(file.content ?? fs.readFileSync(file.absolutePath as string));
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
        bytes: entry.header.size,
        content: entry.getData(),
      };
    })
    .sort((left, right) => left.relativePath.localeCompare(right.relativePath));

  if (files.length === 0) {
    throw new Error('Archive contains no dist/ files to hash; refusing to compute an empty-set integrity hash');
  }

  return `sha256:${buildHashHex(files)}`;
}

export function verifyDistHash(distDir: string, expectedHash: string): boolean {
  return computeDistHash(distDir).hash.toLowerCase() === expectedHash.toLowerCase();
}