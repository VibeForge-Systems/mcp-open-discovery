'use strict';

// The policy suite lists are data, and this holds that shape honest.
//
// Two things are being protected.
//
// FIRST, the wiring. `npm run test:policy:<group>` used to be a single-line `&&`
// chain of `node testing/*.js`, and every branch that added a suite edited that
// one line — which is why four merges in one night needed a manual paste, each
// one a chance to drop a suite. The chain now lives in testing/suites/<group>.txt,
// one suite per line, marked `merge=union` in .gitattributes so two branches
// appending different suites merge with both kept. Checks (1)-(5) assert that
// arrangement is intact: nothing has crept back onto the package.json line, no
// list has drifted from the scripts that run it, and the union attribute — the
// part with no visible symptom when it goes missing — is still set.
//
// SECOND, the runner's behaviour. It USED to copy the `&&` chain it replaced and
// stop at the first failure, and that was the defect: `test_sandbox_child_ipc.js`
// is the 5th of sandbox's 20 suites, and with test:policy also chaining its five
// groups with `&&`, one red suite there left 27 of the 92 policy suites run and
// 65 unrun — 50 of them in groups that never started, so nothing was printed
// about them at all. The properties now asserted are: suites run in listed
// ORDER, the run CONTINUES past a failure, every failed suite is NAMED, and the
// exit STATUS is the FIRST failure's — including 128+N for a signal, the status
// `sh` would have reported. Stopping early is still available behind
// --fail-fast / VF_FAIL_FAST=1 and is tested as its own behaviour.
//
// Checks (6)-(9) drive the real runner end to end over throwaway fixtures,
// because asserting any of this against the 92 real suites would mean failing
// one on purpose. Check (10) drives the real `test:policy` script through `sh`
// against a recording `npm` shim, because that half of the defect lives in
// package.json rather than in the runner.
//
// Note for whoever changes this next: replacing a stop-at-first-failure test
// with a runs-everything test is the exact shape that goes vacuously green.
// Every assertion below was watched fail against a deliberately broken runner
// before it was trusted; do the same.
//
// This binds no ports and touches no network; it spawns short-lived node
// processes inside a temporary directory.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  readSuiteList,
  resolveSuitesForScript,
  suiteGroups,
  suiteListPath,
  TESTING_DIR,
} = require('./helpers/suite-list.js');

const REPO_ROOT = path.dirname(TESTING_DIR);
const RUNNER = path.join(TESTING_DIR, 'run-suites.js');
const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

// --- fixture helpers ---------------------------------------------------------

// A throwaway tree shaped like testing/: suites/<group>.txt beside the suites.
function makeTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-suite-lists-'));
  fs.mkdirSync(path.join(root, 'suites'));
  return root;
}

// Writes a fake suite that records that it ran, then exits as told.
function writeSuite(root, name, { exit = 0, signal = null } = {}) {
  const body = [
    "'use strict';",
    "require('node:fs').appendFileSync(process.env.SUITE_MARKER, __filename.split('/').pop() + '\\n');",
    signal
      ? `process.kill(process.pid, '${signal}');\nsetTimeout(() => process.exit(7), 2000);`
      : `process.exit(${exit});`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(root, name), body);
}

function writeList(root, group, lines) {
  fs.writeFileSync(path.join(root, 'suites', `${group}.txt`), `# fixture\n${lines.join('\n')}\n`);
}

// Runs the real runner against a fixture tree. Returns { status, out, ran }.
//
// VF_FAIL_FAST is deleted from the child's environment unless a case sets it.
// It is a real switch on the runner, so a developer who exported it in their own
// shell would otherwise silently turn the run-past-a-failure cases into
// stop-at-the-first-failure cases — and those cases would then pass for the
// wrong reason.
function runRunner(root, group, { args = [], env = {} } = {}) {
  const marker = path.join(root, 'ran.txt');
  fs.writeFileSync(marker, '');
  const childEnv = { ...process.env, SUITE_MARKER: marker };
  delete childEnv.VF_FAIL_FAST;
  Object.assign(childEnv, env);
  const result = spawnSync(process.execPath, [RUNNER, group, '--root', root, ...args], {
    encoding: 'utf8',
    env: childEnv,
  });
  return {
    status: result.status,
    signal: result.signal,
    out: `${result.stdout || ''}${result.stderr || ''}`,
    ran: fs
      .readFileSync(marker, 'utf8')
      .split('\n')
      .filter((line) => line !== ''),
  };
}

// --- checks ------------------------------------------------------------------

function checkScriptsAndListsAgree() {
  const groups = suiteGroups();
  const wired = [...(PKG.scripts['test:policy'] || '').matchAll(/npm run test:policy:([\w-]+)/g)].map((m) => m[1]);

  assert.deepEqual(
    [...wired].sort(),
    groups,
    'every suite list must be run by test:policy and every group test:policy runs must have a list',
  );

  for (const group of groups) {
    assert.equal(
      PKG.scripts[`test:policy:${group}`],
      `node testing/run-suites.js ${group}`,
      `test:policy:${group} must be exactly the runner on its list — the suites belong in ${path.relative(
        REPO_ROOT,
        suiteListPath(group),
      )}`,
    );
  }
  console.log(`  ok test:policy runs all ${groups.length} groups, each through the list runner`);
  return groups;
}

function checkNoSuiteNamedOnAScriptLine(groups) {
  for (const group of groups) {
    const body = PKG.scripts[`test:policy:${group}`];
    const inline = [...body.matchAll(/testing\/(test_[A-Za-z0-9._-]+\.js)/g)].map((m) => m[1]);
    assert.deepEqual(
      inline,
      [],
      `test:policy:${group} names ${inline.join(', ')} on the package.json line. That is the shared line ` +
        'every concurrent branch collides on — append the suite to its list file instead.',
    );
  }
  console.log('  ok no group script names a suite on the package.json line');
}

function checkListedSuitesExistAndAreDisjoint(groups) {
  const owner = new Map();
  let total = 0;
  for (const group of groups) {
    // readSuiteList is itself an assertion: it rejects a malformed line, a
    // duplicate (which a union merge can produce) and an empty list.
    const suites = readSuiteList(group);
    for (const suite of suites) {
      const file = path.join(TESTING_DIR, suite);
      assert.ok(
        fs.existsSync(file),
        `${path.relative(REPO_ROOT, suiteListPath(group))} names ${suite}, which does not exist in testing/`,
      );
      assert.ok(!owner.has(suite), `${suite} is listed in both ${owner.get(suite)} and ${group}; it would run twice`);
      owner.set(suite, group);
    }
    total += suites.length;
  }
  console.log(`  ok ${total} listed suites across ${groups.length} groups all exist and none is listed twice`);
  return owner;
}

function checkGateResolverSeesWhatRuns(owner) {
  // .vibeforge/gates.yaml's `security-suites-wired` check calls this same
  // resolver to decide whether a security suite would actually run. If it ever
  // returned something other than what the runner runs, that gate would be
  // asserting against a fiction.
  const resolved = [...resolveSuitesForScript(PKG, 'test:policy')].sort();
  assert.deepEqual(
    resolved,
    [...owner.keys()].sort(),
    'the resolver the wiring gate uses must return exactly the suites the runner will run',
  );
  console.log(`  ok the gate's resolver resolves test:policy to the same ${resolved.length} suites`);
}

function checkListsAreUnionMerged(groups) {
  const attributes = fs.readFileSync(path.join(REPO_ROOT, '.gitattributes'), 'utf8');
  const declared = /^testing\/suites\/\*\.txt\s+merge=union$/m.test(attributes);

  // The attribute as git actually resolves it, which is what a merge will use.
  // Falls back to the declaration above where git is unavailable.
  const sample = path.relative(REPO_ROOT, suiteListPath(groups[0]));
  const probe = spawnSync('git', ['check-attr', 'merge', '--', sample], { cwd: REPO_ROOT, encoding: 'utf8' });
  if (probe.status === 0) {
    assert.match(
      probe.stdout,
      /merge:\s*union/,
      `git does not apply merge=union to ${sample}. Without it two branches appending different suites ` +
        'conflict again — the exact failure these list files exist to remove.',
    );
  } else {
    assert.ok(declared, '.gitattributes must mark testing/suites/*.txt as merge=union');
  }
  assert.ok(declared, '.gitattributes must declare `testing/suites/*.txt merge=union`');
  console.log('  ok the suite lists are marked merge=union, so concurrent appends merge cleanly');
}

function checkRunnerRunsEveryListedSuiteInOrder() {
  const root = makeTree();
  try {
    // Deliberately not alphabetical: the runner must honour the list's order.
    writeSuite(root, 'b_first.js');
    writeSuite(root, 'a_second.js');
    writeSuite(root, 'c_third.js');
    writeList(root, 'demo', ['b_first.js', '', '# a comment', 'a_second.js', 'c_third.js']);

    const run = runRunner(root, 'demo');
    assert.equal(run.status, 0, `a group whose suites all pass must exit 0; got ${run.status}\n${run.out}`);
    assert.deepEqual(
      run.ran,
      ['b_first.js', 'a_second.js', 'c_third.js'],
      'the runner must run every listed suite, in the order the list gives',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('  ok the runner runs every listed suite, in list order');
}

// Two suites fail, with a passing one BETWEEN them and another AFTER them. The
// shape is deliberate: it makes "kept going" and "reported the first failure's
// status" two properties that one lazy implementation cannot satisfy at once.
// A runner that stops early gets `ran` wrong; a runner that keeps going but
// returns the LAST status gets 9 instead of 42 while `ran` still passes.
const MIXED_LIST = ['ok_before.js', 'boom.js', 'ok_middle.js', 'boom2.js', 'ok_last.js'];

function writeMixedTree() {
  const root = makeTree();
  writeSuite(root, 'ok_before.js');
  writeSuite(root, 'boom.js', { exit: 42 });
  writeSuite(root, 'ok_middle.js');
  writeSuite(root, 'boom2.js', { exit: 9 });
  writeSuite(root, 'ok_last.js');
  writeList(root, 'demo', MIXED_LIST);
  return root;
}

function checkRunnerRunsPastAFailure() {
  const root = writeMixedTree();
  try {
    const run = runRunner(root, 'demo');

    assert.deepEqual(
      run.ran,
      MIXED_LIST,
      'a failing suite must no longer truncate the group. When the runner stopped at the first ' +
        'failure, one red suite hid the state of every suite after it — 65 of the 92 policy ' +
        'suites when the 5th sandbox suite failed. Every listed suite must be started.',
    );
    assert.equal(
      run.status,
      42,
      `the runner must exit with the FIRST failing suite's status (42), not the last one's (9) ` +
        `and not a status of its own; got ${run.status}`,
    );

    // The names are the whole point of the change: a count told you nothing.
    assert.match(run.out, /boom\.js \(exit 42\)/, 'the report must name the first failed suite and its status');
    assert.match(run.out, /boom2\.js \(exit 9\)/, 'the report must name EVERY failed suite, not only the first');

    // ...and only the failures. The two assertions above are this one's control:
    // they prove the report was produced at all, so an empty `out` cannot make
    // this pass vacuously.
    assert.doesNotMatch(
      run.out,
      /ok_middle/,
      'the failure report must list only the suites that FAILED; a report that names every suite ' +
        'that ran is the unreadable output this change exists to replace',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('  ok the runner runs past a failure, names every failed suite, and exits with the first status');
}

// The behaviour the check above replaced is not gone, it is behind a flag — so
// it still needs a live test. If a mutation reds both this and the check above,
// the two are not independent and the fail-fast path is not really there.
function checkFailFastIsStillReachable() {
  const variants = [
    { label: '--fail-fast', args: ['--fail-fast'], env: {} },
    { label: 'VF_FAIL_FAST=1', args: [], env: { VF_FAIL_FAST: '1' } },
  ];

  for (const variant of variants) {
    const root = writeMixedTree();
    try {
      const run = runRunner(root, 'demo', { args: variant.args, env: variant.env });
      assert.deepEqual(
        run.ran,
        ['ok_before.js', 'boom.js'],
        `${variant.label} must stop at the first failing suite, the way the runner used to by default`,
      );
      assert.equal(run.status, 42, `${variant.label} must still exit with the failing suite's status`);
      assert.match(
        run.out,
        /3 later suite\(s\) not run/,
        `${variant.label} must say how many suites it skipped, so a truncated report is not mistaken ` +
          'for a complete one',
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  console.log(`  ok fail-fast is still reachable (${variants.length} ways) and truncates the run when asked`);
}

function checkRunnerReportsASignalLikeAShellDoes() {
  const root = makeTree();
  try {
    // `late_boom.js` exits 1 AFTER the signal, so 128+N has to beat a later
    // ordinary failure. Without it, a runner that returned the last failure's
    // status would pass the equality below by luck.
    writeSuite(root, 'killed.js', { signal: 'SIGTERM' });
    writeSuite(root, 'ok_after.js');
    writeSuite(root, 'late_boom.js', { exit: 1 });
    writeList(root, 'demo', ['killed.js', 'ok_after.js', 'late_boom.js']);
    const expected = 128 + os.constants.signals.SIGTERM;

    const run = runRunner(root, 'demo');
    assert.equal(
      run.status,
      expected,
      `a suite killed by SIGTERM must be reported as ${expected}, the status sh would report; got ${run.status}`,
    );
    assert.deepEqual(
      run.ran,
      ['killed.js', 'ok_after.js', 'late_boom.js'],
      'a signal-killed suite must not truncate the group either — it is a failure like any other, ' +
        'and the suites after it still have to be measured',
    );
    assert.match(run.out, new RegExp(`killed\\.js \\(exit ${expected}\\)`), 'the report must name the killed suite');

    const failFast = runRunner(root, 'demo', { args: ['--fail-fast'] });
    assert.equal(failFast.status, expected, `--fail-fast must report a signal as ${expected} too`);
    assert.deepEqual(
      failFast.ran,
      ['killed.js'],
      'under --fail-fast a signal-killed suite stops the run, like any other failure',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('  ok a signal-killed suite is reported as 128+N and does not truncate the group');
}

// The package.json end of the same defect. `test:policy` used to chain its five
// groups with `&&`, so a failing group aborted the four after it — which is how
// 50 of the 92 policy suites could go unrun with nothing printed about them.
//
// Asserted BEHAVIOURALLY rather than by matching the script text: the script is
// run through `sh` against a recording `npm` shim on PATH, so what is measured
// is which group scripts actually got invoked. A regex over the script body
// would pass for any string that happens to look right.
/**
 * Runs the REAL `test:policy` script from package.json against a shim `npm`, so the sequencing can
 * be driven without running 92 suites.
 *
 * TAKES A LIST OF FAILURES, NOT ONE, and that is the whole point of the shape. With a single
 * failing group no assertion here can tell a first-wins latch from a last-wins one: both exit with
 * the only code there was. `keep() { r=$1; }` passed this file green until a second failure was
 * added, while gates.yaml shipped the claim that the status is the FIRST failure's own.
 */
function runTestPolicyWithNpmShim({ failures }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-test-policy-'));
  const calls = path.join(dir, 'npm-calls.txt');
  fs.writeFileSync(calls, '');
  const shim = path.join(dir, 'npm');
  fs.writeFileSync(
    shim,
    [
      '#!/bin/sh',
      'echo "$*" >> "$NPM_CALLS"',
      // NPM_FAILURES is "<argv>=<code>;<argv>=<code>". Exit on the first entry that matches.
      'OLDIFS=$IFS; IFS=";"',
      'for pair in $NPM_FAILURES; do',
      '  IFS=$OLDIFS',
      '  [ "$*" = "${pair%%=*}" ] && exit "${pair##*=}"',
      '  IFS=";"',
      'done',
      'IFS=$OLDIFS',
      'exit 0',
      '',
    ].join('\n'),
  );
  fs.chmodSync(shim, 0o755);

  const result = spawnSync('sh', ['-c', PKG.scripts['test:policy']], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}${path.delimiter}${process.env.PATH}`,
      NPM_CALLS: calls,
      NPM_FAILURES: failures.map(([argv, code]) => `${argv}=${code}`).join(';'),
    },
  });
  const invoked = fs
    .readFileSync(calls, 'utf8')
    .split('\n')
    .filter((line) => line !== '');
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: result.status, invoked };
}

function checkTestPolicyDoesNotAbortOnAGroupFailure(groups) {
  const failed = runTestPolicyWithNpmShim({ failures: [['run test:policy:sandbox', 42]] });
  const notRun = groups.filter((group) => !failed.invoked.includes(`run test:policy:${group}`));
  assert.deepEqual(
    notRun,
    [],
    `test:policy did not run ${notRun.join(', ')} after the sandbox group failed. Chaining the groups ` +
      'with `&&` is what silently dropped 50 of the 92 policy suites from the bar — sequence them and ' +
      "keep the first failure's status instead.",
  );
  assert.equal(
    failed.status,
    42,
    `test:policy must still exit with the first failing group's status (42); got ${failed.status}`,
  );

  // FIRST-WINS, WHICH THE SINGLE-FAILURE CASE ABOVE CANNOT SEE. With one failing group, a
  // first-wins latch and a last-wins assignment produce the same number, so `keep() { r=$1; }`
  // satisfied every assertion in this file while gates.yaml claimed the opposite. Two groups fail
  // here, with different codes, and the FIRST one's status is what must come out.
  const twoFailed = runTestPolicyWithNpmShim({
    failures: [
      ['run test:policy:sandbox', 42],
      ['run test:policy:contract', 9],
    ],
  });
  assert.equal(
    twoFailed.status,
    42,
    `with sandbox (42) failing before contract (9), test:policy must exit 42 — the FIRST failure's ` +
      `status. Got ${twoFailed.status}. 9 means keep() is last-wins, which contradicts what ` +
      `.vibeforge/gates.yaml tells a reader this check does.`,
  );
  const stillNotRun = groups.filter((group) => !twoFailed.invoked.includes(`run test:policy:${group}`));
  assert.deepEqual(stillNotRun, [], `two failing groups must still not stop the rest: ${stillNotRun.join(', ')}`);

  // CONTROL FOR THAT ASSERTION. If only the LATER group fails, the status must be ITS code — 9,
  // not 42. Without this, asserting 42 above would also pass against an implementation that
  // hardcoded the sandbox group's status, or that always reported the earliest group whether it
  // failed or not.
  const lateOnly = runTestPolicyWithNpmShim({ failures: [['run test:policy:contract', 9]] });
  assert.equal(
    lateOnly.status,
    9,
    `when only the LAST group fails, its status (9) must be the one reported; got ${lateOnly.status}. ` +
      `42 would mean the check above is passing for the wrong reason.`,
  );

  // CONTROL. A failed BUILD must still abort before any group runs: continuing
  // past a group failure must not have turned into continuing past anything.
  const build = runTestPolicyWithNpmShim({ failures: [['run build:ts', 3]] });
  const ranAnyway = groups.filter((group) => build.invoked.includes(`run test:policy:${group}`));
  assert.deepEqual(
    ranAnyway,
    [],
    `test:policy ran ${ranAnyway.join(', ')} after the build failed. Groups run against whatever ` +
      'dist-ts happened to be lying around are measuring the wrong tree.',
  );
  assert.equal(build.status, 3, `a failed build must abort test:policy with its own status; got ${build.status}`);

  console.log(`  ok test:policy runs all ${groups.length} groups past a failure, and still aborts on a failed build`);
}

function checkRunnerRefusesAnUnusableList() {
  const cases = [
    {
      name: 'a group with no list file',
      setup: (root) => writeList(root, 'other', ['ok.js']),
      group: 'demo',
      expect: /no suite list for group "demo"/,
    },
    {
      name: 'a line that is not a bare suite filename',
      setup: (root) => writeList(root, 'demo', ['../outside.js']),
      group: 'demo',
      expect: /is not a suite filename/,
    },
    {
      name: 'the same suite listed twice',
      setup: (root) => writeList(root, 'demo', ['ok.js', 'ok.js']),
      group: 'demo',
      expect: /listed twice/,
    },
    {
      name: 'a list with no suites in it',
      setup: (root) => writeList(root, 'demo', ['# everything was removed']),
      group: 'demo',
      expect: /lists no suites/,
    },
  ];

  for (const testCase of cases) {
    const root = makeTree();
    try {
      writeSuite(root, 'ok.js');
      testCase.setup(root);
      const run = runRunner(root, testCase.group);
      assert.notEqual(run.status, 0, `${testCase.name} must fail the run rather than quietly running nothing`);
      assert.match(run.out, testCase.expect, `${testCase.name} must say what is wrong with the list`);
      assert.deepEqual(run.ran, [], `${testCase.name} must not run any suite`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  console.log(`  ok the runner refuses an unusable list (${cases.length} shapes) instead of running nothing`);
}

function main() {
  const groups = checkScriptsAndListsAgree();
  checkNoSuiteNamedOnAScriptLine(groups);
  const owner = checkListedSuitesExistAndAreDisjoint(groups);
  checkGateResolverSeesWhatRuns(owner);
  checkListsAreUnionMerged(groups);

  checkRunnerRunsEveryListedSuiteInOrder();
  checkRunnerRunsPastAFailure();
  checkFailFastIsStillReachable();
  checkRunnerReportsASignalLikeAShellDoes();
  checkRunnerRefusesAnUnusableList();
  checkTestPolicyDoesNotAbortOnAGroupFailure(groups);

  console.log('PASS test_policy_suite_lists');
}

try {
  main();
} catch (error) {
  console.error('FAIL test_policy_suite_lists');
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
