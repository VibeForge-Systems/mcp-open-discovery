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
// THE SECOND DEFECT, and the reason half this file exists. The first revision of the check mixed
// three notions of "the tree": it scoped from the INDEX, read the content it compared from the
// WORKING TREE, and hashed an UNTRACKED build directory. The verdict therefore depended on state
// the commit does not contain, and it failed in both directions — silent passes on genuinely stale
// records (F1, F3, F4) and refusals of provably correct commits (F2, F5, F6). Every case below
// marked with its finding letter is a regression test for one of those, and every one of them
// passes trivially against the fixed check while failing against the old one.
//
// WHAT THIS FILE ASSERTS, in order of how easy each is to break:
//   1. The record that is JUDGED is the record that is COMMITTED — running the fix the check prints
//      without staging what it rewrote must not green the commit.
//   2. Every failure mode the check claims to block on actually reddens it, and the message names
//      both the plugin and the command that fixes it.
//   3. Scoping sees deletions, both sides of a rename, and paths git would have quoted.
//   4. What cannot be a function of the commit does not block one: dist/ drift is advisory, an
//      untracked in-progress plugin cannot refuse an unrelated commit, and a malformed manifest in
//      an untouched plugin is not a stack trace.
//   5. A change touching no plugin is neither failed nor slowed down.
//   6. The eleven real committed records pass, blocking arms included, and are really rehashed.
//   7. It is declared at `stage: commit`, because a check nothing runs is a check that does not
//      exist.
//   8. Running this suite does not modify the repository it is running inside — see isolatedEnv(),
//      which exists because an earlier revision of this file did.
//
// FIXTURES ARE SYNTHETIC. Nothing here reads or copies a real host, address, key or credential;
// the plugins are named `widget`/`gadget`/`sprocket` and their code is a one-line module.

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
// Fixture: a miniature repository holding builtins whose records are correct.
// ---------------------------------------------------------------------------------------------

const PLUGIN = 'widget';
const VERSION = '1.0.0';

function pluginDir(root, name) {
  return path.join(root, 'plugins', 'src', name);
}
function manifestPath(root, name = PLUGIN) {
  return path.join(pluginDir(root, name), 'mcp-plugin.json');
}
function readManifest(root, name = PLUGIN) {
  return JSON.parse(fs.readFileSync(manifestPath(root, name), 'utf8'));
}
function writeManifest(root, manifest, name = PLUGIN) {
  fs.writeFileSync(manifestPath(root, name), `${JSON.stringify(manifest, null, 2)}\n`);
}

function addPlugin(root, name, version = VERSION) {
  const srcDir = pluginDir(root, name);
  const distDir = path.join(srcDir, 'dist');

  fs.mkdirSync(path.join(distDir, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(srcDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'plugins', 'builtin'), { recursive: true });

  fs.writeFileSync(path.join(srcDir, 'src', 'index.ts'), `export const ${name} = 1;\n`);
  fs.writeFileSync(path.join(distDir, 'index.js'), `'use strict';\nmodule.exports = { ${name}: 1 };\n`);
  fs.writeFileSync(path.join(distDir, 'lib', 'helper.js'), "'use strict';\nmodule.exports = () => 1;\n");

  const manifest = {
    manifestVersion: '2',
    name,
    version,
    entry: 'dist/index.js',
    description: 'synthetic fixture plugin',
    license: 'MPL-2.0',
    permissions: {},
    capabilities: { tools: [`${name}_noop`], resources: [], prompts: [] },
    dependencies: [],
    dependenciesPolicy: 'bundled-only',
    // The producer's own hasher, which is also the one the check imports — so the fixture is
    // correct by the same definition the check uses, not by a restatement of it.
    dist: computeDistHashDetailed(distDir),
  };
  writeManifest(root, manifest, name);
  republishBundle(root, manifest, name);
  return manifest;
}

/** A tree with no git repository at all. The `--changed` escape hatch is the only way in. */
function writeFixture(names = [PLUGIN]) {
  const root = tempDir('mcpod-freshness-');
  fs.mkdirSync(path.join(root, 'plugins', 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'README.md'), 'fixture\n');
  fs.writeFileSync(path.join(root, 'plugins', 'scripts', 'build-blessed-plugins.js'), '// fixture stub\n');
  for (const name of names) addPlugin(root, name);
  return root;
}

/**
 * The same tree, committed, with dist/ GITIGNORED — which is how this repository really stores it
 * (.gitignore carries a bare `dist/`). The distinction is the whole of finding F2: a fixture that
 * tracks dist/ can never exhibit the case where a blocking gate's verdict turns on build output no
 * commit contains.
 */
function writeGitFixture(names = [PLUGIN]) {
  const root = writeFixture(names);
  fs.writeFileSync(path.join(root, '.gitignore'), 'dist/\n');
  git(root, ['init', '--quiet']);
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

/**
 * What build-blessed-plugins.js would write: the source manifest, plus the two packaging fields.
 * `dist` overrides the embedded dist block, for the cases that plant a retired record in a bundle.
 */
function republishBundle(root, manifest, name = PLUGIN, dist = undefined) {
  const distDir = path.join(pluginDir(root, name), 'dist');
  const bundled = {
    ...manifest,
    build: { ...(manifest.build || {}), bundledRuntimeDependencies: [] },
    dist: dist ?? computeDistHashDetailed(distDir),
  };
  const zip = new AdmZip();
  zip.addFile('mcp-plugin.json', Buffer.from(JSON.stringify(bundled, null, 2), 'utf8'));
  zip.addLocalFile(path.join(distDir, 'index.js'), 'dist');
  zip.addLocalFile(path.join(distDir, 'lib', 'helper.js'), 'dist/lib');
  zip.writeZip(path.join(root, 'plugins', 'builtin', `${manifest.name}@${manifest.version}.zip`));
}

/**
 * Commit a manifest edit WITHOUT its bundle, so HEAD and the index hold a genuinely stale pair.
 *
 * Several cases below need a plugin that is already stale in committed state, so that the only
 * variable under test is whether the check's SCOPING brings that plugin into view at all. Without
 * this, a scoping bug and a comparison bug are indistinguishable in the exit code.
 */
function commitAStaleRecord(root, name = PLUGIN) {
  const manifest = readManifest(root, name);
  manifest.capabilities.tools.push(`${name}_second`);
  writeManifest(root, manifest, name);
  git(root, ['add', `plugins/src/${name}/mcp-plugin.json`]);
  git(root, ['commit', '--quiet', '-m', 'manifest edited, bundle not republished']);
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
 * The same scrub goes to the checker under test: it discovers changed paths with `git diff` and now
 * reads the compared content with `git cat-file blob :<path>`, so a GIT_DIR it inherited would
 * override the `--root` it was pointed at and every git-mode case would be asserting against this
 * repository instead of the fixture.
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

function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: isolatedEnv(),
  });
}

function runCheck(root, changed, extraArgs = []) {
  const args = [CHECK, '--root', root];
  if (changed) args.push('--changed', changed.join(','));
  const started = Date.now();
  const result = spawnSync(process.execPath, [...args, ...extraArgs], {
    encoding: 'utf8',
    cwd: root,
    env: isolatedEnv(),
  });
  return {
    code: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    all: `${result.stdout || ''}${result.stderr || ''}`,
    ms: Date.now() - started,
  };
}

// ---------------------------------------------------------------------------------------------
// 1. F1 — the record judged is the record committed.
// ---------------------------------------------------------------------------------------------

/**
 * THE MOST LIKELY JOURNEY THROUGH THIS CODE, and the one the first revision greened on.
 *
 * Stage a manifest edit; the gate reddens and prints `npm run build:plugins && npm run
 * build:plugins:blessed`. That command rewrites TRACKED files — every plugin's mcp-plugin.json and
 * every bundle under plugins/builtin — in the WORKING TREE. The natural next action is to press
 * up-arrow and re-run `git commit` with the same index. The commit still pairs the new manifest
 * with the old
 * bundle. The check used to read the refreshed bundle off disk and call it fresh.
 */
function testTheJudgedRecordIsTheCommittedOne() {
  const root = writeGitFixture();

  const manifest = readManifest(root);
  manifest.capabilities.tools.push('widget_second');
  writeManifest(root, manifest);
  git(root, ['add', `plugins/src/${PLUGIN}/mcp-plugin.json`]);

  const before = runCheck(root, null);
  check('F1: a staged manifest edit with an unrepublished bundle FAILS', () => {
    assert.equal(before.code, 1, `expected exit 1, got ${before.code}\n${before.all}`);
    assert.match(before.stderr, /carries an older manifest/, before.stderr);
  });

  // Now do exactly what the check just told the user to do — in the working tree only.
  republishBundle(root, manifest);
  const staged = git(root, ['diff', '--cached', '--name-only']).trim();
  const unstaged = git(root, ['diff', '--name-only']).trim();
  const after = runCheck(root, null);

  check('F1: running the printed fix WITHOUT staging it does not green the commit', () => {
    // Guard the premise: the refreshed bundle really is outside the commit being made.
    assert.equal(staged, `plugins/src/${PLUGIN}/mcp-plugin.json`, `staged: ${staged}`);
    assert.equal(unstaged, `plugins/builtin/${PLUGIN}@${VERSION}.zip`, `unstaged: ${unstaged}`);
    assert.equal(
      after.code,
      1,
      `the commit still pairs the new manifest with the old bundle, yet the check said:\n${after.all}`,
    );
    assert.match(after.stderr, /carries an older manifest/, after.stderr);
  });

  check('F1: and the failure tells the user that staging is the missing step', () => {
    assert.match(after.stderr, /STAGE what it rewrites/, after.stderr);
  });

  check('F1: staging the bundle too makes it green', () => {
    git(root, ['add', `plugins/builtin/${PLUGIN}@${VERSION}.zip`]);
    const fixed = runCheck(root, null);
    assert.equal(fixed.code, 0, `a properly staged pair must pass:\n${fixed.all}`);
  });
}

// ---------------------------------------------------------------------------------------------
// 2. The blocking failure modes.
// ---------------------------------------------------------------------------------------------

function testFreshFixturePasses() {
  const root = writeFixture();
  const run = runCheck(root, [`plugins/src/${PLUGIN}/src/index.ts`]);

  check('a plugin whose records match is green, and says what it rehashed', () => {
    assert.equal(run.code, 0, `expected exit 0, got ${run.code}\n${run.all}`);
    assert.match(run.stdout, new RegExp(PLUGIN), 'the pass must name the plugin it checked');
    // Non-vacuity: a check that "passed" without hashing anything is the failure this repo has
    // shipped five times. The count has to be visible and it has to be one.
    assert.match(run.stdout, /1 dist tree\(s\) rehashed/, `expected one rehash, got: ${run.stdout}`);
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
    assert.equal(run.code, 1, `expected exit 1, got ${run.code}\n${run.all}`);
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
    assert.equal(run2.code, 0, `a freshly published pair must be clean: ${run2.all}`);
  });
}

function testVersionBumpWithoutABundleIsCaught() {
  const root = writeFixture();
  const manifest = readManifest(root);
  manifest.version = '1.0.1';
  writeManifest(root, manifest);

  const run = runCheck(root, [`plugins/src/${PLUGIN}/mcp-plugin.json`]);

  check('a version bump with no bundle to match it FAILS', () => {
    assert.equal(run.code, 1, `expected exit 1, got ${run.code}\n${run.all}`);
    assert.match(run.stderr, /widget@1\.0\.1\.zip is not in/, `expected the missing-bundle message: ${run.stderr}`);
  });
}

function testUnreadableBundleIsNotTrusted() {
  const root = writeFixture();
  fs.writeFileSync(path.join(root, 'plugins', 'builtin', `${PLUGIN}@${VERSION}.zip`), Buffer.from('not a zip'));

  const run = runCheck(root, [`plugins/src/${PLUGIN}/src/index.ts`]);

  check('an unreadable bundle FAILS rather than being waved through', () => {
    // Same rule as bundleAlreadyMatches in the producer, and as the credential store: something
    // you could not parse is never evidence that it was fine.
    assert.equal(run.code, 1, `expected exit 1, got ${run.code}\n${run.all}`);
    assert.match(run.stderr, /could not be read as a plugin bundle/, run.stderr);
  });
}

// ---------------------------------------------------------------------------------------------
// 3. F3/F4 — scoping sees the whole change.
// ---------------------------------------------------------------------------------------------

/**
 * Each case here stages ONE path form and asserts the already-stale plugin is refused. The
 * staleness is committed by commitAStaleRecord(), so the only variable is whether scoping brings
 * the plugin into view: against the old `--diff-filter=d` + `--name-only` discovery every one of
 * these printed "no builtin plugin files in this change" and exited 0.
 */
function testDeletionsAndRenamesAreSeen() {
  check('F3a: deleting one file from a plugin brings that plugin into scope', () => {
    const root = writeGitFixture();
    commitAStaleRecord(root);
    git(root, ['rm', '--quiet', `plugins/src/${PLUGIN}/src/index.ts`]);
    const run = runCheck(root, null);
    assert.doesNotMatch(run.stdout, /no builtin plugin files in this change/, run.all);
    assert.equal(run.code, 1, `a deletion must not hide a stale record:\n${run.all}`);
    assert.match(run.stderr, /carries an older manifest/, run.stderr);
  });

  check('F3b: renaming a module OUT of a plugin brings the SOURCE plugin into scope', () => {
    // `git mv plugins/src/<foo>/src/x.ts plugins/scripts/x.ts` is this repository's own
    // sync-shared refactor shape, and `--name-only` reports only the destination.
    const root = writeGitFixture();
    commitAStaleRecord(root);
    git(root, ['mv', `plugins/src/${PLUGIN}/src/index.ts`, 'docs/moved.ts']);
    const run = runCheck(root, null);
    assert.doesNotMatch(run.stdout, /no builtin plugin files in this change/, run.all);
    assert.equal(run.code, 1, `a rename out of a plugin must not hide a stale record:\n${run.all}`);
  });

  check('F3c: renaming ACROSS plugins brings both into scope, not just the destination', () => {
    const root = writeGitFixture([PLUGIN, 'gadget']);
    commitAStaleRecord(root);
    git(root, ['mv', `plugins/src/${PLUGIN}/src/index.ts`, 'plugins/src/gadget/src/renamed.ts']);
    const run = runCheck(root, null);
    assert.equal(run.code, 1, `the plugin that LOST the file must still be checked:\n${run.all}`);
    assert.match(run.stderr, new RegExp(`${PLUGIN}: `), `widget must be named: ${run.all}`);
  });

  check('F3d: deleting a plugin outright is still skipped, stale record and all', () => {
    // The over-correction guard. "A removed plugin has no record left to be stale" is true — but
    // only of removing the WHOLE plugin, which is what the manifest going away means.
    const root = writeGitFixture([PLUGIN, 'gadget']);
    commitAStaleRecord(root);
    git(root, ['rm', '-r', '--quiet', `plugins/src/${PLUGIN}`]);
    const run = runCheck(root, null);
    assert.equal(run.code, 0, `removing a plugin must not be blocked by its own dead record:\n${run.all}`);
  });
}

function testGitQuotedPathsAreSeen() {
  // core.quotePath defaults to true, so git wraps any path holding non-ASCII, a quote, a backslash
  // or a control character in double quotes with octal escapes — and a quoted path matches none of
  // the check's three patterns. `-z` is the fix; git never quotes under it.
  const root = writeGitFixture();
  commitAStaleRecord(root);
  fs.writeFileSync(path.join(pluginDir(root, PLUGIN), 'src', 'café.ts'), 'export const accent = 1;\n');
  git(root, ['add', '-A']);

  const staged = git(root, ['diff', '--cached', '--name-only']).trim();
  const run = runCheck(root, null);

  check('F4: a path git would QUOTE still brings its plugin into scope', () => {
    assert.match(staged, /^"/, `premise: git must have quoted this path, got ${staged}`);
    assert.doesNotMatch(run.stdout, /no builtin plugin files in this change/, run.all);
    assert.equal(run.code, 1, `a quoted path must not hide a stale record:\n${run.all}`);
  });
}

// ---------------------------------------------------------------------------------------------
// 4. F2/F5/F6 — what cannot be a function of the commit does not block one.
// ---------------------------------------------------------------------------------------------

function testDistDriftIsAdvisoryNotBlocking() {
  // plugins/src/*/dist is gitignored build output. Leftovers from another branch used to make this
  // BLOCKING gate refuse a commit whose content was provably correct — and the producer fan-out
  // spread that refusal to every commit touching either plugin script. A gate that refuses correct
  // commits is a gate that gets --no-verify'd, and then uninstalled.
  const root = writeGitFixture();
  fs.writeFileSync(
    path.join(pluginDir(root, PLUGIN), 'dist', 'index.js'),
    "'use strict';\nmodule.exports = { widget: 'built on another branch' };\n",
  );
  fs.writeFileSync(path.join(root, 'README.md'), 'edit\n');
  fs.writeFileSync(path.join(pluginDir(root, PLUGIN), 'src', 'index.ts'), 'export const widget = 1; // touched\n');
  git(root, ['add', '-A']);

  const run = runCheck(root, null);

  check('F2: a dist/ that no longer matches its record is ADVISORY, not blocking', () => {
    assert.equal(run.code, 0, `an untracked build directory must not refuse a commit:\n${run.all}`);
    assert.match(run.stdout, /advisory, not blocking/, run.stdout);
    assert.match(
      run.stdout,
      /hashes to mcpod-dist-v2:[a-f0-9]{64} but .* records mcpod-dist-v2:[a-f0-9]{64}/,
      `both digests must still be shown: ${run.stdout}`,
    );
    assert.match(run.stdout, new RegExp(FIX_COMMAND), `expected ${FIX_COMMAND} in: ${run.stdout}`);
  });

  check('F2: and the verdict does not change when dist/ is absent or correct', () => {
    // The property, stated directly: the same commit gets the same answer whatever tsc last did.
    const absent = (() => {
      fs.rmSync(path.join(pluginDir(root, PLUGIN), 'dist'), { recursive: true, force: true });
      return runCheck(root, null);
    })();
    assert.equal(absent.code, 0, `no dist/ at all must be the same verdict:\n${absent.all}`);
    assert.match(absent.stdout, /without a built dist\//, absent.stdout);
  });
}

// ---------------------------------------------------------------------------------------------
// 4b. The format arm — a retired or malformed record blocks every commit until it is rebuilt.
// ---------------------------------------------------------------------------------------------

/**
 * mcpod-dist-v2 is a hard cutover: every host refuses a `sha256:<hex>` record as DIST_HASH_V1, so a
 * committed one is a built-in no server will activate. Unlike the comparison arms, this one reads
 * only committed manifest text, so it may block, and it is not scoped to the change: a v1 record
 * in a plugin the commit never touched is just as dead.
 */
function testARetiredRecordIsBlocking() {
  const V1 = `sha256:${'a'.repeat(64)}`;

  const untouched = writeFixture([PLUGIN, 'gadget']);
  const gadget = readManifest(untouched, 'gadget');
  const retired = { ...gadget, dist: { ...gadget.dist, hash: V1 } };
  writeManifest(untouched, retired, 'gadget');
  republishBundle(untouched, retired, 'gadget', retired.dist);
  const run = runCheck(untouched, ['README.md']);

  check('a retired v1 record FAILS the commit even in a plugin the change never touched', () => {
    assert.equal(run.code, 1, `expected exit 1, got ${run.code}\n${run.all}`);
    assert.match(run.stderr, /gadget: plugins\/src\/gadget\/mcp-plugin\.json records a retired v1 dist hash/, run.all);
    assert.match(run.stderr, /DIST_HASH_V1/, run.all);
    assert.match(run.stderr, new RegExp(FIX_COMMAND), `expected ${FIX_COMMAND} in: ${run.all}`);
    assert.doesNotMatch(run.stderr, /widget:/, `the plugin with a v2 record must not be reported: ${run.all}`);
  });

  const embedded = writeFixture();
  const widget = readManifest(embedded);
  republishBundle(embedded, widget, PLUGIN, { ...widget.dist, hash: V1 });
  const bundleRun = runCheck(embedded, [`plugins/src/${PLUGIN}/src/index.ts`]);

  check('a bundle whose embedded manifest is v1 FAILS, though the source manifest is v2', () => {
    assert.equal(bundleRun.code, 1, `expected exit 1, got ${bundleRun.code}\n${bundleRun.all}`);
    assert.match(
      bundleRun.stderr,
      /widget@1\.0\.0\.zip's embedded mcp-plugin\.json records a retired v1 dist hash/,
      bundleRun.all,
    );
  });

  const malformed = writeFixture();
  const upper = readManifest(malformed);
  const shouted = { ...upper, dist: { ...upper.dist, hash: upper.dist.hash.toUpperCase() } };
  writeManifest(malformed, shouted);
  republishBundle(malformed, shouted, PLUGIN, shouted.dist);
  const malformedRun = runCheck(malformed, ['README.md']);

  check('a record that is neither v1 nor exact v2 (here, upper-case) FAILS, never folded', () => {
    assert.equal(malformedRun.code, 1, `expected exit 1, got ${malformedRun.code}\n${malformedRun.all}`);
    assert.match(malformedRun.stderr, /"MCPOD-DIST-V2:[0-9A-F]{64}", not an mcpod-dist-v2 value/, malformedRun.all);
  });
}

function testAMalformedManifestDoesNotAbortAnUnrelatedCommit() {
  const root = writeFixture([PLUGIN, 'gadget']);
  fs.writeFileSync(manifestPath(root, 'gadget'), '{ not json');

  const unrelated = runCheck(root, ['README.md']);
  check('F5: a malformed manifest in an UNTOUCHED plugin does not refuse the commit', () => {
    assert.equal(unrelated.code, 0, `a README-only commit must not be blocked:\n${unrelated.all}`);
    assert.doesNotMatch(unrelated.all, /SyntaxError|at JSON\.parse/, `no stack trace: ${unrelated.all}`);
  });

  const touched = runCheck(root, ['plugins/src/gadget/src/index.ts']);
  check('F5: but a malformed manifest in a TOUCHED plugin is a reported problem', () => {
    assert.equal(touched.code, 1, `expected exit 1, got ${touched.code}\n${touched.all}`);
    assert.match(touched.stderr, /gadget: .*mcp-plugin\.json could not be read/, touched.stderr);
    assert.doesNotMatch(touched.all, /at JSON\.parse/, `a problem, not a crash: ${touched.all}`);
  });
}

function testBadArgumentsFailCleanly() {
  const run = (args) =>
    spawnSync(process.execPath, [CHECK, ...args], { encoding: 'utf8', cwd: REPO, env: isolatedEnv() });

  check('F5: a malformed invocation is a usage error, not a stack trace', () => {
    for (const args of [['--root'], ['--changed'], ['--bogus']]) {
      const result = run(args);
      const all = `${result.stdout || ''}${result.stderr || ''}`;
      assert.equal(result.status, 2, `${args.join(' ')} should exit 2, got ${result.status}\n${all}`);
      assert.match(all, /usage: check-plugin-integrity-freshness/, all);
      assert.doesNotMatch(all, /^\s+at /m, `no stack trace for ${args.join(' ')}:\n${all}`);
    }
  });
}

function testAnInProgressPluginCannotRefuseUnrelatedCommits() {
  // A new plugin source directory that exists on disk but has not been staged. The old check
  // enumerated plugins by reading the DIRECTORY, so an in-progress stub with no bundle yet refused
  // every commit touching either plugin script — with no escape hatch, and a multi-MB zip as the
  // only remedy.
  const root = writeGitFixture();
  fs.mkdirSync(path.join(pluginDir(root, 'sprocket'), 'src'), { recursive: true });
  fs.writeFileSync(path.join(pluginDir(root, 'sprocket'), 'src', 'index.ts'), 'export const sprocket = 1;\n');
  fs.writeFileSync(
    manifestPath(root, 'sprocket'),
    `${JSON.stringify({ manifestVersion: '2', name: 'sprocket', version: '0.1.0', entry: 'dist/index.js' }, null, 2)}\n`,
  );

  fs.appendFileSync(path.join(root, 'plugins', 'scripts', 'build-blessed-plugins.js'), '// touched\n');
  git(root, ['add', 'plugins/scripts/build-blessed-plugins.js']);

  const run = runCheck(root, null);
  check('F6: an unstaged in-progress plugin does not refuse an unrelated commit', () => {
    assert.equal(run.code, 0, `sprocket is not in this commit and must not block it:\n${run.all}`);
    assert.doesNotMatch(run.all, /sprocket/, `sprocket must not even be consulted: ${run.all}`);
  });

  check('F6: and once it IS staged, its missing bundle is reported', () => {
    git(root, ['add', 'plugins/src/sprocket']);
    const staged = runCheck(root, null);
    assert.equal(staged.code, 1, `a staged plugin with no bundle must fail:\n${staged.all}`);
    assert.match(staged.stderr, /sprocket@0\.1\.0\.zip is not in/, staged.stderr);
  });
}

function testAMisaimedRootIsNotAPass() {
  // VF_ROOT or --root pointed one directory too deep found zero plugins and printed the
  // everything-is-fine message. Discovering nothing and finding nothing wrong are different facts.
  const root = writeFixture();
  const run = runCheck(path.join(root, 'plugins'), [`plugins/src/${PLUGIN}/src/index.ts`]);

  check('F7: a root where no plugin manifest exists is not reported as clean', () => {
    assert.notEqual(run.code, 0, `a check that verified nothing must not exit 0:\n${run.all}`);
    assert.match(run.stderr, /this check verified nothing/, run.all);
    assert.doesNotMatch(run.stdout, /no builtin plugin files in this change/, run.all);
  });
}

// ---------------------------------------------------------------------------------------------
// 5. An unrelated change pays nothing.
// ---------------------------------------------------------------------------------------------

function testUnrelatedChangeIsNeitherFailedNorSlowed() {
  const root = writeFixture();
  // Deliberately leave a STALE record in the tree. The point is that a commit which does not touch
  // that plugin must not be blocked by it — scoping, not luck.
  const manifest = readManifest(root);
  manifest.capabilities.tools.push('widget_second');
  writeManifest(root, manifest);

  const run = runCheck(root, ['README.md', 'src/server.ts', 'docs/QUICK_REFERENCE.md']);

  check('a change touching no plugin is not failed, even beside a stale record', () => {
    assert.equal(run.code, 0, `expected exit 0, got ${run.code}\n${run.all}`);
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
// 6. The default path: discovery from git, not from --changed.
// ---------------------------------------------------------------------------------------------

function testGitDiscovery() {
  const root = writeGitFixture();

  check('a clean tree reports nothing to check', () => {
    const run = runCheck(root, null);
    assert.equal(run.code, 0, run.all);
    assert.match(run.stdout, /no builtin plugin files in this change/, run.stdout);
  });

  const manifest = readManifest(root);
  manifest.capabilities.tools.push('widget_second');
  writeManifest(root, manifest);

  check('an UNSTAGED plugin edit is found via the HEAD fallback', () => {
    // The caller here is someone running `.vibeforge/gate.sh --stage commit` mid-edit. Reporting
    // "no plugin files changed" while a plugin sits modified would be a lie of omission. There is
    // nothing staged, so the working tree IS the subject and reading it is the right answer.
    const run = runCheck(root, null);
    assert.equal(run.code, 1, `expected the unstaged edit to be seen: ${run.all}`);
    assert.match(run.stderr, /the working tree/, `the fallback must say which tree it read: ${run.stderr}`);
  });

  check('a STAGED plugin edit is found, and staging narrows the scope to the index', () => {
    git(root, ['add', `plugins/src/${PLUGIN}/mcp-plugin.json`]);
    const run = runCheck(root, null);
    assert.equal(run.code, 1, `expected the staged edit to be seen: ${run.all}`);
    assert.match(run.stderr, /the index/, `a staged change must be judged against the index: ${run.stderr}`);

    // Now stage something unrelated INSTEAD, leaving the plugin edit only in the working tree.
    // With an index that no longer mentions the plugin, the commit being made is unrelated and
    // must not be blocked.
    git(root, ['reset', '--quiet']);
    fs.writeFileSync(path.join(root, 'NOTES.md'), 'unrelated\n');
    git(root, ['add', 'NOTES.md']);
    const scoped = runCheck(root, null);
    assert.equal(scoped.code, 0, `a staged unrelated change must not be blocked: ${scoped.all}`);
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

    const root = writeGitFixture();
    const manifest = readManifest(root);
    manifest.capabilities.tools.push('widget_second');
    writeManifest(root, manifest);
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
// 7. The real records.
// ---------------------------------------------------------------------------------------------

function realPluginDirs() {
  const sourceDir = path.join(REPO, 'plugins', 'src');
  return fs
    .readdirSync(sourceDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(sourceDir, entry.name, 'mcp-plugin.json')))
    .map((entry) => entry.name)
    .sort();
}

function testEveryCommittedRecordIsFresh() {
  const dirs = realPluginDirs();

  // Touching the producer fans the check out to every plugin's dist hash, which is exactly the
  // sweep wanted here: all eleven committed records, rehashed against the built dist/ trees.
  const sweep = runCheck(REPO, ['plugins/scripts/build-blessed-plugins.js']);

  check('every committed dist record is fresh, and every one was really rehashed', () => {
    assert.equal(dirs.length, 11, `expected 11 builtins, found ${dirs.length}: ${dirs.join(', ')}`);
    assert.equal(sweep.code, 0, `the committed tree must be clean:\n${sweep.all}`);
    // WITHOUT this count the test is satisfied by a run that skipped every plugin for want of a
    // built dist/ — a green that proves nothing. `npm run test:policy` builds before it gets here.
    assert.match(
      sweep.stdout,
      /11 dist tree\(s\) rehashed/,
      `expected all 11 dist trees rehashed (run npm run build:plugins first):\n${sweep.stdout}`,
    );
    assert.doesNotMatch(sweep.stdout, /without a built dist\//, sweep.stdout);
    // The dist arm is advisory, so exit 0 alone no longer proves the records match. Say so.
    assert.doesNotMatch(sweep.stdout, /advisory, not blocking/, `a real record drifted:\n${sweep.stdout}`);
  });

  // And the BLOCKING arms against the same eleven: every source manifest paired with the bundle it
  // claims to have produced. This is the half that must be true of committed state alone.
  const paired = runCheck(
    REPO,
    dirs.map((dir) => `plugins/src/${dir}/mcp-plugin.json`),
  );

  check('and every committed manifest still matches the bundle beside it', () => {
    assert.equal(paired.code, 0, `a committed manifest/bundle pair has drifted:\n${paired.all}`);
    for (const dir of dirs) {
      assert.match(paired.stdout, new RegExp(`\\b${dir}\\b`), `${dir} was not among those checked: ${paired.stdout}`);
    }
  });

  check('and the sweep is fast enough to belong at commit stage', () => {
    assert.ok(sweep.ms < 60_000, `the full sweep took ${sweep.ms}ms; it must not be building anything`);
  });
}

// ---------------------------------------------------------------------------------------------
// 8. Wired into the gate, at the right stage.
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
    testTheJudgedRecordIsTheCommittedOne();
    testFreshFixturePasses();
    testStaleBundleManifestIsCaught();
    testVersionBumpWithoutABundleIsCaught();
    testUnreadableBundleIsNotTrusted();
    testDeletionsAndRenamesAreSeen();
    testGitQuotedPathsAreSeen();
    testDistDriftIsAdvisoryNotBlocking();
    testARetiredRecordIsBlocking();
    testAMalformedManifestDoesNotAbortAnUnrelatedCommit();
    testBadArgumentsFailCleanly();
    testAnInProgressPluginCannotRefuseUnrelatedCommits();
    testAMisaimedRootIsNotAPass();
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
