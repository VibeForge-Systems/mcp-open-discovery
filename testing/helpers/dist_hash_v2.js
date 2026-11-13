'use strict';

// The compiled mcpod-dist-v2 core, re-exported for the suites, and the few helpers they share.
//
// WHY THE SUITES NO LONGER CARRY THEIR OWN COPY. Sixteen suites used to restate the v1 digest
// inline, "so a fixture whose hash came from the module under test could not agree with a broken
// implementation". The intent was sound and the mechanism was not: six of the sixteen sorted with
// the default .sort() rather than the collator the code used, so they agreed with the code only
// because their fixtures happened to sort the same way both ways. The independent check now lives
// in ONE place: testing/test_dist_hash_v2_parity.js holds the core to the shared fixture
// (testing/fixtures/dist-hash-v2-vectors.json), whose 81 digests were computed by a separate
// reference and confirmed by an independent checker, and pins that fixture by its SHA-256. A
// broken core goes red there, by name, rather than in sixteen suites that each half-reimplemented
// it. Everything else asks the core what a tree hashes to, through here.
//
// Requires a build: `npm run build:ts` writes dist-ts/.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.join(__dirname, '..', '..');
const core = require(path.join(REPO_ROOT, 'dist-ts/src/plugins/integrity/dist-hash-v2.js'));
const hashUtils = require(path.join(REPO_ROOT, 'dist-ts/src/plugins/integrity/hash-utils.js'));
const { openArchiveBounded } = require(path.join(REPO_ROOT, 'dist-ts/src/plugins/integrity/archive-limits.js'));

function asBuffer(content) {
  return Buffer.isBuffer(content) ? content : Buffer.from(content ?? '', 'utf8');
}

/** The dist hash of a `dist/` directory on disk, by the core's refusing walk. */
function distHashOf(distDir) {
  return hashUtils.computeDistHash(distDir).hash;
}

/**
 * The dist hash of an in-memory dist set. Accepts `{ path, content }` or the `{ rel, content }`
 * shape several suites already build; content may be a string or a Buffer.
 */
function distHashOfFiles(files) {
  return core.hashDistFiles(files.map((file) => ({ path: file.path ?? file.rel, content: asBuffer(file.content) })))
    .hash;
}

/**
 * The dist hash of an archive, through the core's single-pass extraction into a throwaway
 * directory that is removed again. `archive` is the zip's bytes. Options pass through to the
 * classifier (allowWrapper defaults to true, as on install).
 */
function distHashOfArchive(archive, options = {}) {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-v2-archive-'));
  try {
    const zip = openArchiveBounded(archive, 'Plugin archive');
    return hashUtils.extractArchiveWithDistHash(zip, target, 'Plugin archive', undefined, {
      archive,
      allowWrapper: true,
      ...options,
    });
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
}

/**
 * A syntactically valid mcpod-dist-v2 value that hashes nothing, for a suite where the dist hash
 * is an opaque label (a database row, a signed payload) and no tree is ever walked against it.
 * Deterministic per label, so two placeholders differ exactly when their labels do.
 */
function v2Placeholder(label = 'placeholder') {
  return core.DIST_HASH_PREFIX + crypto.createHash('sha256').update(String(label)).digest('hex');
}

/** The retired v1 form of a 64-hex value, for suites that pin its refusal. */
function v1Value(hex = '0'.repeat(64)) {
  return `sha256:${hex}`;
}

module.exports = {
  ...core,
  computeDistHash: hashUtils.computeDistHash,
  computeDistHashDetailed: hashUtils.computeDistHashDetailed,
  walkPluginRoot: hashUtils.walkPluginRoot,
  distHashOf,
  distHashOfFiles,
  distHashOfArchive,
  v2Placeholder,
  v1Value,
};
