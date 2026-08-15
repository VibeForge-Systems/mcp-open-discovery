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
// SECOND, the runner's behaviour, which has to match the `&&` chain it replaced:
// suites run in listed ORDER, the run STOPS at the first failure, and the exit
// STATUS is the failing suite's own — including 128+N for a signal. Those three
// are what .vibeforge/gate.sh reads as pass or fail. Check (6) drives the real
// runner end to end over throwaway fixtures, because asserting them against the
// 52 real suites would mean failing one on purpose.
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
function runRunner(root, group) {
  const marker = path.join(root, 'ran.txt');
  fs.writeFileSync(marker, '');
  const result = spawnSync(process.execPath, [RUNNER, group, '--root', root], {
    encoding: 'utf8',
    env: { ...process.env, SUITE_MARKER: marker },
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

function checkRunnerStopsAtTheFirstFailure() {
  const root = makeTree();
  try {
    writeSuite(root, 'ok_before.js');
    writeSuite(root, 'boom.js', { exit: 42 });
    writeSuite(root, 'ok_after.js');
    writeList(root, 'demo', ['ok_before.js', 'boom.js', 'ok_after.js']);

    const run = runRunner(root, 'demo');
    assert.deepEqual(
      run.ran,
      ['ok_before.js', 'boom.js'],
      'the runner must stop at the first failing suite, exactly as `a && b && c` does; ' +
        'a suite listed after a failure must not run',
    );
    assert.equal(
      run.status,
      42,
      `the runner must exit with the failing suite's own status (42), not a status of its own; got ${run.status}`,
    );
    assert.match(run.out, /boom\.js/, 'the failure message must name the suite that failed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log("  ok the runner stops at the first failure and exits with that suite's status");
}

function checkRunnerReportsASignalLikeAShellDoes() {
  const root = makeTree();
  try {
    writeSuite(root, 'killed.js', { signal: 'SIGTERM' });
    writeSuite(root, 'ok_after.js');
    writeList(root, 'demo', ['killed.js', 'ok_after.js']);

    const run = runRunner(root, 'demo');
    const expected = 128 + os.constants.signals.SIGTERM;
    assert.equal(
      run.status,
      expected,
      `a suite killed by SIGTERM must be reported as ${expected}, the status sh would report; got ${run.status}`,
    );
    assert.deepEqual(run.ran, ['killed.js'], 'a signal-killed suite must stop the run like any other failure');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('  ok a signal-killed suite is reported as 128+N and stops the run');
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
  checkRunnerStopsAtTheFirstFailure();
  checkRunnerReportsASignalLikeAShellDoes();
  checkRunnerRefusesAnUnusableList();

  console.log('PASS test_policy_suite_lists');
}

try {
  main();
} catch (error) {
  console.error('FAIL test_policy_suite_lists');
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
