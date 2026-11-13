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
// ONE NOTION OF "THE TREE", AND IT IS THE COMMIT. The first revision of this file mixed three:
// it scoped from the index, read the content it compared from the WORKING TREE, and hashed an
// UNTRACKED build directory. Any one alone is defensible; together they meant the verdict depended
// on state the commit does not contain, in both directions:
//
//   * SILENT PASS. Stage a manifest edit, get the red gate, run the fix it prints — which rewrites
//     tracked files in the working tree — then press up-arrow and re-run `git commit` with the same
//     index. The commit still pairs the NEW manifest with the OLD bundle, and the check said
//     "fresh", because it had read the refreshed bundle off disk. The single most likely journey
//     through this code greened on exactly the record it exists to catch.
//   * FALSE REFUSAL. plugins/src/*/dist is gitignored build output. Leftovers from another branch
//     made a blocking gate refuse a commit whose committed content was provably correct, and the
//     PRODUCER_PATHS fan-out spread that refusal to every commit touching either plugin script.
//     A gate that refuses correct commits is a gate that gets `--no-verify`'d.
//
// So: when a commit is being made, both sides of every blocking comparison are read FROM THE INDEX
// (`git cat-file blob :<path>`), never from disk. What is on disk cannot change the answer.
//
// WHAT BLOCKS, AND WHAT ONLY WARNS. Blocking claims must be functions of the commit:
//   BLOCKING  every committed source manifest records its dist.hash as mcpod-dist-v2. A retired
//             sha256:<hex> value is refused by every host (DIST_HASH_V1), so a commit carrying one
//             ships a built-in that cannot be verified. Checked for EVERY plugin, in or out of the
//             change: it reads only manifest text out of the commit, never dist/;
//   BLOCKING  the bundle a staged manifest claims to have produced exists under that name;
//   BLOCKING  that bundle carries the same manifest the source declares, modulo the two fields
//             packaging owns, and its own dist.hash is an mcpod-dist-v2 value too;
//   ADVISORY  the recorded dist.hash still describes plugins/src/<dir>/dist.
// The dist arm is advisory BY CONSTRUCTION, not by timidity: dist/ is gitignored, so no commit ever
// contains it and no honest gate can block a commit on it. It is still computed and still printed —
// it is the earliest warning that a rebuild is owed — but the authoritative, blocking dist
// assertion belongs to test_blessed_build_is_content_addressed.js at push, where a real build has
// happened. See ADVISORY_WHY below.
//
// WHAT IT CANNOT SEE, stated plainly rather than implied.
//   1. dist.hash covers COMPILED output, so an edit to a plugin's .ts that was never compiled
//      leaves both the manifest and the bundle consistent with a dist/ that simply predates the
//      edit. Catching that needs a compile, which is exactly what must not happen at commit stage.
//   2. THE BUNDLE'S PAYLOAD IS NEVER OPENED. Only its mcp-plugin.json entry is compared, and
//      comparableManifest() drops `dist` from both sides — so the bundle's own dist block is
//      compared against nothing but its FORMAT. Rewrite a committed bundle's embedded dist to a
//      well-formed mcpod-dist-v2:000…/fileCount 999 and this check still passes it (a retired or
//      malformed value is refused, nothing more). The stripping is correct (the
//      bundle's dist covers vendored files the source tree does not have), but the consequence is
//      that a bundle whose vendored payload drifted — after a package.json/package-lock.json
//      dependency bump, which changes what gets vendored into every zip — is invisible here.
//      Adding package-lock.json to PRODUCER_PATHS would not help; the comparison that would catch
//      it does not exist. test_bundle_self_containment.js and the blessed rebuild own that.
// Both stay with the push gate. What this catches is every case already visible without a
// compiler: a manifest edited and never republished into the bundle, and a version bumped with no
// bundle to match.
//
// Usage:
//   node plugins/scripts/check-plugin-integrity-freshness.js
//   node plugins/scripts/check-plugin-integrity-freshness.js --root <dir> --changed a,b,c
//
// `--changed` bypasses git discovery entirely and reads the WORKING TREE; it is how the test drives
// this against a fixture tree that is not a git repository. It is not the path a commit takes.

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const { computeDistHashDetailed, V1_DIST_HASH, V2_DIST_HASH } = require('./build-blessed-plugins.js');

const FIX = 'npm run build:plugins && npm run build:plugins:blessed';

const ADVISORY_WHY =
  'dist/ is gitignored build output, so it is not part of any commit and cannot block one; ' +
  'test_blessed_build_is_content_addressed.js owns the blocking answer at push';

// The largest committed bundle is about 5 MB, and execFileSync defaults to a 1 MB buffer.
const MAX_BLOB_BYTES = 256 * 1024 * 1024;

// A change to the producer itself, or to the definition its digest restates, puts every RECORDED
// DIST HASH in question — but only that. The digest function has no bearing on whether a bundle
// exists or on whether it carries the manifest beside it, so this fan-out feeds the ADVISORY sweep
// only. Fanning the blocking arms out to all eleven is what let one in-progress plugin directory
// refuse every commit that touched either plugin script.
const PRODUCER_PATHS = new Set([
  'plugins/scripts/build-blessed-plugins.js',
  'plugins/scripts/check-plugin-integrity-freshness.js',
  'src/plugins/integrity/dist-hash-v2.ts',
  'src/plugins/integrity/hash-utils.ts',
]);

/** Required where it is used, not at load: the hashing half of this file needs no zip reader. */
function loadAdmZip() {
  try {
    return require('adm-zip');
  } catch {
    throw new UsageError('adm-zip is not installed. Run: npm install adm-zip');
  }
}

class UsageError extends Error {}

function parseArgs(argv) {
  const options = { root: process.env.VF_ROOT || process.cwd(), changed: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root') {
      const value = argv[++i];
      if (value === undefined) throw new UsageError('--root needs a directory');
      options.root = value;
    } else if (argv[i] === '--changed') {
      const value = argv[++i];
      if (value === undefined) throw new UsageError('--changed needs a comma-separated path list');
      options.changed = (options.changed || []).concat(
        String(value)
          .split(',')
          .map((entry) => entry.trim())
          .filter(Boolean),
      );
    } else {
      throw new UsageError(`unknown argument: ${argv[i]}`);
    }
  }
  return options;
}

/**
 * DELIBERATELY INHERITS THE AMBIENT GIT ENVIRONMENT. The caller that matters is the pre-commit
 * hook, which exports GIT_DIR and GIT_INDEX_FILE naming the commit actually being made — reading
 * those is reading the right thing, and scrubbing them would read `.git/index` instead of the
 * index being committed (wrong for a partial or `commit -a` commit). It is also what makes
 * `git cat-file blob :<path>` below resolve against THAT index rather than some other one.
 *
 * The corollary binds anyone who redirects this with `--root`/VF_ROOT: an inherited GIT_DIR
 * OVERRIDES cwd, so a caller pointing this at another tree must clear GIT_* itself or it will
 * silently diff this one. testing/test_plugin_integrity_freshness.js does exactly that; see
 * isolatedEnv() there for what it costs when it is forgotten.
 */
function gitBuffer(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'buffer',
    maxBuffer: MAX_BLOB_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function gitText(root, args) {
  return gitBuffer(root, args).toString('utf8');
}

/** NUL-separated, because git QUOTES any path with non-ASCII, a quote, a backslash or a control
 *  character under `core.quotePath` (on by default) — and a quoted path matches none of the
 *  patterns below. Under -z git never quotes. */
function splitNul(raw) {
  return raw.split('\0').filter((entry) => entry.length > 0);
}

/**
 * `--name-status -z` records: `<status>\0<path>\0`, except renames and copies, which are
 * `R<score>\0<source>\0<destination>\0`. BOTH sides of a rename are returned: `--name-only` reports
 * only the destination, so `git mv plugins/src/<foo>/src/x.ts plugins/scripts/x.ts` — the shape of
 * this repository's own sync-shared refactors — used to leave the plugin that LOST the file
 * completely unexamined.
 */
function parseNameStatus(raw) {
  const fields = splitNul(raw);
  const entries = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i];
    const isPair = status.startsWith('R') || status.startsWith('C');
    const paths = isPair ? fields.slice(i + 1, i + 3) : fields.slice(i + 1, i + 2);
    if (paths.length === 0) break;
    entries.push({ status, paths });
    i += 1 + paths.length;
  }
  return entries;
}

/**
 * The paths this run is about, and WHICH TREE the answer must be read from.
 *
 * The index first, because that is what a commit will contain and the pre-commit hook is the
 * caller that matters — and, crucially, the content is then read from the index too. The fallback
 * to `HEAD` is for the OTHER caller: someone running `.vibeforge/gate.sh --stage commit` mid-edit
 * with nothing staged yet, where reporting "no plugin files changed" while a plugin sits modified
 * would be a lie of omission. There is nothing staged in that case, so the working tree IS the
 * subject and reading it is correct.
 *
 * Deletions are NOT filtered out. `--diff-filter=d` looked harmless — "a removed plugin has no
 * record left to be stale" — but that reasoning only covers deleting an ENTIRE plugin. Deleting one
 * file from one moves its dist hash and is exactly what wants seeing. A plugin whose own
 * mcp-plugin.json has gone is skipped later, by the only test that is actually about it: the
 * comparison source no longer has a manifest for it.
 */
function discoverChange(root) {
  let staged;
  try {
    staged = parseNameStatus(gitText(root, ['diff', '--cached', '--name-status', '-M', '-z']));
  } catch {
    // Not a git repository, or a git too broken to ask. Nothing to scope from.
    return { entries: [], mode: 'worktree' };
  }
  if (staged.length > 0) {
    return { entries: staged, mode: 'index' };
  }
  try {
    return {
      entries: parseNameStatus(gitText(root, ['diff', '--name-status', '-M', '-z', 'HEAD'])),
      mode: 'worktree',
    };
  } catch {
    // Unborn HEAD: there is no commit to diff against, and nothing is staged. Not an error.
    return { entries: [], mode: 'worktree' };
  }
}

// ── Where the compared content comes from ────────────────────────────────────────────────────
//
// Two implementations of one interface. `index` is the one a commit takes; `worktree` is for the
// `--changed` escape hatch, for the nothing-staged-yet fallback, and for fixture trees that are not
// git repositories at all. Everything below this line is written against the interface, so no
// comparison can accidentally reach past its own source and read the other tree.

function makeSource(root, mode) {
  const source = mode === 'index' ? indexSource(root) : worktreeSource(root);
  const manifests = new Map();
  let byName = null;

  /** Parsed on demand and never eagerly: a malformed manifest in an UNTOUCHED plugin used to abort
   *  the whole commit with a raw SyntaxError stack. Failure is returned, not thrown, so it can be
   *  attributed to the plugin it belongs to — and only if that plugin is in scope. */
  function manifestOf(dir) {
    if (!manifests.has(dir)) {
      let parsed;
      try {
        const text = source.readManifestText(dir);
        parsed = text === null ? { ok: false, error: 'no mcp-plugin.json' } : { ok: true, manifest: JSON.parse(text) };
      } catch (error) {
        parsed = { ok: false, error: error.message };
      }
      manifests.set(dir, parsed);
    }
    return manifests.get(dir);
  }

  /** A bundle is named `<manifest name>@<version>.zip`, and the manifest name is not always the
   *  directory name, so resolve through a name index rather than assuming they agree. Built lazily
   *  and skipping unparseable manifests, so one bad file cannot break the mapping for the rest. */
  function dirForName(name) {
    if (byName === null) {
      byName = new Map();
      for (const dir of source.pluginDirs()) {
        const parsed = manifestOf(dir);
        if (parsed.ok && parsed.manifest && parsed.manifest.name) byName.set(parsed.manifest.name, dir);
      }
    }
    return byName.get(name) || null;
  }

  return {
    mode,
    pluginDirs: source.pluginDirs,
    hasPlugin: (dir) => source.pluginDirs().includes(dir),
    readBundle: source.readBundle,
    describe: mode === 'index' ? 'the index' : 'the working tree',
    manifestOf,
    dirForName,
  };
}

function indexSource(root) {
  // `--full-name` so paths are repo-root-relative whatever the cwd, matching what `git diff`
  // reports; `-z` so a non-ASCII path is not quoted into something no pattern matches.
  let tracked;
  try {
    tracked = new Set(splitNul(gitText(root, ['ls-files', '-z', '--full-name', '--cached', '--', 'plugins'])));
  } catch {
    tracked = new Set();
  }
  let dirs = null;
  return {
    pluginDirs() {
      if (dirs === null) {
        dirs = [];
        for (const file of tracked) {
          const match = file.match(/^plugins\/src\/([^/]+)\/mcp-plugin\.json$/);
          if (match) dirs.push(match[1]);
        }
        dirs.sort();
      }
      return dirs;
    },
    readManifestText(dir) {
      const file = `plugins/src/${dir}/mcp-plugin.json`;
      if (!tracked.has(file)) return null;
      return gitBuffer(root, ['cat-file', 'blob', `:${file}`]).toString('utf8');
    },
    readBundle(bundleName) {
      const file = `plugins/builtin/${bundleName}`;
      if (!tracked.has(file)) return null;
      return gitBuffer(root, ['cat-file', 'blob', `:${file}`]);
    },
  };
}

function worktreeSource(root) {
  let dirs = null;
  return {
    pluginDirs() {
      if (dirs === null) {
        dirs = [];
        const sourceDir = path.join(root, 'plugins', 'src');
        if (fs.existsSync(sourceDir)) {
          for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            if (fs.existsSync(path.join(sourceDir, entry.name, 'mcp-plugin.json'))) dirs.push(entry.name);
          }
        }
        dirs.sort();
      }
      return dirs;
    },
    readManifestText(dir) {
      const file = path.join(root, 'plugins', 'src', dir, 'mcp-plugin.json');
      if (!fs.existsSync(file)) return null;
      return fs.readFileSync(file, 'utf8');
    },
    readBundle(bundleName) {
      const file = path.join(root, 'plugins', 'builtin', bundleName);
      if (!fs.existsSync(file)) return null;
      return fs.readFileSync(file);
    },
  };
}

// ── Scoping ──────────────────────────────────────────────────────────────────────────────────

/**
 * Which plugins this change is about.
 *
 * `blocking` — plugins whose own files are in the change. Their committed records are compared.
 * `sweep`    — blocking, plus every plugin when the producer or its sort order moved, because that
 *              is what puts every recorded dist hash in question. Advisory only; see PRODUCER_PATHS.
 */
function selectTouchedPlugins(entries, source) {
  const blocking = new Set();
  let producerTouched = false;

  for (const entry of entries) {
    for (const raw of entry.paths) {
      const file = raw.replace(/\\/g, '/');

      if (PRODUCER_PATHS.has(file)) {
        producerTouched = true;
        continue;
      }

      const sourceMatch = file.match(/^plugins\/src\/([^/]+)\//);
      if (sourceMatch) {
        // A plugin the comparison source no longer has a manifest for is being removed outright.
        // That is the one case where "no record left to be stale" really holds.
        if (source.hasPlugin(sourceMatch[1])) blocking.add(sourceMatch[1]);
        continue;
      }

      const bundle = file.match(/^plugins\/builtin\/(.+)@[^@/]+\.zip$/);
      if (bundle) {
        const dir = source.dirForName(bundle[1]);
        if (dir) blocking.add(dir);
      }
    }
  }

  const sweep = producerTouched ? new Set([...blocking, ...source.pluginDirs()]) : new Set(blocking);
  return { blocking: [...blocking].sort(), sweep: [...sweep].sort() };
}

/**
 * The manifest as it appears in the bundle, reduced to what the SOURCE manifest is responsible for.
 *
 * build-blessed-plugins.js writes the bundle's copy as the source manifest plus
 * `build.bundledRuntimeDependencies` (discovered while vendoring) and a `dist` block recomputed
 * over the staged tree, which includes those vendored files and therefore CANNOT equal the source
 * value. Drop exactly those two and the remainder must be identical — verified against all eleven
 * committed bundles. The cost of dropping `dist` is item 2 of WHAT IT CANNOT SEE, above.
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

/**
 * The dist.hash format of a manifest: null when it is an mcpod-dist-v2 value, otherwise what is
 * wrong with it. Absent is reported too: every built-in manifest carries one once it is built.
 */
function distHashFormatProblem(manifest) {
  const hash = manifest && manifest.dist ? manifest.dist.hash : undefined;
  if (typeof hash === 'string' && V2_DIST_HASH.test(hash)) return null;
  if (typeof hash === 'string' && V1_DIST_HASH.test(hash)) {
    return `records a retired v1 dist hash (${hash.slice(0, 19)}…), which every host refuses as DIST_HASH_V1`;
  }
  return `records ${hash === undefined ? 'no dist.hash' : JSON.stringify(String(hash).slice(0, 80))}, not an mcpod-dist-v2 value`;
}

/**
 * The format arm, over EVERY plugin the comparison source holds. Blocking, because it reads only
 * committed manifest text. A manifest that cannot be parsed is left to the blocking arm below,
 * which reports it for a plugin in scope; out of scope it is not this check's business.
 */
function checkDistHashFormat(source, problems) {
  for (const dir of source.pluginDirs()) {
    const parsed = source.manifestOf(dir);
    if (!parsed.ok) continue;
    const problem = distHashFormatProblem(parsed.manifest);
    if (problem) problems.push(`${dir}: plugins/src/${dir}/mcp-plugin.json ${problem}`);
  }
}

/** The two arms that are pure committed state, and therefore the two that may block. */
function checkCommittedRecord(source, dir, problems) {
  const label = `plugins/src/${dir}`;
  const parsed = source.manifestOf(dir);
  if (!parsed.ok) {
    problems.push(`${dir}: ${label}/mcp-plugin.json could not be read from ${source.describe} (${parsed.error})`);
    return;
  }
  const manifest = parsed.manifest;

  // 1. The bundle the manifest claims to have produced must exist under the name it claims.
  const bundleName = `${manifest.name}@${manifest.version}.zip`;
  const bundle = source.readBundle(bundleName);
  if (bundle === null) {
    problems.push(
      `${dir}: ${label}/mcp-plugin.json declares ${manifest.name}@${manifest.version}, but plugins/builtin/${bundleName} is not in ${source.describe}`,
    );
    return;
  }

  // 2. That bundle must carry the same manifest the source declares, modulo the two fields the
  //    packaging step owns. This is the half that needs no build output at all, so it stays
  //    decisive on a tree that has never been compiled.
  let bundled;
  try {
    const entry = new (loadAdmZip())(bundle).getEntry('mcp-plugin.json');
    if (!entry) {
      problems.push(`${dir}: plugins/builtin/${bundleName} has no mcp-plugin.json entry`);
      return;
    }
    bundled = JSON.parse(entry.getData().toString('utf8'));
  } catch (error) {
    problems.push(`${dir}: plugins/builtin/${bundleName} could not be read as a plugin bundle (${error.message})`);
    return;
  }

  if (comparableManifest(bundled) !== comparableManifest(manifest)) {
    problems.push(
      `${dir}: plugins/builtin/${bundleName} carries an older manifest than ${label}/mcp-plugin.json — the bundle predates the edit`,
    );
  }
  const bundledFormat = distHashFormatProblem(bundled);
  if (bundledFormat) problems.push(`${dir}: plugins/builtin/${bundleName}'s embedded mcp-plugin.json ${bundledFormat}`);
}

/**
 * The dist arm. ADVISORY, always — see the header. dist/ exists only in the working tree, so this
 * is the one comparison that cannot be made against the commit; blocking on it means the verdict
 * turns on which branch last ran tsc. Returns whether a tree was actually rehashed, so a run that
 * hashed nothing cannot be reported as a run that found nothing wrong.
 */
function rehashDist(root, source, dir, advisories) {
  const label = `plugins/src/${dir}`;
  const distDir = path.join(root, 'plugins', 'src', dir, 'dist');
  if (!fs.existsSync(distDir)) return 'no-dist';

  const parsed = source.manifestOf(dir);
  if (!parsed.ok) {
    // Reachable only for a plugin pulled in by the producer fan-out, which does not run the
    // blocking arms. Say so rather than counting it as "no dist/ built" (it has one) or as
    // rehashed (it was not) — the rehash count is this check's non-vacuity floor and must not lie.
    advisories.push(`${dir}: ${label}/dist was NOT rehashed — its manifest could not be read (${parsed.error})`);
    return 'unreadable';
  }

  const actual = computeDistHashDetailed(distDir);
  const recorded = parsed.manifest.dist || {};
  if (actual.hash !== recorded.hash) {
    advisories.push(
      `${dir}: ${label}/dist hashes to ${actual.hash} but ${label}/mcp-plugin.json records ${recorded.hash}`,
    );
  } else if (actual.fileCount !== recorded.fileCount || actual.totalBytes !== recorded.totalBytes) {
    advisories.push(
      `${dir}: ${label}/dist holds ${actual.fileCount} files / ${actual.totalBytes} bytes but ${label}/mcp-plugin.json records ${recorded.fileCount} / ${recorded.totalBytes}`,
    );
  }
  return 'rehashed';
}

function main(argv) {
  const options = parseArgs(argv);
  const root = path.resolve(options.root);

  // `--changed` names paths without saying which tree they came from, so it reads the working tree.
  const change = options.changed
    ? { entries: options.changed.map((file) => ({ status: 'M', paths: [file] })), mode: 'worktree' }
    : discoverChange(root);

  const source = makeSource(root, change.mode);

  // NON-VACUITY FLOOR. Discovering zero plugins is indistinguishable, in the old output, from
  // discovering that nothing was wrong — so `cd plugins && node check…`, or a misaimed VF_ROOT,
  // reported the everything-is-fine message while checking nothing at all. Say so instead, and
  // refuse when the change plainly did involve plugin files.
  if (source.pluginDirs().length === 0) {
    const mentionsPlugins = change.entries.some((entry) =>
      entry.paths.some((file) => file.replace(/\\/g, '/').startsWith('plugins/')),
    );
    console.error(
      `no plugin manifests found under ${path.join(root, 'plugins', 'src')} (looked in ${source.describe}) — this check verified nothing`,
    );
    return mentionsPlugins ? 1 : 0;
  }

  const { blocking, sweep } = selectTouchedPlugins(change.entries, source);

  const problems = [];
  checkDistHashFormat(source, problems);

  if (sweep.length === 0 && problems.length === 0) {
    console.log('no builtin plugin files in this change; integrity records not re-checked');
    return 0;
  }

  for (const dir of blocking) checkCommittedRecord(source, dir, problems);

  const advisories = [];
  const notBuilt = [];
  let compared = 0;
  for (const dir of sweep) {
    const outcome = rehashDist(root, source, dir, advisories);
    if (outcome === 'rehashed') compared += 1;
    else if (outcome === 'no-dist') notBuilt.push(dir);
  }

  if (problems.length > 0) {
    console.error(`stale plugin integrity records (read from ${source.describe}):`);
    for (const problem of problems) console.error(`  ${problem}`);
    console.error(`refresh them with: ${FIX}`);
    if (source.mode === 'index') {
      // The remediation rewrites tracked files in the WORKING TREE. Re-running `git commit` with
      // the same index leaves the commit exactly as stale as it was, so say the quiet part.
      console.error('and STAGE what it rewrites — this check reads the index, not the working tree');
    }
    return 1;
  }

  const skipped = notBuilt.length ? `, ${notBuilt.length} without a built dist/ (${notBuilt.join(', ')})` : '';
  const tail = `${sweep.join(', ')} — ${compared} dist tree(s) rehashed${skipped}`;

  if (advisories.length > 0) {
    console.log(`advisory, not blocking (${ADVISORY_WHY}):`);
    for (const advisory of advisories) console.log(`  ${advisory}`);
    console.log(`  refresh before pushing with: ${FIX}`);
    console.log(`plugin integrity records agree with ${source.describe}: ${tail}`);
    return 0;
  }

  console.log(`plugin integrity records fresh: ${tail}`);
  return 0;
}

if (require.main === module) {
  let code;
  try {
    code = main(process.argv.slice(2));
  } catch (error) {
    // A gate that dies with a raw stack trace on a malformed argument or a missing dependency reads
    // as a broken repository rather than as a broken invocation.
    if (error instanceof UsageError) {
      console.error(`check-plugin-integrity-freshness: ${error.message}`);
      console.error('usage: check-plugin-integrity-freshness.js [--root <dir>] [--changed a,b,c]');
      code = 2;
    } else {
      console.error(`check-plugin-integrity-freshness: ${error.message}`);
      code = 2;
    }
  }
  process.exit(code);
}

module.exports = { main, comparableManifest, selectTouchedPlugins, parseNameStatus };
