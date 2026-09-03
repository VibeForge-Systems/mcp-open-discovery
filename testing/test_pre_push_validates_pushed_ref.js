'use strict';

// .vibeforge/hooks/pre-push must REFUSE a push whose content refs are not HEAD.
//
// WHY THIS EXISTS. The merge bar validates the WORKING TREE. The hook ends in
// `exec "$ROOT/.vibeforge/gate.sh"`, the gate runs `npm run test:ci`, and test:ci reads whatever is
// checked out. Nothing in the hook checks out, archives or otherwise materialises the object being
// pushed — `git grep -nE 'git (checkout|worktree|stash|archive|read-tree)' .vibeforge/hooks/pre-push`
// returns nothing. So `git push origin X` from a worktree sitting on Y validates Y and reports the
// result as though it had judged X: sixteen checks green, saying nothing about what left the machine.
//
// It had never bitten, because pushing `main` from the main worktree is correct by construction. It
// became reachable when this repository started running multi-worktree agent sessions — four
// worktrees on four branches, at which point pushing from the wrong directory is the DEFAULT hazard.
// Observed 2026-09-02: pushing docs/security-truth-pass from the main worktree started a full
// test:ci against main.
//
// WHY THIS TEST DRIVES REAL `git push` AND NOT THE HOOK BODY. testing/test_core_bare_sentinel.js
// exercises these same hooks with a helper that spawns `bash <hookpath>` directly, and its own
// header records what that cost: a branch unreachable through git greened for months, because
// running the body proves the body works, not that git ever reaches it. The property here is
// "a push is refused", and only a push can demonstrate it. So every case below runs `git push`
// against a real bare remote and asserts the REMOTE REF STATE, not merely an exit code.
//
// THE STUB GATE. Each fixture repo gets its own `.vibeforge/gate.sh` that prints a marker and exits
// 0. That is what makes the control meaningful: a push that is ALLOWED must reach the gate, and the
// marker is the evidence it did. Without it, "the push failed" cannot be distinguished from "the
// push was refused for the reason under test".

const assert = require('assert');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const HOOKS_DIR = path.join(REPO_ROOT, '.vibeforge', 'hooks');
const GATE_MARKER = 'STUB-GATE-REACHED';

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
function cleanup() {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
process.on('exit', cleanup);

// EVERY SPAWNED GIT MUST BE BLIND TO THE AMBIENT REPOSITORY, and in this suite that is not
// hygiene — it is the difference between a fixture and a wrecked checkout. `GIT_DIR` OVERRIDES
// `cwd`: measured, `cwd=<empty dir>` with `GIT_DIR=<repo>/.git` resolves to that repo, not the
// directory. And git exports `GIT_DIR` to hooks whenever the push comes FROM A LINKED WORKTREE
// (measured: a plain repo's pre-push sees only GIT_EDITOR/GIT_EXEC_PATH/GIT_PREFIX; a linked
// worktree's also sees GIT_DIR=<repo>/.git/worktrees/<name>).
//
// So without this scrub, running under the very gate this suite guards turned every fixture
// `git init` / `commit` / `checkout` into a write against the live worktree — observed
// 2026-09-02: the branch ref was moved to a fixture commit named "first", HEAD was left on the
// fixture's `sidebranch`, and the fixture's stub gate.sh overwrote the real one. It passed
// standalone the whole time, because a shell exports no GIT_DIR.
//
// The irony is the point: this suite exists because multi-worktree pushes are the hazard, and it
// was itself unsafe in exactly that case. Same idiom as testing/test_core_bare_sentinel.js.
function isolatedEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return { ...env, ...extra };
}

function git(cwd, args, options = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: isolatedEnv(),
    ...options,
  }).trim();
}

/**
 * A repository whose hooks are THIS repository's real hooks, with a stub gate so an allowed push
 * finishes in milliseconds and announces that it got that far.
 *
 * Two branches are built deliberately: `main` at HEAD, and `sidebranch` at a DIFFERENT commit. The
 * whole point is a push of a ref that is not the checked-out one, so the fixture has to contain a
 * ref that genuinely differs — a second branch pointing at the same commit would prove nothing.
 */
function makeFixture(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `vf-prepush-${label}-`));
  tempRoots.push(root);
  const work = path.join(root, 'work');
  const remote = path.join(root, 'remote.git');

  fs.mkdirSync(work);
  git(work, ['init', '--quiet', '--initial-branch=main']);
  git(work, ['config', 'user.email', 'test@example.invalid']);
  git(work, ['config', 'user.name', 'Pre-push Fixture']);
  git(work, ['config', 'commit.gpgsign', 'false']);

  // The real hooks, unmodified. If this pointed at a copy, the suite would be testing a copy.
  git(work, ['config', 'core.hooksPath', HOOKS_DIR]);

  const stubGate = path.join(work, '.vibeforge', 'gate.sh');
  fs.mkdirSync(path.dirname(stubGate), { recursive: true });
  fs.writeFileSync(stubGate, `#!/usr/bin/env bash\necho "${GATE_MARKER}"\nexit 0\n`, { mode: 0o755 });

  fs.writeFileSync(path.join(work, 'a.txt'), 'one\n');
  git(work, ['add', '-A']);
  git(work, ['commit', '--quiet', '-m', 'first']);

  // sidebranch gets its own commit, then main moves on, so the two SHAs cannot coincide.
  git(work, ['checkout', '--quiet', '-b', 'sidebranch']);
  fs.writeFileSync(path.join(work, 'b.txt'), 'side\n');
  git(work, ['add', '-A']);
  git(work, ['commit', '--quiet', '-m', 'side']);
  git(work, ['checkout', '--quiet', 'main']);
  fs.writeFileSync(path.join(work, 'c.txt'), 'main moves\n');
  git(work, ['add', '-A']);
  git(work, ['commit', '--quiet', '-m', 'second']);

  execFileSync('git', ['init', '--bare', '--quiet', remote], {
    stdio: 'ignore',
    env: isolatedEnv(),
  });
  git(work, ['remote', 'add', 'origin', remote]);

  const headSha = git(work, ['rev-parse', 'HEAD']);
  const sideSha = git(work, ['rev-parse', 'sidebranch']);
  assert.notStrictEqual(headSha, sideSha, 'fixture is useless if both branches point at one commit');

  return { work, remote, headSha, sideSha };
}

function push(work, args) {
  const result = spawnSync('git', ['push', ...args], {
    cwd: work,
    encoding: 'utf8',
    env: isolatedEnv(),
  });
  return {
    status: result.status,
    output: `${result.stdout || ''}${result.stderr || ''}`,
  };
}

function remoteHas(remote, ref) {
  const listed = execFileSync('git', ['ls-remote', '--heads', remote, ref], {
    encoding: 'utf8',
    env: isolatedEnv(),
  });
  return listed.trim().length > 0;
}

console.log('test_pre_push_validates_pushed_ref: the bar must not report on a tree it did not test');

// CONTROL. Pushing the branch that IS HEAD must be allowed through to the gate. Without this row a
// hook that refused EVERY push would satisfy every other assertion in this file.
check('CONTROL — pushing the checked-out branch reaches the gate and lands', () => {
  const f = makeFixture('control');
  const r = push(f.work, ['origin', 'main']);
  assert.strictEqual(r.status, 0, `expected the push to succeed, got ${r.status}:\n${r.output}`);
  assert.ok(r.output.includes(GATE_MARKER), `the push must reach the gate — marker missing:\n${r.output}`);
  assert.ok(remoteHas(f.remote, 'main'), 'main should exist on the remote after an allowed push');
});

check('a push of a ref that is not HEAD is REFUSED, and does not reach the gate', () => {
  const f = makeFixture('mismatch');
  const r = push(f.work, ['origin', 'sidebranch']);
  assert.notStrictEqual(r.status, 0, `expected refusal, got success:\n${r.output}`);
  assert.ok(/validates the WORKING TREE/.test(r.output), `refusal must name the reason:\n${r.output}`);
  assert.ok(
    !r.output.includes(GATE_MARKER),
    `the gate must NOT run — refusing after paying for the bar defeats the point:\n${r.output}`,
  );
});

check('the refusal actually blocks the push — the ref does not appear on the remote', () => {
  const f = makeFixture('blocked');
  push(f.work, ['origin', 'sidebranch']);
  assert.ok(
    !remoteHas(f.remote, 'sidebranch'),
    'sidebranch reached the remote despite the refusal — the hook is advisory, not a gate',
  );
});

check('the message names the offending ref and the HEAD it disagrees with', () => {
  const f = makeFixture('message');
  const r = push(f.work, ['origin', 'sidebranch']);
  assert.ok(r.output.includes(f.sideSha), `must name the pushed sha ${f.sideSha}:\n${r.output}`);
  assert.ok(r.output.includes(f.headSha), `must name HEAD ${f.headSha}:\n${r.output}`);
  assert.ok(/git worktree list/.test(r.output), `must say how to fix it:\n${r.output}`);
});

// A mixed push is the case a per-ref check could plausibly get wrong: one ref agrees with HEAD, one
// does not. The bar can only have validated the first, so the push must still be refused.
check('a mixed push containing one good and one bad ref is refused', () => {
  const f = makeFixture('mixed');
  const r = push(f.work, ['origin', 'main', 'sidebranch']);
  assert.notStrictEqual(r.status, 0, `expected refusal for the mixed push:\n${r.output}`);
  assert.ok(!remoteHas(f.remote, 'sidebranch'), 'sidebranch must not land');
  assert.ok(!remoteHas(f.remote, 'main'), 'git refuses the whole push, so main must not land either');
});

// REGRESSION GUARD. The deletion-only shortcut predates this check and skips the bar entirely. A
// deletion carries the null SHA, which must not be mistaken for a ref that disagrees with HEAD.
check('REGRESSION — a deletion-only push still short-circuits and is not refused', () => {
  const f = makeFixture('deletion');
  assert.strictEqual(push(f.work, ['origin', 'main']).status, 0, 'setup push should succeed');
  const before = push(f.work, ['origin', 'sidebranch:sidebranch', '--force']);
  assert.notStrictEqual(before.status, 0, 'setup: sidebranch push should still be refused');

  // Put a deletable ref on the remote the honest way: from a clone whose HEAD is that branch.
  const clone = path.join(path.dirname(f.work), 'clone');
  execFileSync('git', ['clone', '--quiet', f.remote, clone], {
    stdio: 'ignore',
    env: isolatedEnv(),
  });
  git(clone, ['config', 'user.email', 'test@example.invalid']);
  git(clone, ['config', 'user.name', 'Pre-push Fixture']);
  git(clone, ['checkout', '--quiet', '-b', 'doomed']);
  fs.writeFileSync(path.join(clone, 'd.txt'), 'doomed\n');
  git(clone, ['add', '-A']);
  git(clone, ['commit', '--quiet', '-m', 'doomed']);
  git(clone, ['config', 'core.hooksPath', HOOKS_DIR]);
  const stubGate = path.join(clone, '.vibeforge', 'gate.sh');
  fs.mkdirSync(path.dirname(stubGate), { recursive: true });
  fs.writeFileSync(stubGate, `#!/usr/bin/env bash\necho "${GATE_MARKER}"\nexit 0\n`, { mode: 0o755 });
  assert.strictEqual(push(clone, ['origin', 'doomed']).status, 0, 'setup: doomed should land');

  const deletion = push(clone, ['origin', '--delete', 'doomed']);
  assert.strictEqual(deletion.status, 0, `a deletion must be allowed:\n${deletion.output}`);
  assert.ok(
    /deletion-only push/.test(deletion.output),
    `the deletion shortcut must be what allowed it:\n${deletion.output}`,
  );
  assert.ok(
    !deletion.output.includes(GATE_MARKER),
    'a deletion must not pay for the bar — that is what the shortcut is for',
  );
  assert.ok(!remoteHas(f.remote, 'doomed'), 'doomed should be gone from the remote');
});

// REGRESSION GUARD FOR THIS SUITE'S OWN BLAST RADIUS.
//
// Everything above builds throwaway repositories and pushes between them. None of that is worth
// anything if the git commands land somewhere else, and for eight days they could: see isolatedEnv
// above for the mechanism. A suite that corrupts the checkout it runs inside is a worse failure
// than the one it was written to catch, so the isolation is asserted rather than assumed.
//
// A DECOY, not the real repository. Pointing GIT_DIR at this repository to prove the fixtures
// cannot reach it would be betting the checkout on the assertion being right.
function makeDecoy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-prepush-decoy-'));
  tempRoots.push(dir);
  git(dir, ['init', '--quiet', '--initial-branch=main']);
  git(dir, ['config', 'user.email', 'decoy@example.invalid']);
  git(dir, ['config', 'user.name', 'Decoy']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(dir, 'untouched.txt'), 'do not move me\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '--quiet', '-m', 'decoy']);
  return dir;
}

/** HEAD, the checked-out branch, every ref and the worktree — the four things the incident moved. */
function decoyState(dir) {
  return [
    git(dir, ['rev-parse', 'HEAD']),
    git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(dir, ['for-each-ref', '--format=%(refname) %(objectname)']),
    git(dir, ['status', '--porcelain']),
  ].join('|');
}

check('REGRESSION — an inherited GIT_DIR cannot steer a fixture into the ambient repository', () => {
  const decoy = makeDecoy();
  const pristine = decoyState(decoy);

  // CONTROL FOR THE CONTROL. "The decoy did not change" proves nothing unless decoyState() can
  // see a change at all. This is the exact shape the fixtures used to run: a git command from a
  // foreign cwd, steered somewhere else entirely by an inherited GIT_DIR.
  execFileSync('git', ['branch', 'vf-canary'], {
    cwd: os.tmpdir(),
    stdio: 'ignore',
    env: { ...process.env, GIT_DIR: path.join(decoy, '.git'), GIT_WORK_TREE: decoy },
  });
  assert.notStrictEqual(
    decoyState(decoy),
    pristine,
    'decoyState() cannot see a ref move, so it could not have caught the real incident either',
  );
  git(decoy, ['branch', '-D', 'vf-canary']);
  assert.strictEqual(decoyState(decoy), pristine, 'control failed to restore the decoy');

  // THE ACTUAL PROPERTY. With GIT_DIR and GIT_WORK_TREE exported exactly as git exports them to a
  // hook run from a linked worktree, a full fixture build and a refused push must leave the decoy
  // byte-identical — and must still refuse.
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  process.env.GIT_DIR = path.join(decoy, '.git');
  process.env.GIT_WORK_TREE = decoy;
  let refused;
  try {
    const f = makeFixture('envleak');
    refused = push(f.work, ['origin', 'sidebranch']);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  assert.notStrictEqual(refused.status, 0, `the refusal must survive an inherited GIT_DIR:\n${refused.output}`);
  assert.strictEqual(
    decoyState(decoy),
    pristine,
    'a fixture reached the ambient repository — this is the 2026-09-02 incident reproducing',
  );
});

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('all pre-push pushed-ref checks passed');
