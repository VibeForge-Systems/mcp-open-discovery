import fs from 'node:fs';
import path from 'node:path';

import {
  assertPathWithinBounds,
  canonicalFromRecords,
  DistTreeError,
  quoteForMessage,
  sha256Hex,
  validateSegment,
  validateTree,
  type DistFileRecord,
} from './dist-hash-v2';

// The ON-DISK collector for the mcpod-dist-v2 dist hash, behind mcp_od_store_verify and
// mcp_od_store_rescan.
//
// A DELIBERATE SECOND COPY. This plugin compiles with `rootDir: ./src` and is vendored into its own
// bundle, so it cannot import the host's src/plugins/integrity. Instead:
//   - dist-hash-v2.ts beside this file is a BYTE-IDENTICAL copy of the host's
//     src/plugins/integrity/dist-hash-v2.ts (the value, the path and tree rules, the codes);
//   - this file restates the host's on-disk walk (src/plugins/integrity/hash-utils.ts) rule for
//     rule, without the host's byte budget: it only ever reads a tree the host already walked
//     under that budget at install and again at activation.
// testing/test_dist_hash_v2_parity.js asserts the core copy byte for byte and drives this walk
// through every case of the shared fixture, so neither half can fork silently. The previous copy
// skipped dot-entries while the host included them, so this tool and the loader disagreed about
// the same tree; under v2 a dot-entry is refused by both.

// O_NOFOLLOW: a file swapped for a symlink after its lstat is refused rather than followed.
// O_NONBLOCK: a file swapped for a FIFO after its lstat does not hang the open; fstat then refuses it.
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

export interface DetailedHashResult {
  /** `mcpod-dist-v2:<64 lowercase hex>`. */
  hash: string;
  fileCount: number;
  totalBytes: number;
  /** The canonical manifest that was digested. */
  canonical: string;
  /** One record per file, in canonical (byte) order. */
  records: DistFileRecord[];
  /** The dist-relative paths, in canonical order. */
  files: string[];
}

interface WalkedFile {
  path: string;
  absolutePath: string;
  size: number;
}

/**
 * Every regular file under `distDir`. Each name is validated before it is lstat'ed; a symlink,
 * FIFO, socket or device is NOT_REGULAR_FILE; a directory with no regular file beneath it is
 * EMPTY_DIRECTORY; the path is built by joining validated names with '/', never path.relative.
 */
function collectDistFiles(distDir: string): WalkedFile[] {
  const top = fs.lstatSync(distDir, { throwIfNoEntry: false });
  if (!top) {
    throw new DistTreeError('DIST_EMPTY', `${quoteForMessage(distDir)} is missing; a bundle ships its code in dist/.`);
  }
  if (!top.isDirectory()) {
    throw new DistTreeError(
      'NOT_REGULAR_FILE',
      `${quoteForMessage(distDir)} is not a directory (a symlinked or special dist/ is refused).`,
    );
  }

  const files: WalkedFile[] = [];
  const walk = (absoluteDir: string, prefix: string, depth: number): number => {
    let beneath = 0;
    for (const name of fs.readdirSync(absoluteDir)) {
      const relativePath = prefix ? `${prefix}/${name}` : name;
      validateSegment(name, relativePath);
      assertPathWithinBounds(relativePath, depth + 1);
      const absolutePath = path.join(absoluteDir, name);
      const stats = fs.lstatSync(absolutePath);
      if (stats.isDirectory()) {
        const found = walk(absolutePath, relativePath, depth + 1);
        if (found === 0) {
          throw new DistTreeError(
            'EMPTY_DIRECTORY',
            `${quoteForMessage(relativePath)} holds no regular file. Remove the empty directory from dist/.`,
          );
        }
        beneath += found;
      } else if (stats.isFile()) {
        files.push({ path: relativePath, absolutePath, size: stats.size });
        beneath += 1;
      } else {
        throw new DistTreeError(
          'NOT_REGULAR_FILE',
          `${quoteForMessage(relativePath)} is a symlink, FIFO, socket or device. Ship regular files only.`,
        );
      }
    }
    return beneath;
  };
  walk(distDir, '', 0);
  validateTree(files.map((file) => file.path));
  return files;
}

/** Read one walked file through an O_NOFOLLOW descriptor; it must still be the size lstat saw. */
function readWalkedFile(file: WalkedFile): Buffer {
  let fd: number;
  try {
    fd = fs.openSync(file.absolutePath, OPEN_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ELOOP') {
      throw new DistTreeError('NOT_REGULAR_FILE', `${quoteForMessage(file.path)} became a symlink while being read.`, {
        cause: error,
      });
    }
    if (code === 'ENOENT') {
      throw new DistTreeError('FILE_CHANGED', `${quoteForMessage(file.path)} disappeared while being read.`, {
        cause: error,
      });
    }
    throw error;
  }
  try {
    const stats = fs.fstatSync(fd);
    if (!stats.isFile()) {
      throw new DistTreeError('NOT_REGULAR_FILE', `${quoteForMessage(file.path)} is not a regular file.`);
    }
    if (stats.size !== file.size) {
      throw new DistTreeError('FILE_CHANGED', `${quoteForMessage(file.path)} changed size while being read.`);
    }
    const content = Buffer.allocUnsafe(file.size);
    let offset = 0;
    while (offset < file.size) {
      const read = fs.readSync(fd, content, offset, file.size - offset, offset);
      if (read === 0) {
        break;
      }
      offset += read;
    }
    if (offset !== file.size || fs.readSync(fd, Buffer.alloc(1), 0, 1, file.size) !== 0) {
      throw new DistTreeError('FILE_CHANGED', `${quoteForMessage(file.path)} changed size while being read.`);
    }
    return content;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The mcpod-dist-v2 dist hash of a `dist/` directory on disk. Throws DistTreeError, carrying the
 * shared `.code`, for every path or tree rule the directory breaks; nothing is skipped.
 */
export function computeDistHashDetailed(distDir: string): DetailedHashResult {
  const records = collectDistFiles(distDir).map((file) => {
    const content = readWalkedFile(file);
    return { path: file.path, size: content.length, sha256: sha256Hex(content) };
  });
  const { hash, canonical, fileCount, totalBytes, records: ordered } = canonicalFromRecords(records);
  return { hash, fileCount, totalBytes, canonical, records: ordered, files: ordered.map((record) => record.path) };
}
