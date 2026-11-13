import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import type AdmZip from 'adm-zip';
import type { IZipEntry } from 'adm-zip';

import {
  ARCHIVE_LIMIT_CODE,
  archiveBytesOf,
  assertExtractableEntryCount,
  createArchiveBudget,
  readRawEntryNames,
  writeExtractedEntry,
  type ArchiveBudget,
} from './archive-limits';
import {
  assertPathWithinBounds,
  canonicalFromRecords,
  DistTreeError,
  parseDistHash,
  quoteForMessage,
  sha256Hex,
  validatePath,
  validateSegment,
  validateTree,
  asciiFold,
  type DistFileRecord,
} from './dist-hash-v2';

// The COLLECTORS for the mcpod-dist-v2 dist hash: the on-disk walk and the archive classifier. The
// value itself, the path and tree rules and the refusal codes are defined once, in dist-hash-v2.ts.
// Both collectors validate every name BEFORE they read any content, refuse every rule violation
// (nothing is skipped, folded or normalised), and hand per-file records to canonicalFromRecords,
// which sorts them by bytes. So readdir order and central-directory order never matter, and a tree
// read from disk and the same tree read from an archive produce the same value by construction.

export const PLUGIN_MANIFEST_FILE = 'mcp-plugin.json';

export interface DistHashResult {
  /** `mcpod-dist-v2:<64 lowercase hex>`. */
  hash: string;
  fileCount: number;
  totalBytes: number;
}

export interface DetailedDistHashResult extends DistHashResult {
  /** The canonical manifest that was digested. */
  canonical: string;
  /** One record per file, in canonical (byte) order. */
  records: DistFileRecord[];
}

/**
 * What the on-disk walk calls itself in a refusal. Distinct from 'Plugin archive' so an operator
 * reading `... exceeds the N-byte budget` can tell which of the two sinks refused.
 */
const ON_DISK_WHAT = 'Plugin dist directory';

// O_NOFOLLOW: a file swapped for a symlink after its lstat is refused rather than followed.
// O_NONBLOCK: a file swapped for a FIFO after its lstat does not hang the open; fstat then refuses it.
// Both are absent on Windows, which is not a deployment target.
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

interface WalkedFile {
  path: string;
  absolutePath: string;
  size: number;
}

/**
 * The on-disk collector: every regular file under `distDir`, validated and charged as it is found.
 *
 * REFUSES AS IT GOES, rather than after it has read everything:
 *   - each NAME is validated (dist-hash-v2.ts validateSegment) before it is lstat'ed, and the depth
 *     and length bounds are applied before the walk descends, so the recursion is at most
 *     MAX_PATH_SEGMENTS deep whatever is on disk;
 *   - a symlink, FIFO, socket or device is NOT_REGULAR_FILE. It used to be skipped, which let a
 *     hashed tree differ from the tree Node's require() would see;
 *   - a directory with no regular file beneath it is EMPTY_DIRECTORY;
 *   - each file's lstat size is charged to the budget before any content is read, so an oversized
 *     tree is refused with zero files opened, and the count bound is applied per file.
 *
 * lstat, never stat or a Dirent's type: a Dirent reports d_type, which filesystems that emulate
 * symlinks in a regular file answer as DT_REG, and stat follows the link.
 *
 * The path p is built by joining validated names with '/', never with path.relative or
 * path.normalize, so what is hashed is exactly what readdir returned.
 */
function collectDistFiles(distDir: string, budget: ArchiveBudget): WalkedFile[] {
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
        assertExtractableEntryCount(files.length + 1, ON_DISK_WHAT);
        budget.charge(stats.size, relativePath);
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

/**
 * Read one walked file through an O_NOFOLLOW descriptor and refuse it unless it is still the
 * regular file of exactly the size the walk charged. The read is bounded by that size, and one
 * further byte is probed, so a file that grew or shrank since its lstat is FILE_CHANGED rather than
 * a hash over a prefix of it.
 */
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
 * The dist hash of a `dist/` directory on disk.
 *
 * `budget` defaults to a FRESH one rather than to no budget at all, so every caller is bounded
 * without having to remember to be. Pass one in only to share an allowance with something else in
 * the same import.
 *
 * Only one file's bytes are live at a time: each is digested and dropped, and about a hundred bytes
 * of record per file are kept for the canonical manifest.
 */
export function computeDistHashDetailed(
  distDir: string,
  budget: ArchiveBudget = createArchiveBudget(ON_DISK_WHAT),
): DetailedDistHashResult {
  const files = collectDistFiles(distDir, budget);
  const records = files.map((file) => {
    const content = readWalkedFile(file);
    return { path: file.path, size: content.length, sha256: sha256Hex(content) };
  });
  const { hash, canonical, fileCount, totalBytes, records: ordered } = canonicalFromRecords(records);
  return { hash, fileCount, totalBytes, canonical, records: ordered };
}

export function computeDistHash(distDir: string, budget?: ArchiveBudget): DistHashResult {
  const { hash, fileCount, totalBytes } = computeDistHashDetailed(distDir, budget);
  return { hash, fileCount, totalBytes };
}

/**
 * The layout of an installed or directory plugin root that is not a built-in: exactly
 * `mcp-plugin.json` (a regular file) and `dist` (a directory), and nothing else.
 *
 * WHY NOTHING ELSE. Every file beside dist/ is reachable from hashed code — `require('../x.js')`
 * loads it, a bare specifier finds a root `node_modules` through the parent lookup, and a root
 * `package.json` sets `type` and `imports` for dist/ code — yet none of it is covered by the hash,
 * the signature or any scanner, all of which walk dist/ only. The manifest is the one exception,
 * because it cannot be inside the hash it carries.
 *
 * The NAME decides first, and only the two allowed names are ever lstat'ed. A name that is not
 * valid UTF-8 reads back from readdir with U+FFFD in it, so lstat cannot find it and would fail
 * with a raw ENOENT instead of ENTRY_OUTSIDE_DIST. The two allowed names are checked with lstat, so
 * a symlinked manifest or dist is NOT_REGULAR_FILE rather than followed.
 */
export function assertPluginRootLayout(rootDir: string): void {
  let manifest = false;
  let dist = false;
  for (const name of fs.readdirSync(rootDir)) {
    if (name !== PLUGIN_MANIFEST_FILE && name !== 'dist') {
      throw new DistTreeError(
        'ENTRY_OUTSIDE_DIST',
        `${quoteForMessage(name)} sits beside dist/. A plugin root holds only ${PLUGIN_MANIFEST_FILE} and dist/; ` +
          'move it under dist/ or leave it out of the bundle.',
      );
    }
    const stats = fs.lstatSync(path.join(rootDir, name));
    if (name === PLUGIN_MANIFEST_FILE) {
      if (!stats.isFile()) {
        throw new DistTreeError(
          'NOT_REGULAR_FILE',
          `${PLUGIN_MANIFEST_FILE} is not a regular file (symlinks are refused).`,
        );
      }
      manifest = true;
    } else {
      if (!stats.isDirectory()) {
        throw new DistTreeError('NOT_REGULAR_FILE', 'dist is not a directory (a symlinked dist/ is refused).');
      }
      dist = true;
    }
  }
  if (!manifest) {
    throw new DistTreeError('MANIFEST_MISSING', `the plugin root has no ${PLUGIN_MANIFEST_FILE}.`);
  }
  if (!dist) {
    throw new DistTreeError('DIST_EMPTY', 'the plugin root has no dist/ directory.');
  }
}

/** The root-layout check followed by the dist walk: what activation verifies for a non-built-in. */
export function walkPluginRoot(rootDir: string, budget?: ArchiveBudget): DetailedDistHashResult {
  assertPluginRootLayout(rootDir);
  return computeDistHashDetailed(path.join(rootDir, 'dist'), budget);
}

/**
 * Whether `distDir` hashes to `expectedHash`. The expected value is classified first, so a retired
 * v1 or malformed value THROWS (DIST_HASH_V1 / DIST_HASH_MALFORMED) rather than reading as a plain
 * mismatch, and the comparison is exact: no case folding, because the signature covers the exact
 * string.
 *
 * A budget refusal is NOT a hash mismatch and must not be reported as one: it propagates, so the
 * caller fails with the refusal that names the limit rather than with `dist hash mismatch`, which
 * would send an operator hunting for a corrupted plugin. The same holds for every tree refusal.
 */
export function verifyDistHash(distDir: string, expectedHash: string, budget?: ArchiveBudget): boolean {
  const expected = parseDistHash(expectedHash).value;
  return computeDistHash(distDir, budget).hash === expected;
}

// ---------------------------------------------------------------------------------------------
// Archives
// ---------------------------------------------------------------------------------------------

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const FLAG_ENCRYPTED = 0x1;
const METHOD_STORED = 0;
const METHOD_DEFLATED = 8;
const ZIP64_SENTINEL = 0xffffffff;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const LOCAL_HEADER_SIZE = 30;
// 0x0001 is zip64, which no bundle inside the archive budgets needs. 0x7075 is the Info-ZIP Unicode
// Path field, a second name for the same entry that some readers prefer over the header's.
const REFUSED_EXTRA_FIELD_IDS: ReadonlySet<number> = new Set([0x0001, 0x7075]);

/** One dist/ file of a classified archive: its dist-relative path and its central-directory entry. */
export interface ArchiveDistFile {
  path: string;
  entry: IZipEntry;
}

export interface ClassifiedArchive {
  /** `''` for a flat archive, or `'W/'` when every entry sits under one wrapper folder W. */
  root: string;
  /** The `mcp-plugin.json` entry. */
  manifest: IZipEntry;
  /** The dist/ files, in central-directory order. */
  files: ArchiveDistFile[];
  /** Dist-relative directory entries. Checked, then ignored: they are never materialised or hashed. */
  directoryEntries: string[];
}

export interface ArchiveClassifyOptions {
  /**
   * The bytes the entries were parsed from, needed to inspect each entry's local header. Optional
   * for a zip opened through openArchiveBounded, which records them.
   */
  archive?: Buffer;
  /**
   * Accept one wrapper folder W holding W/mcp-plugin.json. OD accepts it (the default); the
   * marketplace does not.
   */
  allowWrapper?: boolean;
}

function unsupported(name: string, why: string): never {
  throw new DistTreeError(
    'ENTRY_UNSUPPORTED',
    `${quoteForMessage(name)} ${why}. Repack the bundle as a plain zip: stored or deflated entries, no ` +
      'encryption, no zip64, no Unicode Path extra fields.',
  );
}

function extraFieldIds(extra: Buffer | undefined): number[] {
  const ids: number[] = [];
  if (!extra) {
    return ids;
  }
  for (let offset = 0; offset + 4 <= extra.length;) {
    ids.push(extra.readUInt16LE(offset));
    offset += 4 + extra.readUInt16LE(offset + 2);
  }
  return ids;
}

/** The extra-field ids of the LOCAL header at `offset`, read from the raw archive bytes. */
function localExtraFieldIds(archive: Buffer, offset: number, name: string): number[] {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset + LOCAL_HEADER_SIZE > archive.length ||
    archive.readUInt32LE(offset) !== LOCAL_HEADER_SIGNATURE
  ) {
    throw new DistTreeError('ENTRY_CORRUPT', `${quoteForMessage(name)} has no readable local header.`);
  }
  const nameLength = archive.readUInt16LE(offset + 26);
  const extraLength = archive.readUInt16LE(offset + 28);
  const start = offset + LOCAL_HEADER_SIZE + nameLength;
  if (start + extraLength > archive.length) {
    throw new DistTreeError('ENTRY_CORRUPT', `${quoteForMessage(name)} has a truncated local header.`);
  }
  return extraFieldIds(archive.subarray(start, start + extraLength));
}

/**
 * zip.getEntries(), with adm-zip's own duplicate-name refusal reported under the code the shared
 * rules give that archive.
 *
 * adm-zip 0.6.1 refuses, while it materialises the entry list and before any classifier can see
 * it, an archive in which two records DECODE (as UTF-8) to the same name. The shared rule is about
 * RAW names, so the refusal is re-derived from the raw central directory by
 * refuseArchiveAdmZipCannotList. classifyArchiveEntries checks raw duplicates itself as well, for
 * a reader that does not.
 */
export function readArchiveEntries(zip: AdmZip, options: ArchiveClassifyOptions & { archive: Buffer }): IZipEntry[] {
  // Read first: this is the declared record count only until the entry list is materialised.
  const declared = zip.getEntryCount();
  try {
    return zip.getEntries();
  } catch (error) {
    if (error instanceof Error && /^ADM-ZIP: Duplicate entry name/.test(error.message)) {
      refuseArchiveAdmZipCannotList(options.archive, declared, options.allowWrapper);
    }
    throw error;
  }
}

/**
 * The refusal for an archive adm-zip would not list because two of its names decode alike.
 *
 * The raw names are read from the central directory and judged as classifyArchiveEntries judges
 * them:
 *   - a name whose raw bytes appear twice is DUPLICATE_ENTRY, naming that entry;
 *   - otherwise two different byte strings decoded to one name. Both hold a byte >= 0x80, because
 *     UTF-8 maps ASCII to itself, and the name rules give the code they give any such name:
 *     PATH_CHARSET under dist/ or in the wrapper, ENTRY_OUTSIDE_DIST beside dist/.
 *
 * adm-zip's message is never copied. adm-zip 0.6.1 fills its message template in place the first
 * time it formats one (util/errors.js), so its text names the first duplicate the process ever
 * refused, whichever archive that was.
 */
function refuseArchiveAdmZipCannotList(archive: Buffer, declared: number, allowWrapper: boolean | undefined): never {
  const names = readRawEntryNames(archive, declared, 'Plugin archive');
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) {
      throw new DistTreeError('DUPLICATE_ENTRY', `${quoteForMessage(name)} appears twice. Each name may appear once.`);
    }
    seen.add(name);
  }
  placeArchiveNames(
    names.map((name) => ({ name, isDir: name.endsWith('/'), entry: null })),
    allowWrapper,
  );
  // Not reached while adm-zip decodes as UTF-8: no name rule accepts a byte >= 0x80. Kept so an
  // archive adm-zip refused is never accepted here.
  throw new DistTreeError('DUPLICATE_ENTRY', 'two entry names decode to the same text. Each name may appear once.');
}

/** What placeArchiveNames found where. `T` is the entry each name came from. */
interface PlacedArchiveNames<T> {
  root: string;
  manifest: T;
  files: Array<{ path: string; entry: T }>;
  directoryEntries: string[];
}

/**
 * Step 5 of classifyArchiveEntries and everything after it, over names alone: the wrapper R, where
 * each name sits (the manifest, dist/ itself, a dist file, a dist directory entry, or
 * ENTRY_OUTSIDE_DIST), the path rules on every dist name, MANIFEST_MISSING, the tree rules, and
 * each directory entry checked by name and case. No header field and no content is read here.
 */
function placeArchiveNames<T>(
  names: ReadonlyArray<{ entry: T; name: string; isDir: boolean }>,
  allowWrapper: boolean | undefined,
): PlacedArchiveNames<T> {
  let root = '';
  const first = names[0];
  if (allowWrapper !== false && first) {
    const wrapper = first.name.split('/')[0] ?? '';
    if (
      wrapper !== '' &&
      names.every((item) => item.name.startsWith(`${wrapper}/`)) &&
      names.some((item) => !item.isDir && item.name === `${wrapper}/${PLUGIN_MANIFEST_FILE}`)
    ) {
      validateSegment(wrapper, wrapper);
      root = `${wrapper}/`;
    }
  }

  let manifest: { entry: T } | null = null;
  const files: Array<{ path: string; entry: T }> = [];
  const directoryEntries: string[] = [];
  for (const item of names) {
    const relative = item.name.slice(root.length);
    if (item.isDir && relative === '' && root !== '') {
      continue;
    }
    if (!item.isDir && relative === PLUGIN_MANIFEST_FILE) {
      manifest = { entry: item.entry };
      continue;
    }
    if (item.isDir && relative === 'dist/') {
      continue;
    }
    if (relative.startsWith('dist/')) {
      const inner = relative.slice('dist/'.length);
      if (item.isDir) {
        const directory = inner.slice(0, -1);
        validatePath(directory);
        directoryEntries.push(directory);
      } else {
        validatePath(inner);
        files.push({ path: inner, entry: item.entry });
      }
      continue;
    }
    throw new DistTreeError(
      'ENTRY_OUTSIDE_DIST',
      `${quoteForMessage(item.name)} sits outside dist/. A plugin archive holds only ${PLUGIN_MANIFEST_FILE} ` +
        'and dist/; move it under dist/ or leave it out of the bundle.',
    );
  }
  if (!manifest) {
    throw new DistTreeError('MANIFEST_MISSING', `the archive has no ${root}${PLUGIN_MANIFEST_FILE}.`);
  }

  const directories = validateTree(files.map((file) => file.path));
  const filePaths = new Set(files.map((file) => file.path));
  // Each directory entry is folded against F, D(F) AND every directory entry before it, so
  // `dist/Foo/` beside `dist/foo/` is CASE_COLLISION even when neither holds a file: on a
  // case-insensitive filesystem the two are one directory.
  const folded = new Map<string, string>([...filePaths, ...directories].map((name) => [asciiFold(name), name]));
  for (const directory of directoryEntries) {
    if (filePaths.has(directory)) {
      throw new DistTreeError(
        'FILE_DIR_CONFLICT',
        `directory entry ${quoteForMessage(`dist/${directory}/`)} names a file path. Remove the directory entry.`,
      );
    }
    const key = asciiFold(directory);
    const prior = folded.get(key);
    if (prior !== undefined && prior !== directory) {
      throw new DistTreeError(
        'CASE_COLLISION',
        `directory entry ${quoteForMessage(`dist/${directory}/`)} differs only by letter case from ` +
          `${quoteForMessage(prior)}. Rename one of them.`,
      );
    }
    folded.set(key, directory);
    // A directory entry with nothing beneath it is legal and never materialised: extraction creates
    // only the parent directories of files, so the installed tree is a pure function of the dist set.
  }

  return { root, manifest: manifest.entry, files, directoryEntries };
}

/**
 * WHICH entries the dist hash covers, under WHAT names — and the refusal of every other entry.
 *
 * Central-directory entries only, per entry and before any content is read:
 *   1. the name is the RAW central-directory bytes, read as latin1 so that byte i is unit i and
 *      every byte >= 0x80 fails the charset rule (no CP437-vs-UTF-8 decision is ever made);
 *   2. encryption, a method other than stored/deflated, zip64, and a zip64 or Unicode Path extra
 *      field in the central OR the local header are ENTRY_UNSUPPORTED;
 *   3. the Unix type bits must be 0 or S_IFREG for a file and 0 or S_IFDIR for a directory;
 *   4. a raw name may appear once;
 *   5. the entry must be `R+"mcp-plugin.json"`, `R+"dist/"`, a dist file `R+"dist/"+p` or a dist
 *      directory entry `R+"dist/"+q+"/"`, with p and q passing the path rules. Everything else —
 *      README.md, package.json, a root node_modules/, a nested vendor/dist/, DIST/, __MACOSX/, a
 *      root dotfile — is ENTRY_OUTSIDE_DIST.
 * Then the tree rules run over the dist files, and each directory entry is checked by name and case
 * against them, their directory prefixes and every other directory entry.
 *
 * R is '' or, with allowWrapper, `W/` when every entry starts with `W/` and `W/mcp-plugin.json`
 * exists. A single top-level FILE, or a folder with no manifest in it, is not a wrapper.
 *
 * The marker is anchored at R: only the top-level dist/ is the dist set, so a nested `x/dist/`
 * can no longer be hashed under a name it does not have on disk.
 */
export function classifyArchiveEntries(
  entries: readonly IZipEntry[],
  options: ArchiveClassifyOptions & { archive: Buffer },
): ClassifiedArchive {
  const { archive } = options;
  const names: Array<{ entry: IZipEntry; name: string; isDir: boolean }> = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const name = entry.rawEntryName.toString('latin1');
    const header = entry.header;
    if ((header.flags & FLAG_ENCRYPTED) !== 0) {
      unsupported(name, 'is encrypted');
    }
    if (header.method !== METHOD_STORED && header.method !== METHOD_DEFLATED) {
      unsupported(name, `uses compression method ${header.method}`);
    }
    if (
      header.size === ZIP64_SENTINEL ||
      header.compressedSize === ZIP64_SENTINEL ||
      header.offset === ZIP64_SENTINEL
    ) {
      unsupported(name, 'needs zip64');
    }
    for (const id of [...extraFieldIds(entry.extra), ...localExtraFieldIds(archive, header.offset, name)]) {
      if (REFUSED_EXTRA_FIELD_IDS.has(id)) {
        unsupported(name, `carries extra field 0x${id.toString(16).padStart(4, '0')}`);
      }
    }
    if (seen.has(name)) {
      throw new DistTreeError('DUPLICATE_ENTRY', `${quoteForMessage(name)} appears twice. Each name may appear once.`);
    }
    seen.add(name);
    const isDir = name.endsWith('/');
    const type = ((header.attr >>> 16) & S_IFMT) >>> 0;
    if (isDir ? type !== 0 && type !== S_IFDIR : type !== 0 && type !== S_IFREG) {
      throw new DistTreeError(
        'NOT_REGULAR_FILE',
        `${quoteForMessage(name)} has Unix file type 0${type.toString(8)}; only regular files and directories ` +
          'are accepted (symlinks, FIFOs and devices are refused).',
      );
    }
    names.push({ entry, name, isDir });
  }

  return placeArchiveNames(names, options.allowWrapper);
}

/** The bytes `zip` was parsed from. Fails closed: without them no local header can be inspected. */
function requireArchiveBytes(zip: AdmZip, options: ArchiveClassifyOptions): Buffer {
  const archive = options.archive ?? archiveBytesOf(zip);
  if (!archive) {
    throw new DistTreeError(
      'ENTRY_UNSUPPORTED',
      'the archive bytes are not available, so local headers cannot be inspected. Open the archive with ' +
        'openArchiveBounded, or pass its bytes as `archive`.',
    );
  }
  return archive;
}

/** classifyArchiveEntries over a whole zip, with duplicate names refused under the shared code. */
export function classifyArchive(zip: AdmZip, options: ArchiveClassifyOptions = {}): ClassifiedArchive {
  const withBytes = { ...options, archive: requireArchiveBytes(zip, options) };
  return classifyArchiveEntries(readArchiveEntries(zip, withBytes), withBytes);
}

/**
 * Inflate one entry under the budget, then require the inflated length to equal the central
 * directory's uncompressed size and its CRC-32 to match the central directory's. The declared size
 * is only ever compared, after the bounded read; it never sizes an allocation.
 */
function readCheckedEntry(budget: ArchiveBudget, entry: IZipEntry): Buffer {
  const name = entry.rawEntryName.toString('latin1');
  let content: Buffer;
  try {
    content = budget.read(entry);
  } catch (error) {
    // A budget refusal is a limit, not corruption, and keeps its own message and code.
    if ((error as { code?: unknown } | undefined)?.code === ARCHIVE_LIMIT_CODE) {
      throw error;
    }
    throw new DistTreeError(
      'ENTRY_CORRUPT',
      `${quoteForMessage(name)} could not be read (${error instanceof Error ? error.message : String(error)}).`,
      { cause: error },
    );
  }
  if (content.length !== entry.header.size) {
    throw new DistTreeError(
      'ENTRY_CORRUPT',
      `${quoteForMessage(name)} inflated to ${content.length} bytes but the central directory declares ` +
        `${entry.header.size}.`,
    );
  }
  if (zlib.crc32(content) >>> 0 !== entry.header.crc >>> 0) {
    throw new DistTreeError('ENTRY_CORRUPT', `${quoteForMessage(name)} does not match its central-directory CRC-32.`);
  }
  return content;
}

export interface ExtractedDistHash extends DistHashResult {
  /** Uncompressed bytes charged to the budget by this call. */
  bytes: number;
  /** The plugin root inside the archive: `''`, or `'W/'` for a wrapped archive. */
  root: string;
  /** One record per dist file, in canonical (byte) order. */
  records: DistFileRecord[];
}

/**
 * Classify, extract and compute the dist hash in ONE pass, inflating each entry exactly once.
 *
 * WHY ONE PASS. Hashing and then extracting inflated every dist/ entry twice, which made
 * PLUGIN_MAX_ARCHIVE_TOTAL_BYTES bound 2D + N rather than the D + N it documents; an honest
 * 600,469-byte plugin was refused as a decompression bomb at a 1,000,000-byte limit. Here each
 * entry is read once under the shared budget, its length and CRC are checked, it is digested and
 * written from the same buffer, and the buffer is dropped. Records are collected in
 * central-directory order and sorted by canonicalFromRecords, so the order the archive lists its
 * entries in never matters.
 *
 * WHAT IS WRITTEN. The classifier runs first and refuses any entry outside `mcp-plugin.json` and
 * dist/, so the only things written are the dist files and the manifest. Directory entries are
 * never created: only the parents of files are, so the extracted tree is a pure function of the
 * hashed set and a walk of `<root>/dist` hashes to the same value as this pass.
 *
 * THE HASH CHECK HAPPENS AFTER dist BYTES ARE STAGED, and that is deliberate: it is not an
 * authentication boundary (the manifest is attacker-controlled here, so an attacker simply publishes
 * the hash of their own payload; the signature check after this is the boundary), and the only
 * caller stages into a directory it owns and destroys it on any throw.
 */
export function extractArchiveWithDistHash(
  zip: AdmZip,
  targetPath: string,
  what: string,
  budget: ArchiveBudget = createArchiveBudget(what),
  options: ArchiveClassifyOptions = {},
): ExtractedDistHash {
  const archive = requireArchiveBytes(zip, options);
  const entries = readArchiveEntries(zip, { ...options, archive });
  assertExtractableEntryCount(entries.length, what);
  const classified = classifyArchiveEntries(entries, { ...options, archive });

  const records: DistFileRecord[] = [];
  for (const file of classified.files) {
    const content = readCheckedEntry(budget, file.entry);
    records.push({ path: file.path, size: content.length, sha256: sha256Hex(content) });
    writeExtractedEntry(targetPath, file.entry, content);
  }
  // The manifest is outside the hash it carries, but its bytes are still checked and charged.
  writeExtractedEntry(targetPath, classified.manifest, readCheckedEntry(budget, classified.manifest));

  const { hash, fileCount, totalBytes, records: ordered } = canonicalFromRecords(records);
  return { hash, fileCount, totalBytes, records: ordered, bytes: budget.used, root: classified.root };
}
