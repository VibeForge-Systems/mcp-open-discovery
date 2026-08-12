'use strict';

// The commit-stage freshness check, under test.
//
// THE DEFECT IT CLOSES. A stale plugin integrity record was caught FOUR MINUTES into the push
// gate: `test:policy` runs build:ts and build:plugins, then
// test_blessed_build_is_content_addressed.js runs a whole blessed rebuild before it can report
// that a committed record no longer describes what is committed beside it. Right answer, wrong
// moment — the commit is already written. `security-suites-wired` in .vibeforge/gates.yaml proves
// those suites are WIRED, which is a different property from FRESH, and nothing owned freshness at
// commit stage.
//
// WHAT THIS FILE ASSERTS, in order of how easy each is to break:
//   1. Every failure mode the check claims to catch actually reddens it, and the message names
//      both the plugin and the command that fixes it.
//   2. A change touching no plugin is neither failed nor slowed down.
//   3. The check's default path — discovering the touched plugins from git rather than from
//      --changed — actually works, including the fallback used when nothing is staged yet.
//   4. The eleven real committed records pass, and are really rehashed rather than skipped.
//   5. It is declared at `stage: commit`, because a check nothing runs is a check that does not
//      exist.
//   6. Running this suite does not modify the repository it is running inside — see isolatedEnv(),
//      which exists because an earlier revision of this file did.
//
// FIXTURES ARE SYNTHETIC. Nothing here reads or copies a real host, address, key or credential;
// the plugins are named `widget` and their code is a one-line module.

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');

const { computeDistHashDetailed } = require('../plugins/scripts/build-blessed-plugins.js');

const REPO = path.resolve(__dirname, '..');
const CHECK = path.join(REPO, 'plugins', 'scripts', 'check-plugin-integrity-freshness.js');
const FIX_COMMAND = 'build:plugins:blessed';

let failures = 0;
function check(label, fn) {
  try {
    fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

const tempRoots = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}
function cleanup() {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Fixture: a miniature repository holding one builtin whose records are correct.
// ---------------------------------------------------------------------------------------------

const PLUGIN = 'widget';
const VERSION = '1.0.0';

function writeFixture() {
  const root = tempDir('mcpod-freshness-');
  const srcDir = path.join(root, 'plugins', 'src', PLUGIN);
  const distDir = path.join(srcDir, 'dist');

  fs.mkdirSync(path.join(distDir, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(srcDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'plugins', 'builtin'), { recursive: true });

  fs.writeFileSync(path.join(srcDir, 'src', 'index.ts'), 'export const widget = 1;\n');
  fs.writeFileSync(path.join(distDir, 'index.js'), "'use strict';\nmodule.exports = { widget: 1 };\n");
  fs.writeFileSync(path.join(distDir, 'lib', 'helper.js'), "'use strict';\nmodule.exports = () => 1;\n");

  const manifest = {
    manifestVersion: '2',
    name: PLUGIN,
    version: VERSION,
    entry: 'dist/index.js',
    description: 'synthetic fixture plugin',
    license: 'MPL-2.0',
    permissions: {},
    capabilities: { tools: ['widget_noop'], resources: [], prompts: [] },
    dependencies: [],
    dependenciesPolicy: 'bundled-only',
    // The producer's own hasher, which is also the one the check imports — so the fixture is
    // correct by the same definition the check uses, not by a restatement of it.
    dist: computeDistHashDetailed(distDir),
  };
  writeManifest(root, manifest);
  republishBundle(root, manifest);
  return root;
}

function manifestPath(root) {
  return path.join(root, 'plugins', 'src', PLUGIN, 'mcp-plugin.json');
}

function readManifest(root) {
  return JSON.parse(fs.readFileSync(manifestPath(root), 'utf8'));
}

function writeManifest(root, manifest) {
  fs.writeFileSync(manifestPath(root), `${JSON.stringify(manifest, null, 2)}\n`);
}

/** What build-blessed-plugins.js would write: the source manifest, plus the two packaging fields. */
function republishBundle(root, manifest) {
  const distDir = path.join(root, 'plugins', 'src', PLUGIN, 'dist');
  const bundled = {
    ...manifest,
    build: { ...(manifest.build || {}), bundledRuntimeDependencies: [] },
    dist: computeDistHashDetailed(distDir),
  };
  const zip = new AdmZip();
  zip.addFile('mcp-plugin.json', Buffer.from(JSON.stringify(bundled, null, 2), 'utf8'));
  zip.addLocalFile(path.join(distDir, 'index.js'), 'dist');
  zip.addLocalFile(path.join(distDir, 'lib', 'helper.js'), 'dist/lib');
  zip.writeZip(path.join(root, 'plugins', 'builtin', `${manifest.name}@${manifest.version}.zip`));
}

/**
 * The ambient repository, scrubbed out of the environment every child process here inherits.
 *
 * A TEST MAY NOT TOUCH THE REPOSITORY IT IS RUN FROM, and inheriting the environment is enough to
 * break that. Every git hook runs with GIT_DIR exported, and a commit hook also gets
 * GIT_INDEX_FILE. Inherit those into a fixture's `git init` and git does not create a new
 * repository at all: it re-initialises the one GIT_DIR names, then — GIT_WORK_TREE being unset —
 * treats the CURRENT DIRECTORY as that repository's work tree. The `git add -A` that follows
 * stages the fixture's files into the real index and marks every real tracked file deleted.
 *
 * That is not hypothetical. The first run of this suite under the pre-push hook did exactly that
 * to this repository's index (recovered with `git reset`; no commit was harmed), and the wreckage
 * then failed a LATER suite in the same `ci-suite` run — a confusing way to be told about it. Run
 * standalone the suite passed, because a plain shell exports no GIT_*, which is precisely why this
 * has to be pinned rather than trusted.
 *
 * The same scrub goes to the checker under test: it discovers changed paths with `git diff`, and a
 * GIT_DIR it inherited would override the `--root` it was pointed at, so the git-discovery cases
 * would be reading the real repository's diff and asserting nothing about the fixture.
 *
 * Every GIT_* is dropped rather than just the two that bit, and the config files are pinned to
 * /dev/null so a global `core.hooksPath`, `commit.gpgsign` or `init.defaultBranch` cannot reach a
 * fixture either. The identity vars are added AFTER the scrub, so they survive it.
 *
 * Read fresh on each call rather than snapshotted at load, so that
 * testTheAmbientRepositoryIsNeverTouched can export a hook's variables and watch them be ignored.
 */
function isolatedEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
}

function runCheck(root, changed) {
  const args = [CHECK, '--root', root];
  if (changed) args.push('--changed', changed.join(','));
  const started = Date.now();
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', env: isolatedEnv() });
  return {
    code: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    ms: Date.now() - started,
  };
}

// ---------------------------------------------------------------------------------------------
// 1. The failure modes.
// ---------------------------------------------------------------------------------------------

function testFreshFixturePasses() {
  const root = writeFixture();
  const run = runCheck(root, [`plugins/src/${PLUGIN}/src/index.ts`]);

  check('a plugin whose records match is green, and says what it rehashed', () => {
    assert.equal(run.code, 0, `expected exit 0, got ${run.code}\n${run.stdout}${run.stderr}`);
    assert.match(run.stdout, new RegExp(PLUGIN), 'the pass must name the plugin it checked');
    // Non-vacuity: a check that "passed" without hashing anything is the failure this repo has
    // shipped five times. The count has to be visible and it has to be one.
    assert.match(run.stdout, /1 dist tree\(s\) rehashed/, `expected one rehash, got: ${run.stdout}`);
  });
}

function testStaleDistHashIsCaught() {
  const root = writeFixture();
  // The exact mistake: dist/ was rebuilt (a .ts edit compiled through) and the manifest was never
  // refreshed, because `npm run build:plugins:blessed` was not run behind it.
  const distFile = path.join(root, 'plugins', 'src', PLUGIN, 'dist', 'index.js');
  fs.writeFileSync(distFile, "'use strict';\nmodule.exports = { widget: 2 };\n");

  const run = runCheck(root, [`plugins/src/${PLUGIN}/src/index.ts`]);

  check('a dist/ that no longer hashes to its recorded dist.hash FAILS', () => {
    assert.equal(run.code, 1, `expected exit 1, got ${run.code}\n${run.stdout}${run.stderr}`);
    assert.match(run.stderr, new RegExp(`${PLUGIN}: `), `the failure must name the plugin: ${run.stderr}`);
    assert.match(run.stderr, /hashes to sha256:[a-f0-9]{64} but/, `expected both digests: ${run.stderr}`);
  });

  check('and the failure names the command that fixes it', () => {
    // A gate that says "stale" without saying what to run is a gate people bypass.
    assert.match(run.stderr, new RegExp(FIX_COMMAND), `expected ${FIX_COMMAND} in: ${run.stderr}`);
  });
}

function testStaleBundleManifestIsCaught() {
  const root = writeFixture();
  // A manifest-only edit: a new tool declared in the source manifest, never republished into the
  // bundle. dist/ is untouched and still hashes correctly, so the hash comparison alone would
  // report this tree as clean.
  const manifest = readManifest(root);
  manifest.capabilities.tools.push('widget_second');
  writeManifest(root, manifest);

  const run = runCheck(root, [`plugins/src/${PLUGIN}/mcp-plugin.json`]);

  check('a bundle carrying an older manifest than the source FAILS', () => {
    assert.equal(run.code, 1, `expected exit 1, got ${run.code}\n${run.stdout}${run.stderr}`);
    assert.match(run.stderr, /carries an older manifest/, `expected the manifest-drift message: ${run.stderr}`);
    assert.match(run.stderr, new RegExp(`${PLUGIN}@${VERSION}\\.zip`), `must name the bundle: ${run.stderr}`);
    assert.match(run.stderr, new RegExp(FIX_COMMAND), `expected ${FIX_COMMAND} in: ${run.stderr}`);
  });

  check('and the two packaging-owned fields are NOT read as drift', () => {
    // build.bundledRuntimeDependencies and the recomputed dist block differ between the source
    // manifest and the bundle's copy BY DESIGN — the bundle's dist covers vendored files the
    // source tree does not have. If those counted as drift, all eleven real builtins would fail,
    // which is why testEveryCommittedRecordIsFresh below exists as the counterweight.
    const clean = writeFixture();
    const run2 = runCheck(clean, [`plugins/src/${PLUGIN}/mcp-plugin.json`]);
    assert.equal(run2.code, 0, `a freshly published pair must be clean: ${run2.stdout}${run2.stderr}`);
  });
}

function testVersionBumpWithoutABundleIsCaught() {
  const root = writeFixture();
  const manifest = readManifest(root);
  manifest.version = '1.0.1';
  writeManifest(root, manifest);

  const run = runCheck(root, [`plugins/src/${PLUGIN}/mcp-plugin.json`]);

  check('a version bump with no bundle to match it FAILS', () => {
    assert.equal(run.code, 1, `expected exit 1, got ${run.code}\n${run.stdout}${run.stderr}`);
    assert.match(
      run.stderr,
      /widget@1\.0\.1\.zip does not exist/,
      `expected the missing-bundle message: ${run.stderr}`,
    );
  });
}

function testUnreadableBundleIsNotTrusted() {
  const root = writeFixture();
  fs.writeFileSync(path.join(root, 'plugins', 'builtin', `${PLUGIN}@${VERSION}.zip`), Buffer.from('not a zip'));

  const run = runCheck(root, [`plugins/src/${PLUGIN}/src/index.ts`]);

  check('an unreadable bundle FAILS rather than being waved through', () => {
    // Same rule as bundleAlreadyMatches in the producer, and as the credential store: something
    // you could not parse is never evidence that it was fine.
    assert.equal(run.code, 1, `expected exit 1, got ${run.code}\n${run.stdout}${run.stderr}`);
    assert.match(run.stderr, /could not be read as a plugin bundle/, run.stderr);
  });
}

// ---------------------------------------------------------------------------------------------
// 2. An unrelated change pays nothing.
// ---------------------------------------------------------------------------------------------

function testUnrelatedChangeIsNeitherFailedNorSlowed() {
  const root = writeFixture();
  // Deliberately leave a STALE record in the tree. The point is that a commit which does not touch
  // that plugin must not be blocked by it — scoping, not luck.
  fs.writeFileSync(
    path.join(root, 'plugins', 'src', PLUGIN, 'dist', 'index.js'),
    "'use strict';\nmodule.exports = { widget: 3 };\n",
  );

  const run = runCheck(root, ['README.md', 'src/server.ts', 'docs/QUICK_REFERENCE.md']);

  check('a change touching no plugin is not failed, even beside a stale record', () => {
    assert.equal(run.code, 0, `expected exit 0, got ${run.code}\n${run.stdout}${run.stderr}`);
    assert.match(run.stdout, /no builtin plugin files in this change/, run.stdout);
  });

  check('and it does no work: no plugin named, no rehash reported', () => {
    // The observable proof that nothing was opened or hashed. A wall-clock bound alone would be
    // flaky on a loaded machine; this is the same claim without the race.
    assert.doesNotMatch(run.stdout, /rehashed/, `nothing should have been rehashed: ${run.stdout}`);
    assert.doesNotMatch(run.stdout, new RegExp(PLUGIN), `no plugin should be named: ${run.stdout}`);
    // And a bound loose enough never to flake but tight enough to catch a build creeping in: the
    // push-stage equivalent of this property costs about four minutes.
    assert.ok(run.ms < 30_000, `an unrelated change took ${run.ms}ms — something is building`);
  });
}

// ---------------------------------------------------------------------------------------------
// 3. The default path: discovery from git, not from --changed.
// ---------------------------------------------------------------------------------------------

function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: isolatedEnv(),
  });
}

function testGitDiscovery() {
  const root = writeFixture();
  git(root, ['init', '--quiet']);
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', 'fixture']);

  check('a clean tree reports nothing to check', () => {
    const run = runCheck(root, null);
    assert.equal(run.code, 0, `${run.stdout}${run.stderr}`);
    assert.match(run.stdout, /no builtin plugin files in this change/, run.stdout);
  });

  const distFile = path.join(root, 'plugins', 'src', PLUGIN, 'dist', 'index.js');
  fs.writeFileSync(distFile, "'use strict';\nmodule.exports = { widget: 4 };\n");

  check('an UNSTAGED plugin edit is found via the HEAD fallback', () => {
    // The caller here is someone running `.vibeforge/gate.sh --stage commit` mid-edit. Reporting
    // "no plugin files changed" while a plugin sits modified would be a lie of omission.
    const run = runCheck(root, null);
    assert.equal(run.code, 1, `expected the unstaged edit to be seen: ${run.stdout}${run.stderr}`);
    assert.match(run.stderr, new RegExp(`${PLUGIN}: `), run.stderr);
  });

  check('a STAGED plugin edit is found, and staging narrows the scope to the index', () => {
    git(root, ['add', `plugins/src/${PLUGIN}/dist/index.js`]);
    const run = runCheck(root, null);
    assert.equal(run.code, 1, `expected the staged edit to be seen: ${run.stdout}${run.stderr}`);
    assert.match(run.stderr, new RegExp(`${PLUGIN}: `), run.stderr);

    // Now stage something unrelated INSTEAD, leaving the plugin edit only in the working tree.
    // With an index that no longer mentions the plugin, the commit being made is unrelated and
    // must not be blocked.
    git(root, ['reset', '--quiet']);
    fs.writeFileSync(path.join(root, 'NOTES.md'), 'unrelated\n');
    git(root, ['add', 'NOTES.md']);
    const scoped = runCheck(root, null);
    assert.equal(scoped.code, 0, `a staged unrelated change must not be blocked: ${scoped.stdout}${scoped.stderr}`);
    assert.match(scoped.stdout, /no builtin plugin files in this change/, scoped.stdout);
  });
}

/**
 * The suite does not touch the repository it is running inside — asserted, not assumed.
 *
 * This is the regression test for the bug described above isolatedEnv(): under the pre-push hook,
 * with GIT_DIR exported, this file's fixture `git init` re-initialised the REAL repository and the
 * `git add -A` after it staged the fixture over the top of the real index.
 *
 * The assertion is made against a SENTINEL repository rather than the real one, because a test
 * that has to damage this repository to notice the damage is not a test anyone can run twice.
 */
function testTheAmbientRepositoryIsNeverTouched() {
  const sentinel = tempDir('mcpod-sentinel-');
  git(sentinel, ['init', '--quiet']);
  fs.writeFileSync(path.join(sentinel, 'keep.txt'), 'tracked content\n');
  git(sentinel, ['add', '-A']);
  git(sentinel, ['commit', '--quiet', '-m', 'sentinel']);

  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE };
  let status;
  try {
    // Exactly what git hands a hook. Everything below has to ignore it.
    process.env.GIT_DIR = path.join(sentinel, '.git');
    process.env.GIT_INDEX_FILE = path.join(sentinel, '.git', 'index');

    const root = writeFixture();
    git(root, ['init', '--quiet']);
    git(root, ['add', '-A']);
    git(root, ['commit', '--quiet', '-m', 'fixture']);
    fs.writeFileSync(
      path.join(root, 'plugins', 'src', PLUGIN, 'dist', 'index.js'),
      "'use strict';\nmodule.exports = { widget: 5 };\n",
    );
    git(root, ['add', '-A']);
    runCheck(root, null);

    status = git(sentinel, ['status', '--porcelain']).trim();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  check('a GIT_DIR inherited from a hook cannot reach the repository this suite runs in', () => {
    assert.equal(status, '', `the ambient repository was modified by a fixture:\n${status}`);
  });
}

// ---------------------------------------------------------------------------------------------
// 4. The real records.
// ---------------------------------------------------------------------------------------------

function testEveryCommittedRecordIsFresh() {
  // Touching the producer fans the check out to every plugin, which is exactly the sweep wanted
  // here: all eleven committed records, rehashed against the built dist/ trees, in one run.
  const run = runCheck(REPO, ['plugins/scripts/build-blessed-plugins.js']);

  check('all eleven committed records are fresh, and all eleven were really rehashed', () => {
    assert.equal(run.code, 0, `the committed tree must be clean:\n${run.stdout}${run.stderr}`);
    // WITHOUT this count the test is satisfied by a run that skipped every plugin for want of a
    // built dist/ — a green that proves nothing. `npm run test:policy` builds before it gets here.
    assert.match(
      run.stdout,
      /11 dist tree\(s\) rehashed/,
      `expected all 11 dist trees rehashed (run npm run build:plugins first):\n${run.stdout}`,
    );
    assert.doesNotMatch(run.stdout, /without a built dist\//, run.stdout);
  });

  check('and the sweep is fast enough to belong at commit stage', () => {
    assert.ok(run.ms < 60_000, `the full sweep took ${run.ms}ms; it must not be building anything`);
  });
}

// ---------------------------------------------------------------------------------------------
// 5. Wired into the gate, at the right stage.
// ---------------------------------------------------------------------------------------------

function testDeclaredAtCommitStage() {
  const listing = execFileSync(path.join(REPO, '.vibeforge', 'gate.sh'), ['--list'], {
    cwd: REPO,
    encoding: 'utf8',
  });

  check('the check is declared in the merge bar at stage: commit', () => {
    // The whole point of the change is the STAGE. Declared at push it would be a slower copy of a
    // suite that already exists, and this file would still be green.
    const line = listing.split('\n').find((row) => row.includes('plugin-integrity-fresh'));
    assert.ok(line, `plugin-integrity-fresh is not declared at all:\n${listing}`);
    assert.match(line, /\bcommit\b/, `plugin-integrity-fresh must run at commit stage, got: ${line}`);
  });

  check('and the gate invokes this exact script', () => {
    const manifest = fs.readFileSync(path.join(REPO, '.vibeforge', 'gates.yaml'), 'utf8');
    assert.match(
      manifest,
      /run: node plugins\/scripts\/check-plugin-integrity-freshness\.js/,
      'the manifest must run the checker, not a restatement of it',
    );
  });
}

function main() {
  console.log('plugin integrity freshness (commit stage)');
  try {
    testFreshFixturePasses();
    testStaleDistHashIsCaught();
    testStaleBundleManifestIsCaught();
    testVersionBumpWithoutABundleIsCaught();
    testUnreadableBundleIsNotTrusted();
    testUnrelatedChangeIsNeitherFailedNorSlowed();
    testGitDiscovery();
    testTheAmbientRepositoryIsNeverTouched();
    testEveryCommittedRecordIsFresh();
    testDeclaredAtCommitStage();
  } finally {
    cleanup();
  }

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('PASS test_plugin_integrity_freshness (11 committed records rehashed at commit stage)');
}

main();
