import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface DetailedHashResult {
  hashHex: string;
  fileCount: number;
  files: string[];
  totalBytes: number;
}

function collectFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) {
      continue;
    }
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(fullPath));
      continue;
    }
    if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

// THE FOURTH SORT SITE. This file is a second, independent copy of the core hashing code, shipped
// INSIDE the marketplace plugin (rootDir ./src, so it cannot import the host's
// src/plugins/integrity/path-order.ts) and backing mcp_od_store_verify. Fixing only the three
// obvious sites would have left this tool reporting integrity FAILURES on cs_CZ / et_EE / lt_LT /
// lv_LV / sk_SK / th_TH hosts for plugins that are perfectly fine.
//
// Same tag as path-order.ts, deliberately. testing/test_dist_hash_path_order.js asserts all four
// sites order the real ~7,000-path corpus identically, so this cannot silently fork.
const PATH_COLLATOR = new Intl.Collator('en-US');

export function computeDistHashDetailed(distDir: string): DetailedHashResult {
  const files = collectFiles(distDir)
    .map((filePath) => ({
      abs: filePath,
      rel: path.relative(distDir, filePath).split(path.sep).join('/'),
    }))
    .sort((left, right) => PATH_COLLATOR.compare(left.rel, right.rel));

  const hash = crypto.createHash('sha256');
  let totalBytes = 0;
  for (const file of files) {
    const data = fs.readFileSync(file.abs);
    hash.update(`${file.rel}\n`);
    hash.update(data);
    totalBytes += data.length;
  }

  return {
    hashHex: hash.digest('hex'),
    fileCount: files.length,
    files: files.map((file) => file.rel),
    totalBytes,
  };
}
