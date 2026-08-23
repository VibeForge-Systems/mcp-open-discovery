'use strict';

// node_modules MUST BE IGNORED WHEN IT IS A SYMLINK, NOT ONLY WHEN IT IS A DIRECTORY.
//
// A .gitignore pattern with a TRAILING SLASH matches only a real directory. `node_modules/`
// therefore did not ignore a node_modules SYMLINK — and every git worktree in this repository
// symlinks node_modules to the main checkout's copy, because that is the documented setup step.
// The result: `git add -A` in a worktree staged the link as a mode 120000 blob whose content is
// the author's ABSOLUTE LOCAL PATH, in a public repository. It has already reached a commit once
// ("drop accidentally-staged node_modules symlink").
//
// WHY THIS IS A TEST AND NOT JUST A FIXED LINE, which is the transferable part: the trailing
// slash is not a typo, it is the form everyone writes from memory, and the next person to tidy
// the file will put it back. Nothing about the repository looks wrong when they do — the bug is
// invisible in a normal clone, where node_modules is a real directory and the slash is harmless.
// It only appears in a worktree, which is where the agents work and where nobody looks at
// .gitignore.
//
// WHY IT CANNOT QUIETLY STOP FAILING: the check below creates an actual SYMLINK. A test that
// created a directory would pass with the slash and without it, which is the decorative version
// of this test and is worse than no test at all. The directory case is asserted too, but only as
// the second half of a pair: together they pin BOTH directions, so neither restoring the slash
// nor deleting the entry outright can slip through.
//
// This binds nothing, touches no network, and runs entirely in a throwaway repository under the
// system temp directory.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const GITIGNORE = path.join(REPO_ROOT, '.gitignore');

/**
 * The ambient repository, scrubbed out of the environment of every git command in this file.
 *
 * THIS SUITE RUNS INSIDE A GIT HOOK, and git exports GIT_DIR to every hook it invokes (a commit
 * hook also gets GIT_INDEX_FILE). Inherit those into the fixture's `git init` below and git does
 * not create a new repository at all: it RE-INITIALISES the one GIT_DIR names.
 *
 * Under a WORKTREE that is catastrophic, and it is the confirmed cause of a bug that damaged this
 * repository four separate times. A worktree's GIT_DIR is `<main>/.git/worktrees/<name>`, which
 * has no work tree of its own, so the re-init concludes the repository is BARE and writes
 * `bare = true` into the COMMON config — the main checkout's .git/config. Every subsequent git
 * command in the main checkout then dies with `fatal: this operation must be run in a work tree`,
 * and a `git commit` issued in that window records nothing while the gate that ran before it
 * reports a clean pass. Reproduced end to end: export a worktree's GIT_DIR, run this file's
 * `git init` in a temp directory, and read `bare` out of the MAIN config afterwards.
 *
 * WHY THIS WAS MISSED TWICE. Run standalone the suite is harmless, because a plain shell exports
 * no GIT_*, so an isolated-clone experiment "clears" this file while the real hazard is untouched.
 * The environment IS the ingredient, which is why it has to be pinned here rather than trusted.
 * testing/test_plugin_integrity_freshness.js found the same hazard in its own fixtures and
 * defends against it the same way; this file simply never received the treatment.
 *
 * Every GIT_* is dropped rather than only the two that bite, and the config files are pinned to
 * /dev/null so that a global core.hooksPath or init.defaultBranch cannot reach a fixture either.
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

/**
 * A hook's GIT_DIR cannot reach the repository this suite runs in — asserted, not assumed.
 *
 * This is the regression test for the bug described above isolatedEnv(). It is asserted against a
 * SENTINEL repository rather than the real one, because a test that has to break this repository
 * in order to notice the breakage is not a test anyone can run twice.
 *
 * The sentinel is given a WORKTREE and it is the WORKTREE's git dir that gets exported, because
 * that is the shape that flips `bare` to true. A plain repository's git dir re-initialises to
 * `bare = false` and looks survivable; the worktree case is the one that takes the checkout down,
 * and pinning only the mild version would be the decorative form of this test.
 */
function testAHookGitDirCannotReachTheAmbientRepository() {
  const sentinel = fs.mkdtempSync(path.join(os.tmpdir(), 'gitignore-sentinel-'));
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE };
  try {
    const main = path.join(sentinel, 'main');
    fs.mkdirSync(main);
    const sgit = (cwd, args) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: isolatedEnv() });
    sgit(main, ['init', '--quiet']);
    fs.writeFileSync(path.join(main, 'keep.txt'), 'tracked content\n');
    sgit(main, ['add', '-A']);
    sgit(main, ['commit', '--quiet', '-m', 'sentinel']);
    const linked = path.join(sentinel, 'wt');
    sgit(main, ['worktree', 'add', '--quiet', '-b', 'probe', linked]);
    const worktreeGitDir = sgit(linked, ['rev-parse', '--absolute-git-dir']).trim();
    const mainConfig = path.join(main, '.git', 'config');
    assert.ok(
      !/^\s*bare\s*=\s*true/m.test(fs.readFileSync(mainConfig, 'utf8')),
      'the sentinel must start non-bare, or this proves nothing',
    );

    // Exactly what git hands a hook that fires inside a worktree. Everything below has to ignore it.
    process.env.GIT_DIR = worktreeGitDir;
    process.env.GIT_INDEX_FILE = path.join(worktreeGitDir, 'index');

    // The same call this file makes to build its fixture. With the scrub in place it creates a
    // repository in `victim`; without it, it re-initialises the sentinel through GIT_DIR.
    const victim = path.join(sentinel, 'victim');
    fs.mkdirSync(victim);
    execFileSync('git', ['init', '-q'], {
      cwd: victim,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: isolatedEnv(),
    });

    const after = fs.readFileSync(mainConfig, 'utf8');
    assert.ok(
      !/^\s*bare\s*=\s*true/m.test(after),
      'a fixture `git init` re-initialised the ambient repository through an inherited GIT_DIR and ' +
        'marked it BARE. Every git command in that checkout now fails with "this operation must be ' +
        'run in a work tree", and a commit issued in that window records nothing. Pass env: ' +
        `isolatedEnv() to every git call in this file. The sentinel config now reads:\n${after}`,
    );
    assert.ok(
      fs.existsSync(path.join(victim, '.git')),
      'the fixture git init must create a repository where it was told to, not somewhere else',
    );
    const status = sgit(main, ['status', '--porcelain']).trim();
    assert.equal(status, '', `the ambient repository was modified by a fixture:\n${status}`);
    console.log('  ok a hook-exported worktree GIT_DIR cannot reach the ambient repository');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(sentinel, { recursive: true, force: true });
  }
}

function main() {
  // git is not optional here: this test asserts a behaviour of git itself, so skipping when the
  // binary is missing would turn it into the silent no-op it exists to prevent. Anywhere this
  // repository is developed or gated, git is present — it is a git repository.
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    assert.fail('git is required to run this test — it asserts how git itself treats .gitignore');
  }

  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'gitignore-symlink-'));
  try {
    const repo = path.join(workspace, 'repo');
    fs.mkdirSync(repo);

    // A user's GLOBAL excludes file could ignore node_modules on its own and make every
    // assertion below pass no matter what this repository's .gitignore says. Point git at an
    // empty file so the only thing under test is the file under test.
    const noGlobalExcludes = path.join(workspace, 'empty-excludes');
    fs.writeFileSync(noGlobalExcludes, '');
    const git = (args) =>
      execFileSync('git', ['-c', `core.excludesFile=${noGlobalExcludes}`, ...args], {
        cwd: repo,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: isolatedEnv(),
      });

    git(['init', '-q']);

    // The REAL file, copied verbatim. Restating the pattern inline would test a copy of the rule
    // rather than the rule, and would keep passing after someone edited .gitignore.
    fs.copyFileSync(GITIGNORE, path.join(repo, '.gitignore'));

    // 1. THE REGRESSION THIS EXISTS FOR. A symlink, exactly as the worktree setup step creates it.
    const target = path.join(workspace, 'shared-node-modules');
    fs.mkdirSync(target);
    const link = path.join(repo, 'node_modules');
    fs.symlinkSync(target, link, 'dir');
    assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the fixture must be a symlink, or this proves nothing');

    const status = git(['status', '--porcelain']).trim();
    const untracked = status
      .split('\n')
      .filter(Boolean)
      .filter((line) => line.startsWith('??'))
      .map((line) => line.slice(3).trim());
    assert.ok(
      !untracked.includes('node_modules'),
      'a node_modules SYMLINK must be ignored, but git reports it as untracked, so `git add -A` in a ' +
        'worktree would stage the link (mode 120000, containing an absolute local path) into this ' +
        'PUBLIC repository. A .gitignore entry of `node_modules/` matches only a real directory; drop ' +
        `the trailing slash. git status said:\n${status}`,
    );
    console.log('  ok a node_modules symlink is ignored');

    // 2. THE OTHER DIRECTION. Deleting the entry, or narrowing it to symlinks only, would leave a
    // normal clone staging its whole dependency tree. On its own this assertion passes with the
    // trailing slash too — it is here to bound the fix, not to detect the bug.
    const realDir = path.join(repo, 'nested', 'node_modules');
    fs.mkdirSync(realDir, { recursive: true });
    fs.writeFileSync(path.join(realDir, 'package.json'), '{}\n');
    const stillIgnored = git(['status', '--porcelain']).trim();
    assert.ok(
      !stillIgnored.includes('node_modules/package.json'),
      `a real node_modules DIRECTORY must stay ignored. git status said:\n${stillIgnored}`,
    );
    console.log('  ok a real node_modules directory is still ignored');

    // 3. Nothing the repository actually tracks may be swept up by the pattern.
    // An inherited GIT_DIR overrides cwd for repository discovery, so under a hook this would
    // list the files of whatever repository the hook belongs to rather than REPO_ROOT — quietly
    // asserting against the wrong tree. Scrubbed, cwd means what it says.
    const tracked = execFileSync('git', ['ls-files'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: isolatedEnv(),
    })
      .split('\n')
      .filter((f) => /(^|\/)node_modules($|\/)/.test(f));
    assert.equal(tracked.length, 0, `the pattern would ignore tracked file(s): ${tracked.join(', ')}`);
    console.log('  ok no tracked file is caught by the pattern');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }

  testAHookGitDirCannotReachTheAmbientRepository();

  console.log('PASS test_gitignore_covers_symlinks');
}

try {
  main();
} catch (error) {
  console.error('FAIL test_gitignore_covers_symlinks');
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
