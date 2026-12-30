'use strict';

// GIT HOOKS ARE ARMED BY A COMMAND A PERSON RUNS, NEVER BY INSTALLING DEPENDENCIES.
//
// `core.hooksPath` points git at .vibeforge/hooks, inside the working tree. From then on the next git
// command runs whatever hook files the checked-out branch holds, a contributor's branch included. So
// turning it on is a decision, `npm run hooks:install`, and `npm ci`, which also runs in CI and in the
// image build, leaves git's configuration alone. The `merge-bar` job checks every pull request either
// way.
//
// `core.hooksPath` is per-checkout configuration and is never committed. testing/
// test_gate_does_not_mutate_repo.js guards what it resolves to while the gate runs.
//
// The command under test is read out of package.json, so this file cannot pin a string nothing runs.
// It binds nothing, touches no network, and works in throwaway directories.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const HOOKS_REL = '.vibeforge/hooks';

/**
 * This suite runs inside a git hook, and git exports GIT_DIR to every hook. With that inherited,
 * `git init` below would re-initialise the repository GIT_DIR names instead of making a new one. The
 * global and system configuration are /dev/null so that an ambient core.hooksPath cannot reach a
 * fixture.
 */
function isolatedEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
}

const { scripts } = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'od-hooks-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

function checkout() {
  const dir = fs.mkdtempSync(path.join(TMP, 'clone-'));
  assert.equal(spawnSync('git', ['init', '--quiet'], { cwd: dir, env: isolatedEnv() }).status, 0);
  return dir;
}
function hooksPath(cwd) {
  const args = ['config', '--get', 'core.hooksPath'];
  return spawnSync('git', args, { cwd, encoding: 'utf8', env: isolatedEnv() }).stdout.trim();
}

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log(`  ok  ${name}`);
}

check('npm install in a clone leaves core.hooksPath unset', () => {
  const dir = checkout();
  // The real scripts and no dependencies, so npm runs every lifecycle script this package declares.
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.0.0', scripts }));
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const run = spawnSync(npm, ['install', '--offline', '--no-audit', '--no-fund'], {
    cwd: dir,
    encoding: 'utf8',
    env: isolatedEnv(),
    shell: process.platform === 'win32',
  });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.equal(hooksPath(dir), '');
});

check('no lifecycle script of the package touches git', () => {
  for (const name of ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare']) {
    assert.ok(!/git|hooks/i.test(scripts[name] || ''), `scripts.${name}: ${scripts[name]}`);
  }
});

check('no workflow arms the hooks', () => {
  const dir = path.join(REPO_ROOT, '.github', 'workflows');
  for (const name of fs.readdirSync(dir)) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, name), 'utf8'), /hooksPath|hooks:install/, name);
  }
});

check('npm run hooks:install arms the hooks this repository ships, by relative path', () => {
  const dir = checkout();
  assert.equal(hooksPath(dir), '', 'control: a fresh clone has none');
  const run = spawnSync(scripts['hooks:install'], { cwd: dir, shell: true, encoding: 'utf8', env: isolatedEnv() });
  assert.equal(run.status, 0, run.stderr);
  // Relative, so that it still resolves in a checkout that was moved.
  assert.equal(hooksPath(dir), HOOKS_REL);
  for (const name of ['pre-commit', 'pre-push']) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, HOOKS_REL, name)), `no ${name} at ${HOOKS_REL}`);
  }
});

console.log(`\ngit hooks: ${checks} checks passed`);
