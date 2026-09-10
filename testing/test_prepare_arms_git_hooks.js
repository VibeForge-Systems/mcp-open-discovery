'use strict';

// THE MERGE BAR IS ARMED BY LOCAL GIT CONFIG, AND A CLONE DOES NOT CARRY IT.
//
// `core.hooksPath` is per-checkout config. It is never committed, so a fresh clone has it unset,
// git falls back to .git/hooks, and what lives there is `pre-commit.sample` — a sample, which
// does nothing. Every commit and push in that clone is ungated and git says so nowhere. This
// repository has already paid for the same class of failure once: on 2026-09-02 a stale
// core.hooksPath pointed at a worktree that had been deleted, and two commits landed ungated
// before anyone noticed. testing/test_gate_does_not_mutate_repo.js carries that story and guards
// the RESOLVED path.
//
// That guard runs inside test:ci. This one closes the window BEFORE anyone runs a suite, which is
// exactly when a fresh clone is most dangerous: `npm install` is the documented setup step, so
// `prepare` makes it the ONLY setup step.
//
// WHY THE GUARD INSIDE prepare IS LOAD-BEARING, which is the reason this file exists rather than
// a one-line script anyone could eyeball: `git config` outside a git repository exits 128 with
// "fatal: not in a git directory". npm runs `prepare` during `npm ci` as well as `npm install`,
// and docker/Dockerfile runs `npm ci` having copied ONLY package.json and package-lock.json —
// .git is excluded at .dockerignore:1. An unguarded `git config` there fails that RUN layer and
// breaks the image build outright. --ignore-scripts is not an escape: the same npm ci sets
// npm_config_build_from_source=true and needs lifecycle scripts for the native modules.
//
// So `prepare` has to do two things that look contradictory, and BOTH are asserted below: set the
// config where there is a repository, and succeed quietly where there is not. A test that pinned
// only the first would pass on a version that breaks every container build, which is the
// decorative version of this file.
//
// The command under test is READ OUT OF package.json rather than restated here. Restating it
// would let the two drift and leave this file pinning a string nothing runs.
//
// This binds nothing, touches no network, and runs entirely in throwaway directories under the
// system temp directory.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const HOOKS_REL = '.vibeforge/hooks';

/**
 * The ambient repository, scrubbed out of every git command and every fixture in this file.
 *
 * THIS SUITE RUNS INSIDE A GIT HOOK, and git exports GIT_DIR to every hook it invokes. Inherit
 * that into the fixture's `git init` below and git does not create a new repository — it
 * RE-INITIALISES the one GIT_DIR names, which under a worktree writes `bare = true` into the main
 * checkout's config and has damaged this repository before. The same reasoning and the same
 * remedy as testing/test_gitignore_covers_symlinks.js; read the long version there.
 *
 * GIT_CONFIG_GLOBAL and GIT_CONFIG_SYSTEM are pinned to /dev/null so an ambient global
 * core.hooksPath cannot reach a fixture and make the control below pass for the wrong reason.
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

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: isolatedEnv() });
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

/** Run the real `prepare` command string in `cwd`, the way npm would. */
function runPrepare(cwd, command) {
  return spawnSync(command, { cwd, shell: true, encoding: 'utf8', env: isolatedEnv() });
}

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `od-prepare-${label}-`));
}

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${name}\n       ${error.message}`);
  }
}

console.log('prepare arms git hooks without breaking container builds');

const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
const PREPARE = pkg.scripts && pkg.scripts.prepare;

check('package.json declares a prepare script', () => {
  assert.ok(PREPARE, 'package.json has no scripts.prepare, so `npm install` arms no hooks');
});

check("prepare points at this repository's own hooks directory, by relative path", () => {
  assert.ok(PREPARE.includes(HOOKS_REL), `scripts.prepare does not mention ${HOOKS_REL}: ${PREPARE}`);
  assert.ok(
    !/core\.hooksPath['"\s]+\//.test(PREPARE) && !/[A-Za-z]:\\/.test(PREPARE),
    'scripts.prepare sets an ABSOLUTE hooks path; an absolute path stops resolving the moment ' +
      'the checkout is moved or re-cloned, which is the failure this script exists to prevent',
  );
});

check(`${HOOKS_REL} actually holds the hooks the script points at`, () => {
  for (const name of ['pre-commit', 'pre-push']) {
    const hook = path.join(REPO_ROOT, HOOKS_REL, name);
    assert.ok(fs.existsSync(hook), `no ${name} at ${HOOKS_REL} — prepare would arm an empty directory`);
  }
});

// THE CONTAINER CASE. This is the assertion that would have caught an unguarded `git config`.
check('prepare succeeds where there is no .git (the docker/Dockerfile npm ci case)', () => {
  const dir = tempDir('nogit');
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fixture","version":"0.0.0"}\n');
    assert.ok(!fs.existsSync(path.join(dir, '.git')), 'fixture must not be a git checkout');

    const run = runPrepare(dir, PREPARE);
    assert.equal(
      run.status,
      0,
      `prepare exited ${run.status} with no .git present. docker/Dockerfile runs \`npm ci\` after ` +
        'copying only package.json and package-lock.json, so this exit code fails the image ' +
        `build. stderr: ${(run.stderr || '').trim()}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// THE DEVELOPER CASE, with its control. The control is what keeps the assertion honest: without
// it, a fixture that somehow already carried core.hooksPath would make this pass while prepare
// did nothing at all.
check('prepare sets core.hooksPath in a real checkout, and the fixture did not already have it', () => {
  const dir = tempDir('gitrepo');
  try {
    assert.equal(git(dir, ['init', '--quiet']).status, 0, 'fixture git init failed');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fixture","version":"0.0.0"}\n');

    const before = git(dir, ['config', '--get', 'core.hooksPath']);
    assert.equal(
      before.stdout,
      '',
      `control failed: the fresh fixture already has core.hooksPath="${before.stdout}", so the ` +
        'assertion below would pass without prepare doing anything',
    );

    const run = runPrepare(dir, PREPARE);
    assert.equal(run.status, 0, `prepare exited ${run.status} in a git checkout: ${run.stderr}`);

    const after = git(dir, ['config', '--get', 'core.hooksPath']);
    assert.equal(
      after.stdout,
      HOOKS_REL,
      `after prepare, core.hooksPath is "${after.stdout}" rather than "${HOOKS_REL}"`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall checks passed');
