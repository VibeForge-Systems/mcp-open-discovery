#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// plugins/scripts/build-blessed-plugins.js
// Build all blessed source plugins into .zip files under plugins/builtin/.
// Usage: node plugins/scripts/build-blessed-plugins.js

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');

// Try AdmZip; fall back to a pure-Node fallback using yazl if available.
let AdmZip;
try {
  AdmZip = require('adm-zip');
} catch {
  /* handled below */
}

const ROOT = path.resolve(__dirname, '..', '..');
const SRC_DIR = path.join(ROOT, 'plugins', 'src');
const BUILTIN_DIR = path.join(ROOT, 'plugins', 'builtin');
// Type-only at runtime: every plugin imports the SDK with `import type`, so nothing requires it.
const HOST_PROVIDED_PACKAGES = new Set(['@modelcontextprotocol/sdk']);
const BUILTIN_MODULES = new Set(Module.builtinModules.map((name) => name.replace(/^node:/, '')));

// PACKAGES A BUNDLE BINDS TO THE HOST INSTEAD OF VENDORING: native addons the host loads for itself.
//
// A vendored compiled addon pins the bundle to ONE Node ABI and ONE libc, and these bundles are
// committed, imported by the marketplace and redistributed to hosts that differ. memory-cmdb's used to
// carry better-sqlite3's build/Release/better_sqlite3.node exporting node_register_module_v127 (Node
// 22, glibc); on the first Node 24 CI run the build packed the runner's ABI-137 binary instead and
// testing/test_blessed_build_is_content_addressed.js reported the bundle as changed. It was right.
//
// So the bundle declares the package in its manifest's `hostDependencies`, this builder leaves it out
// of dist/node_modules, and the host binds the plugin's require() to the copy it already loaded
// (src/plugins/host-dependencies.ts). The bundle is then pure JavaScript and byte-identical on every
// host. MUST EQUAL HOST_PROVIDED_DEPENDENCIES in that file; testing/test_host_dependencies.js fails
// if the two lists disagree.
const HOST_BOUND_PACKAGES = new Set(['better-sqlite3']);

// DEPENDENCY EDGES A BUNDLE NEVER FOLLOWS: packages a dependency declares under `dependencies` but
// uses only while it is being INSTALLED. Keyed by the package that declares them, so each entry
// prunes one edge rather than banning a package everywhere — the same package reached through a
// runtime edge is still vendored.
//
// The closure below follows `dependencies`, and npm has no field for "needed by my install script
// only", so packages that ship a native binary routinely list their downloader there. Vendoring it
// put code that spawns processes and opens sockets into a bundle that can never run it, and failed
// the loader's static scan on exactly that code (memory-cmdb: detect-libc, simple-get, tunnel-agent).
// An entry is a CLAIM, and assertInstallTimeOnly checks it at build time against the declaring
// package's own source, so the day a package starts requiring what it lists here the build fails
// instead of shipping a bundle that cannot load.
//
// EMPTY TODAY, deliberately. Its one entry was better-sqlite3 -> prebuild-install, and better-sqlite3
// is now host-bound, so the closure never reaches it. The mechanism stays because the problem it
// solves is not specific to that package; testing/test_builtin_bundles_verify.js drives the guard
// against a fixture so it cannot rot unexercised.
const INSTALL_TIME_ONLY_DEPENDENCIES = new Map();

// DIRECTORIES A VENDORED PACKAGE SHIPS THAT NODE NEVER LOADS, left out of the bundle's copy. Keyed by
// package; each entry is a directory relative to the package root.
//
// The edge list above prunes whole packages; this prunes inside one that IS needed. Same discipline:
// an entry is a CLAIM, and assertNotRuntimePath checks it at build time against the package's own
// exports map and code, so the day a runtime file reaches into a pruned directory the build fails
// instead of shipping a bundle that throws MODULE_NOT_FOUND.
const VENDORED_NON_RUNTIME_PATHS = new Map([
  // zod's TypeScript sources and its own test suite: 332 of the 840 files zod 4.6.7 ships, ~3 MB.
  // Reached only through the "@zod/source" export condition, which source-aware TypeScript tooling
  // sets and Node never does; every require/import target is a .cjs/.js beside it. Shipping it put
  // memory-cmdb's bundle past the 5 MiB per-file bar (gates.yaml no-large-files) when zod went 3 -> 4.
  ['zod', ['src']],
]);

/** The export conditions Node itself matches when it resolves a package. */
const NODE_EXPORT_CONDITIONS = new Set(['require', 'import', 'node', 'default', 'module-sync']);

/**
 * Refuse a VENDORED_NON_RUNTIME_PATHS entry the package itself contradicts: a `main`, or an exports
 * target Node can select, inside the directory; or a relative require()/import in the package's
 * JavaScript outside it that resolves into it. Text matching like assertInstallTimeOnly, so it errs
 * towards refusing.
 */
function assertNotRuntimePath(packageRoot, packageName, relativeDir) {
  const pruned = path.join(packageRoot, relativeDir);
  const inside = (target) => {
    const relative = path.relative(pruned, path.resolve(packageRoot, target));
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  };
  const refuse = (what) => {
    throw new Error(
      `${packageName}/${relativeDir} is listed as never loaded at runtime, but ${what}. ` +
        'Remove the entry from VENDORED_NON_RUNTIME_PATHS.',
    );
  };

  const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
  if (typeof manifest.main === 'string' && inside(manifest.main)) {
    refuse(`package.json "main" is ${manifest.main}`);
  }
  // A string reached through subpath keys and Node conditions only is a target Node can select.
  const walkExports = (value, conditions) => {
    if (typeof value === 'string') {
      if (conditions.every((condition) => NODE_EXPORT_CONDITIONS.has(condition)) && inside(value)) {
        refuse(`its exports map can resolve to ${value}${conditions.length ? ` under ${conditions.join('/')}` : ''}`);
      }
    } else if (Array.isArray(value)) {
      value.forEach((entry) => walkExports(entry, conditions));
    } else if (value && typeof value === 'object') {
      for (const [key, entry] of Object.entries(value)) {
        walkExports(entry, key.startsWith('.') ? conditions : [...conditions, key]);
      }
    }
  };
  walkExports(manifest.exports, []);

  const specifier = /(?:require\s*\(|import\s*\(|\bfrom)\s*['"](\.{1,2}\/[^'"]*)['"]/g;
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && full !== pruned) walk(full);
      } else if (entry.isFile() && /\.(?:c|m)?js$/.test(entry.name)) {
        for (const [, target] of fs.readFileSync(full, 'utf8').matchAll(specifier)) {
          if (inside(path.relative(packageRoot, path.resolve(directory, target)))) {
            refuse(`${path.relative(packageRoot, full)} loads ${target}`);
          }
        }
      }
    }
  };
  walk(packageRoot);
}

// Checked in main() rather than at load, because this file is also REQUIRED as a module (see the
// exports at the bottom): the hashing half needs no zip reader, and a freshness check must not die
// on a dependency it never touches.
function requireAdmZip() {
  if (!AdmZip) {
    console.error('adm-zip is not installed. Run: npm install adm-zip');
    process.exit(1);
  }
}

// ── mcpod-dist-v2: the producer's copy of the dist hash ────────────────────
//
// THE PRODUCER'S IMPLEMENTATION. The value is defined once, in src/plugins/integrity/dist-hash-v2.ts,
// which this cannot import: it is plain CommonJS and runs before dist-ts/ necessarily exists. So it
// is restated here rule for rule, and testing/test_dist_hash_v2_parity.js drives this copy, the core
// and the marketplace plugin's copy through every case of the shared fixture
// (testing/fixtures/dist-hash-v2-vectors.json). A copy that forks goes red there, not on an install.
//
//   dist.hash = "mcpod-dist-v2:" + lowerhex(SHA-256(M))
//   M         = "mcpod-dist-v2\n", then one line per file, in ascending unsigned BYTE order of path:
//               lowerhex(SHA-256(content)) SP decimal-size SP path LF
//
// Paths are refused, never normalised: ASCII [A-Za-z0-9._@+-] with "/" as the separator, no segment
// starting or ending with ".", 255-byte segments, 1024-byte paths, 32 segments. The tree must be
// non-empty, with no duplicate, no file that is also a directory prefix, and no two names equal under
// ASCII case folding. The walk refuses symlinks, special files and empty directories. It never skips
// anything: a skipping walk hashes a tree that lacks a file require() can still reach.
//
// No Intl, no localeCompare, no normalize(), no path.relative to build a path, no statSync.

const DIST_HASH_TAG = 'mcpod-dist-v2';
const DIST_HASH_PREFIX = `${DIST_HASH_TAG}:`;
const V2_DIST_HASH = /^mcpod-dist-v2:[0-9a-f]{64}$/;
// The retired format, recognised so a manifest still carrying one is named rather than overwritten
// silently, and so the freshness check can refuse it.
const V1_DIST_HASH = /^sha256:[0-9a-fA-F]{64}$/;
const MAX_SEGMENT_BYTES = 255;
const MAX_PATH_BYTES = 1024;
const MAX_PATH_SEGMENTS = 32;

/** The shared refusal, carrying the same `.code` strings as the core's DistTreeError. */
class DistTreeError extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.name = 'DistTreeError';
    this.code = code;
  }
}

function quoted(value) {
  const text = String(value);
  return JSON.stringify(text.length > 160 ? `${text.slice(0, 160)}…` : text);
}

// [A-Za-z0-9] and - . _ @ +
function isAllowedUnit(unit) {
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

function validateSegment(segment, where) {
  if (segment.length === 0) {
    throw new DistTreeError('PATH_EMPTY_SEGMENT', `${quoted(where)} has an empty path segment`);
  }
  for (let i = 0; i < segment.length; i += 1) {
    if (!isAllowedUnit(segment.charCodeAt(i))) {
      throw new DistTreeError('PATH_CHARSET', `${quoted(where)} contains a character outside [A-Za-z0-9._@+-]`);
    }
  }
  if (segment.charCodeAt(0) === 0x2e) {
    throw new DistTreeError('PATH_DOT_SEGMENT', `${quoted(where)} has a segment starting with "."`);
  }
  if (segment.charCodeAt(segment.length - 1) === 0x2e) {
    throw new DistTreeError('PATH_TRAILING_DOT', `${quoted(where)} has a segment ending with "."`);
  }
  if (segment.length > MAX_SEGMENT_BYTES) {
    throw new DistTreeError('PATH_TOO_LONG', `${quoted(where)} has a segment longer than ${MAX_SEGMENT_BYTES} bytes`);
  }
}

function assertPathWithinBounds(relativePath, segmentCount) {
  if (segmentCount > MAX_PATH_SEGMENTS) {
    throw new DistTreeError('PATH_TOO_DEEP', `${quoted(relativePath)} is deeper than ${MAX_PATH_SEGMENTS} segments`);
  }
  if (relativePath.length > MAX_PATH_BYTES) {
    throw new DistTreeError('PATH_TOO_LONG', `${quoted(relativePath)} is longer than ${MAX_PATH_BYTES} bytes`);
  }
}

function validatePath(relativePath) {
  if (typeof relativePath !== 'string') {
    throw new DistTreeError('PATH_CHARSET', `a dist path must be a string, got ${typeof relativePath}`);
  }
  const segments = relativePath.split('/');
  for (const segment of segments) validateSegment(segment, relativePath);
  assertPathWithinBounds(relativePath, segments.length);
  return segments;
}

/** A-Z to a-z and nothing else. Never toLowerCase, which maps non-ASCII too. */
function asciiFold(value) {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i);
    out += unit >= 0x41 && unit <= 0x5a ? String.fromCharCode(unit + 0x20) : value.charAt(i);
  }
  return out;
}

function validateTree(paths) {
  if (paths.length === 0) {
    throw new DistTreeError('DIST_EMPTY', 'dist/ holds no regular file');
  }
  const seen = new Set();
  const directories = new Set();
  for (const relativePath of paths) {
    const segments = validatePath(relativePath);
    if (seen.has(relativePath)) {
      throw new DistTreeError('DUPLICATE_ENTRY', `${quoted(relativePath)} appears twice`);
    }
    seen.add(relativePath);
    for (let k = 1; k < segments.length; k += 1) directories.add(segments.slice(0, k).join('/'));
  }
  for (const relativePath of paths) {
    if (directories.has(relativePath)) {
      throw new DistTreeError('FILE_DIR_CONFLICT', `${quoted(relativePath)} is both a file and a directory prefix`);
    }
  }
  const folded = new Map();
  for (const name of [...paths, ...directories]) {
    const key = asciiFold(name);
    const prior = folded.get(key);
    if (prior !== undefined && prior !== name) {
      throw new DistTreeError('CASE_COLLISION', `${quoted(prior)} and ${quoted(name)} differ only by letter case`);
    }
    folded.set(key, name);
  }
  return directories;
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** M from per-file records, sorted here by BYTES (Buffer.compare), and its digest. */
function canonicalFromRecords(records) {
  validateTree(records.map((record) => record.path));
  const sorted = records
    .map((record) => ({ record, key: Buffer.from(record.path, 'utf8') }))
    .sort((left, right) => Buffer.compare(left.key, right.key))
    .map(({ record }) => record);
  let canonical = `${DIST_HASH_TAG}\n`;
  let totalBytes = 0;
  for (const record of sorted) {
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

/** The in-memory form: a path -> bytes list, validated before anything is digested. */
function hashDistFiles(files) {
  validateTree(files.map((file) => file.path));
  return canonicalFromRecords(
    files.map((file) => ({ path: file.path, size: file.content.length, sha256: sha256Hex(file.content) })),
  );
}

/**
 * Every regular file under `dir`, as { full, rel, size }, in canonical (byte) order of `rel`.
 *
 * THE REFUSING WALK. Each name is validated before it is lstat'ed; a symlink, FIFO, socket or
 * device is NOT_REGULAR_FILE; a directory with nothing beneath it is EMPTY_DIRECTORY; `rel` is the
 * validated names joined with "/". It used to skip dot-entries and follow symlinks through statSync,
 * so the producer hashed a different tree from the one the host verifies. The staging copy is
 * pruned BEFORE this runs (pruneStagingTree), because the producer is the one party entitled to
 * shape the tree; the source dist/ is walked as tsc left it.
 */
function collectFiles(dir) {
  const top = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!top) throw new DistTreeError('DIST_EMPTY', `${quoted(dir)} is missing`);
  if (!top.isDirectory()) throw new DistTreeError('NOT_REGULAR_FILE', `${quoted(dir)} is not a directory`);
  const results = [];
  const walk = (absoluteDir, prefix, depth) => {
    let beneath = 0;
    for (const name of fs.readdirSync(absoluteDir)) {
      const rel = prefix ? `${prefix}/${name}` : name;
      validateSegment(name, rel);
      assertPathWithinBounds(rel, depth + 1);
      const full = path.join(absoluteDir, name);
      const stats = fs.lstatSync(full);
      if (stats.isDirectory()) {
        const found = walk(full, rel, depth + 1);
        if (found === 0) throw new DistTreeError('EMPTY_DIRECTORY', `${quoted(rel)} holds no regular file`);
        beneath += found;
      } else if (stats.isFile()) {
        results.push({ full, rel, size: stats.size });
        beneath += 1;
      } else {
        throw new DistTreeError('NOT_REGULAR_FILE', `${quoted(rel)} is a symlink, FIFO, socket or device`);
      }
    }
    return beneath;
  };
  walk(dir, '', 0);
  validateTree(results.map((file) => file.rel));
  return results.sort((left, right) => Buffer.compare(Buffer.from(left.rel, 'utf8'), Buffer.from(right.rel, 'utf8')));
}

/** One walked file, read through an O_NOFOLLOW descriptor; it must still be the size lstat saw. */
function readWalkedFile(file) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd;
  try {
    fd = fs.openSync(file.full, flags);
  } catch (error) {
    if (error && error.code === 'ELOOP') {
      throw new DistTreeError('NOT_REGULAR_FILE', `${quoted(file.rel)} became a symlink while being read`);
    }
    throw error;
  }
  try {
    const stats = fs.fstatSync(fd);
    if (!stats.isFile()) throw new DistTreeError('NOT_REGULAR_FILE', `${quoted(file.rel)} is not a regular file`);
    if (stats.size !== file.size) throw new DistTreeError('FILE_CHANGED', `${quoted(file.rel)} changed size`);
    const content = Buffer.alloc(file.size);
    let offset = 0;
    while (offset < file.size) {
      const read = fs.readSync(fd, content, offset, file.size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    if (offset !== file.size || fs.readSync(fd, Buffer.alloc(1), 0, 1, file.size) !== 0) {
      throw new DistTreeError('FILE_CHANGED', `${quoted(file.rel)} changed size`);
    }
    return content;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Remove every dot-entry and every directory left with no regular file from a STAGING tree, logging
 * each removal. The producer constructs the bundle, so it may shape it; a verifier never may. What a
 * vendored package ships under a dot-name (`.bin/`, `.package-lock.json`, `.github/`) is never loaded
 * by Node through the bundle's own code, and the refusing walk would otherwise fail the build on it.
 * Returns the removed staging-relative paths.
 */
function pruneStagingTree(stagedDir, label) {
  const removed = [];
  const prune = (absoluteDir, prefix) => {
    let remaining = 0;
    for (const name of fs.readdirSync(absoluteDir)) {
      const rel = prefix ? `${prefix}/${name}` : name;
      const full = path.join(absoluteDir, name);
      if (name.startsWith('.')) {
        fs.rmSync(full, { recursive: true, force: true });
        removed.push(rel);
        continue;
      }
      const stats = fs.lstatSync(full);
      if (stats.isDirectory()) {
        if (prune(full, rel) === 0) {
          fs.rmdirSync(full);
          removed.push(`${rel}/`);
          continue;
        }
      }
      remaining += 1;
    }
    return remaining;
  };
  prune(stagedDir, '');
  for (const rel of removed) console.log(`[PRUNE] ${label}: dist/${rel}`);
  return removed;
}

/** manifest.entry must be "dist/" + a file of the hashed set; sbom.path, when present, under dist/. */
function assertManifestPointsIntoDist(manifest, files) {
  const entry = manifest.entry;
  if (typeof entry !== 'string' || !entry.startsWith('dist/') || !files.has(entry.slice('dist/'.length))) {
    throw new DistTreeError(
      'MANIFEST_ENTRY_INVALID',
      `manifest.entry ${quoted(entry)} must be "dist/" followed by the path of a file in dist/`,
    );
  }
  if (manifest.sbom && manifest.sbom.path !== undefined && !String(manifest.sbom.path).startsWith('dist/')) {
    throw new DistTreeError(
      'MANIFEST_ENTRY_INVALID',
      `manifest.sbom.path ${quoted(manifest.sbom.path)} must start with dist/`,
    );
  }
}

function ensurePosixPath(value) {
  return value.replace(/\\/g, '/');
}

function copyDirectory(sourceDir, destinationDir) {
  fs.cpSync(sourceDir, destinationDir, { recursive: true, force: true, dereference: true });
}

function getPackageNameFromSpecifier(specifier) {
  if (!specifier || specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) {
    return null;
  }

  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }

  return specifier.split('/')[0];
}

/**
 * Remove comments before hunting for module specifiers.
 *
 * The scan below is regex over compiled JavaScript, and a comment is JavaScript too. Prose
 * containing a quoted phrase after the word "from" was read as an import: a comment reading
 * `...became indistinguishable from "no credentials stored"` made the build die with
 *
 *   [FAIL] credentials: Cannot find module 'no credentials\n * stored/package.json'
 *
 * because the scanner resolved that sentence fragment as a package. The failure is at least LOUD,
 * but it is a landmine under every plugin comment, and "avoid quoting things near the word from"
 * is not a rule anyone can be expected to remember. Strip the comments instead.
 *
 * Same technique, and the same reason, as the ORDER BY discovery in
 * testing/test_ordering_contract.js: scan what the program says, not what it explains.
 */
function stripComments(source) {
  return (
    source
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      // (?<!:) keeps the // inside a string literal like https://example.com from eating the rest
      // of the line, which would hide any real import that followed it.
      .replace(/(?<!:)\/\/[^\n]*/g, ' ')
  );
}

function scanRuntimeDependencies(distDir) {
  const jsFiles = collectFiles(distDir)
    .map((file) => file.full)
    .filter((file) => file.endsWith('.js'));

  const specifiers = new Set();
  const patterns = [/require\((['"])([^'"]+)\1\)/g, /import\((['"])([^'"]+)\1\)/g, /from\s+(['"])([^'"]+)\1/g];

  for (const file of jsFiles) {
    const source = stripComments(fs.readFileSync(file, 'utf8'));
    for (const pattern of patterns) {
      for (const match of source.matchAll(pattern)) {
        const packageName = getPackageNameFromSpecifier(match[2]);
        if (!packageName) continue;
        const normalized = packageName.replace(/^node:/, '');
        if (BUILTIN_MODULES.has(normalized) || HOST_PROVIDED_PACKAGES.has(packageName)) continue;
        specifiers.add(packageName);
      }
    }
  }

  return Array.from(specifiers).sort();
}

function resolvePackageRoot(packageName) {
  const manifestPath = require.resolve(`${packageName}/package.json`, { paths: [ROOT] });
  return path.dirname(manifestPath);
}

/**
 * Refuse an INSTALL_TIME_ONLY_DEPENDENCIES entry the declaring package's own code contradicts.
 *
 * Walks the declaring package's JavaScript — not its nested node_modules, which are other packages
 * — for a require(), import or dynamic import() of the pruned name. Text matching, like the loader's
 * scan, so it errs towards refusing: a false hit fails a build, a false pass would ship a bundle
 * that throws MODULE_NOT_FOUND on first use.
 */
function assertInstallTimeOnly(declaringRoot, declaringName, dependencyName) {
  const escaped = dependencyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const reference = new RegExp(
    `(?:require|import)\\s*\\(\\s*['"]${escaped}(?:/[^'"]*)?['"]|from\\s+['"]${escaped}(?:/[^'"]*)?['"]`,
  );
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(full);
      } else if (entry.isFile() && /\.(?:c|m)?js$/.test(entry.name) && reference.test(fs.readFileSync(full, 'utf8'))) {
        throw new Error(
          `${declaringName} is listed as using ${dependencyName} only at install time, but ` +
            `${path.relative(declaringRoot, full)} loads it. Remove the entry from INSTALL_TIME_ONLY_DEPENDENCIES.`,
        );
      }
    }
  };
  walk(declaringRoot);
}

/**
 * The vendoring closure of `initialPackages`, following `dependencies` and `optionalDependencies`.
 *
 * A HOST_BOUND_PACKAGES name is never vendored, wherever the closure meets it — directly or as a
 * transitive edge of something that is vendored. Each one met is recorded in `hostBoundReached`, so
 * the caller can require the manifest to declare it: a vendored package that requires better-sqlite3
 * is bound to the host's copy exactly as the plugin's own code would be, and the declaration is what
 * makes that binding apply.
 */
function collectRecursiveRuntimePackages(initialPackages, hostBoundReached = new Set()) {
  const queue = [...initialPackages];
  const resolved = new Map();

  while (queue.length > 0) {
    const packageName = queue.shift();
    if (!packageName || resolved.has(packageName) || HOST_PROVIDED_PACKAGES.has(packageName)) {
      continue;
    }
    if (HOST_BOUND_PACKAGES.has(packageName)) {
      hostBoundReached.add(packageName);
      continue;
    }

    const packageRoot = resolvePackageRoot(packageName);
    const packageManifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
    resolved.set(packageName, packageRoot);

    const installTimeOnly = INSTALL_TIME_ONLY_DEPENDENCIES.get(packageName) ?? new Set();
    for (const dependencyName of Object.keys({
      ...(packageManifest.dependencies || {}),
      ...(packageManifest.optionalDependencies || {}),
    })) {
      if (installTimeOnly.has(dependencyName)) {
        assertInstallTimeOnly(packageRoot, packageName, dependencyName);
        continue;
      }
      if (!resolved.has(dependencyName) && !HOST_PROVIDED_PACKAGES.has(dependencyName)) {
        queue.push(dependencyName);
      }
    }
  }

  return resolved;
}

// `^MAJOR.MINOR.PATCH`, MAJOR >= 1. The same accepted shape and the same verdicts as satisfiesCaret in
// src/plugins/host-dependencies.ts, which this cannot import (plain CommonJS, runs before dist-ts/
// exists); testing/test_host_dependencies.js drives both through one table.
const CARET_RANGE = /^\^([1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function satisfiesCaret(version, range) {
  const wanted = CARET_RANGE.exec(range);
  if (!wanted) return null;
  const have = RELEASE_VERSION.exec(version);
  if (!have) return false;
  const [, wantMajor, wantMinor, wantPatch] = wanted.map(Number);
  const [, haveMajor, haveMinor, havePatch] = have.map(Number);
  if (haveMajor !== wantMajor) return false;
  if (haveMinor !== wantMinor) return haveMinor > wantMinor;
  return havePatch >= wantPatch;
}

/**
 * The manifest's `hostDependencies` must say exactly what the code needs from the host — no more,
 * no less — and the host this build ran on must satisfy it.
 *
 * Each direction refuses something specific. UNDECLARED: the bundle would require a package it does
 * not carry and the host would not bind, so it loads only where the install root happens to sit under
 * the application's node_modules — a developer checkout, never the Docker image or a systemd host.
 * DECLARED BUT UNUSED: the manifest would ask the operator to allow native code (PLUGIN_ALLOW_NATIVE)
 * for nothing, and a grant nobody needs is one nobody reviews. UNSATISFIED HERE: the build would
 * publish a bundle its own host refuses.
 */
function assertHostDependenciesDeclared(manifest, reached) {
  const declared = Array.isArray(manifest.hostDependencies) ? manifest.hostDependencies : [];
  const declaredNames = new Set(declared.map((entry) => entry && entry.name));

  for (const name of [...reached].sort()) {
    if (!declaredNames.has(name)) {
      const have = hostPackageVersion(name);
      throw new Error(
        `dist requires ${name}, which a bundle binds to the host instead of vendoring (a vendored ` +
          'compiled addon pins one Node ABI and one libc). Declare it in mcp-plugin.json: ' +
          `"hostDependencies": [{ "name": "${name}", "version": "^${have}" }]`,
      );
    }
  }
  for (const entry of declared) {
    const name = entry && entry.name;
    if (!HOST_BOUND_PACKAGES.has(name)) {
      throw new Error(
        `hostDependencies names ${JSON.stringify(name)}, which hosts do not provide ` +
          `(host-bound: ${[...HOST_BOUND_PACKAGES].join(', ')})`,
      );
    }
    if (!reached.has(name)) {
      throw new Error(`hostDependencies declares ${name}, but nothing in dist/ or its vendored packages requires it`);
    }
    const have = hostPackageVersion(name);
    const verdict = satisfiesCaret(have, entry.version);
    if (verdict === null) {
      throw new Error(
        `hostDependencies ${name}@${JSON.stringify(entry.version)} is not a caret range on a release ` +
          '(^MAJOR.MINOR.PATCH, MAJOR >= 1)',
      );
    }
    if (!verdict) {
      throw new Error(`hostDependencies wants ${name} ${entry.version}, but this build host has ${have}`);
    }
  }
}

function hostPackageVersion(name) {
  return JSON.parse(fs.readFileSync(path.join(resolvePackageRoot(name), 'package.json'), 'utf8')).version;
}

/** Every non-directory entry under dir, relative and '/'-joined, byte-ordered. Refuses nothing. */
function listStagedEntries(dir, prefix = '') {
  const found = [];
  for (const name of fs.readdirSync(dir)) {
    const rel = prefix ? `${prefix}/${name}` : name;
    const full = path.join(dir, name);
    if (fs.lstatSync(full).isDirectory()) found.push(...listStagedEntries(full, rel));
    else found.push(rel);
  }
  return found.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
}

/**
 * Refuse a staged bundle that carries a compiled addon, wherever it came from.
 *
 * This is the invariant the Node 24 failure taught, stated where it can be enforced: a .node file is
 * built for one ABI and one libc, so a bundle carrying one is correct on the hosts that match the
 * machine that last ran this build and broken everywhere else — and the content-addressing suite then
 * reddens on every runner that differs. HOST_BOUND_PACKAGES is the fix for a native dependency; this
 * catches the next one before it is committed rather than on the next runner that differs.
 */
function assertNoCompiledAddons(stagedDistDir) {
  // A plain lstat listing, not the refusing walk: this check exists to NAME the addon, and an
  // unrelated tree rule (an empty directory, a dot-entry the prune has not yet removed) must not
  // stand in front of it. The hash still goes through collectFiles, which refuses those.
  const addons = listStagedEntries(stagedDistDir).filter((rel) => /\.node$/i.test(rel));
  if (addons.length > 0) {
    throw new Error(
      `the bundle would carry compiled addon(s): ${addons.join(', ')}. A .node file pins one Node ABI ` +
        'and one libc. Bind the package to the host instead (HOST_BOUND_PACKAGES here, ' +
        'HOST_PROVIDED_DEPENDENCIES in src/plugins/host-dependencies.ts) and declare it in hostDependencies.',
    );
  }
}

/**
 * Copy the closure into the staged dist/node_modules, then PRUNE the staging tree: dot-entries and
 * the directories they leave empty are removed and logged (pruneStagingTree), so the refusing walk
 * that hashes the bundle sees only what the bundle should carry. The prune runs even with nothing
 * to vendor, because the staged copy of the plugin's own dist/ is staging too.
 */
function vendorRuntimeDependencies(distDir, packageMap, label = path.basename(path.dirname(distDir))) {
  if (packageMap.size > 0) {
    const stagedNodeModules = path.join(distDir, 'node_modules');
    fs.mkdirSync(stagedNodeModules, { recursive: true });

    for (const [packageName, packageRoot] of packageMap.entries()) {
      const destination = path.join(stagedNodeModules, ...packageName.split('/'));
      copyDirectory(packageRoot, destination);
      for (const relativeDir of VENDORED_NON_RUNTIME_PATHS.get(packageName) ?? []) {
        assertNotRuntimePath(packageRoot, packageName, relativeDir);
        fs.rmSync(path.join(destination, relativeDir), { recursive: true, force: true });
      }
    }
  }
  pruneStagingTree(distDir, label);

  return Array.from(packageMap.keys()).sort();
}

/**
 * The mcpod-dist-v2 record of `distDir`: { hash, fileCount, totalBytes, canonical, records }. Uses
 * the refusing walk, so a tree the host would refuse fails the build here instead of an install.
 * fileCount and totalBytes are the computed values, from the bytes actually read.
 */
function computeDistHashDetailed(distDir) {
  const records = collectFiles(distDir).map((file) => {
    const content = readWalkedFile(file);
    return { path: file.rel, size: content.length, sha256: sha256Hex(content) };
  });
  return canonicalFromRecords(records);
}

/** The dist.hash string alone: `mcpod-dist-v2:<64 lowercase hex>`. */
function computeDistHash(distDir) {
  return computeDistHashDetailed(distDir).hash;
}

/** The three dist fields a manifest records. Picked explicitly: canonical and records never ship. */
function distRecordOf(distDir) {
  const { hash, fileCount, totalBytes, records } = computeDistHashDetailed(distDir);
  return { record: { hash, fileCount, totalBytes }, files: new Set(records.map((record) => record.path)) };
}

function writeManifest(manifestPath, manifest, distDir) {
  const {
    record: { hash, fileCount, totalBytes },
    files,
  } = distRecordOf(distDir);
  assertManifestPointsIntoDist(manifest, files);
  const nextManifest = {
    ...manifest,
    dist: {
      ...(manifest.dist || {}),
      hash,
      fileCount,
      totalBytes,
    },
  };
  // Write ONLY when the record actually changed, and write PRETTIER-CLEAN bytes
  // when it does. Both halves exist because the `format` gate is blocking:
  //
  //   - This used to rewrite unconditionally, so a no-op rebuild still restamped
  //     all eleven manifests in JSON.stringify's layout — which is not
  //     prettier's (it never collapses a short array onto one line, and it
  //     omits the final newline). Every rebuild therefore un-formatted files
  //     the format gate had just required to be clean, and the push went red
  //     over a build that changed nothing.
  //   - When the dist record HAS moved, the rewrite runs prettier over the file
  //     rather than imitating prettier's layout by hand. A hand imitation is a
  //     second implementation of the style and it drifts — the same reason the
  //     freshness check imports this file's hash function instead of restating
  //     it. Invoked by explicit path, never a bare name, per the
  //     toolchain-matches-lockfile rationale in .vibeforge/gates.yaml; if
  //     prettier is missing the build fails loudly here, at the cause, instead
  //     of at the format gate with no explanation.
  //
  // The zip's EMBEDDED manifest (in main()) deliberately keeps the bare
  // JSON.stringify form: prettier never sees inside the archive, and reflowing
  // it would rewrite all eleven bundles for no reason. The integrity
  // comparisons are structural, so the two forms never disagree.
  if (JSON.stringify(nextManifest) !== JSON.stringify(manifest)) {
    fs.writeFileSync(manifestPath, JSON.stringify(nextManifest, null, 2) + '\n');
    const { execFileSync } = require('child_process');
    execFileSync(
      process.execPath,
      [path.join(ROOT, 'node_modules', 'prettier', 'bin', 'prettier.cjs'), '--write', manifestPath],
      {
        stdio: ['ignore', 'ignore', 'inherit'],
      },
    );
  }
  return nextManifest;
}

/**
 * Is the bundle already on disk byte-for-byte the bundle we are about to build?
 *
 * WHY THIS EXISTS. AdmZip stamps each entry with the staged file's mtime, and staging copies the
 * tree fresh every run — so an unchanged plugin still produced a DIFFERENT zip on every build.
 * All eleven bundles therefore showed up as modified in `git status` whenever anyone rebuilt one,
 * and the usual response was to revert the ten you did not mean to touch. Miss one and it rides
 * along in a PR; two PRs carrying the same untouched binary cannot be merged, because git cannot
 * three-way-merge a zip. That is not hypothetical — it happened, and cost a conflict on a
 * data-loss fix that had nothing to do with the plugin in question.
 *
 * THE COMPARISON IS THE EMBEDDED MANIFEST, not the zip bytes, and that is exact rather than
 * approximate. The zip holds two things: mcp-plugin.json and the staged dist tree. That manifest
 * carries dist.hash, the mcpod-dist-v2 digest over every staged file's path, size and SHA-256,
 * including the vendored runtime dependencies — so an identical manifest means an identical dist
 * (the canonical manifest is length-unambiguous, so no two trees share it). Comparing the
 * whole manifest rather than only dist.hash also catches a manifest-only edit (a changed
 * capabilities list, a new bundled dependency) that leaves dist untouched but must still be
 * republished, since the manifest travels inside the bundle.
 *
 * Anything unreadable — missing, truncated, not a zip, no manifest entry — answers "not the same"
 * and gets rebuilt. Refusing to rebuild on the strength of a bundle we could not parse would be
 * the same class of mistake as treating an unreadable credential store as an empty one.
 */
function bundleAlreadyMatches(zipPath, nextManifestText) {
  if (!fs.existsSync(zipPath)) {
    return false;
  }
  try {
    const entry = new AdmZip(zipPath).getEntry('mcp-plugin.json');
    if (!entry) {
      return false;
    }
    return entry.getData().toString('utf8') === nextManifestText;
  } catch {
    return false;
  }
}

// ── Build each plugin ──────────────────────────────────────────────────────

function main() {
  requireAdmZip();

  if (!fs.existsSync(BUILTIN_DIR)) fs.mkdirSync(BUILTIN_DIR, { recursive: true });

  const pluginDirs = fs.readdirSync(SRC_DIR).filter((d) => fs.statSync(path.join(SRC_DIR, d)).isDirectory());

  let built = 0;
  let unchanged = 0;
  let failed = 0;

  for (const dir of pluginDirs) {
    const pluginDir = path.join(SRC_DIR, dir);
    const manifestPath = path.join(pluginDir, 'mcp-plugin.json');
    const distDir = path.join(pluginDir, 'dist');

    if (!fs.existsSync(manifestPath)) {
      console.warn(`[SKIP] ${dir}: no mcp-plugin.json`);
      continue;
    }
    if (!fs.existsSync(distDir)) {
      console.warn(`[SKIP] ${dir}: no dist/ directory`);
      continue;
    }

    try {
      const sourceManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const sourceManifestWithHash = writeManifest(manifestPath, sourceManifest, distDir);
      const { name, version } = sourceManifestWithHash;

      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mcpod-blessed-${dir}-`));
      try {
        const stagedDistDir = path.join(tempRoot, 'dist');
        copyDirectory(distDir, stagedDistDir);

        const directRuntimeDeps = scanRuntimeDependencies(stagedDistDir);
        const hostBoundReached = new Set();
        const runtimePackages = collectRecursiveRuntimePackages(directRuntimeDeps, hostBoundReached);
        assertHostDependenciesDeclared(sourceManifestWithHash, hostBoundReached);
        const bundledDependencies = vendorRuntimeDependencies(stagedDistDir, runtimePackages, dir);
        assertNoCompiledAddons(stagedDistDir);
        const zippedManifest = {
          ...sourceManifestWithHash,
          build: {
            ...(sourceManifestWithHash.build || {}),
            bundledRuntimeDependencies: bundledDependencies,
          },
        };
        const staged = distRecordOf(stagedDistDir);
        assertManifestPointsIntoDist(zippedManifest, staged.files);
        const zippedManifestWithHash = {
          ...zippedManifest,
          dist: {
            ...(zippedManifest.dist || {}),
            ...staged.record,
          },
        };

        const manifestText = JSON.stringify(zippedManifestWithHash, null, 2);
        const zipName = `${name}@${version}.zip`;
        const zipPath = path.join(BUILTIN_DIR, zipName);
        const depLabel = bundledDependencies.length ? `, deps=${bundledDependencies.join(',')}` : '';

        // Content-addressed: an unchanged plugin must leave its bundle untouched, or every rebuild
        // dirties all eleven and the next PR carries binaries it never meant to.
        if (bundleAlreadyMatches(zipPath, manifestText)) {
          console.log(`[SAME] ${zipName}  (unchanged, not rewritten)`);
          unchanged++;
          continue;
        }

        // 3. Zip: mcp-plugin.json at the root and the staged dist/ files, and NOTHING ELSE. The host
        //    refuses any entry beside dist/ (ENTRY_OUTSIDE_DIST), so a bundle carries exactly the
        //    manifest and the hashed set. No directory entries are written: only files are added.
        const zip = new AdmZip();
        zip.addFile('mcp-plugin.json', Buffer.from(manifestText, 'utf8'));
        for (const { full, rel } of collectFiles(stagedDistDir)) {
          zip.addLocalFile(full, path.dirname(ensurePosixPath(path.join('dist', rel))));
        }

        zip.writeZip(zipPath);

        const zipSizeKb = (fs.statSync(zipPath).size / 1024).toFixed(1);
        console.log(
          `[OK]   ${zipName}  (${zipSizeKb} KB, hash=${zippedManifestWithHash.dist.hash.slice(0, 20)}…${depLabel})`,
        );
        built++;
      } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    } catch (err) {
      console.error(`[FAIL] ${dir}: ${err.message}`);
      failed++;
    }
  }

  // Report the skips explicitly. A silent no-op build is indistinguishable from a broken one,
  // and this repo has been bitten before by a step that reported success while doing nothing.
  console.log(
    `\nBuilt ${built} plugin(s)` +
      `${unchanged ? `, ${unchanged} unchanged` : ''}` +
      `${failed ? `, ${failed} failed` : ''} → ${BUILTIN_DIR}`,
  );
  if (failed) process.exit(1);
}

if (require.main === module) {
  main();
}

// THE PRODUCER'S HASHING, EXPORTED — deliberately, and for two callers.
//
// check-plugin-integrity-freshness.js runs at `stage: commit` and has to answer "does
// mcp-plugin.json still describe this dist/?" without a build. A commit-stage check that
// reimplemented the digest would be worse than no check: it would disagree with the value written
// here, and disagreement means either a red gate on a correct tree or a green one on a stale
// record. Sharing THIS function is what makes the two answers the same answer by construction.
// testing/test_dist_hash_v2_parity.js is the other caller: it holds this copy equal to the core
// (src/plugins/integrity/dist-hash-v2.ts) over the shared fixture.
//
// Exporting is why the build lives in main() behind `require.main === module` rather than at top
// level: requiring this file must hash, not build.
module.exports = {
  DIST_HASH_TAG,
  DIST_HASH_PREFIX,
  V1_DIST_HASH,
  V2_DIST_HASH,
  DistTreeError,
  collectFiles,
  computeDistHash,
  computeDistHashDetailed,
  hashDistFiles,
  pruneStagingTree,
  assertManifestPointsIntoDist,
  // For testing/test_host_dependencies.js, which pins the host-bound list and the range check to their
  // twins in src/plugins/host-dependencies.ts, and drives the declaration and addon refusals.
  HOST_BOUND_PACKAGES,
  satisfiesCaret,
  assertHostDependenciesDeclared,
  assertNoCompiledAddons,
  // For testing/test_builtin_bundles_verify.js, which checks both prune lists and their build-time guards.
  INSTALL_TIME_ONLY_DEPENDENCIES,
  assertInstallTimeOnly,
  VENDORED_NON_RUNTIME_PATHS,
  assertNotRuntimePath,
  collectRecursiveRuntimePackages,
};
