'use strict';

// Push-to-deploy (docs/OPERATIONS.md, "Push to deploy"): scripts/deploy/od-deploy.sh and the
// post-receive hook that starts it.
//
// WHY THIS EXISTS. od-deploy runs as root on a production host, started by a `git push`, with
// nobody watching the host. Its promises are all about what happens when something is wrong, and
// those are the paths a real deploy almost never takes:
//
//   - a tag that is not on main, is not signed by a listed key, or is not a tag at all is refused
//     before anything on the host changes;
//   - a build that fails leaves the live release and the service untouched;
//   - a release that starts but does not report healthy is withdrawn, and the previous tree AND
//     the state it ran on are put back;
//   - a switch that fails part way, with the service stopped, puts the previous release back and
//     starts it, instead of leaving the host down and saying nothing changed;
//   - whatever a build left running as the service account is ended before root copies or moves
//     what that account owns;
//   - nothing the caller exports changes a path, an account or a command, and root writes nothing
//     through a link the pushed tree brings;
//   - a tree that goes live is root's, and the service account can only read it;
//   - the one command the deploy account may run as root, od-deploy-push, grants "deploy a tag"
//     and nothing else, and the sudoers rule is one every sudo accepts.
//
// HOW. The script is run as it is on a host, against a temporary directory: every path it touches is a
// setting, given with --config, and the commands that need root or systemd (systemctl, systemd-run,
// runuser, curl, npm, sudo, pkill, pgrep) are stubs on PATH. pkill and pgrep MUST be: the test runs od-deploy
// with its own account as the service account, and the real pkill would end this process. git, rsync, flock, tar and ssh-keygen are the real
// ones. The stubs model the two things the rollback promise is about: `systemctl start` appends a
// line to a file in DATA_DIR, as a server migrating its database in place would, and the health
// endpoint answers for whatever tree is live, unhealthy when that tree is the broken fixture.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const OD_DEPLOY = path.join(REPO, 'scripts', 'deploy', 'od-deploy.sh');
const HOOK = path.join(REPO, 'scripts', 'deploy', 'post-receive.sh');
const PUSH = path.join(REPO, 'scripts', 'deploy', 'od-deploy-push.sh');
const SETUP = path.join(REPO, 'scripts', 'deploy', 'setup-push-deploy.sh');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'od-push-deploy-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

// The merge bar runs this from a git hook, which exports GIT_DIR and friends. Left in place they
// would point every git call below at the real repository.
const BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
BASE_ENV.GIT_CONFIG_GLOBAL = '/dev/null';
BASE_ENV.GIT_CONFIG_SYSTEM = '/dev/null';

function sh(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { encoding: 'utf8', env: BASE_ENV, ...options });
  if (result.error) throw result.error;
  return result;
}

function must(cmd, args, options) {
  const result = sh(cmd, args, options);
  assert.strictEqual(result.status, 0, `${cmd} ${args.join(' ')} failed:\n${result.stdout}${result.stderr}`);
  return result.stdout.trim();
}

// ------------------------------------------------------------------ stubs --

const STUBS = path.join(TMP, 'stubs');
fs.mkdirSync(STUBS);
// od-deploy drops its caller's environment, so what a stub needs to know is in a file it reads.
const STUB_VARS = path.join(STUBS, 'vars');
const STUB_HEAD = `#!/usr/bin/env bash\n[[ ! -f '${STUB_VARS}' ]] || . '${STUB_VARS}'\n`;
function stub(name, body) {
  fs.writeFileSync(path.join(STUBS, name), `${STUB_HEAD}${body}\n`, { mode: 0o755 });
}
// runuser -u <user> -- <command...>
stub('runuser', '[[ -n "${STUB_CALLS:-}" ]] && echo "$*" >>"$STUB_CALLS.runuser"\nshift 3\nexec "$@"');
// sudo -n <command...>
stub('sudo', 'shift 1\nexec "$@"');
stub(
  'systemctl',
  [
    'echo "$*" >>"$STUB_CALLS"',
    'if [[ "$1" == start ]]; then',
    '  echo "started $(cat "$OD_APP_DIR/REVISION")" >>"$OD_DATA_DIR/state.db"',
    // A release that writes to its state and then fails to start, as systemd reports it.
    '  [[ "$(cat "$OD_APP_DIR/REVISION")" == "${FAIL_START_REVISION:-none}" ]] && exit 1',
    'fi',
    'exit 0',
  ].join('\n'),
);
// Records when it ran: after which systemctl call, and whether the state had been copied yet.
stub(
  'pkill',
  [
    'echo "pkill $* after $(tail -n 1 "$STUB_CALLS")" >>"$STUB_CALLS.pkill"',
    'newest="$(ls -1d "$OD_BACKUP_ROOT"/*/ 2>/dev/null | sort | tail -n 1)"',
    '[[ -n "$newest" && -d "${newest}data" ]] && echo "  with the state already copied" >>"$STUB_CALLS.pkill"',
    'exit 1',
  ].join('\n'),
);
stub('pgrep', 'exit 1');
// The real one, recorded: a run without root can only give files to itself.
const REAL_CHOWN = must('sh', ['-c', 'command -v chown']);
stub('chown', `echo "$* after $(tail -n 1 "$STUB_CALLS" 2>/dev/null)" >>"$STUB_CALLS.chown"\nexec ${REAL_CHOWN} "$@"`);
// The service listens where STUB_LISTEN says (6270 on loopback unless a check moves it), and curl
// records every URL it is asked for: a health check aimed anywhere else is refused, as a closed
// port would refuse it.
stub(
  'curl',
  [
    'url="${*: -1}"',
    '[[ -n "${STUB_CALLS:-}" ]] && echo "$url" >>"$STUB_CALLS.curl"',
    '[[ "$url" == "${STUB_LISTEN:-http://127.0.0.1:6270/health}" ]] || exit 7',
    'pkg="$OD_APP_DIR/package.json"',
    'grep -q \'"broken"\' "$pkg" && exit 22',
    'version="$(sed -n \'s/.*"version": *"\\([^"]*\\)".*/\\1/p\' "$pkg")"',
    'printf \'{"status":"healthy","version":"%s","registry":{}}\' "$version"',
  ].join('\n'),
);
stub(
  'npm',
  [
    'echo "npm $*" >>"$STUB_CALLS.npm"',
    // What the build can reach of the process that started it: a terminal, the lock descriptor.
    '{ [[ -t 0 ]] && echo tty; [[ -e /proc/$$/fd/9 ]] && echo fd9; ps -o sid=,pgid= -p $$; } >>"$STUB_CALLS.npm-context" 2>&1',
    'if [[ "$1 $2" == "run build" ]]; then',
    '  grep -q \'"nobuild"\' package.json && { echo "build failed" >&2; exit 3; }',
    '  mkdir -p dist-ts/src && echo "// built" >dist-ts/src/main.js',
    // What a build leaves behind, and whether it could read the live tree's docker/.env by then.
    '  [[ -z "${STUB_BUILD:-}" ]] || eval "$STUB_BUILD"',
    '  [[ ! -e docker/.env || -L docker/.env ]] || echo compose-env >>"$STUB_CALLS.npm-context"',
    'fi',
    'exit 0',
  ].join('\n'),
);

// systemd-run --quiet --wait --pipe --collect --uid=<user> ... -- <command...>
// Records each call, one argument per line and a blank line after it. Then it runs the command as
// systemd starts a transient service: from PID 1, so in a session of its own, with the caller's
// three standard streams (--pipe) and none of its other descriptors, in WorkingDirectory=, with
// the --setenv variables. Unlike systemd it keeps the test's environment, so that the npm stub is
// found and records where the others do. It returns the command's exit status, as --wait does.
stub(
  'systemd-run',
  [
    '[[ -n "${STUB_CALLS:-}" ]] && { printf "%s\\n" "$@"; echo; } >>"$STUB_CALLS.systemd-run"',
    'dir=/',
    'setenv=()',
    'while [[ $# -gt 0 && "$1" != -- ]]; do',
    '  case "$1" in',
    '    -p) [[ "$2" == WorkingDirectory=* ]] && dir="${2#WorkingDirectory=}"; shift 2 ;;',
    '    --setenv=*) setenv+=("${1#--setenv=}"); shift ;;',
    '    *) shift ;;',
    '  esac',
    'done',
    'shift',
    'cd "$dir" || exit 200',
    'exec 9>&-',
    'exec setsid -w env "${setenv[@]}" "$@"',
  ].join('\n'),
);

// ------------------------------------------------------------ the fixture --
//
// main:  c1 (v1.0.0) -- c2 (v1.0.1) -- c3 (v1.0.2, never healthy) -- c4 (v1.0.3, does not build)
// side:  c1 -- s1 (v9.9.9), a tag that is not on main

const WORK = path.join(TMP, 'work');
const BARE = path.join(TMP, 'deploy.git');
const git = (...args) =>
  must('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
    cwd: WORK,
  });

fs.mkdirSync(WORK);
must('git', ['init', '--quiet', '--initial-branch=main', WORK]);
const commits = {};
function commit(tag, pkg) {
  fs.writeFileSync(path.join(WORK, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  git('add', '-A');
  git('commit', '--quiet', '-m', `release ${tag}`);
  git('tag', tag);
  commits[tag] = git('rev-parse', 'HEAD');
}
fs.mkdirSync(path.join(WORK, 'docker'));
fs.writeFileSync(path.join(WORK, 'docker', 'compose.yml'), 'services: {}\n');
commit('v1.0.0', { name: 'fixture', version: '1.0.0' });
commit('v1.0.1', { name: 'fixture', version: '1.0.1' });
commit('v1.0.2', { name: 'fixture', version: '1.0.2', broken: true });
commit('v1.0.3', { name: 'fixture', version: '1.0.3', nobuild: true });
git('checkout', '--quiet', '-b', 'side', commits['v1.0.0']);
commit('v9.9.9', { name: 'fixture', version: '9.9.9' });
git('checkout', '--quiet', 'main');
// An annotated tag that names a commit on main, for the signature cases.
git('tag', '-a', '-m', 'annotated, unsigned', 'v1.0.1-annotated', commits['v1.0.1']);

// Two signing keys: one the host will list, one it will not.
const KEYS = path.join(TMP, 'keys');
fs.mkdirSync(KEYS);
for (const name of ['listed', 'unlisted']) {
  must('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', path.join(KEYS, name)]);
}
function signedTag(tag, key) {
  git(
    '-c',
    'gpg.format=ssh',
    '-c',
    `user.signingkey=${path.join(KEYS, `${key}.pub`)}`,
    'tag',
    '-s',
    '-m',
    `signed by ${key}`,
    tag,
    commits['v1.0.1'],
  );
}
signedTag('v1.0.1-signed', 'listed');
signedTag('v1.0.1-forged', 'unlisted');
// The genuinely signed tag object again, under a name it was not signed as.
git('update-ref', 'refs/tags/v1.0.5', git('rev-parse', 'refs/tags/v1.0.1-signed'));
const SIGNERS = path.join(TMP, 'allowed-signers');
fs.writeFileSync(
  SIGNERS,
  `release@example.invalid namespaces="git" ${fs.readFileSync(path.join(KEYS, 'listed.pub'), 'utf8')}`,
);

must('git', ['clone', '--quiet', '--bare', WORK, BARE]);

// ---------------------------------------------------------------- sandbox --

let sandboxes = 0;
function sandbox() {
  const root = path.join(TMP, `host-${++sandboxes}`);
  const dirs = {
    root,
    app: path.join(root, 'opt', 'mcp-open-discovery'),
    data: path.join(root, 'var', 'lib'),
    backups: path.join(root, 'backups'),
    logs: path.join(root, 'logs'),
    env: path.join(root, 'etc', 'server.env'),
    calls: path.join(root, 'calls'),
  };
  fs.mkdirSync(dirs.app, { recursive: true });
  fs.mkdirSync(dirs.data, { recursive: true });
  fs.mkdirSync(path.dirname(dirs.env), { recursive: true });
  fs.writeFileSync(path.join(dirs.app, 'package.json'), '{\n  "name": "fixture",\n  "version": "0.9.0"\n}\n');
  fs.writeFileSync(path.join(dirs.app, 'REVISION'), 'initial\n');
  fs.writeFileSync(path.join(dirs.data, 'state.db'), 'initial state\n');
  fs.writeFileSync(dirs.env, 'KEY=value\n');
  dirs.envVars = {
    ...BASE_ENV,
    PATH: `${STUBS}${path.delimiter}${BASE_ENV.PATH}`,
    STUB_CALLS: dirs.calls,
    OD_DEPLOY_REPO: BARE,
    OD_DEPLOY_USER: os.userInfo().username,
    OD_APP_USER: os.userInfo().username,
    OD_APP_DIR: dirs.app,
    OD_DATA_DIR: dirs.data,
    OD_ENV_FILE: dirs.env,
    OD_BACKUP_ROOT: dirs.backups,
    OD_LOG_DIR: dirs.logs,
    OD_BUILD_HOME: path.join(root, 'cache', 'build-home'),
    OD_LOCK_FILE: path.join(root, 'run', 'lock'),
    OD_LIVE_RECORD: path.join(root, 'state', 'live-commit'),
    OD_ALLOWED_SIGNERS: path.join(root, 'no-signers-file'),
    OD_MIN_FREE_MB: '1',
    OD_HEALTH_TRIES: '2',
    OD_HEALTH_INTERVAL: '0',
  };
  return dirs;
}

const shellQuote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;
/** The od-deploy.conf for these settings, and the stubs' variables. */
function configure(box, extra = {}) {
  const { PATH, ...vars } = { ...box.envVars, ...extra };
  const own = Object.entries(vars).filter(([name]) => /^(OD|STUB|FAIL)_/.test(name));
  fs.writeFileSync(STUB_VARS, own.map(([name, value]) => `export ${name}=${shellQuote(value)}\n`).join(''));
  const file = path.join(box.root, 'od-deploy.conf');
  const settings = own.filter(([name]) => name.startsWith('OD_')).map(([name, value]) => `${name}=${value}\n`);
  fs.writeFileSync(file, `# settings of this test\n\n${settings.join('')}OD_PATH=${PATH}\n`, { mode: 0o600 });
  return file;
}

function deploy(box, args, extra = {}, env = BASE_ENV) {
  const result = sh(OD_DEPLOY, ['--config', configure(box, extra), ...args], { env });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const read = (file) => fs.readFileSync(file, 'utf8');
const revision = (box) => read(path.join(box.app, 'REVISION')).trim();
const calls = (box) => (fs.existsSync(box.calls) ? read(box.calls).trim().split('\n') : []);
const beside = (box, infix) =>
  fs
    .readdirSync(path.dirname(box.app))
    .filter((name) => name.startsWith(`${path.basename(box.app)}.${infix}`))
    .map((name) => path.join(path.dirname(box.app), name));
const backups = (box) =>
  fs.existsSync(box.backups) ? fs.readdirSync(box.backups).map((n) => path.join(box.backups, n)) : [];
// Directory names carry a timestamp to the second, and their order is what retention sorts on.
const nextSecond = () => must('sleep', ['1.1']);

// A directory holding one failing stand-in for a real command, to put first on PATH for one deploy.
const REAL_RSYNC = must('sh', ['-c', 'command -v rsync']);
const REAL_MV = must('sh', ['-c', 'command -v mv']);
function failing(name, body) {
  const dir = fs.mkdtempSync(path.join(TMP, `failing-${name}-`));
  fs.writeFileSync(path.join(dir, name), `${STUB_HEAD}${body}\n`, { mode: 0o755 });
  return (box) => ({ PATH: `${dir}${path.delimiter}${box.envVars.PATH}` });
}

/** A copy of a script with the one line that holds this fixed path changed to another. */
function withPath(script, fixed, other) {
  const lines = read(script).split('\n');
  const at = lines.flatMap((line, i) => (new RegExp(`^[A-Z_]+=${fixed}$`).test(line) ? [i] : []));
  assert.strictEqual(at.length, 1, `${path.basename(script)} names ${fixed} once, as a constant`);
  lines[at[0]] = lines[at[0]].replace(fixed, other);
  const copy = path.join(fs.mkdtempSync(path.join(TMP, 'copy-')), path.basename(script));
  fs.writeFileSync(copy, lines.join('\n'), { mode: 0o755 });
  return copy;
}

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log(`  ok  ${name}`);
}

// ------------------------------------------------------------- the checks --

check('a release tag on main is built beside the live tree, then switched in', () => {
  const box = sandbox();
  const result = deploy(box, ['v1.0.1']);
  assert.strictEqual(result.status, 0, result.output);
  assert.strictEqual(revision(box), commits['v1.0.1']);
  assert.ok(fs.existsSync(path.join(box.app, 'dist-ts', 'src', 'main.js')), 'the tree was built');
  assert.deepStrictEqual(calls(box), ['stop mcp-open-discovery', 'start mcp-open-discovery']);
  assert.deepStrictEqual(read(`${box.calls}.npm`).trim().split('\n'), [
    'npm ci --no-fund --no-audit',
    'npm run build',
    'npm prune --omit=dev',
  ]);

  // The build is pushed code run as the service account. It gets its own session (so no
  // controlling terminal), nothing on stdin, and not the lock descriptor.
  const context = read(`${box.calls}.npm-context`);
  assert.ok(!/tty|fd9/.test(context), `the build inherited from od-deploy:\n${context}`);
  for (const line of context.trim().split('\n')) {
    const [sid, pgid] = line.trim().split(/\s+/);
    assert.strictEqual(sid, pgid, 'each build step leads its own session');
  }

  // What a build left running as the service account is ended once the service is stopped, and
  // before the state is copied or a tree moved.
  assert.deepStrictEqual(read(`${box.calls}.pkill`).trim().split('\n'), [
    `pkill -KILL -u ${os.userInfo().username} after stop mcp-open-discovery`,
  ]);
  // The built package.json is read as the account that owns the tree, not as root.
  assert.match(
    read(`${box.calls}.runuser`),
    new RegExp(`^-u ${os.userInfo().username} -- cat -- \\S+\\.new-[0-9a-f]+/package\\.json$`, 'm'),
  );

  const [previous] = beside(box, 'prev-');
  assert.strictEqual(read(path.join(previous, 'REVISION')).trim(), 'initial');
  const [backup] = backups(box);
  // The copy was taken with the server stopped and BEFORE the new release started on it.
  assert.strictEqual(read(path.join(backup, 'data', 'state.db')), 'initial state\n');
  assert.strictEqual(read(path.join(backup, 'server.env')), 'KEY=value\n');
  assert.strictEqual(read(path.join(backup, 'prev-dir')).trim(), previous);
  assert.deepStrictEqual(beside(box, 'new-'), [], 'no half-built tree is left');

  const [log] = fs.readdirSync(box.logs);
  assert.match(log, /-v1\.0\.1\.log$/);
  assert.match(read(path.join(box.logs, log)), /Deployed v1\.0\.1/);

  const again = deploy(box, ['v1.0.1']);
  assert.strictEqual(again.status, 0, again.output);
  assert.match(again.output, /already the live release/);
  assert.strictEqual(calls(box).length, 2, 'a repeat deploy does not restart the service');
});

// The build runs pushed code: every dependency's lifecycle scripts, and the release's own build.
// Through runuser it ran with the service account's view of the host, and that account owns the
// live tree and the one kept for --rollback. Each step runs in a transient unit instead, confined
// like the service, and this pins what systemd-run is given for it.
check('each build step runs as the service account in a sandboxed transient unit', () => {
  const box = sandbox();
  const result = deploy(box, ['v1.0.1']);
  assert.strictEqual(result.status, 0, result.output);
  const user = os.userInfo().username;
  const tree = `${box.app}.new-${commits['v1.0.1'].slice(0, 12)}`;
  const home = box.envVars.OD_BUILD_HOME;
  const unit = [
    '--quiet',
    '--wait',
    '--pipe',
    '--collect',
    `--uid=${user}`,
    `--gid=${user}`,
    '-p',
    `WorkingDirectory=${tree}`,
    `--setenv=HOME=${home}`,
    // The SQLite addon is compiled: nobody publishes a checksum for the prebuilt one.
    '--setenv=npm_config_build_from_source=true',
    ...(fs.existsSync('/usr/include/node/node.h') ? ['--setenv=npm_config_nodedir=/usr'] : []),
    // Read-only, but for the tree being built and the build's own home, which holds npm's cache.
    '-p',
    'ProtectSystem=strict',
    '-p',
    `ReadWritePaths=${tree}`,
    '-p',
    `ReadWritePaths=${home}`,
    // The server's state and secrets are not there at all.
    '-p',
    `InaccessiblePaths=${box.data}`,
    '-p',
    `InaccessiblePaths=-${box.env}`,
    '-p',
    'ProtectHome=yes',
    '-p',
    'PrivateTmp=yes',
    '-p',
    'PrivateDevices=yes',
    // No capabilities, and no way to gain one.
    '-p',
    'NoNewPrivileges=yes',
    '-p',
    'CapabilityBoundingSet=',
    // The network stays, for the registry; AF_PACKET, which only nmap's capture uses, does not.
    '-p',
    'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK',
    '-p',
    'RestrictNamespaces=yes',
    '-p',
    'RestrictSUIDSGID=yes',
    '-p',
    'RestrictRealtime=yes',
    '-p',
    'LockPersonality=yes',
    '-p',
    'SystemCallArchitectures=native',
    '-p',
    'ProtectKernelTunables=yes',
    '-p',
    'ProtectKernelModules=yes',
    '-p',
    'ProtectKernelLogs=yes',
    '-p',
    'ProtectControlGroups=yes',
    '-p',
    'ProtectClock=yes',
    '-p',
    'ProtectHostname=yes',
    '--',
  ];
  const runs = read(`${box.calls}.systemd-run`)
    .trim()
    .split('\n\n')
    .map((run) => run.split('\n'));
  assert.deepStrictEqual(runs, [
    [...unit, 'npm', 'ci', '--no-fund', '--no-audit'],
    [...unit, 'npm', 'run', 'build'],
    [...unit, 'npm', 'prune', '--omit=dev'],
  ]);
  // None of the build goes through runuser any more.
  assert.doesNotMatch(read(`${box.calls}.runuser`), / -- (env \S+ )*npm /);
  // systemd refuses to start a unit whose ReadWritePaths= is missing, so the build's home is made
  // first: the service account's, mode 0700, in a directory of the deploying account's, so that the
  // service account cannot put a link where it goes. The running server can write DATA_DIR; it
  // cannot write this.
  assert.strictEqual(fs.statSync(home).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(home).uid, os.userInfo().uid);
  assert.strictEqual(fs.statSync(path.dirname(home)).mode & 0o777, 0o755);
  // And setup-push-deploy.sh refuses a host without systemd-run.
  assert.match(read(SETUP), /^for tool in [^;]*\bsystemd-run\b[^;]*; do$/m);

  // A link where the build's home goes is refused before anything is built.
  const linked = sandbox();
  const elsewhere = path.join(linked.root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.dirname(linked.envVars.OD_BUILD_HOME));
  const refused = deploy(linked, ['v1.0.1']);
  assert.strictEqual(refused.status, 1, refused.output);
  assert.match(refused.output, /must be a directory owned by uid \d+, not a link/);
  assert.ok(!fs.existsSync(`${linked.calls}.systemd-run`), 'nothing was built');
  assert.deepStrictEqual(beside(linked, 'new-'), [], 'the unpacked tree was removed');
  assert.deepStrictEqual(fs.readdirSync(elsewhere), [], 'nothing was created through the link');
  assert.deepStrictEqual(calls(linked), []);
  assert.strictEqual(revision(linked), 'initial');
});

// systemd-run's own status is what od-deploy acts on: a unit that never got as far as running its
// command is a failed build like any other.
check('a build unit systemd does not run changes nothing', () => {
  // Here its mount namespace could not be set up (226/NAMESPACE).
  const noUnit = failing(
    'systemd-run',
    'echo "run-u42.service: Failed to set up mount namespacing: No such file or directory" >&2; exit 226',
  );
  const box = sandbox();
  const result = deploy(box, ['v1.0.1'], noUnit(box));
  assert.strictEqual(result.status, 1, result.output);
  assert.match(result.output, /npm ci failed in its build unit \(status 226\); the live release is unchanged/);
  assert.ok(!fs.existsSync(`${box.calls}.npm`), 'npm never ran');
  assert.strictEqual(revision(box), 'initial');
  assert.deepStrictEqual(calls(box), [], 'the service was never stopped');
  assert.deepStrictEqual(beside(box, 'new-'), [], 'the half-built tree was removed');
  assert.deepStrictEqual(beside(box, 'prev-'), []);
  assert.deepStrictEqual(backups(box), []);
  assert.ok(!fs.existsSync(box.envVars.OD_LIVE_RECORD), 'no record was written');
});

check('a release that does not report healthy is withdrawn, with the state it changed', () => {
  const box = sandbox();
  assert.strictEqual(deploy(box, ['v1.0.1']).status, 0);
  const stateBefore = read(path.join(box.data, 'state.db'));
  nextSecond();

  const result = deploy(box, ['v1.0.2']);
  assert.strictEqual(result.status, 2, result.output);
  assert.match(result.output, /DEPLOY FAILED/);
  assert.strictEqual(revision(box), commits['v1.0.1'], 'the previous tree is live again');
  // The broken release started once and wrote to the state. That write is gone; the only line
  // added is the restored release starting again.
  const state = read(path.join(box.data, 'state.db'));
  assert.ok(!state.includes(commits['v1.0.2']), `state still carries the failed release:\n${state}`);
  assert.strictEqual(state, `${stateBefore}started ${commits['v1.0.1']}\n`);
  const [withdrawn] = beside(box, 'withdrawn-');
  assert.strictEqual(read(path.join(withdrawn, 'REVISION')).trim(), commits['v1.0.2']);
  assert.strictEqual(calls(box).at(-1), 'start mcp-open-discovery');
  // The first deploy's rollback point is still there; the failed deploy's was consumed.
  assert.strictEqual(beside(box, 'prev-').length, 1);
  assert.strictEqual(backups(box).length, 1);
});

check('a build that fails changes nothing on the host', () => {
  const box = sandbox();
  const result = deploy(box, ['v1.0.3']);
  // v1.0.3's build exits 3 in its unit, and systemd-run --wait returns that. od-deploy stops
  // there, with the status every refusal and failed build has.
  assert.strictEqual(result.status, 1, result.output);
  assert.match(result.output, /npm run build failed in its build unit \(status 3\); the live release is unchanged/);
  assert.deepStrictEqual(
    read(`${box.calls}.npm`).trim().split('\n'),
    ['npm ci --no-fund --no-audit', 'npm run build'],
    'nothing ran after the step that failed',
  );
  assert.strictEqual(revision(box), 'initial');
  assert.deepStrictEqual(calls(box), [], 'the service was never stopped');
  assert.deepStrictEqual(beside(box, 'new-'), [], 'the half-built tree was removed');
  assert.deepStrictEqual(backups(box), []);
});

check('a switch that fails before the new release starts puts the previous release back', () => {
  // The state copy fills the disk: the service is already stopped, and nothing has moved yet.
  const fullDisk = failing(
    'rsync',
    [
      'for arg; do',
      '  case "$arg" in */backups/*/data/) echo "rsync: write failed: No space left on device (28)" >&2; exit 11 ;; esac',
      'done',
      `exec ${REAL_RSYNC} "$@"`,
    ].join('\n'),
  );
  const box = sandbox();
  assert.strictEqual(deploy(box, ['v1.0.0']).status, 0);
  const stateBefore = read(path.join(box.data, 'state.db'));
  nextSecond();

  const result = deploy(box, ['v1.0.1'], fullDisk(box));
  assert.strictEqual(result.status, 2, result.output);
  assert.match(result.output, /DEPLOY FAILED while copying \S+ to \S+, before v1\.0\.1 started/);
  assert.match(result.output, /previous release is live again; v1\.0\.1 is not/);
  assert.strictEqual(revision(box), commits['v1.0.0']);
  assert.strictEqual(read(box.envVars.OD_LIVE_RECORD).trim(), commits['v1.0.0']);
  // Stopped, then started again on the previous release, which is the only thing that ran.
  assert.deepStrictEqual(calls(box).slice(2), ['stop mcp-open-discovery', 'start mcp-open-discovery']);
  assert.strictEqual(read(path.join(box.data, 'state.db')), `${stateBefore}started ${commits['v1.0.0']}\n`);
  assert.deepStrictEqual(beside(box, 'new-'), [], 'the tree that never went live was removed');
  // The partial state copy is gone, so the first deploy's complete one is still what
  // --rollback finds.
  assert.strictEqual(backups(box).length, 1);
  assert.strictEqual(beside(box, 'prev-').length, 1);
  nextSecond();
  const back = deploy(box, ['--rollback']);
  assert.strictEqual(back.status, 0, back.output);
  assert.strictEqual(revision(box), 'initial');
});

check('a switch that fails after the live tree moved out puts that tree back', () => {
  const stuck = failing(
    'mv',
    [
      'src="$1"; [[ "$src" == -- ]] && src="$2"',
      'case "$src" in *.new-*) echo "mv: cannot move: Input/output error" >&2; exit 1 ;; esac',
      `exec ${REAL_MV} "$@"`,
    ].join('\n'),
  );
  const box = sandbox();
  assert.strictEqual(deploy(box, ['v1.0.0']).status, 0);
  nextSecond();

  const result = deploy(box, ['v1.0.1'], stuck(box));
  assert.strictEqual(result.status, 2, result.output);
  assert.match(result.output, /DEPLOY FAILED while moving \S+\.new-[0-9a-f]+ to /);
  assert.strictEqual(revision(box), commits['v1.0.0'], 'the live tree is back where it was');
  assert.strictEqual(read(box.envVars.OD_LIVE_RECORD).trim(), commits['v1.0.0']);
  assert.strictEqual(calls(box).at(-1), 'start mcp-open-discovery');
  assert.deepStrictEqual(beside(box, 'new-'), []);
  assert.strictEqual(beside(box, 'prev-').length, 1, "only the first deploy's previous tree");
  assert.strictEqual(backups(box).length, 1);
});

check('a release systemd fails to start is withdrawn, with the state it changed', () => {
  const box = sandbox();
  assert.strictEqual(deploy(box, ['v1.0.0']).status, 0);
  const stateBefore = read(path.join(box.data, 'state.db'));
  nextSecond();

  const result = deploy(box, ['v1.0.1'], { FAIL_START_REVISION: commits['v1.0.1'] });
  assert.strictEqual(result.status, 2, result.output);
  assert.match(result.output, /did not start on v1\.0\.1; rolling back/);
  assert.strictEqual(revision(box), commits['v1.0.0']);
  // The failed start wrote to the state; the state copy taken before it is what is live now.
  assert.strictEqual(read(path.join(box.data, 'state.db')), `${stateBefore}started ${commits['v1.0.0']}\n`);
  const [withdrawn] = beside(box, 'withdrawn-');
  assert.strictEqual(read(path.join(withdrawn, 'REVISION')).trim(), commits['v1.0.1']);
  assert.strictEqual(read(box.envVars.OD_LIVE_RECORD).trim(), commits['v1.0.0']);
});

// sudo resets the environment, so on a host the health URL comes from server.env, which the
// installer writes with its --port and --bind. A fixed http://127.0.0.1:6270/health checked a
// host installed on another port where nothing listens, and withdrew every good release there.
check('the health check goes where server.env says the service listens', () => {
  const box = sandbox();
  fs.writeFileSync(box.env, 'KEY=value\nHTTP_PORT=7443\nHTTP_HOST=0.0.0.0\n');
  const result = deploy(box, ['v1.0.1'], { STUB_LISTEN: 'http://127.0.0.1:7443/health' });
  assert.strictEqual(result.status, 0, result.output);
  assert.strictEqual(revision(box), commits['v1.0.1']);
  assert.match(result.output, /health check: http:\/\/127\.0\.0\.1:7443\/health/);
  const asked = new Set(read(`${box.calls}.curl`).trim().split('\n'));
  assert.deepStrictEqual([...asked], ['http://127.0.0.1:7443/health']);

  // The address and port forms the installer and the server accept, each where it listens.
  const forms = [
    ['HTTP_HOST="10.20.30.40"\nHTTP_PORT=8080\n', 'http://10.20.30.40:8080/health'],
    ['HTTP_HOST=fd00::5\n', 'http://[fd00::5]:6270/health'],
    ['HTTP_HOST=::\n', 'http://[::1]:6270/health'],
    ['PORT=9000\n', 'http://127.0.0.1:9000/health'],
    ['HTTP_PORT=1\nHTTP_PORT=6280\n', 'http://127.0.0.1:6280/health'],
  ];
  for (const [env, url] of forms) {
    const each = sandbox();
    fs.writeFileSync(each.env, env);
    const run = deploy(each, ['v1.0.1'], { STUB_LISTEN: url });
    assert.strictEqual(run.status, 0, `${JSON.stringify(env)}:\n${run.output}`);
    assert.deepStrictEqual([...new Set(read(`${each.calls}.curl`).trim().split('\n'))], [url], JSON.stringify(env));
  }
});

check('a server.env the health URL cannot be made from is refused before anything changes', () => {
  for (const env of ['HTTP_PORT=http\n', 'HTTP_PORT=70000\n', 'HTTP_HOST=a b\n']) {
    const box = sandbox();
    fs.writeFileSync(box.env, env);
    const result = deploy(box, ['v1.0.1']);
    assert.strictEqual(result.status, 1, `${JSON.stringify(env)}:\n${result.output}`);
    assert.match(result.output, /cannot make a health URL/);
    assert.strictEqual(revision(box), 'initial');
    assert.deepStrictEqual(calls(box), [], 'the service was not touched');
    assert.deepStrictEqual(beside(box, 'new-'), [], 'nothing was built');
  }
});

check('a deploy is refused before the build when the state copy would not fit', () => {
  const huge = failing('du', 'printf "%s\\t%s\\n" 99999999 "$OD_DATA_DIR"');
  const box = sandbox();
  const result = deploy(box, ['v1.0.1'], huge(box));
  assert.strictEqual(result.status, 1, result.output);
  assert.match(result.output, /free for the state copy/);
  assert.deepStrictEqual(calls(box), [], 'the service was never stopped');
  assert.deepStrictEqual(beside(box, 'new-'), []);
  assert.strictEqual(revision(box), 'initial');
});

check('a tag that is not on main is refused', () => {
  const box = sandbox();
  const result = deploy(box, ['v9.9.9']);
  assert.strictEqual(result.status, 1, result.output);
  assert.match(result.output, /is not on main/);
  assert.deepStrictEqual(calls(box), []);
  assert.strictEqual(revision(box), 'initial');

  const missing = deploy(box, ['v7.7.7']);
  assert.strictEqual(missing.status, 1);
  assert.match(missing.output, /no tag v7\.7\.7/);
});

check('only a release tag, --allow-older with one, or --rollback', () => {
  // od-deploy-push is what stands between the deploy account and these, and od-deploy refuses
  // each of them itself as well.
  const refused = [
    [],
    ['main'],
    ['v1.0.1', '--rollback'],
    ['v1.0.1', 'v1.0.0'],
    ['v1.0.1 --rollback'],
    ['v1.0.1;id'],
    ['v$(id)'],
    ['v../../etc'],
    ['--force'],
    ['v1.0.1', '--allow-older'],
    ['--allow-older'],
    ['--allow-older', '--rollback'],
    ['--allow-older', 'main'],
    ['--allow-older', 'v1.0.1', 'v1.0.0'],
    ['refs/tags/v1.0.1'],
  ];
  for (const args of refused) {
    const box = sandbox();
    const result = deploy(box, args);
    assert.strictEqual(result.status, 1, `${JSON.stringify(args)} was not refused`);
    assert.match(result.output, /usage: od-deploy/, JSON.stringify(args));
    assert.deepStrictEqual(calls(box), [], JSON.stringify(args));
    assert.strictEqual(revision(box), 'initial', JSON.stringify(args));
  }
});

check('with an allowed-signers file, only a tag signed by a listed key deploys', () => {
  const signed = { OD_ALLOWED_SIGNERS: SIGNERS };
  for (const [tag, why] of [
    ['v1.0.1', /carries no SSH signature/],
    ['v1.0.1-annotated', /carries no SSH signature/],
    ['v1.0.1-forged', /is not from a key in/],
    ['v1.0.5', /was signed under the name 'v1\.0\.1-signed'/],
  ]) {
    const box = sandbox();
    const result = deploy(box, [tag], signed);
    assert.strictEqual(result.status, 1, `${tag}: ${result.output}`);
    assert.match(result.output, why, tag);
    assert.deepStrictEqual(calls(box), [], tag);
  }
  const box = sandbox();
  const result = deploy(box, ['v1.0.1-signed'], signed);
  assert.strictEqual(result.status, 0, result.output);
  assert.match(result.output, /signature verified/);
  assert.strictEqual(revision(box), commits['v1.0.1']);
});

check('a tag older than the live release needs --allow-older', () => {
  const box = sandbox();
  assert.strictEqual(deploy(box, ['v1.0.1']).status, 0);
  nextSecond();

  // What the deploy account can ask for: od-deploy-push passes one tag, so --allow-older is
  // root's.
  const older = deploy(box, ['v1.0.0']);
  assert.strictEqual(older.status, 1, older.output);
  assert.match(older.output, /is older than the live release/);
  assert.strictEqual(revision(box), commits['v1.0.1']);
  assert.strictEqual(calls(box).length, 2, 'the service was not touched');

  const allowed = deploy(box, ['--allow-older', 'v1.0.0']);
  assert.strictEqual(allowed.status, 0, allowed.output);
  assert.strictEqual(revision(box), commits['v1.0.0']);

  // APP_DIR/REVISION is the service account's to rewrite. The check reads root's record, so
  // garbage there does not switch it off: a tree that no longer matches the record stops the
  // deploy before the older-tag check is reached.
  const tampered = sandbox();
  assert.strictEqual(deploy(tampered, ['v1.0.1']).status, 0);
  nextSecond();
  fs.writeFileSync(path.join(tampered.app, 'REVISION'), 'not a commit\n');
  const stillOlder = deploy(tampered, ['v1.0.0']);
  assert.strictEqual(stillOlder.status, 1, stillOlder.output);
  assert.match(stillOlder.output, /is not the release od-deploy last deployed/);
  assert.strictEqual(calls(tampered).length, 2, 'the service was not touched');

  // No record yet, on a host whose tree someone deployed by hand and labelled: the check runs
  // against that label. After a rollback to such a tree it does too.
  const byHand = sandbox();
  fs.writeFileSync(path.join(byHand.app, 'REVISION'), `${commits['v1.0.1']}\n`);
  const olderThanLabel = deploy(byHand, ['v1.0.0']);
  assert.strictEqual(olderThanLabel.status, 1, olderThanLabel.output);
  assert.match(olderThanLabel.output, /is older than the live release/);
  assert.deepStrictEqual(calls(byHand), []);
  assert.strictEqual(deploy(byHand, ['v1.0.3']).status, 1, 'a newer tag gets as far as its build');
  assert.strictEqual(deploy(byHand, ['v1.0.2']).status, 2, 'and one that builds gets switched in');
  assert.ok(!fs.existsSync(byHand.envVars.OD_LIVE_RECORD), 'the rollback left no record behind');
  nextSecond();
  assert.match(deploy(byHand, ['v1.0.0']).output, /is older than the live release/);

  // A record the repository cannot place fails closed, in either shape: a commit id it does not
  // have, with a tree that says the same, is refused by the older-tag check; anything else does not
  // match any tree and is refused before it.
  for (const [record, refusal] of [
    ['f'.repeat(40), /cannot be shown to be newer/],
    ['--upload-pack=touch /tmp/x', /is not the release od-deploy last deployed/],
  ]) {
    const lost = sandbox();
    fs.mkdirSync(path.dirname(lost.envVars.OD_LIVE_RECORD), { recursive: true });
    fs.writeFileSync(lost.envVars.OD_LIVE_RECORD, `${record}\n`);
    fs.writeFileSync(path.join(lost.app, 'REVISION'), `${record}\n`);
    const refusedBlind = deploy(lost, ['v1.0.1']);
    assert.strictEqual(refusedBlind.status, 1, refusedBlind.output);
    assert.match(refusedBlind.output, refusal);
    assert.deepStrictEqual(calls(lost), []);
    assert.strictEqual(deploy(lost, ['--allow-older', 'v1.0.1']).status, 0);
  }
});

// An installer run replaces APP_DIR (rsync --delete drops REVISION) and leaves root's record
// alone. The record then names a release that is not live, and every check that reads it reasons
// about the wrong tree: a tag newer than the record could replace a newer tree the installer put
// there, and a push of the recorded tag reports "already live" for a tree that is not it.
check('a record the live tree does not match stops the deploy until root says so', () => {
  const box = sandbox();
  assert.strictEqual(deploy(box, ['v1.0.0']).status, 0);
  nextSecond();
  fs.rmSync(path.join(box.app, 'REVISION'));

  for (const tag of ['v1.0.1', 'v1.0.0']) {
    const refused = deploy(box, [tag]);
    assert.strictEqual(refused.status, 1, `${tag}:\n${refused.output}`);
    assert.match(refused.output, /REVISION: missing or not a commit\) is not the release od-deploy last deployed/);
    assert.match(refused.output, new RegExp(`as root, run: od-deploy --allow-older ${tag.replace(/\./g, '\\.')}`));
  }
  assert.ok(!fs.existsSync(path.join(box.app, 'REVISION')), 'the tree was not touched');
  assert.strictEqual(calls(box).length, 2, 'the service was not touched');

  // A tree labelled with another commit than the record is refused the same way.
  fs.writeFileSync(path.join(box.app, 'REVISION'), `${commits['v1.0.1']}\n`);
  assert.match(deploy(box, ['v1.0.1']).output, /is not the release od-deploy last deployed/);

  // Root, having looked, deploys anyway; record and tree agree again, and deploys carry on as usual.
  const confirmed = deploy(box, ['--allow-older', 'v1.0.1']);
  assert.strictEqual(confirmed.status, 0, confirmed.output);
  assert.strictEqual(revision(box), commits['v1.0.1']);
  assert.strictEqual(read(box.envVars.OD_LIVE_RECORD).trim(), commits['v1.0.1']);
  assert.match(deploy(box, ['v1.0.1']).output, /already the live release/);
});

check('the archive is unpacked by the repository account, not by root', () => {
  const box = sandbox();
  assert.strictEqual(deploy(box, ['v1.0.1']).status, 0);
  assert.match(
    read(`${box.calls}.runuser`),
    new RegExp(`^-u ${os.userInfo().username} -- tar -x --no-same-owner -C \\S+\\.new-[0-9a-f]+$`, 'm'),
  );
});

check('the deploy repository refuses a rewound or deleted main, and checks objects', () => {
  // The settings setup-push-deploy.sh gives the repository, applied to a bare repository here, so
  // what they do is shown rather than assumed.
  const setup = read(SETUP);
  const loop = setup.match(
    /^for setting in ([^;]+); do\n\trunuser -u "\$DEPLOY_USER" -- git --git-dir="\$REPO" config "\$setting" true\ndone$/m,
  );
  assert.ok(loop, 'setup-push-deploy.sh no longer sets the receive options this test knows');
  const settings = loop[1].trim().split(/\s+/);
  assert.deepStrictEqual(settings, ['receive.denyNonFastForwards', 'receive.denyDeletes', 'receive.fsckObjects']);

  const bare = path.join(TMP, 'hardened.git');
  must('git', ['init', '--quiet', '--bare', '--initial-branch=main', bare]);
  for (const setting of settings) must('git', ['--git-dir', bare, 'config', setting, 'true']);
  must('git', ['-C', WORK, 'push', '--quiet', bare, `${commits['v1.0.1']}:refs/heads/main`, 'refs/tags/v1.0.1']);

  const rewind = sh('git', ['-C', WORK, 'push', '--force', bare, `${commits['v1.0.0']}:refs/heads/main`]);
  assert.notStrictEqual(rewind.status, 0, 'a force-push that rewinds main is refused');
  assert.match(rewind.stderr, /non-fast-forward/);
  // git applies both options to branches only: a tag can still be deleted (which deploys nothing)
  // or moved (which od-deploy checks like any other tag).
  const remove = sh('git', ['-C', WORK, 'push', bare, ':refs/heads/main']);
  assert.notStrictEqual(remove.status, 0, 'deleting main is refused');
  assert.match(remove.stderr, /deletion prohibited/);
  assert.strictEqual(must('git', ['--git-dir', bare, 'rev-parse', 'refs/heads/main']), commits['v1.0.1']);
  // CONTROL: history that moves main forward is still accepted.
  must('git', ['-C', WORK, 'push', '--quiet', bare, `${commits['v1.0.2']}:refs/heads/main`]);
});

check('a replace ref cannot hide that a tag is older', () => {
  // Whoever may push can push refs/replace/*. This one swaps the live commit for an unrelated
  // root commit, so that with replace refs honoured v1.0.0 would no longer be its ancestor.
  const repo = path.join(TMP, 'with-replace.git');
  must('git', ['clone', '--quiet', '--bare', BARE, repo]);
  const inRepo = (...args) => must('git', ['--git-dir', repo, ...args]);
  const orphan = must('git', [
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '--git-dir',
    repo,
    'commit-tree',
    '-m',
    'unrelated',
    inRepo('rev-parse', `${commits['v1.0.1']}^{tree}`),
  ]);
  inRepo('replace', commits['v1.0.1'], orphan);
  assert.notStrictEqual(
    sh('git', ['--git-dir', repo, 'merge-base', '--is-ancestor', commits['v1.0.0'], commits['v1.0.1']]).status,
    0,
    'the fixture does not fool plain git, so it proves nothing',
  );

  const box = sandbox();
  const withReplace = { OD_DEPLOY_REPO: repo };
  assert.strictEqual(deploy(box, ['v1.0.1'], withReplace).status, 0);
  assert.strictEqual(revision(box), commits['v1.0.1'], 'the tagged commit was built, not its replacement');
  nextSecond();
  const older = deploy(box, ['v1.0.0'], withReplace);
  assert.strictEqual(older.status, 1, older.output);
  assert.match(older.output, /is older than the live release/);
});

check('the deploy log is readable by its owner only', () => {
  const box = sandbox();
  assert.strictEqual(deploy(box, ['v1.0.1']).status, 0);
  assert.strictEqual(fs.statSync(box.logs).mode & 0o777, 0o700);
  const [log] = fs.readdirSync(box.logs);
  assert.strictEqual(fs.statSync(path.join(box.logs, log)).mode & 0o077, 0);
});

check('a backup somebody else put beside the state copies is left alone and never restored', () => {
  const box = sandbox();
  // Names that sort before, between and after od-deploy's own, and one that starts like them.
  const others = ['0-before', 'keycloak', 'zz-mine', '29991231T235959Z-before-the-upgrade'].map((name) =>
    path.join(box.backups, name),
  );
  for (const dir of others) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'keep'), 'mine\n');
  }
  assert.strictEqual(deploy(box, ['v1.0.0']).status, 0);
  nextSecond();
  assert.strictEqual(deploy(box, ['v1.0.1']).status, 0);
  assert.strictEqual(backups(box).length, others.length + 1, "one state copy of od-deploy's own");
  nextSecond();

  const back = deploy(box, ['--rollback']);
  assert.strictEqual(back.status, 0, back.output);
  assert.strictEqual(revision(box), commits['v1.0.0']);
  for (const dir of others) assert.strictEqual(read(path.join(dir, 'keep')), 'mine\n');

  const twice = deploy(box, ['--rollback']);
  assert.strictEqual(twice.status, 1);
  assert.match(twice.output, /nothing to roll back to/);
});

check("a deploy takes docker/.env, Keycloak's settings, along, and follows no link to do it", () => {
  const box = sandbox();
  const secrets = path.join(box.app, 'docker', '.env');
  fs.mkdirSync(path.dirname(secrets));
  fs.writeFileSync(secrets, 'KEYCLOAK_DB_PASSWORD=one\n', { mode: 0o600 });
  assert.strictEqual(deploy(box, ['v1.0.0']).status, 0);
  assert.strictEqual(read(secrets), 'KEYCLOAK_DB_PASSWORD=one\n');
  assert.strictEqual(fs.statSync(secrets).mode & 0o777, 0o600);
  // It came once the build was over, so no build step could read it.
  assert.ok(!read(`${box.calls}.npm-context`).includes('compose-env'), 'the build saw docker/.env');

  // The build left links where the file and its directory go: root writes through neither.
  const outside = path.join(box.root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, '.env'), 'outside\n');
  for (const link of [`ln -s '${outside}/.env' docker/.env`, `rm -r docker; ln -s '${outside}' docker`]) {
    nextSecond();
    fs.rmSync(box.envVars.OD_LIVE_RECORD, { force: true });
    fs.writeFileSync(path.join(box.app, 'REVISION'), 'initial\n');
    const result = deploy(box, ['--allow-older', 'v1.0.1'], { STUB_BUILD: link });
    assert.strictEqual(result.status, 0, result.output);
    assert.strictEqual(read(path.join(outside, '.env')), 'outside\n');
    if (link.startsWith('ln')) assert.strictEqual(read(secrets), 'KEYCLOAK_DB_PASSWORD=one\n');
    else assert.match(result.output, /not carried over/);
  }

  // A link in the live tree is not read through either: a tree an earlier release left may have one.
  const other = sandbox();
  const live = path.join(other.app, 'docker', '.env');
  fs.mkdirSync(path.dirname(live));
  fs.symlinkSync(path.join(outside, '.env'), live);
  const result = deploy(other, ['v1.0.0']);
  assert.strictEqual(result.status, 0, result.output);
  assert.match(result.output, /not carried over/);
  assert.ok(!fs.existsSync(live));
});

check('one rollback point is kept, and --rollback returns to it', () => {
  const box = sandbox();
  assert.strictEqual(deploy(box, ['v1.0.0']).status, 0);
  nextSecond();
  assert.strictEqual(deploy(box, ['v1.0.1']).status, 0);

  // Two deploys, one previous tree and one state copy: the older pair was removed.
  const previous = beside(box, 'prev-');
  assert.strictEqual(previous.length, 1);
  assert.strictEqual(read(path.join(previous[0], 'REVISION')).trim(), commits['v1.0.0']);
  assert.strictEqual(backups(box).length, 1);
  nextSecond();

  const back = deploy(box, ['--rollback']);
  assert.strictEqual(back.status, 0, back.output);
  assert.strictEqual(revision(box), commits['v1.0.0']);
  const state = read(path.join(box.data, 'state.db'));
  assert.ok(!state.includes(commits['v1.0.1']), `state still carries the withdrawn release:\n${state}`);
  assert.deepStrictEqual(backups(box), [], 'the rollback point was used up');
  // Root's record went back with the tree: v1.0.1 is newer than what is live again.
  assert.strictEqual(read(box.envVars.OD_LIVE_RECORD).trim(), commits['v1.0.0']);
  assert.deepStrictEqual(beside(box, 'prev-'), []);

  const twice = deploy(box, ['--rollback']);
  assert.strictEqual(twice.status, 1);
  assert.match(twice.output, /nothing to roll back to/);
  assert.strictEqual(revision(box), commits['v1.0.0']);
});

check('a second deploy is refused while one holds the lock', () => {
  const box = sandbox();
  const lock = box.envVars.OD_LOCK_FILE;
  fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
  // The holder waits for the lock, then says it has it. It used to try once (`flock -n`) while
  // this test probed the same lock to see whether it was held: when the probe held it at that
  // moment, the holder gave up, nothing held the lock, and the deploy below went through.
  const held = path.join(box.root, 'lock-held');
  const holder = spawn('flock', [lock, 'sh', '-c', `touch '${held}' && exec sleep 30`], {
    stdio: 'ignore',
    detached: true,
  });
  try {
    for (let i = 0; i < 100 && !fs.existsSync(held); i += 1) must('sleep', ['0.1']);
    assert.ok(fs.existsSync(held), 'the holder never took the lock');
    const result = deploy(box, ['v1.0.1']);
    assert.strictEqual(result.status, 1, result.output);
    assert.match(result.output, /another deploy is running/);
    assert.deepStrictEqual(calls(box), []);
  } finally {
    process.kill(-holder.pid, 'SIGKILL');
  }
});

check('the lock is in a directory of the account that deploys, and opening it truncates nothing', () => {
  const box = sandbox();
  const lock = box.envVars.OD_LOCK_FILE;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, 'kept\n');
  assert.strictEqual(deploy(box, ['v1.0.1']).status, 0);
  assert.strictEqual(read(lock), 'kept\n');
  assert.strictEqual(fs.statSync(path.dirname(lock)).mode & 0o777, 0o700);

  // A link where the lock's directory goes is refused before anything else happens.
  const linked = sandbox();
  const elsewhere = path.join(linked.root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.dirname(linked.envVars.OD_LOCK_FILE));
  const result = deploy(linked, ['v1.0.1']);
  assert.strictEqual(result.status, 1, result.output);
  assert.match(result.output, /must be a directory owned by uid \d+, not a link/);
  assert.deepStrictEqual(calls(linked), []);
  assert.ok(!fs.existsSync(path.join(elsewhere, 'lock')), 'nothing was created through the link');
});

check('nothing the caller exports changes what a deploy reads, writes or runs', () => {
  const box = sandbox();
  const planted = path.join(TMP, 'planted');
  fs.mkdirSync(planted);
  const ran = path.join(TMP, 'planted-ran');
  for (const name of ['git', 'systemctl', 'runuser', 'npm', 'find', 'date']) {
    fs.writeFileSync(path.join(planted, name), `#!/bin/sh\necho ${name} >>'${ran}'\nexit 1\n`, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(planted, 'bash-env'), `echo BASH_ENV >>'${ran}'\n`);
  const elsewhere = Object.fromEntries(
    Object.keys(box.envVars)
      .filter((name) => name.startsWith('OD_'))
      .map((name) => [name, path.join(planted, 'elsewhere', name)]),
  );
  const result = deploy(
    box,
    ['v1.0.1'],
    {},
    {
      ...BASE_ENV,
      ...elsewhere,
      OD_HEALTH_URL: 'http://192.0.2.1/health',
      OD_KEEP: 'x',
      PATH: `${planted}${path.delimiter}${BASE_ENV.PATH}`,
      BASH_ENV: path.join(planted, 'bash-env'),
      'BASH_FUNC_stat%%': `() { echo function >>'${ran}'; }`,
      GIT_DIR: planted,
      TMPDIR: planted,
    },
  );
  assert.strictEqual(result.status, 0, result.output);
  assert.strictEqual(revision(box), commits['v1.0.1']);
  assert.ok(!fs.existsSync(ran), `ran from the caller's environment: ${fs.existsSync(ran) && read(ran)}`);
  assert.ok(!fs.existsSync(path.join(planted, 'elsewhere')), 'a path came from the environment');

  // CONTROL: the same names in the file do count.
  const kept = sandbox();
  assert.match(deploy(kept, ['v1.0.1'], { OD_KEEP: 'x' }).output, /OD_KEEP must be a whole number/);
  // The default PATH and paths are what a host has: no setting in the environment is looked at.
  const text = read(OD_DEPLOY);
  assert.match(text, /^#!\/bin\/bash -p\n/);
  assert.match(text, /^CONFIG=\/etc\/mcp-open-discovery\/od-deploy\.conf$/m);
});

check('the settings file is refused unless it is a plain file only its owner can write', () => {
  const run = (box, file) => sh(OD_DEPLOY, ['--config', file, 'v1.0.1'], { env: BASE_ENV });
  const box = sandbox();
  const file = configure(box);
  const refused = (path_, why) => {
    const result = run(box, path_);
    assert.strictEqual(result.status, 1, `${result.stdout}${result.stderr}`);
    assert.match(result.stderr, why);
    assert.strictEqual(revision(box), 'initial');
    assert.deepStrictEqual(calls(box), []);
  };
  fs.chmodSync(file, 0o620);
  refused(file, /nobody else can write/);
  fs.chmodSync(file, 0o600);
  // One that another account owns: given away when this runs as root, and one of root's otherwise.
  const foreign = process.getuid() === 0 ? path.join(box.root, 'foreign.conf') : '/etc/passwd';
  if (process.getuid() === 0) {
    fs.copyFileSync(file, foreign);
    fs.chownSync(foreign, 65534, 65534);
  }
  refused(foreign, /must be a regular file that root owns/);
  const link = path.join(box.root, 'link.conf');
  fs.symlinkSync(file, link);
  refused(link, /must be a regular file/);
  refused(path.join(box.root, 'absent.conf'), /no such file/);
  for (const line of ['OD_UNKNOWN=1', 'PATH=/tmp', 'OD_KEEP', '$(id)=1']) {
    fs.writeFileSync(file, `${line}\n`);
    refused(file, /not a setting/);
  }
  // A value is text: nothing in it is run or expanded.
  const ran = path.join(TMP, 'config-ran');
  const literal = sandbox();
  assert.match(deploy(literal, ['v1.0.1'], { OD_KEEP: `$(touch ${ran})` }).output, /must be a whole number/);
  assert.ok(!fs.existsSync(ran));
});

// A tagged tree is what a pusher chose. A tracked link must not decide where something else writes.
check('a tree with a symbolic link, or a directory named REVISION, is refused before it is unpacked', () => {
  const source = path.join(TMP, 'links');
  must('git', ['clone', '--quiet', WORK, source]);
  const victim = path.join(TMP, 'victim');
  const inside = (...args) =>
    must('git', ['-C', source, '-c', 'user.name=f', '-c', 'user.email=f@example.invalid', ...args]);
  // Each on main, on top of the healthy v1.0.1.
  const tagged = (tag, change) => {
    inside('checkout', '--quiet', '-B', 'main', commits['v1.0.1']);
    change();
    inside('add', '-A', '-f');
    inside('commit', '--quiet', '-m', tag);
    inside('tag', tag);
    const bare = path.join(TMP, `${tag}.git`);
    must('git', ['clone', '--quiet', '--bare', source, bare]);
    return { OD_DEPLOY_REPO: bare };
  };
  const link = (target, name) => () => {
    fs.mkdirSync(path.dirname(path.join(source, name)), { recursive: true });
    fs.symlinkSync(target, path.join(source, name));
  };
  for (const [tag, change, why] of [
    ['v2.0.0', link(victim, 'REVISION'), /tracks a symbolic link, which a release may not: REVISION/],
    ['v2.0.1', link('../../../../victim', 'a/b'), /tracks a symbolic link, which a release may not: a\/b/],
    ['v2.0.2', link('package.json', 'REVISION'), /tracks a symbolic link/],
    [
      'v2.0.3',
      () => (fs.mkdirSync(path.join(source, 'REVISION')), fs.writeFileSync(path.join(source, 'REVISION/x'), '')),
      /tracks a directory named REVISION/,
    ],
  ]) {
    fs.writeFileSync(victim, 'kept\n');
    const box = sandbox();
    const result = deploy(box, [tag], tagged(tag, change));
    assert.strictEqual(result.status, 1, `${tag}:\n${result.output}`);
    assert.match(result.output, why, tag);
    assert.strictEqual(read(victim), 'kept\n', `${tag} was written through`);
    assert.strictEqual(revision(box), 'initial');
    assert.deepStrictEqual(calls(box), []);
    assert.deepStrictEqual(beside(box, 'new-'), [], 'nothing was unpacked');
  }
  // CONTROL: a tracked REVISION file deploys, and then says the commit.
  const fine = tagged('v2.0.4', () => {
    fs.writeFileSync(path.join(source, 'REVISION'), 'mine\n');
  });
  const box = sandbox();
  const result = deploy(box, ['v2.0.4'], fine);
  assert.strictEqual(result.status, 0, result.output);
  assert.strictEqual(revision(box), inside('rev-parse', 'v2.0.4^{commit}'));
  // And the account that unpacked the tree is the one that writes it.
  assert.match(read(`${box.calls}.runuser`), /^-u \S+ -- tee -- \S+\.new-[0-9a-f]+\/REVISION$/m);
});

check('a tree goes live owned by root, readable by all and writable by nobody else', () => {
  const box = sandbox();
  // The tree a first deploy replaces, as an earlier installer left it, with a file of secrets.
  fs.chmodSync(path.join(box.app, 'package.json'), 0o666);
  assert.strictEqual(deploy(box, ['v1.0.0']).status, 0);
  nextSecond();
  const sloppy = failing(
    'npm',
    'mkdir -p dist-ts/src; echo built >dist-ts/src/main.js; chmod 0666 dist-ts/src/main.js; chmod 0777 dist-ts; echo x >own; chmod 0600 own; echo x >suid; chmod 4755 suid',
  );
  const result = deploy(box, ['v1.0.1'], sloppy(box));
  assert.strictEqual(result.status, 0, result.output);
  const mode = (name) => (fs.statSync(path.join(box.app, name)).mode & 0o7777).toString(8);
  assert.deepStrictEqual(['dist-ts/src/main.js', 'dist-ts', 'own', 'suid'].map(mode), ['644', '755', '644', '755']);
  // Given to the account od-deploy runs as, after the service and its account's processes ended and
  // before it starts again.
  const self = `${os.userInfo().uid}:${os.userInfo().gid}`;
  assert.match(
    read(`${box.calls}.chown`),
    new RegExp(`^-h ${self} \\S+\\.new-[0-9a-f]+[^\\n]* after stop mcp-open-discovery$`, 'm'),
  );

  // A rollback does the same for the tree it puts back.
  const [previous] = beside(box, 'prev-');
  fs.chmodSync(path.join(previous, 'package.json'), 0o666);
  nextSecond();
  assert.strictEqual(deploy(box, ['--rollback']).status, 0);
  assert.strictEqual(mode('package.json'), '644');
});

check('od-deploy-push passes one release tag to od-deploy, and nothing else', () => {
  const record = path.join(TMP, 'push-calls');
  const fake = path.join(STUBS, 'fake-od-deploy-for-push');
  fs.writeFileSync(fake, `#!/usr/bin/env bash\necho "$#:$*" >>"${record}"\nexit 7\n`, { mode: 0o755 });
  const wrapper = withPath(PUSH, '/usr/local/sbin/od-deploy', fake);
  const run = (args) => {
    fs.rmSync(record, { force: true });
    // The variable that once named the command is not looked at.
    const result = sh(wrapper, args, { env: { ...BASE_ENV, OD_DEPLOY_BIN: '/bin/false' } });
    return { status: result.status, passed: fs.existsSync(record) ? read(record).trim() : null };
  };
  // The tag goes through as the only argument, and od-deploy's status comes back.
  assert.deepStrictEqual(run(['v1.0.1']), { status: 7, passed: '1:v1.0.1' });
  assert.deepStrictEqual(run(['v1.0.0-beta.2+build.5']), { status: 7, passed: '1:v1.0.0-beta.2+build.5' });
  // With no argument pattern in sudoers, every one of these reaches the wrapper.
  for (const args of [
    [],
    ['--rollback'],
    ['--allow-older', 'v1.0.0'],
    ['v1.0.1', '--rollback'],
    ['v1.0.1 --rollback'],
    ['v1.0.1\n--rollback'],
    ['main'],
    ['v1;id'],
    ['-v1'],
  ]) {
    assert.deepStrictEqual(run(args), { status: 1, passed: null }, JSON.stringify(args));
  }
});

check('the sudoers rule has no argument pattern', () => {
  // sudo-rs (Ubuntu 25.10 and later) rejects a wildcard in command arguments, which stopped the
  // first setup on a real host. The rule is the account, the runas user and one path.
  const setup = read(SETUP);
  const rule = setup.match(/printf '(%s ALL=\(root\) NOPASSWD: [^']*)'/);
  assert.ok(rule, 'setup-push-deploy.sh no longer writes the rule this test knows');
  assert.strictEqual(rule[1], '%s ALL=(root) NOPASSWD: %s\\n');
  assert.match(setup, /printf '%s ALL=\(root\) NOPASSWD: %s\\n' "\$DEPLOY_USER" "\$PUSH_BIN"/);
  // The command is one absolute path, and the account's environment is not kept for it.
  assert.match(setup, /^PUSH_BIN="\/usr\/local\/sbin\/od-deploy-push"$/m);
  assert.match(setup, /printf 'Defaults:%s env_reset\\n' "\$DEPLOY_USER"/);
  assert.match(setup, /od-deploy-push\.sh" "\$PUSH_BIN"/, 'the wrapper is installed');
  // And the hook runs that same path.
  assert.match(read(HOOK), /\/usr\/local\/sbin\/od-deploy-push\b/);
});

check('the hook starts a deploy for one pushed release tag, and for nothing else', () => {
  const record = path.join(TMP, 'hook-calls');
  const fake = path.join(STUBS, 'fake-od-deploy');
  fs.writeFileSync(fake, `#!/usr/bin/env bash\necho "$*" >>"${record}"\nexit "\${FAKE_STATUS:-0}"\n`, {
    mode: 0o755,
  });
  const hook = withPath(HOOK, '/usr/local/sbin/od-deploy-push', fake);
  const zero = '0'.repeat(40);
  const id = commits['v1.0.1'];
  function push(lines, status = '0') {
    fs.rmSync(record, { force: true });
    const result = sh(hook, [], {
      input: lines.map((line) => `${line}\n`).join(''),
      env: {
        ...BASE_ENV,
        PATH: `${STUBS}${path.delimiter}${BASE_ENV.PATH}`,
        FAKE_STATUS: status,
      },
    });
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
      started: fs.existsSync(record) ? read(record).trim().split('\n') : [],
    };
  }

  const branch = push([`${zero} ${id} refs/heads/main`]);
  assert.deepStrictEqual(branch.started, []);
  assert.match(branch.output, /nothing deployed/);

  const tag = push([`${zero} ${id} refs/heads/main`, `${zero} ${id} refs/tags/v1.0.1`]);
  assert.deepStrictEqual(tag.started, ['v1.0.1']);
  assert.match(tag.output, /OK, v1\.0\.1 is live/);

  // Not release tags, a deleted release tag, and two release tags at once.
  assert.deepStrictEqual(push([`${zero} ${id} refs/tags/nightly`]).started, []);
  assert.deepStrictEqual(push([`${zero} ${id} refs/heads/v1.0.1`]).started, []);
  assert.deepStrictEqual(push([`${id} ${zero} refs/tags/v1.0.1`]).started, []);
  const two = push([`${zero} ${id} refs/tags/v1.0.0`, `${zero} ${id} refs/tags/v1.0.1`]);
  assert.deepStrictEqual(two.started, []);
  assert.match(two.output, /NOTHING DEPLOYED/);
  // The pusher's account has git-shell and no root, so the way forward it is told must be root's.
  assert.doesNotMatch(two.output, /ssh <host>/);
  assert.match(two.output, /As root on the host, run: od-deploy <tag>/);

  // git ignores this hook's exit status, so the outcome has to be in the words.
  assert.match(push([`${zero} ${id} refs/tags/v1.0.1`], '2').output, /FAILED and ROLLED BACK/);
  assert.match(push([`${zero} ${id} refs/tags/v1.0.1`], '3').output, /rollback is NOT healthy/);
  assert.match(push([`${zero} ${id} refs/tags/v1.0.1`], '1').output, /live release is unchanged/);
});

console.log(`\npush-to-deploy: ${checks} checks passed`);
