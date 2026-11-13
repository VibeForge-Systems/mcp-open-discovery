import crypto from 'crypto';

// mcpod-dist-v2: the plugin dist hash. THE single definition of the value, the path rules, the
// tree rules, the canonical text and the refusal codes. Everything here is pure: no filesystem, no
// archive reader, no Intl, no String.prototype.normalize, no locale and no Unicode case mapping.
// The collectors that feed it (the on-disk walk and the archive classifier) live in hash-utils.ts.
//
// THE VALUE. dist.hash = "mcpod-dist-v2:" + lowerhex(SHA-256(M)), where M is the canonical manifest
//
//     "mcpod-dist-v2\n"
//     then, per file, in ascending unsigned BYTE order of path:
//     lowerhex(SHA-256(content)) SP decimal-size SP path LF
//
// It is length-unambiguous: every file contributes one line of fixed-width digest, decimal size and
// a path that cannot contain LF, so M parses back into exactly one list of records, and two distinct
// accepted trees produce distinct M unless SHA-256 itself collides on some file's content. It is
// byte-ordered: Buffer.compare over UTF-8, so no ICU table, Node build or host locale can move it.
// It is versioned: the tag is both the string prefix and line 1 of M, so the digested bytes name
// their own format, a retired value can never be mistaken for a current one, and any future change
// to walk, rules or text becomes a new tag rather than a silent reinterpretation.
//
// PATHS are refused, never normalised. Accepted paths are ASCII [A-Za-z0-9._@+-] with '/' as the
// separator, so UTF-16 code-unit length equals UTF-8 byte length and string order equals byte order
// for every path that passes. That removes zip-name decoding, NFC/NFD, on-disk invalid UTF-8 and
// collator ties from the question entirely: such a name is refused before anything is hashed.
//
// THE SIGNATURE PAYLOAD IS UNCHANGED: the UTF-8 bytes of the dist.hash string (signature-verifier.ts).
// Because the tag sits inside those bytes, no signature made over a retired value can verify a
// current one.
//
// The same rules are implemented by the marketplace plugin's copy, the producer and the
// marketplace. The shared parity fixture is what keeps them equal; a comment here cannot.

export const DIST_HASH_TAG = 'mcpod-dist-v2';
export const DIST_HASH_PREFIX = `${DIST_HASH_TAG}:`;
/** Line 1 of the canonical manifest. */
export const CANONICAL_HEADER = `${DIST_HASH_TAG}\n`;

export const MAX_SEGMENT_BYTES = 255;
export const MAX_PATH_BYTES = 1024;
export const MAX_PATH_SEGMENTS = 32;

// JS `$` without the m flag anchors at the end of input only, so a trailing "\n" does not match.
const V2_PATTERN = /^mcpod-dist-v2:[0-9a-f]{64}$/;
// The retired format, recognised only so it can be refused with a message that says what to do.
const V1_PATTERN = /^sha256:[0-9a-fA-F]{64}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/** Every refusal code, as exact strings shared with the other implementations. */
export const DIST_TREE_ERROR_CODES = [
  // the dist.hash string itself, checked before anything else
  'DIST_HASH_V1',
  'DIST_HASH_MALFORMED',
  'DIST_HASH_MISMATCH',
  // one path
  'PATH_EMPTY_SEGMENT',
  'PATH_CHARSET',
  'PATH_DOT_SEGMENT',
  'PATH_TRAILING_DOT',
  'PATH_TOO_LONG',
  'PATH_TOO_DEEP',
  // the set of paths
  'DIST_EMPTY',
  'DUPLICATE_ENTRY',
  'FILE_DIR_CONFLICT',
  'CASE_COLLISION',
  'EMPTY_DIRECTORY',
  'NOT_REGULAR_FILE',
  // what may sit beside dist/
  'ENTRY_OUTSIDE_DIST',
  'MANIFEST_MISSING',
  // archive collector
  'ENTRY_UNSUPPORTED',
  'ENTRY_CORRUPT',
  // disk collector
  'FILE_CHANGED',
  // manifest.entry
  'MANIFEST_ENTRY_INVALID',
] as const;

export type DistTreeErrorCode = (typeof DIST_TREE_ERROR_CODES)[number];

/**
 * Every refusal this format makes. `code` is the stable, machine-readable part and the only part a
 * test should assert; `message` is `<code>: <detail>`, and the detail names the offending path or
 * value and says how to fix it.
 */
export class DistTreeError extends Error {
  readonly code: DistTreeErrorCode;
  readonly detail: string;

  constructor(code: DistTreeErrorCode, detail: string, options?: { cause?: unknown }) {
    super(`${code}: ${detail}`, options);
    this.name = 'DistTreeError';
    this.code = code;
    this.detail = detail;
  }
}

export function isDistTreeError(error: unknown, code?: DistTreeErrorCode): error is DistTreeError {
  return error instanceof DistTreeError && (code === undefined || error.code === code);
}

function fail(code: DistTreeErrorCode, detail: string): never {
  throw new DistTreeError(code, detail);
}

/**
 * A path or value made safe for a message: JSON-quoted (controls, line breaks and lone surrogates
 * become escapes) and cut short, because what is being quoted is untrusted input.
 */
export function quoteForMessage(value: unknown, max = 160): string {
  const text = typeof value === 'string' ? value : String(value);
  return JSON.stringify(text.length > max ? `${text.slice(0, max)}…` : text);
}

// [A-Za-z0-9] and - . _ @ +  (0x2D 0x2E 0x5F 0x40 0x2B). '/' is only ever the separator.
function isAllowedUnit(unit: number): boolean {
  return (
    (unit >= 0x30 && unit <= 0x39) ||
    (unit >= 0x41 && unit <= 0x5a) ||
    (unit >= 0x61 && unit <= 0x7a) ||
    unit === 0x2d ||
    unit === 0x2e ||
    unit === 0x5f ||
    unit === 0x40 ||
    unit === 0x2b
  );
}

/**
 * One path segment. `where` is the whole path the segment belongs to, used only in the message.
 *
 * The charset test runs per UTF-16 code unit, so every non-ASCII unit (including a lone surrogate
 * and the U+FFFD Node substitutes for invalid on-disk UTF-8) is refused rather than interpreted.
 */
export function validateSegment(segment: string, where: string): void {
  if (segment.length === 0) {
    fail(
      'PATH_EMPTY_SEGMENT',
      `${quoteForMessage(where)} has an empty path segment (a leading, trailing or doubled "/", or an empty ` +
        'name). Give every file and directory a name.',
    );
  }
  for (let i = 0; i < segment.length; i += 1) {
    if (!isAllowedUnit(segment.charCodeAt(i))) {
      fail(
        'PATH_CHARSET',
        `${quoteForMessage(where)} contains a character outside [A-Za-z0-9._@+-]. Rename it using only ` +
          'ASCII letters, digits and . _ @ + -',
      );
    }
  }
  if (segment.charCodeAt(0) === 0x2e) {
    fail(
      'PATH_DOT_SEGMENT',
      `${quoteForMessage(where)} has a segment starting with "." (a dot-file, a dot-directory, "." or ".."). ` +
        'Dot-entries are refused everywhere under dist/; remove it and rebuild the bundle.',
    );
  }
  if (segment.charCodeAt(segment.length - 1) === 0x2e) {
    fail(
      'PATH_TRAILING_DOT',
      `${quoteForMessage(where)} has a segment ending with ".", which some filesystems strip. Rename it.`,
    );
  }
  if (segment.length > MAX_SEGMENT_BYTES) {
    fail(
      'PATH_TOO_LONG',
      `${quoteForMessage(where)} has a ${segment.length}-byte segment; the limit is ${MAX_SEGMENT_BYTES}. ` +
        'Shorten the name.',
    );
  }
}

/** The depth and length bounds alone, so a collector can apply them before it descends further. */
export function assertPathWithinBounds(path: string, segmentCount: number): void {
  if (segmentCount > MAX_PATH_SEGMENTS) {
    fail(
      'PATH_TOO_DEEP',
      `${quoteForMessage(path)} is ${segmentCount} segments deep; the limit is ${MAX_PATH_SEGMENTS}. ` +
        'Flatten the directory layout.',
    );
  }
  if (path.length > MAX_PATH_BYTES) {
    fail(
      'PATH_TOO_LONG',
      `${quoteForMessage(path)} is ${path.length} bytes long; the limit is ${MAX_PATH_BYTES}. Shorten it.`,
    );
  }
}

/** A dist-relative path. Returns its segments. */
export function validatePath(path: unknown): string[] {
  if (typeof path !== 'string') {
    return fail('PATH_CHARSET', `a dist path must be a string, got ${typeof path}`);
  }
  const segments = path.split('/');
  for (const segment of segments) {
    validateSegment(segment, path);
  }
  assertPathWithinBounds(path, segments.length);
  return segments;
}

/** Maps the 26 bytes A-Z to a-z and changes nothing else. Never locale or Unicode case folding. */
export function asciiFold(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i);
    out += unit >= 0x41 && unit <= 0x5a ? String.fromCharCode(unit + 0x20) : value.charAt(i);
  }
  return out;
}

/**
 * The tree rules over a list of dist-relative FILE paths. Returns D(F), the set of directory
 * prefixes made of whole segments, for callers that also have to check directory entries.
 *
 * F is non-empty, every path passes validatePath, no path repeats, no file path is also a directory
 * prefix, and no two distinct names in F ∪ D(F) fold to the same ASCII-lowercase string.
 */
export function validateTree(paths: readonly string[]): Set<string> {
  if (paths.length === 0) {
    fail('DIST_EMPTY', 'dist/ holds no regular file. A bundle must ship at least its entry module under dist/.');
  }
  const seen = new Set<string>();
  const directories = new Set<string>();
  for (const path of paths) {
    const segments = validatePath(path);
    if (seen.has(path)) {
      fail('DUPLICATE_ENTRY', `${quoteForMessage(path)} appears twice. Each path may appear once.`);
    }
    seen.add(path);
    for (let k = 1; k < segments.length; k += 1) {
      directories.add(segments.slice(0, k).join('/'));
    }
  }
  for (const path of paths) {
    if (directories.has(path)) {
      fail('FILE_DIR_CONFLICT', `${quoteForMessage(path)} is both a file and a directory prefix. Rename one of them.`);
    }
  }
  const folded = new Map<string, string>();
  for (const name of [...paths, ...directories]) {
    const key = asciiFold(name);
    const prior = folded.get(key);
    if (prior !== undefined && prior !== name) {
      fail(
        'CASE_COLLISION',
        `${quoteForMessage(prior)} and ${quoteForMessage(name)} differ only by letter case, which is one name on ` +
          'a case-insensitive filesystem. Rename one of them.',
      );
    }
    folded.set(key, name);
  }
  return directories;
}

/** Ascending unsigned lexicographic byte order over UTF-8. The shorter path wins on a shared prefix. */
export function compareDistPathBytes(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

export function sha256Hex(data: Uint8Array | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** One file of the dist set: its dist-relative path, the byte count actually read, its digest. */
export interface DistFileRecord {
  path: string;
  size: number;
  sha256: string;
}

export interface CanonicalDistManifest {
  /** `mcpod-dist-v2:<64 lowercase hex>`. */
  hash: string;
  /** M, exactly as digested. */
  canonical: string;
  fileCount: number;
  totalBytes: number;
  /** The records in canonical (byte) order. */
  records: DistFileRecord[];
}

/**
 * Build M from per-file records and digest it. The records may arrive in any order (readdir order,
 * central-directory order) because they are sorted here, after collection.
 */
export function canonicalFromRecords(records: readonly DistFileRecord[]): CanonicalDistManifest {
  validateTree(records.map((record) => record.path));
  const sorted = records
    .map((record) => ({ record, key: Buffer.from(record.path, 'utf8') }))
    .sort((left, right) => Buffer.compare(left.key, right.key))
    .map(({ record }) => record);
  let canonical = CANONICAL_HEADER;
  let totalBytes = 0;
  for (const record of sorted) {
    if (!Number.isSafeInteger(record.size) || record.size < 0) {
      fail('FILE_CHANGED', `${quoteForMessage(record.path)} has no valid byte count (${String(record.size)}).`);
    }
    if (typeof record.sha256 !== 'string' || !DIGEST_PATTERN.test(record.sha256)) {
      fail('FILE_CHANGED', `${quoteForMessage(record.path)} has no valid lowercase SHA-256 digest.`);
    }
    canonical += `${record.sha256} ${record.size} ${record.path}\n`;
    totalBytes += record.size;
  }
  return {
    hash: DIST_HASH_PREFIX + sha256Hex(Buffer.from(canonical, 'utf8')),
    canonical,
    fileCount: sorted.length,
    totalBytes,
    records: sorted,
  };
}

/** The in-memory collector: a path -> bytes list, validated before any content is digested. */
export function hashDistFiles(files: ReadonlyArray<{ path: string; content: Uint8Array }>): CanonicalDistManifest {
  validateTree(files.map((file) => file.path));
  return canonicalFromRecords(
    files.map((file) => ({ path: file.path, size: file.content.length, sha256: sha256Hex(file.content) })),
  );
}

export interface ParsedDistHash {
  version: 2;
  /** The exact string, which is also the exact signature payload. */
  value: string;
  /** The 64 lowercase hex digits after the prefix. */
  hex: string;
}

export interface DistHashContext {
  /** What declared the value, e.g. `plugin@1.0.0`. Named in the message. */
  subject?: string;
  /** What the operator should do about a retired v1 value, at this entry point. */
  v1Remedy?: string;
}

const DEFAULT_V1_REMEDY = 'The release must be re-hashed and re-signed by its publisher.';

/**
 * Classify a dist.hash string. Runs FIRST at every entry point, before any hashing or signature
 * check. Accepts exactly `^mcpod-dist-v2:[0-9a-f]{64}$` over the whole string; a retired
 * `sha256:<hex>` value is DIST_HASH_V1 and is never compared; anything else (uppercase hex,
 * surrounding whitespace, a trailing newline, another version or algorithm) is DIST_HASH_MALFORMED.
 */
export function parseDistHash(value: unknown, context: DistHashContext = {}): ParsedDistHash {
  if (typeof value === 'string' && V2_PATTERN.test(value)) {
    return { version: 2, value, hex: value.slice(DIST_HASH_PREFIX.length) };
  }
  const subject = context.subject ? `${context.subject} ` : '';
  if (typeof value === 'string' && V1_PATTERN.test(value)) {
    fail(
      'DIST_HASH_V1',
      `${subject}declares a retired v1 dist hash (sha256:${value.slice(7, 19)}…). ${context.v1Remedy ?? DEFAULT_V1_REMEDY}`,
    );
  }
  const shown = value === undefined || value === null || value === '' ? 'no dist.hash' : quoteForMessage(value, 80);
  return fail(
    'DIST_HASH_MALFORMED',
    `${subject}declares ${shown}; expected "${DIST_HASH_PREFIX}" followed by exactly 64 lowercase hex digits, ` +
      'with nothing before or after it.',
  );
}

/**
 * The comparison, after classification: exact string equality. No case folding and no trimming,
 * because the signature covers the exact string, so there is exactly one acceptable spelling.
 */
export function verifyDistHashString(declared: unknown, computed: string, context: DistHashContext = {}): void {
  const parsed = parseDistHash(declared, context);
  if (parsed.value !== computed) {
    const subject = context.subject ? ` for ${context.subject}` : '';
    fail('DIST_HASH_MISMATCH', `dist hash mismatch${subject}: manifest=${parsed.value} computed=${computed}`);
  }
}

/**
 * manifest.entry must be `"dist/" + p` for a path p that passes the path rules and, when the dist
 * set is known, is one of its files, byte for byte. Returns p.
 */
export function assertManifestEntryInDist(entry: unknown, files?: ReadonlySet<string>): string {
  if (typeof entry !== 'string' || !entry.startsWith('dist/')) {
    return fail(
      'MANIFEST_ENTRY_INVALID',
      `manifest.entry ${quoteForMessage(entry)} must be "dist/" followed by the path of a file in dist/.`,
    );
  }
  const inner = entry.slice('dist/'.length);
  try {
    validatePath(inner);
  } catch (error) {
    throw new DistTreeError(
      'MANIFEST_ENTRY_INVALID',
      `manifest.entry ${quoteForMessage(entry)} is not a valid dist path (${
        error instanceof Error ? error.message : String(error)
      }).`,
      { cause: error },
    );
  }
  if (files && !files.has(inner)) {
    fail(
      'MANIFEST_ENTRY_INVALID',
      `manifest.entry ${quoteForMessage(entry)} names no file in the bundle's dist/. Point it at the entry module.`,
    );
  }
  return inner;
}
