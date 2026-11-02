#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// plugins/scripts/build-blessed-plugins.js
// Build all blessed source plugins into .zip files under plugins/builtin/.
// Usage: node plugins/scripts/build-blessed-plugins.js [--rebless-native-abi]
//
// --rebless-native-abi  re-bless a bundle that vendors a native addon on THIS Node ABI, replacing
//                       the target it was blessed for. Without it, such a bundle is never rewritten
//                       on a different ABI; see compareAcrossNativeTarget.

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
const HOST_PROVIDED_PACKAGES = new Set(['@modelcontextprotocol/sdk']);
const BUILTIN_MODULES = new Set(Module.builtinModules.map((name) => name.replace(/^node:/, '')));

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
const INSTALL_TIME_ONLY_DEPENDENCIES = new Map([
  // "install": "prebuild-install || node-gyp rebuild --release". At runtime better-sqlite3 requires
  // fs, path, util and bindings (lib/database.js); the binary prebuild-install would fetch is already
  // in the vendored build/Release/.
  ['better-sqlite3', new Set(['prebuild-install'])],
]);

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

// ── Helpers ────────────────────────────────────────────────────────────────

function collectFiles(dir, base = dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir)) {
    if (entry.startsWith('.')) continue;
    const full = path.join(dir, entry);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      results.push(...collectFiles(full, base));
    } else {
      results.push({ full, rel: path.relative(base, full).replace(/\\/g, '/') });
    }
  }
  return results;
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

function collectRecursiveRuntimePackages(initialPackages) {
  const queue = [...initialPackages];
  const resolved = new Map();

  while (queue.length > 0) {
    const packageName = queue.shift();
    if (!packageName || resolved.has(packageName) || HOST_PROVIDED_PACKAGES.has(packageName)) {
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

function vendorRuntimeDependencies(distDir, packageMap) {
  if (packageMap.size === 0) {
    return [];
  }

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

  return Array.from(packageMap.keys()).sort();
}

// THE PRODUCER'S SORT SITE. Pinned to en-US for the same reason as the two verifier sites in
// src/plugins/integrity/path-order.ts (which this cannot import: it is plain CommonJS and runs
// before dist-ts/ necessarily exists). A bare localeCompare() here meant the hash a builtin was
// BUILT with depended on the builder's LC_ALL, while the hash it is VERIFIED against depended on
// the operator's — producer/verifier divergence with no symptom until an install fails.
// testing/test_dist_hash_path_order.js asserts this site and the other three agree.
const PATH_COLLATOR = new Intl.Collator('en-US');

/**
 * Compute sha256 over (relPath + '\n' + fileBytes) for every file in distDir,
 * files sorted by relative POSIX path (matches src/plugins/integrity/hash-utils.ts exactly).
 */
function computeDistHash(distDir) {
  const files = collectFiles(distDir).sort((left, right) => PATH_COLLATOR.compare(left.rel, right.rel));
  const h = crypto.createHash('sha256');
  for (const file of files) {
    h.update(file.rel + '\n');
    h.update(fs.readFileSync(file.full));
  }
  return 'sha256:' + h.digest('hex');
}

function writeManifest(manifestPath, manifest, distDir) {
  const { hash, fileCount, totalBytes } = computeDistHashDetailed(distDir);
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

// ── Native addons, and the Node ABI a bundle was blessed for ──────────────
//
// A vendored `.node` file is compiled for one Node ABI (`process.versions.modules`), platform and
// architecture. memory-cmdb vendors better-sqlite3's, so its bundle can be reproduced byte for
// byte only on the target it was blessed on: `npm ci` on Node 24 installs the ABI 137 prebuild
// where Node 22 installs the ABI 127 one. Before this was recorded, a rebuild on Node 24 silently
// rewrote the committed bundle with the other binary. test_blessed_build_is_content_addressed.js
// then failed on every CI run (CI is Node 24) for a bundle nobody had touched.
//
// So a bundle that vendors one now records the target in its embedded manifest as
// `build.nativeAddons`, and a rebuild on any OTHER target never rewrites it. Instead it proves
// everything except the binary is unchanged, and says exactly what it did not compare. If anything
// else is stale it fails, because the only bundle it could write would carry a binary for the
// wrong target. Moving a bundle to a new target is a decision, made with --rebless-native-abi.

const NATIVE_ADDON = /\.node$/i;

function runningNativeTarget() {
  return { abi: process.versions.modules, platform: process.platform, arch: process.arch };
}

function describeNativeTarget(target) {
  return `node ABI ${target.abi} ${target.platform}-${target.arch}`;
}

function sameNativeTarget(left, right) {
  return left.abi === right.abi && left.platform === right.platform && left.arch === right.arch;
}

/** The `build.nativeAddons` record for a staged dist, or null when it vendors no native addon. */
function nativeAddonRecord(stagedDistDir) {
  const files = collectFiles(stagedDistDir)
    .map((file) => `dist/${file.rel}`)
    .filter((rel) => NATIVE_ADDON.test(rel))
    .sort();
  return files.length ? { ...runningNativeTarget(), files } : null;
}

/** A manifest with every field that legitimately depends on the native target removed. */
function manifestApartFromNativeTarget(manifest) {
  const copy = JSON.parse(JSON.stringify(manifest));
  if (copy.dist) {
    // Both cover the binary's bytes. fileCount and every path stay compared.
    delete copy.dist.hash;
    delete copy.dist.totalBytes;
  }
  if (copy.build && copy.build.nativeAddons) {
    delete copy.build.nativeAddons.abi;
    delete copy.build.nativeAddons.platform;
    delete copy.build.nativeAddons.arch;
  }
  return JSON.stringify(copy);
}

/**
 * Compare the committed bundle with the one about to be built, when the committed one was blessed
 * for a native target other than this process's.
 *
 * Returns { foreign: false } when that does not apply: no native addon, an older bundle with no
 * recorded target, an unreadable bundle, or the same target, all of which take the ordinary path.
 * Otherwise { foreign: true, blessed, differences }, where differences lists every entry that is
 * not byte-identical other than the native binaries themselves, whose PATHS are still compared.
 */
function compareAcrossNativeTarget(zipPath, nextManifest, stagedDistDir) {
  if (!nextManifest.build || !nextManifest.build.nativeAddons || !fs.existsSync(zipPath)) {
    return { foreign: false };
  }
  let zip;
  let committed;
  try {
    zip = new AdmZip(zipPath);
    const entry = zip.getEntry('mcp-plugin.json');
    if (!entry) return { foreign: false };
    committed = JSON.parse(entry.getData().toString('utf8'));
  } catch {
    return { foreign: false };
  }
  const blessed = committed.build && committed.build.nativeAddons;
  if (!blessed || !blessed.abi || sameNativeTarget(blessed, runningNativeTarget())) {
    return { foreign: false };
  }

  const differences = [];
  if (manifestApartFromNativeTarget(committed) !== manifestApartFromNativeTarget(nextManifest)) {
    differences.push('mcp-plugin.json');
  }
  const committedEntries = new Map(
    zip
      .getEntries()
      .filter((entry) => !entry.isDirectory && entry.entryName !== 'mcp-plugin.json')
      .map((entry) => [entry.entryName, entry]),
  );
  const stagedFiles = new Map(collectFiles(stagedDistDir).map((file) => [`dist/${file.rel}`, file.full]));
  for (const name of [...new Set([...committedEntries.keys(), ...stagedFiles.keys()])].sort()) {
    const inCommitted = committedEntries.has(name);
    const inStaged = stagedFiles.has(name);
    if (!inCommitted || !inStaged) {
      differences.push(name);
    } else if (
      !NATIVE_ADDON.test(name) &&
      !committedEntries
        .get(name)
        .getData()
        .equals(fs.readFileSync(stagedFiles.get(name)))
    ) {
      differences.push(name);
    }
  }
  return { foreign: true, blessed, differences };
}

function computeDistHashDetailed(distDir) {
  const distFiles = collectFiles(distDir);
  return {
    hash: computeDistHash(distDir),
    fileCount: distFiles.length,
    totalBytes: distFiles.reduce((sum, file) => sum + fs.statSync(file.full).size, 0),
  };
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
 * carries dist.hash, computed over (relPath + '\n' + bytes) for EVERY staged file including the
 * vendored runtime dependencies — so an identical manifest means an identical dist. Comparing the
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
  const rebless = process.argv.includes('--rebless-native-abi');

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
        const runtimePackages = collectRecursiveRuntimePackages(directRuntimeDeps);
        const bundledDependencies = vendorRuntimeDependencies(stagedDistDir, runtimePackages);
        const nativeAddons = nativeAddonRecord(stagedDistDir);
        const zippedManifest = {
          ...sourceManifestWithHash,
          build: {
            ...(sourceManifestWithHash.build || {}),
            bundledRuntimeDependencies: bundledDependencies,
            ...(nativeAddons ? { nativeAddons } : {}),
          },
        };
        const zippedManifestWithHash = {
          ...zippedManifest,
          dist: {
            ...(zippedManifest.dist || {}),
            ...computeDistHashDetailed(stagedDistDir),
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

        // A bundle blessed for another native target: never rewritten here unless asked to.
        if (!rebless) {
          const across = compareAcrossNativeTarget(zipPath, zippedManifestWithHash, stagedDistDir);
          if (across.foreign && across.differences.length === 0) {
            console.log(
              `[SAME] ${zipName}  (unchanged apart from its native addon, not rewritten: blessed for ` +
                `${describeNativeTarget(across.blessed)}, this build is ${describeNativeTarget(runningNativeTarget())}, ` +
                `so ${across.blessed.files.join(', ')} was not compared)`,
            );
            unchanged++;
            continue;
          }
          if (across.foreign) {
            const shown = across.differences.slice(0, 5).join(', ');
            const more = across.differences.length > 5 ? ` and ${across.differences.length - 5} more` : '';
            throw new Error(
              `${zipName} is out of date (${shown}${more} changed) and vendors a native addon blessed for ` +
                `${describeNativeTarget(across.blessed)}. Rebuilding it on ${describeNativeTarget(runningNativeTarget())} ` +
                'would replace that binary with one for the wrong target, so it was not rewritten. Re-bless it on ' +
                `a Node whose process.versions.modules is ${across.blessed.abi}, or pass --rebless-native-abi to ` +
                'move it to this target deliberately.',
            );
          }
        }

        // 3. Zip: include mcp-plugin.json at root + everything inside staged dist/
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

// THE PRODUCER'S HASHING, EXPORTED — deliberately, and for one caller.
//
// check-plugin-integrity-freshness.js runs at `stage: commit` and has to answer "does
// mcp-plugin.json still describe this dist/?" without a build. A commit-stage check that
// reimplemented the digest would be worse than no check: it would disagree with the value written
// here and verified in src/plugins/integrity/hash-utils.ts, and disagreement means either a red
// gate on a correct tree or a green one on a stale record. Sharing THIS function is what makes the
// two answers the same answer by construction.
//
// Exporting is why the build lives in main() behind `require.main === module` rather than at top
// level: requiring this file must hash, not build.
module.exports = {
  collectFiles,
  // For testing/test_blessed_build_is_content_addressed.js.
  NATIVE_ADDON,
  computeDistHash,
  computeDistHashDetailed,
  // For testing/test_builtin_bundles_verify.js, which checks both prune lists and their build-time guards.
  INSTALL_TIME_ONLY_DEPENDENCIES,
  assertInstallTimeOnly,
  VENDORED_NON_RUNTIME_PATHS,
  assertNotRuntimePath,
  collectRecursiveRuntimePackages,
};
