'use strict';

// The two guards that sit at the top of .vibeforge/hooks/pre-commit and pre-push, under test.
//
// THE DEFECT THEY CLOSE. Something on the dev box intermittently sets `core.bare=true` in the
// repository config. Three occurrences, each repaired by hand. The dangerous presentation was
// 2026-08-16: a `git commit` recorded NOTHING while the pre-commit gate ran and reported PASS.
// The same flag has swallowed a `git pull`. The tell is `fatal: this operation must be run in a
// work tree` — which is also, exactly, what `git rev-parse --show-toplevel` starts saying, and
// that is the FIRST thing both hooks used to do. So the broken state took the hooks out with it.
//
// Nobody has ever caught the writer. Only a bare-flavoured init/clone or an explicit
// `git config core.bare true` writes that key, so the sentinel does two things: it repairs the
// flag (which kills the silent empty-commit failure mode outright) and it appends one timestamped
// forensic line naming $GIT_DIR, the cwd and the process ancestry that were live at the moment it
// found the repository bare. The next flip arrives with evidence attached instead of a shrug.
//
// The second guard is unrelated except in file: a pre-push that ran the FULL merge bar for a
// DELETION-ONLY push (measured 2026-08-19 — deleting four already-merged branches started the
// whole ci-suite). Both live in the hook files, so both are asserted here.
//
// WHAT THIS FILE ASSERTS:
//   1. Run against a repository whose core.bare is true, each hook repairs it, writes a forensic
//      line that names the cwd, and STILL REACHES the gate — proving the sentinel runs before the
//      `--show-toplevel` that the broken state refuses to answer.
//   2. The forensic line carries the fields it promises: timestamp, $GIT_DIR, resolved git dir,
//      the hook that caught it, and the parent process with its command line.
//   3. A healthy repository is neither repaired nor logged — the log records incidents, not
//      commits.
//   3b. The forensic line keeps the promise its own comment makes: no argv shape that carries a
//      secret — any-case `KEY=value`, `--flag value`, `--flag=value`, an auth header, url
//      userinfo — reaches the log with its value intact, and the file is not group-readable.
//   4. A push whose every local ref is the null SHA skips the bar; a push carrying content, a
//      mixed push, a malformed ref line and an empty ref list all still run it.
//   5. The log path is gitignored, because it names local paths and local pids in a public repo.
//   6. The sentinel is byte-identical in both hooks, and sits ahead of --show-toplevel in each.
//   7. Running this suite does not touch the repository it runs inside — every case works in a
//      throwaway repo under the OS temp dir, and the ambient config is compared before and after.
//
// FIXTURES ARE SYNTHETIC. The throwaway repositories are `git init`-ed empty trees with a stub
// gate; no real host, address, key or credential is read, copied or written anywhere.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const HOOKS_DIR = path.join(REPO, '.vibeforge', 'hooks');
const PRE_COMMIT = path.join(HOOKS_DIR, 'pre-commit');
const PRE_PUSH = path.join(HOOKS_DIR, 'pre-push');
const LOG_RELATIVE = path.join('.vibeforge', 'core-bare-sentinel.log');

const REAL_SHA = 'a'.repeat(40);
const NULL_SHA = '0'.repeat(40);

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

// Every spawned git must be blind to the ambient repository. An exported GIT_DIR / GIT_INDEX_FILE
// / GIT_WORK_TREE would point a fixture's `git config` straight at the real checkout — and this
// suite deliberately writes core.bare=true, which is the one value that must never land there.
function isolatedEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  delete env.VF_CORE_BARE_LOG;
  // Let bash derive PWD from getcwd() rather than inheriting this process's.
  delete env.PWD;
  delete env.OLDPWD;
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    ...extra,
  };
}

function git(cwd, args, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: isolatedEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!allowFailure && result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Fixture: a throwaway repository laid out like this one — .vibeforge/hooks plus a stub gate that
// records the fact it was reached. NEVER the real repository: this fixture sets core.bare=true.
// ---------------------------------------------------------------------------------------------

const GATE_MARKER = 'gate-ran';

function makeScratchRepo({ bare = false } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'core-bare-sentinel-')));
  tempRoots.push(dir);
  git(dir, ['init', '-q']);

  fs.mkdirSync(path.join(dir, '.vibeforge', 'hooks'), { recursive: true });
  fs.copyFileSync(PRE_COMMIT, path.join(dir, '.vibeforge', 'hooks', 'pre-commit'));
  fs.copyFileSync(PRE_PUSH, path.join(dir, '.vibeforge', 'hooks', 'pre-push'));

  const gate = path.join(dir, '.vibeforge', 'gate.sh');
  fs.writeFileSync(gate, `#!/usr/bin/env bash\ntouch "${path.join(dir, GATE_MARKER)}"\nexit 0\n`);
  fs.chmodSync(gate, 0o755);

  if (bare) git(dir, ['config', '--local', 'core.bare', 'true']);
  return dir;
}

function runHook(dir, hookName, { input = '', env = {} } = {}) {
  return spawnSync('bash', [path.join(dir, '.vibeforge', 'hooks', hookName)], {
    cwd: dir,
    encoding: 'utf8',
    env: isolatedEnv(env),
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function coreBare(dir) {
  const result = git(dir, ['config', '--local', '--get', 'core.bare'], { allowFailure: true });
  return result.status === 0 ? result.stdout.trim() : null;
}

function gateRan(dir) {
  return fs.existsSync(path.join(dir, GATE_MARKER));
}

function logLines(dir) {
  const file = path.join(dir, LOG_RELATIVE);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '');
}

function pushLine(localRef, localSha, remoteRef, remoteSha) {
  return `${localRef} ${localSha} ${remoteRef} ${remoteSha}\n`;
}

// ---------------------------------------------------------------------------------------------
// 1 + 2. The sentinel repairs, records, and lets the hook carry on.
// ---------------------------------------------------------------------------------------------

function testPreCommitRepairsAndRecords() {
  const dir = makeScratchRepo({ bare: true });
  assert.equal(coreBare(dir), 'true', 'fixture precondition: the throwaway repo starts bare');

  const result = runHook(dir, 'pre-commit');

  assert.equal(result.status, 0, `pre-commit exited ${result.status}: ${result.stderr}`);
  assert.equal(coreBare(dir), 'false', 'core.bare was not repaired to false');
  assert.ok(gateRan(dir), 'the hook never reached the gate — the sentinel did not run first');

  const lines = logLines(dir);
  assert.equal(lines.length, 1, `expected exactly one forensic line, got ${lines.length}`);
  const line = lines[0];
  assert.match(line, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z /, 'line is not timestamped');
  assert.ok(line.includes('core.bare=true REPAIRED'), `line does not name the incident: ${line}`);
  assert.ok(line.includes('hook=pre-commit'), `line does not name the hook: ${line}`);
  assert.ok(line.includes(`cwd=${dir}`), `line does not name the cwd (${dir}): ${line}`);
  assert.ok(
    result.stderr.includes('core.bare was TRUE'),
    'a silent repair is a repair nobody notices — expected a warning on stderr',
  );
}

function testPrePushRepairsAndRecords() {
  const dir = makeScratchRepo({ bare: true });
  const result = runHook(dir, 'pre-push', {
    input: pushLine('refs/heads/main', REAL_SHA, 'refs/heads/main', NULL_SHA),
  });

  assert.equal(result.status, 0, `pre-push exited ${result.status}: ${result.stderr}`);
  assert.equal(coreBare(dir), 'false', 'core.bare was not repaired to false');
  assert.ok(gateRan(dir), 'the hook never reached the gate — the sentinel did not run first');

  const lines = logLines(dir);
  assert.equal(lines.length, 1, `expected exactly one forensic line, got ${lines.length}`);
  assert.ok(lines[0].includes('hook=pre-push'), `line does not name the hook: ${lines[0]}`);
  assert.ok(lines[0].includes(`cwd=${dir}`), `line does not name the cwd (${dir}): ${lines[0]}`);
}

function testForensicLineCarriesGitDirAndAncestry() {
  const dir = makeScratchRepo({ bare: true });

  // No GIT_DIR exported: the field must still be present, and must say so rather than vanish.
  runHook(dir, 'pre-commit');
  const unset = logLines(dir)[0];
  assert.ok(unset.includes('GIT_DIR=<unset>'), `expected GIT_DIR=<unset>, got: ${unset}`);
  assert.ok(unset.includes(`git_dir=${path.join(dir, '.git')}`), `resolved git dir missing from: ${unset}`);

  // A stray exported GIT_DIR is a prime suspect for the flip, so it must be recorded verbatim.
  const second = makeScratchRepo({ bare: true });
  const gitDir = path.join(second, '.git');
  runHook(second, 'pre-commit', { env: { GIT_DIR: gitDir } });
  const recorded = logLines(second)[0];
  assert.ok(recorded.includes(`GIT_DIR=${gitDir}`), `exported GIT_DIR not recorded: ${recorded}`);

  // The parent of the hook is this node process; its command line names the interpreter. That is
  // the field that will one day name whatever is really doing this.
  const ancestry = recorded.slice(recorded.indexOf('ancestry='));
  assert.match(ancestry, /ancestry=\d+:\S/, `no parent pid + command line in: ${recorded}`);
  assert.ok(ancestry.includes(String(process.pid)), `the spawning pid is not in: ${ancestry}`);
}

// REGRESSION. The first cut of the sentinel turned NULs into spaces and left everything else
// alone — so a parent whose argv contained a newline (every `bash -c <script>` has one) wrote an
// incident across a dozen lines, and the log stopped being readable, or countable, at all. Whether
// it happened depended on who launched the commit, which is the worst kind of intermittent.
function testTheRecordSurvivesANewlineInTheAncestryCommandLine() {
  const dir = makeScratchRepo({ bare: true });
  const hook = path.join(dir, '.vibeforge', 'hooks', 'pre-commit');
  // The trailing `exit $?` matters: bash exec's away when `-c` holds a single simple command, and
  // an exec'd wrapper is not the hook's parent any more.
  const wrapper = ['# a parent command line', '# spread over', '# several lines', 'bash "$0"', 'exit $?'].join('\n');

  const result = spawnSync('bash', ['-c', wrapper, hook], {
    cwd: dir,
    encoding: 'utf8',
    env: isolatedEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  assert.equal(result.status, 0, `pre-commit exited ${result.status}: ${result.stderr}`);
  const lines = logLines(dir);
  assert.equal(lines.length, 1, `one incident must be one line, got ${lines.length}: ${lines}`);
  assert.ok(
    lines[0].includes('a parent command line'),
    `the newline-bearing parent was not recorded at all: ${lines[0]}`,
  );
}

// REGRESSION. The sentinel's own comment promises the log is "not somewhere to write down a
// token", and the first cut did not keep that promise. Its scrubber was case-sensitive
// (`[Tt]oken`, `[Pp]assword`, ...) and handled only `key=value`, so the DOMINANT real-world shape
// went through untouched: ALL-CAPS env assignments (`VAR=val cmd`, `env VAR=val cmd`,
// `bash -c 'TOKEN=x git commit'` all put one straight into argv) and every space-separated flag.
// That matters more than an ordinary leak because pasting this file into a public issue is the
// file's entire stated purpose.
//
// FIXTURES ARE SYNTHETIC. The values below are placeholder strings generated for this test. They
// are not credentials, are not derived from any, and grant access to nothing.
const SCRUB_PLACEHOLDER = 'PLACEHOLDER-NOT-A-SECRET';
const SCRUB_MARKER = 'forensic-marker-keep-me';
const SCRUB_SHAPES = [
  { label: 'lowercase key=value assignment', text: 'lowercase_token=VALUE' },
  { label: 'ALL-CAPS env assignment', text: 'GITHUB_TOKEN=VALUE' },
  { label: 'ALL-CAPS password assignment', text: 'PASSWORD=VALUE' },
  { label: 'ALL-CAPS multi-word assignment', text: 'AWS_SECRET_ACCESS_KEY=VALUE' },
  { label: 'flag carrying =value', text: '--api-key=VALUE' },
  { label: 'space-separated --token flag', text: '--token VALUE' },
  { label: 'space-separated --password flag', text: '--password VALUE' },
  { label: 'authorization header', text: 'Authorization: Bearer VALUE' },
  { label: 'url userinfo', text: 'https://user:VALUE@example.invalid/r.git' },
];

function testTheForensicLineIsNotSomewhereToWriteDownAToken() {
  const dir = makeScratchRepo({ bare: true });
  const hook = path.join(dir, '.vibeforge', 'hooks', 'pre-commit');

  // Each shape gets its own placeholder so a failure names the shape that leaked. They ride in as
  // shell comments: inert to bash, but every byte of them is in the parent process argv, which is
  // exactly what the sentinel reads out of /proc and writes to the log.
  const shapes = SCRUB_SHAPES.map((shape, index) => ({
    ...shape,
    value: `${SCRUB_PLACEHOLDER}-${String(index + 1).padStart(2, '0')}`,
  }));
  const wrapper = [
    `# ${SCRUB_MARKER}`,
    ...shapes.map((shape) => `# ${shape.text.replace('VALUE', shape.value)}`),
    'bash "$0"',
    'exit $?',
  ].join('\n');

  const result = spawnSync('bash', ['-c', wrapper, hook], {
    cwd: dir,
    encoding: 'utf8',
    env: isolatedEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  assert.equal(result.status, 0, `pre-commit exited ${result.status}: ${result.stderr}`);

  const lines = logLines(dir);
  assert.equal(lines.length, 1, `one incident must be one line, got ${lines.length}`);
  const line = lines[0];

  // Guard against a false green: if the ancestry was never captured at all, nothing could leak
  // and every assertion below would pass for the wrong reason.
  assert.ok(line.includes(SCRUB_MARKER), 'the parent argv was never recorded, so this proves nothing');
  assert.ok(line.includes('<redacted>'), `nothing was redacted at all: ${line}`);

  for (const shape of shapes) {
    assert.equal(
      line.includes(shape.value),
      false,
      `${shape.label} (${shape.text}) landed in the forensic log verbatim`,
    );
  }

  // Over-redaction is the intended bias, but it must stop short of erasing the evidence. The
  // program names and the auth SCHEME are not credentials and have to stay readable, or the log
  // no longer names the suspect it exists to name.
  assert.ok(line.includes('Authorization: Bearer <redacted>'), `the auth scheme was eaten: ${line}`);
  assert.ok(line.includes('bash'), `the ancestry no longer names the program that ran: ${line}`);
}

// The log quotes argv, and argv is where secrets ride. Under the default umask it was created
// 0664 — group-readable and group-WRITABLE, so a second account on the box could both read the
// forensics and forge them.
function testTheForensicLogIsNotReadableByTheRestOfTheBox() {
  if (process.platform === 'win32') return; // POSIX mode bits are not meaningful here.

  const dir = makeScratchRepo({ bare: true });
  runHook(dir, 'pre-commit');
  const mode = fs.statSync(path.join(dir, LOG_RELATIVE)).mode & 0o777;
  assert.equal(mode & 0o077, 0, `the forensic log is mode ${mode.toString(8)}, readable outside the owner`);

  // A log an older hook already left at 0664 must be tightened, not left as it was found.
  const stale = makeScratchRepo({ bare: true });
  const staleLog = path.join(stale, LOG_RELATIVE);
  fs.mkdirSync(path.dirname(staleLog), { recursive: true });
  fs.writeFileSync(staleLog, '');
  fs.chmodSync(staleLog, 0o664);
  runHook(stale, 'pre-commit');
  const repaired = fs.statSync(staleLog).mode & 0o777;
  assert.equal(repaired & 0o077, 0, `a pre-existing 0664 log stayed at ${repaired.toString(8)}`);
}

function testHealthyRepositoryIsNeitherRepairedNorLogged() {
  const dir = makeScratchRepo();
  // `git init` writes core.bare=false itself, so the healthy value is 'false', not absent.
  const before = coreBare(dir);
  const result = runHook(dir, 'pre-commit');

  assert.equal(result.status, 0, `pre-commit exited ${result.status}: ${result.stderr}`);
  assert.ok(gateRan(dir), 'the gate did not run on a healthy repository');
  assert.equal(
    logLines(dir).length,
    0,
    'the sentinel logged on a healthy repository — the log records incidents, not commits',
  );
  assert.equal(coreBare(dir), before, 'the sentinel rewrote core.bare on a healthy repository');
  assert.equal(
    result.stderr.includes('core.bare was TRUE'),
    false,
    'the sentinel warned about a repository that was never bare',
  );
}

// ---------------------------------------------------------------------------------------------
// 4. The deletion-only shortcut, and the four cases that must NOT take it.
// ---------------------------------------------------------------------------------------------

function testDeletionOnlyPushSkipsTheBar() {
  const dir = makeScratchRepo();
  const result = runHook(dir, 'pre-push', {
    input:
      pushLine('(delete)', NULL_SHA, 'refs/heads/gone-a', REAL_SHA) +
      pushLine('(delete)', NULL_SHA, 'refs/heads/gone-b', REAL_SHA),
  });

  assert.equal(result.status, 0, `pre-push exited ${result.status}: ${result.stderr}`);
  assert.equal(gateRan(dir), false, 'the merge bar ran for a push that carries no content');
  assert.ok(result.stdout.includes('deletion-only push'), `the skip must say why it skipped: ${result.stdout}`);
}

function testPushWithContentStillRunsTheBar() {
  const dir = makeScratchRepo();
  const result = runHook(dir, 'pre-push', {
    input: pushLine('refs/heads/main', REAL_SHA, 'refs/heads/main', NULL_SHA),
  });

  assert.equal(result.status, 0, `pre-push exited ${result.status}: ${result.stderr}`);
  assert.ok(gateRan(dir), 'the merge bar was skipped for a push that carries content');
}

function testMixedPushStillRunsTheBar() {
  const dir = makeScratchRepo();
  const result = runHook(dir, 'pre-push', {
    input:
      pushLine('(delete)', NULL_SHA, 'refs/heads/gone', REAL_SHA) +
      pushLine('refs/heads/main', REAL_SHA, 'refs/heads/main', NULL_SHA),
  });

  assert.equal(result.status, 0, `pre-push exited ${result.status}: ${result.stderr}`);
  assert.ok(gateRan(dir), 'a push containing one deletion and one update skipped the bar');
}

function testMalformedRefLineIsNotMistakenForADeletion() {
  const dir = makeScratchRepo();
  const result = runHook(dir, 'pre-push', { input: 'refs/heads/main\n' });

  assert.equal(result.status, 0, `pre-push exited ${result.status}: ${result.stderr}`);
  assert.ok(gateRan(dir), 'a ref line with no sha was read as a deletion and skipped the bar');
}

function testEmptyRefListStillRunsTheBar() {
  const dir = makeScratchRepo();
  const result = runHook(dir, 'pre-push', { input: '' });

  assert.equal(result.status, 0, `pre-push exited ${result.status}: ${result.stderr}`);
  assert.ok(gateRan(dir), 'a push with no ref lines at all must not be read as a deletion');
}

// ---------------------------------------------------------------------------------------------
// 5 + 6 + 7. The log is ignored, the sentinel does not drift, the real repo is untouched.
// ---------------------------------------------------------------------------------------------

function testTheForensicLogIsGitignored() {
  const result = spawnSync('git', ['check-ignore', '-q', LOG_RELATIVE], {
    cwd: REPO,
    encoding: 'utf8',
    env: isolatedEnv(),
  });
  assert.equal(
    result.status,
    0,
    `${LOG_RELATIVE} is not gitignored — it names local paths and pids in a public repository`,
  );
}

function sentinelBlock(file) {
  const text = fs.readFileSync(file, 'utf8');
  const begin = text.indexOf('# --- BEGIN core.bare sentinel');
  const end = text.indexOf('# --- END core.bare sentinel ---');
  assert.notEqual(begin, -1, `${path.basename(file)} has no core.bare sentinel`);
  assert.notEqual(end, -1, `${path.basename(file)} has no sentinel END marker`);
  assert.ok(end > begin, `${path.basename(file)} has its sentinel markers out of order`);
  return { block: text.slice(begin, end), text, begin };
}

function testBothHooksCarryTheSameSentinelFirst() {
  const commit = sentinelBlock(PRE_COMMIT);
  const push = sentinelBlock(PRE_PUSH);
  assert.equal(commit.block, push.block, 'the two hooks carry sentinels that have drifted apart');

  for (const { name, parsed } of [
    { name: 'pre-commit', parsed: commit },
    { name: 'pre-push', parsed: push },
  ]) {
    const toplevel = parsed.text.indexOf('ROOT="$(git rev-parse --show-toplevel)"');
    assert.notEqual(toplevel, -1, `${name} no longer computes ROOT the way this test assumes`);
    assert.ok(
      parsed.begin < toplevel,
      `${name} asks for --show-toplevel before the sentinel — the broken state kills the hook`,
    );
  }
}

function testTheAmbientRepositoryIsNeverTouched(before) {
  const after = git(REPO, ['config', '--local', '--get', 'core.bare'], { allowFailure: true });
  const value = after.status === 0 ? after.stdout.trim() : null;
  assert.equal(value, before, 'this suite changed core.bare on the repository it is running in');
}

function main() {
  console.log('test_core_bare_sentinel: the hook guards for the intermittent core.bare flip');

  const ambient = git(REPO, ['config', '--local', '--get', 'core.bare'], { allowFailure: true });
  const ambientBefore = ambient.status === 0 ? ambient.stdout.trim() : null;

  try {
    check('pre-commit repairs core.bare, records it, and still reaches the gate', testPreCommitRepairsAndRecords);
    check('pre-push repairs core.bare, records it, and still reaches the gate', testPrePushRepairsAndRecords);
    check(
      'the forensic line carries $GIT_DIR, the resolved git dir and the process ancestry',
      testForensicLineCarriesGitDirAndAncestry,
    );
    check(
      'one incident is one line even when a parent command line contains newlines',
      testTheRecordSurvivesANewlineInTheAncestryCommandLine,
    );
    check(
      'the forensic line is not somewhere to write down a token, in any argv shape',
      testTheForensicLineIsNotSomewhereToWriteDownAToken,
    );
    check('the forensic log is not readable by the rest of the box', testTheForensicLogIsNotReadableByTheRestOfTheBox);
    check('a healthy repository is neither repaired nor logged', testHealthyRepositoryIsNeitherRepairedNorLogged);
    check('a deletion-only push skips the merge bar', testDeletionOnlyPushSkipsTheBar);
    check('a push carrying content still runs the merge bar', testPushWithContentStillRunsTheBar);
    check('a mixed deletion-and-update push still runs the merge bar', testMixedPushStillRunsTheBar);
    check('a malformed ref line is not mistaken for a deletion', testMalformedRefLineIsNotMistakenForADeletion);
    check('an empty ref list is not mistaken for a deletion', testEmptyRefListStillRunsTheBar);
    check('the forensic log is gitignored', testTheForensicLogIsGitignored);
    check('both hooks carry the same sentinel, ahead of --show-toplevel', testBothHooksCarryTheSameSentinelFirst);
    check('the ambient repository is never touched', () => testTheAmbientRepositoryIsNeverTouched(ambientBefore));
  } finally {
    cleanup();
  }

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('PASS test_core_bare_sentinel (core.bare repaired + recorded; deletion-only push skips the bar)');
}

main();
