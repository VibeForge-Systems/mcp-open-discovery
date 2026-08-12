#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// plugins/scripts/check-plugin-integrity-freshness.js
//
// Is each touched builtin's integrity record still true of what is committed beside it?
//
// WHY THIS EXISTS. A stale dist.hash was already caught — four minutes into the push gate, by
// testing/test_blessed_build_is_content_addressed.js, which has to run build:ts + build:plugins
// and then a full blessed rebuild before it can say so. Correct answer, wrong moment: by then the
// commit is written and the fix means amending or stacking another one. The property is cheap to
// check the instant the change is staged, so it is checked there.
//
// The `security-suites-wired` check in .vibeforge/gates.yaml already proves those suites are
// WIRED. Wired is not fresh. This is the other half.
//
// IT DOES NOT BUILD ANYTHING. No tsc, no blessed rebuild, no server. It reads committed JSON, one
// zip entry per touched plugin, and — when dist/ happens to be on disk — the built files. Scoped
// to the plugins the change actually touches, so a commit that touches none costs one `git diff`.
//
// THE HASH IT COMPUTES IS THE PRODUCER'S OWN. It requires computeDistHashDetailed straight out of
// build-blessed-plugins.js rather than restating it. A commit-stage check with its own copy of the
// digest is worse than no check: the copy drifts, and then it either reddens a correct tree or
// greens a stale record. There is no second implementation here to drift.
//
// WHAT IT CANNOT SEE, stated plainly rather than implied. dist.hash covers COMPILED output, so an
// edit to a plugin's .ts that was never compiled leaves both the manifest and the bundle
// consistent with a dist/ that simply predates the edit. Catching that needs a compile, which is
// exactly what must not happen at commit stage — so it stays with
// test_blessed_build_is_content_addressed.js at push. What this does catch is every case where the
// change is already visible without a compiler: a manifest edited and never republished into the
// bundle, a version bumped with no bundle to match, and a dist/ rebuilt without
// `build:plugins:blessed` behind it.
//
// Usage:
//   node plugins/scripts/check-plugin-integrity-freshness.js
//   node plugins/scripts/check-plugin-integrity-freshness.js --root <dir> --changed a,b,c
//
// `--changed` bypasses git discovery entirely; it is how the test drives this against a fixture
// tree that is not a git repository.

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const AdmZip = require('adm-zip');

const { computeDistHashDetailed } = require('./build-blessed-plugins.js');

const FIX = 'npm run build:plugins && npm run build:plugins:blessed';

// A change to the producer itself, or to the sort order its digest depends on, puts EVERY record
// in question — not just the ones whose sources moved.
const PRODUCER_PATHS = new Set([
  'plugins/scripts/build-blessed-plugins.js',
  'plugins/scripts/check-plugin-integrity-freshness.js',
  'src/plugins/integrity/path-order.ts',
  'src/plugins/integrity/hash-utils.ts',
]);

function parseArgs(argv) {
  const options = { root: process.env.VF_ROOT || process.cwd(), changed: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root') {
      options.root = argv[++i];
    } else if (argv[i] === '--changed') {
      options.changed = (options.changed || []).concat(
        String(argv[++i])
          .split(',')
          .map((entry) => entry.trim())
          .filter(Boolean),
      );
    } else {
      throw new Error(`unknown argument: ${argv[i]}`);
    }
  }
  return options;
}

/**
 * DELIBERATELY INHERITS THE AMBIENT GIT ENVIRONMENT. The caller that matters is the pre-commit
 * hook, which exports GIT_DIR and GIT_INDEX_FILE naming the commit actually being made — reading
 * those is reading the right thing, and scrubbing them would read `.git/index` instead of the
 * index being committed (wrong for a partial or `commit -a` commit).
 *
 * The corollary binds anyone who redirects this with `--root`/VF_ROOT: an inherited GIT_DIR
 * OVERRIDES cwd, so a caller pointing this at another tree must clear GIT_* itself or it will
 * silently diff this one. testing/test_plugin_integrity_freshness.js does exactly that; see
 * isolatedEnv() there for what it costs when it is forgotten.
 */
function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * The paths this run is about.
 *
 * The index first, because that is what a commit will contain and the pre-commit hook is the
 * caller that matters. The fallback to `HEAD` is for the OTHER caller — someone running
 * `.vibeforge/gate.sh --stage commit` mid-edit with nothing staged yet — where reporting "no
 * plugin files changed" while a plugin sits modified in the working tree would be a lie of
 * omission. Neither form widens the blast radius of a real commit: with something staged, only
 * the staged paths count.
 *
 * Deletions are excluded (--diff-filter=d). A removed plugin has no record left to be stale.
 */
function discoverChangedPaths(root) {
  const staged = git(root, ['diff', '--cached', '--name-only', '--diff-filter=d']);
  if (staged.length > 0) {
    return staged;
  }
  return git(root, ['diff', '--name-only', '--diff-filter=d', 'HEAD']);
}

/** Every plugin directory under plugins/src that carries a manifest, keyed by manifest name. */
function readSourcePlugins(root) {
  const sourceDir = path.join(root, 'plugins', 'src');
  const byDir = new Map();
  const byName = new Map();
  if (!fs.existsSync(sourceDir)) {
    return { byDir, byName };
  }
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(sourceDir, entry.name, 'mcp-plugin.json');
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const record = { dir: entry.name, manifestPath, manifest };
    byDir.set(entry.name, record);
    if (manifest.name) byName.set(manifest.name, record);
  }
  return { byDir, byName };
}

function selectTouchedPlugins(changedPaths, plugins) {
  const touched = new Set();
  for (const raw of changedPaths) {
    const file = raw.replace(/\\/g, '/');

    if (PRODUCER_PATHS.has(file)) {
      for (const dir of plugins.byDir.keys()) touched.add(dir);
      continue;
    }

    const source = file.match(/^plugins\/src\/([^/]+)\//);
    if (source && plugins.byDir.has(source[1])) {
      touched.add(source[1]);
      continue;
    }

    // A bundle is named `<manifest name>@<version>.zip`, and the manifest name is not always the
    // directory name, so resolve through the name index rather than assuming they agree.
    const bundle = file.match(/^plugins\/builtin\/(.+)@[^@/]+\.zip$/);
    if (bundle && plugins.byName.has(bundle[1])) {
      touched.add(plugins.byName.get(bundle[1]).dir);
    }
  }
  return [...touched].sort();
}

/**
 * The manifest as it appears in the bundle, reduced to what the SOURCE manifest is responsible for.
 *
 * build-blessed-plugins.js writes the bundle's copy as the source manifest plus
 * `build.bundledRuntimeDependencies` (discovered while vendoring) and a `dist` block recomputed
 * over the staged tree, which includes those vendored files and therefore CANNOT equal the source
 * value. Drop exactly those two and the remainder must be identical — verified against all eleven
 * committed bundles.
 */
function comparableManifest(manifest) {
  const copy = JSON.parse(JSON.stringify(manifest));
  delete copy.dist;
  if (copy.build && typeof copy.build === 'object') {
    delete copy.build.bundledRuntimeDependencies;
    if (Object.keys(copy.build).length === 0) delete copy.build;
  }
  return JSON.stringify(copy);
}

function checkPlugin(root, plugin, problems) {
  const { dir, manifest } = plugin;
  const label = `plugins/src/${dir}`;
  let comparedDist = false;

  // 1. The bundle the manifest claims to have produced must exist under the name it claims.
  const bundleName = `${manifest.name}@${manifest.version}.zip`;
  const bundlePath = path.join(root, 'plugins', 'builtin', bundleName);
  if (!fs.existsSync(bundlePath)) {
    problems.push(
      `${dir}: ${label}/mcp-plugin.json declares ${manifest.name}@${manifest.version}, but plugins/builtin/${bundleName} does not exist`,
    );
    return comparedDist;
  }

  // 2. The bundle must carry the same manifest the source declares, modulo the two fields the
  //    packaging step owns. This is the half that needs no build output at all, so it stays
  //    decisive on a tree that has never been compiled.
  let bundled;
  try {
    const entry = new AdmZip(bundlePath).getEntry('mcp-plugin.json');
    if (!entry) {
      problems.push(`${dir}: plugins/builtin/${bundleName} has no mcp-plugin.json entry`);
      return comparedDist;
    }
    bundled = JSON.parse(entry.getData().toString('utf8'));
  } catch (error) {
    problems.push(`${dir}: plugins/builtin/${bundleName} could not be read as a plugin bundle (${error.message})`);
    return comparedDist;
  }

  if (comparableManifest(bundled) !== comparableManifest(manifest)) {
    problems.push(
      `${dir}: plugins/builtin/${bundleName} carries an older manifest than ${label}/mcp-plugin.json — the bundle predates the edit`,
    );
  }

  // 3. The recorded dist hash must still describe the built tree. Only possible where dist/ has
  //    been built; absent, it is reported as not compared rather than counted as a pass.
  const distDir = path.join(root, 'plugins', 'src', dir, 'dist');
  if (fs.existsSync(distDir)) {
    comparedDist = true;
    const actual = computeDistHashDetailed(distDir);
    const recorded = manifest.dist || {};
    if (actual.hash !== recorded.hash) {
      problems.push(
        `${dir}: ${label}/dist hashes to ${actual.hash} but ${label}/mcp-plugin.json records ${recorded.hash}`,
      );
    } else if (actual.fileCount !== recorded.fileCount || actual.totalBytes !== recorded.totalBytes) {
      problems.push(
        `${dir}: ${label}/dist holds ${actual.fileCount} files / ${actual.totalBytes} bytes but ${label}/mcp-plugin.json records ${recorded.fileCount} / ${recorded.totalBytes}`,
      );
    }
  }

  return comparedDist;
}

function main(argv) {
  const options = parseArgs(argv);
  const root = path.resolve(options.root);
  const changedPaths = options.changed || discoverChangedPaths(root);
  const plugins = readSourcePlugins(root);
  const touched = selectTouchedPlugins(changedPaths, plugins);

  if (touched.length === 0) {
    console.log('no builtin plugin files in this change; integrity records not re-checked');
    return 0;
  }

  const problems = [];
  const notBuilt = [];
  let compared = 0;
  for (const dir of touched) {
    if (checkPlugin(root, plugins.byDir.get(dir), problems)) {
      compared += 1;
    } else {
      notBuilt.push(dir);
    }
  }

  if (problems.length > 0) {
    console.error('stale plugin integrity records:');
    for (const problem of problems) console.error(`  ${problem}`);
    console.error(`refresh them with: ${FIX}`);
    return 1;
  }

  const skipped = notBuilt.length ? `, ${notBuilt.length} without a built dist/ (${notBuilt.join(', ')})` : '';
  console.log(`plugin integrity records fresh: ${touched.join(', ')} — ${compared} dist tree(s) rehashed${skipped}`);
  return 0;
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = { main, comparableManifest, selectTouchedPlugins };
