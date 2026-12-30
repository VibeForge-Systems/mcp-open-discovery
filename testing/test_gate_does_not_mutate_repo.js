'use strict';

// THE MERGE BAR MUST NOT WRITE TO THE REPOSITORY IT IS MEASURING.
//
// WHY THIS EXISTS. On 2026-09-02, pushing a branch from a linked worktree ran the bar, and the bar
// moved that worktree's branch ref to a fixture commit, left HEAD on a fixture branch and
// overwrote .vibeforge/gate.sh with a stub. The cause was one suite building git fixtures with
// `cwd` and an inherited environment: GIT_DIR OVERRIDES cwd, and git hands GIT_DIR to a hook
// whenever the operation comes from a linked worktree. That suite was fixed. This one exists
// because fixing the suite fixed one file, and the next suite to spawn git can reintroduce it.
//
// So both guards live in the HOOKS, ahead of the gate, and this asserts them:
//
//   1. ISOLATION. The hooks unset every GIT_* name before invoking the bar, so nothing downstream
//      — check, script or suite — can be steered back at this checkout by the environment.
//   2. INTEGRITY. The hooks snapshot HEAD, the checked-out branch, every local ref and the
//      worktree, run the bar, and refuse if any of it moved, WHATEVER the gate reported. That is
//      the general guard: it catches any check or suite that writes here, including by a route
//      nobody has thought of.
//
// THE GUARDS ARE IN THE HOOKS AND NOT IN gate.sh DELIBERATELY. gate.sh carries "Part of
// vibeforge-gate. Regenerate or extend via the `vibeforge-gate` skill" — a regeneration would take
// guards living there with it, silently. The hooks are this repository's own.
//
// EVERY CASE DRIVES A REAL `git push` OR `git commit` AND ASSERTS THE OUTCOME, not the hook body.
// testing/test_core_bare_sentinel.js records what asserting the body costs: a branch unreachable
// through git greened for months. Two of the checks below are structural, and they are the two
// where a real invocation cannot see the difference — an `exec` that skips the after-check leaves
// no trace in a passing run, which is exactly why it is worth pinning in the text.

const assert = require('assert');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const HOOKS_DIR = path.join(REPO_ROOT, '.vibeforge', 'hooks');
const BEGIN = '# --- BEGIN merge-bar isolation ---';
const END = '# --- END merge-bar isolation ---';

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
process.on('exit', () => {
  for (const dir of tempRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// The rule this file is here to defend, applied to this file. See the block in the hooks.
function isolatedEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return { ...env, ...extra };
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: isolatedEnv(),
  }).trim();
}

function run(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: isolatedEnv() });
  return { status: result.status, output: `${result.stdout || ''}${result.stderr || ''}` };
}

/**
 * A repository with a LINKED WORKTREE, because that is the only shape in which git exports GIT_DIR
 * to a hook — the whole hazard. Operations are driven from the linked worktree, never the primary.
 *
 * `hooksPath` selects whose hooks run: this repository's real ones for the cases under test, or a
 * throwaway recorder for the control that establishes the hazard is real.
 */
function makeFixture(label, hooksPath) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `vf-gate-mutate-${label}-`));
  tempRoots.push(root);
  const primary = path.join(root, 'primary');
  const linked = path.join(root, 'linked');
  const remote = path.join(root, 'remote.git');

  fs.mkdirSync(primary);
  git(primary, ['init', '--quiet', '--initial-branch=main']);
  git(primary, ['config', 'user.email', 'test@example.invalid']);
  git(primary, ['config', 'user.name', 'Gate Fixture']);
  git(primary, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(primary, 'tracked.txt'), 'original\n');
  git(primary, ['add', '-A']);
  git(primary, ['commit', '--quiet', '-m', 'first']);

  git(primary, ['worktree', 'add', '--quiet', '-b', 'work', linked]);
  git(linked, ['config', 'core.hooksPath', hooksPath]);
  execFileSync('git', ['init', '--bare', '--quiet', remote], { stdio: 'ignore', env: isolatedEnv() });
  git(linked, ['remote', 'add', 'origin', remote]);

  return { root, primary, linked, remote };
}

/** Install a stub gate in the linked worktree. `body` is bash, run in place of the real bar. */
function stubGate(fixture, body) {
  const file = path.join(fixture.linked, '.vibeforge', 'gate.sh');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
}

function remoteSha(fixture, ref) {
  const listed = execFileSync('git', ['ls-remote', '--heads', fixture.remote, ref], {
    encoding: 'utf8',
    env: isolatedEnv(),
  });
  return listed.trim().split('\t')[0] || '';
}

console.log('test_gate_does_not_mutate_repo: the bar must not write to what it measures');

// ---------------------------------------------------------------------------------------------
// CONTROL FOR EVERYTHING BELOW. "The gate saw no GIT_DIR" means nothing unless git would in fact
// have handed it one. This measures that on the git actually installed here, with a throwaway hook
// that only records, so a future git that stops exporting GIT_DIR turns this row red rather than
// quietly making the isolation check vacuous.
// ---------------------------------------------------------------------------------------------
check('CONTROL — git DOES export GIT_DIR to a hook driven from a linked worktree', () => {
  const recorder = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-gate-recorder-'));
  tempRoots.push(recorder);
  const seen = path.join(recorder, 'seen.txt');
  fs.writeFileSync(
    path.join(recorder, 'pre-push'),
    `#!/usr/bin/env bash\nenv | sed -n 's/^\\(GIT_[A-Za-z0-9_]*\\)=.*/\\1/p' | sort > ${seen}\nexit 1\n`,
    { mode: 0o755 },
  );

  const f = makeFixture('hazard', recorder);
  run(f.linked, ['push', 'origin', 'work']);
  const names = fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8').trim().split('\n') : [];
  assert.ok(
    names.includes('GIT_DIR'),
    `git no longer exports GIT_DIR to a linked-worktree hook; the isolation checks below would ` +
      `prove nothing. Saw: ${JSON.stringify(names)}`,
  );
});

// ---------------------------------------------------------------------------------------------
// GUARD 1 — ISOLATION
// ---------------------------------------------------------------------------------------------
check('the real hooks hand the bar an environment with NO GIT_* names at all', () => {
  const f = makeFixture('isolation', HOOKS_DIR);
  const seen = path.join(f.root, 'gate-env.txt');
  stubGate(f, `env | sed -n 's/^\\(GIT_[A-Za-z0-9_]*\\)=.*/\\1/p' | sort > ${seen}\nexit 0`);

  const r = run(f.linked, ['push', 'origin', 'work']);
  assert.strictEqual(r.status, 0, `the push should have been allowed:\n${r.output}`);
  const leaked = fs.readFileSync(seen, 'utf8').trim();
  assert.strictEqual(
    leaked,
    '',
    `the bar was handed git environment names, any of which can steer a child git back at this ` +
      `checkout:\n${leaked}`,
  );
});

// ---------------------------------------------------------------------------------------------
// GUARD 2 — INTEGRITY. Three mutation shapes, because they fail through different fields of the
// snapshot: a ref move, a HEAD move, and a dirtied worktree. Each gate below exits 0 and claims to
// have passed, which is the case that matters — a gate that fails is refused by the gate.
// ---------------------------------------------------------------------------------------------
check('CONTROL — a bar that changes nothing is allowed through, and the ref lands', () => {
  const f = makeFixture('benign', HOOKS_DIR);
  stubGate(f, 'echo BENIGN-GATE\nexit 0');

  const r = run(f.linked, ['push', 'origin', 'work']);
  assert.strictEqual(r.status, 0, `a clean bar must not be refused:\n${r.output}`);
  assert.ok(r.output.includes('BENIGN-GATE'), `the bar must actually run:\n${r.output}`);
  assert.strictEqual(
    remoteSha(f, 'work'),
    git(f.linked, ['rev-parse', 'work']),
    'the branch should have reached the remote',
  );
});

check('a bar that MOVES A REF but reports success is refused, and names the ref', () => {
  const f = makeFixture('refmove', HOOKS_DIR);
  stubGate(f, 'git branch hostile-branch >/dev/null 2>&1 || true\necho GATE-CLAIMS-PASS\nexit 0');

  const r = run(f.linked, ['push', 'origin', 'work']);
  assert.notStrictEqual(r.status, 0, `expected a refusal:\n${r.output}`);
  assert.ok(/CHANGED THIS REPOSITORY/.test(r.output), `the refusal must say why:\n${r.output}`);
  assert.ok(
    r.output.includes('hostile-branch'),
    `the refusal must name what moved, or it cannot be acted on:\n${r.output}`,
  );
  assert.ok(
    r.output.includes('GATE-CLAIMS-PASS'),
    `the gate really did report success — without that this proves only that a failing gate is ` +
      `refused, which was never in doubt:\n${r.output}`,
  );
});

check('the refusal BLOCKS: nothing reaches the remote after a mutating bar', () => {
  const f = makeFixture('blocked', HOOKS_DIR);
  stubGate(f, 'git branch hostile-branch >/dev/null 2>&1 || true\nexit 0');

  run(f.linked, ['push', 'origin', 'work']);
  assert.strictEqual(
    remoteSha(f, 'work'),
    '',
    'the branch reached the remote despite the refusal — the guard is advisory, not a gate',
  );
});

check('a bar that DIRTIES THE WORKTREE is refused too', () => {
  const f = makeFixture('dirty', HOOKS_DIR);
  stubGate(f, 'echo "clobbered" > tracked.txt\nexit 0');

  const r = run(f.linked, ['push', 'origin', 'work']);
  assert.notStrictEqual(r.status, 0, `a bar that edits a tracked file must be refused:\n${r.output}`);
  assert.ok(r.output.includes('tracked.txt'), `the refusal must name the dirtied file:\n${r.output}`);
});

check('a bar that edits an ALREADY-MODIFIED tracked file is still refused', () => {
  const f = makeFixture('redirty', HOOKS_DIR);
  stubGate(f, 'echo "from the bar" > tracked.txt\nexit 0');

  // Dirty it BEFORE the bar runs. `git status` reports THAT a file differs from HEAD, never HOW,
  // so this file reads as ' M' both before and after — the status letters alone cannot tell the
  // two states apart, and only the content hash in the snapshot can.
  fs.writeFileSync(path.join(f.linked, 'tracked.txt'), 'edited by a human first\n');

  const r = run(f.linked, ['push', 'origin', 'work']);
  assert.notStrictEqual(
    r.status,
    0,
    `the bar overwrote a file that was already modified and was not caught — the snapshot is ` +
      `reading status letters rather than content:\n${r.output}`,
  );
  assert.strictEqual(
    fs.readFileSync(path.join(f.linked, 'tracked.txt'), 'utf8'),
    'from the bar\n',
    'fixture is not exercising the case it claims: the bar did not actually rewrite the file',
  );
});

check('a bar that writes GIT CONFIG is refused — the field that actually did the damage', () => {
  const f = makeFixture('config', HOOKS_DIR);
  stubGate(f, 'git config user.name "Fixture Identity" >/dev/null 2>&1 || true\nexit 0');

  const r = run(f.linked, ['push', 'origin', 'work']);
  assert.notStrictEqual(r.status, 0, `a bar that rewrites config must be refused:\n${r.output}`);
  assert.ok(/user\.name/.test(r.output), `the refusal must name the config key that moved:\n${r.output}`);
});

// THE ONE GUARD THAT CANNOT LIVE IN THE HOOKS, because it is about whether the hooks run at all.
//
// On 2026-09-02 the fixtures wrote `core.hooksPath` into this repository, pointing at one
// worktree's hook directory. It kept working while that worktree existed — same files — and went
// silent the moment the worktree was deleted after its branch merged. git does not warn when
// core.hooksPath names a directory that is not there; it simply runs no hook. Two commits landed
// ungated before anyone noticed, and nothing in the tree would ever have said so.
//
// Arming the hooks is opt-in (`npm run hooks:install`), so a checkout with no core.hooksPath, CI's
// included, is not broken: nothing in it claims to be gated. A path that IS set has to lead to the
// hooks this repository tracks. A bar that removes the setting is caught by the config snapshot above.
function assertHookWiring(configured) {
  if (!configured) return 'not armed';
  const resolved = path.resolve(REPO_ROOT, configured);

  assert.ok(
    fs.existsSync(resolved),
    `core.hooksPath is "${configured}", which resolves to ${resolved} — that directory does not ` +
      `exist, so git is running NO hooks and every commit and push here is ungated, silently.`,
  );

  for (const name of ['pre-commit', 'pre-push']) {
    const live = path.join(resolved, name);
    assert.ok(fs.existsSync(live), `no ${name} hook at ${resolved} — commits/pushes are ungated`);
    assert.strictEqual(
      fs.readFileSync(live, 'utf8'),
      fs.readFileSync(path.join(HOOKS_DIR, name), 'utf8'),
      `the ${name} git actually runs (${live}) is not the one this repository tracks. A stale ` +
        `copy gates against a bar nobody is maintaining.`,
    );
  }
  return 'armed';
}

check("this repository's hook wiring, when armed, resolves to its own .vibeforge/hooks", () => {
  const configured = spawnSync('git', ['config', '--get', 'core.hooksPath'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: isolatedEnv(),
  }).stdout.trim();
  console.log(`  hooks of this checkout: ${assertHookWiring(configured)}`);
});

// The same assertion on each state, so that its verdict does not depend on how this checkout is set up.
check('a hooks path that is missing, empty or stale is refused, and an unset one is not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-hook-wiring-'));
  try {
    assert.strictEqual(assertHookWiring(''), 'not armed');
    assert.strictEqual(assertHookWiring('.vibeforge/hooks'), 'armed');
    assert.throws(() => assertHookWiring(path.join(dir, 'gone')), /running NO hooks/);
    assert.throws(() => assertHookWiring(dir), /no pre-commit hook/);
    fs.copyFileSync(path.join(HOOKS_DIR, 'pre-commit'), path.join(dir, 'pre-commit'));
    fs.writeFileSync(path.join(dir, 'pre-push'), '#!/bin/sh\nexit 0\n');
    assert.throws(() => assertHookWiring(dir), /not the one this repository tracks/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check('the guard covers pre-commit as well as pre-push', () => {
  const f = makeFixture('commit', HOOKS_DIR);
  stubGate(f, 'git branch hostile-branch >/dev/null 2>&1 || true\nexit 0');

  fs.writeFileSync(path.join(f.linked, 'tracked.txt'), 'changed\n');
  const r = run(f.linked, ['commit', '--quiet', '-am', 'should be refused']);
  assert.notStrictEqual(r.status, 0, `the commit should have been refused:\n${r.output}`);
  assert.ok(/CHANGED THIS REPOSITORY/.test(r.output), `same refusal, commit stage:\n${r.output}`);
});

// ---------------------------------------------------------------------------------------------
// STRUCTURE. These two are the failures a passing run cannot show you.
// ---------------------------------------------------------------------------------------------
check('both hooks carry the isolation block, byte-identical', () => {
  const blocks = ['pre-push', 'pre-commit'].map((name) => {
    const text = fs.readFileSync(path.join(HOOKS_DIR, name), 'utf8');
    const from = text.indexOf(BEGIN);
    const to = text.indexOf(END);
    assert.notStrictEqual(from, -1, `${name} has lost the isolation block entirely`);
    assert.notStrictEqual(to, -1, `${name} has lost the end of the isolation block`);
    return text.slice(from, to + END.length);
  });
  assert.strictEqual(
    blocks[0],
    blocks[1],
    'the hooks have drifted apart — one of them is being maintained and the other is not',
  );
});

check('neither hook `exec`s the gate, which would skip the after-check silently', () => {
  for (const name of ['pre-push', 'pre-commit']) {
    const text = fs.readFileSync(path.join(HOOKS_DIR, name), 'utf8');
    assert.ok(
      !/^\s*exec\s+"\$ROOT\/\.vibeforge\/gate\.sh"/m.test(text),
      `${name} execs gate.sh. The hook is REPLACED by the gate at that point, so the integrity ` +
        `snapshot after it never runs and every check above passes while guarding nothing.`,
    );
    assert.ok(
      /vf_run_gate\s*\|\|\s*vf_gate_rc=\$\?/.test(text),
      `${name} no longer runs the gate through vf_run_gate with its status captured`,
    );
  }
});

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('all merge-bar isolation and repository-integrity checks passed');
