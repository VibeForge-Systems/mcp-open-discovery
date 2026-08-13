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
    const tracked = execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' })
      .split('\n')
      .filter((f) => /(^|\/)node_modules($|\/)/.test(f));
    assert.equal(
      tracked.length,
      0,
      `the pattern would ignore tracked file(s): ${tracked.join(', ')}`,
    );
    console.log('  ok no tracked file is caught by the pattern');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }

  console.log('PASS test_gitignore_covers_symlinks');
}

try {
  main();
} catch (error) {
  console.error('FAIL test_gitignore_covers_symlinks');
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
