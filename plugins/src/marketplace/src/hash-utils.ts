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
//     rule, its byte budget included (createWalkBudget below).
// testing/test_dist_hash_v2_parity.js asserts the core copy byte for byte and drives this walk
// through every case of the shared fixture, so neither half can fork silently. A dot-entry is
// refused by both, so this tool and the loader always agree about the same tree.

// O_NOFOLLOW: a file swapped for a symlink after its lstat is refused rather than followed.
// O_NONBLOCK: a file swapped for a FIFO after its lstat does not hang the open; fstat then refuses it.
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

// THE BYTE BUDGET, charged before any content is read, as the cutover spec's on-disk collector asks
// of every walk, this one included. A tree the host verified at install can still have grown on
// disk before store_verify or store_rescan reads it, and this walk reads every file whole.
//
// The limits are the host's, read from the same variables by the same rule
// (src/plugins/integrity/archive-limits.ts parseLimit): decimal digits only, at least 1, at most
// the ceiling, and anything else refused rather than clamped, with the host's three messages word
// for word, the host's note on each limit included. Each file's lstat size is charged
// before any file is opened, against the smaller of the per-entry limit and what is left of the
// total, and each file counts once against the entry limit. So an oversized tree is refused with
// zero files read, by the host's own message, which names the variable that refused it. A byte
// refusal carries the host's code, ERR_ARCHIVE_ENTRY_TOO_LARGE. Neither refusal is a DistTreeError,
// because a limit is not a tree rule and must not read as a hash mismatch.
const WHAT = 'Plugin dist directory';
const LIMIT_CODE = 'ERR_ARCHIVE_ENTRY_TOO_LARGE';

interface WalkLimitSpec {
  fallback: number;
  ceiling: number;
  unit: 'bytes' | 'entries';
  note: string;
}

const ENTRY_BYTES: WalkLimitSpec = {
  fallback: 64 * 1024 * 1024,
  ceiling: 512 * 1024 * 1024,
  unit: 'bytes',
  note: 'largest single uncompressed entry; also the peak memory one inflate may reach',
};
const TOTAL_BYTES: WalkLimitSpec = {
  fallback: 256 * 1024 * 1024,
  ceiling: 2 * 1024 * 1024 * 1024,
  unit: 'bytes',
  note: 'largest total uncompressed payload per import; also bounds peak staging disk',
};
const ENTRY_COUNT: WalkLimitSpec = {
  fallback: 20000,
  ceiling: 65535,
  unit: 'entries',
  note: 'central-directory record count, directories included',
};

/** `entries` -> `entry`, `bytes` -> `byte`, as the host words its refusals. */
function singularUnit(unit: WalkLimitSpec['unit']): string {
  return unit === 'entries' ? 'entry' : unit.replace(/s$/, '');
}

// `raw` is passed in so each call site spells `process.env.NAME` literally, where a search for the
// variable's name (and testing/test_env_docs_parity.js) can find the read.
function parseWalkLimit(name: string, raw: string | undefined, spec: WalkLimitSpec): number {
  if (raw === undefined || raw.trim() === '') {
    return spec.fallback;
  }
  const text = raw.trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(
      `${name} must be a plain decimal integer number of ${spec.unit} with no unit suffix ` +
        `(${spec.note}); got ${JSON.stringify(raw)}. ` +
        `The default is ${spec.fallback} ${spec.unit}.`,
    );
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(
      `${name} must be at least 1 ${singularUnit(spec.unit)} and below 2^53; got ${JSON.stringify(raw)}.`,
    );
  }
  if (value > spec.ceiling) {
    throw new Error(
      `${name}=${value} exceeds the maximum accepted value of ${spec.ceiling} ${spec.unit}. ` +
        `This limit is a security control (${spec.note}); it may be tuned, not removed.`,
    );
  }
  return value;
}

interface WalkBudget {
  /** Count one more file and charge its lstat size, before any of it is read. */
  charge(bytes: number, name: string, count: number): void;
}

function overBudget(message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = LIMIT_CODE;
  return error;
}

function createWalkBudget(): WalkBudget {
  const perEntry = parseWalkLimit(
    'PLUGIN_MAX_ARCHIVE_ENTRY_BYTES',
    process.env.PLUGIN_MAX_ARCHIVE_ENTRY_BYTES,
    ENTRY_BYTES,
  );
  const total = parseWalkLimit(
    'PLUGIN_MAX_ARCHIVE_TOTAL_BYTES',
    process.env.PLUGIN_MAX_ARCHIVE_TOTAL_BYTES,
    TOTAL_BYTES,
  );
  const entries = parseWalkLimit('PLUGIN_MAX_ARCHIVE_ENTRIES', process.env.PLUGIN_MAX_ARCHIVE_ENTRIES, ENTRY_COUNT);
  let used = 0;
  return {
    charge(bytes: number, name: string, count: number): void {
      if (count > entries) {
        throw new Error(
          `${WHAT} declares ${count} entries, exceeding the limit of ${entries} (PLUGIN_MAX_ARCHIVE_ENTRIES, a ` +
            'count of central-directory records including directories)',
        );
      }
      const remaining = total - used;
      const limit = Math.min(perEntry, remaining);
      if (bytes > limit) {
        const limitVar = perEntry <= remaining ? 'PLUGIN_MAX_ARCHIVE_ENTRY_BYTES' : 'PLUGIN_MAX_ARCHIVE_TOTAL_BYTES';
        throw overBudget(
          `${WHAT} entry ${name} exceeds the ${limit}-byte budget (decompression bomb); refusing to expand it. ` +
            `The budget comes from ${limitVar} (a byte count).`,
        );
      }
      used += bytes;
    },
  };
}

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
 * EMPTY_DIRECTORY; each file is charged to `budget` as it is found; the path is built by joining
 * validated names with '/', never path.relative.
 */
function collectDistFiles(distDir: string, budget: WalkBudget): WalkedFile[] {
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
        budget.charge(stats.size, relativePath, files.length + 1);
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
 * shared `.code`, for every path or tree rule the directory breaks; nothing is skipped. A tree over
 * the byte or entry budget throws the host's limit error (code ERR_ARCHIVE_ENTRY_TOO_LARGE) before
 * any file is read.
 */
export function computeDistHashDetailed(distDir: string): DetailedHashResult {
  const records = collectDistFiles(distDir, createWalkBudget()).map((file) => {
    const content = readWalkedFile(file);
    return { path: file.path, size: content.length, sha256: sha256Hex(content) };
  });
  const { hash, canonical, fileCount, totalBytes, records: ordered } = canonicalFromRecords(records);
  return { hash, fileCount, totalBytes, canonical, records: ordered, files: ordered.map((record) => record.path) };
}

/**
 * What in a plugin's root the server refuses at activation: anything beside mcp-plugin.json and dist/,
 * and either of the two missing or of the wrong kind. The rule is the host's assertPluginRootLayout
 * (src/plugins/integrity/hash-utils.ts), reported here instead of thrown. Built-ins are not held to it:
 * their root is a source tree.
 */
export function rootLayoutIssues(rootDir: string): string[] {
  const names = fs.readdirSync(rootDir);
  const issues: string[] = [];
  const outside = names.filter((name) => name !== 'mcp-plugin.json' && name !== 'dist');
  for (const name of outside.slice(0, MAX_LISTED_OUTSIDE)) {
    issues.push(`${quoteForMessage(name)} sits beside dist/, where nothing is hashed or signed; activation refuses it`);
  }
  if (outside.length > MAX_LISTED_OUTSIDE) {
    issues.push(`and ${outside.length - MAX_LISTED_OUTSIDE} more entries beside dist/`);
  }
  if (!names.includes('mcp-plugin.json') || !fs.lstatSync(path.join(rootDir, 'mcp-plugin.json')).isFile()) {
    issues.push('mcp-plugin.json is missing from the plugin root, or is not a regular file; activation refuses it');
  }
  if (!names.includes('dist') || !fs.lstatSync(path.join(rootDir, 'dist')).isDirectory()) {
    issues.push('dist is missing from the plugin root, or is not a directory; activation refuses it');
  }
  return issues;
}

const MAX_LISTED_OUTSIDE = 10;
