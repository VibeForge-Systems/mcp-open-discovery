'use strict';

// What scripts/install_ubuntu.sh puts in /opt/mcp-open-discovery, whose it is, and what root uses.
//
// The installer and od-deploy run as root and are run again and again on one host. Nothing they
// source, run or read as configuration may be a file the service account can change, or whoever gets
// hold of that account gets root at the next maintenance run. So:
//
//   - the tree holds the files git tracks and the build's own output, and nothing else from the
//     checkout: no .env, no data directory;
//   - it is root's copy of what the service account built, with every tracked file taken from the
//     checkout again;
//   - root takes its scripts and settings from the checkout, never from the installed tree;
//   - a check at the end of each run lists what the account could still write;
//   - files with secrets are never readable by others, not even while they are written, and no
//     command line holds a secret.
//
// The functions are bash, so they are run as bash, on a temporary directory. Everything here works
// without root: owners are then this account's, and modes are what is compared.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const INSTALLER = path.join(REPO, 'scripts', 'install_ubuntu.sh');
const OD_DEPLOY = path.join(REPO, 'scripts', 'deploy', 'od-deploy.sh');
const APP_TREE = path.join(REPO, 'scripts', 'lib', 'app_tree.sh');
const installer = fs.readFileSync(INSTALLER, 'utf8');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'od-app-tree-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

// A git hook exports GIT_DIR and friends, which would point the calls below at this repository.
const ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
Object.assign(ENV, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });
const { username, uid, gid } = os.userInfo();

function bash(script, args = [], options = {}) {
  const result = spawnSync('bash', ['-c', `set -euo pipefail\n${script}`, 'bash', ...args], {
    encoding: 'utf8',
    env: ENV,
    ...options,
  });
  if (result.error) throw result.error;
  return result;
}
function must(script, args, options) {
  const result = bash(script, args, options);
  assert.strictEqual(result.status, 0, `${script}\n${result.stdout}${result.stderr}`);
  return result.stdout.trim();
}
const write = (file, text, mode) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  if (mode) fs.chmodSync(file, mode);
};
const mode = (file) => (fs.lstatSync(file).mode & 0o7777).toString(8);
const files = (dir) => must('cd "$1" && find . ! -type d | sort', [dir]).split('\n');
/** A function of the installer, cut out of it. */
function installerFunction(name) {
  const start = installer.indexOf(`\n${name}() {\n`);
  assert.ok(start >= 0, `install_ubuntu.sh no longer defines ${name}`);
  return installer.slice(start + 1, installer.indexOf('\n}\n', start) + 3);
}

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log(`  ok  ${name}`);
}

/** A checkout as a developer has one: tracked files, one edited, one deleted, and private ones. */
function checkout() {
  const dir = fs.mkdtempSync(path.join(TMP, 'checkout-'));
  write(path.join(dir, 'package.json'), '{}\n');
  write(path.join(dir, 'docker/compose.yml'), 'services: {}\n');
  write(path.join(dir, 'scripts/tool.sh'), '#!/bin/sh\n', 0o755);
  write(path.join(dir, 'src/main.ts'), 'committed\n');
  write(path.join(dir, 'gone.txt'), 'x\n');
  write(path.join(dir, '.gitignore'), '.env\nignored/\n');
  must('cd "$1" && git init -q . && git add -A && git -c user.name=f -c user.email=f@example.invalid commit -qm f', [
    dir,
  ]);
  write(path.join(dir, 'src/main.ts'), 'edited\n', 0o666);
  fs.rmSync(path.join(dir, 'gone.txt'));
  for (const name of ['.env', 'docker/.env', 'data/mcp_creds_key', 'ignored/x', 'src/main.ts~', 'src/.main.ts.swp']) {
    write(path.join(dir, name), 'private\n');
  }
  return dir;
}
const TRACKED = ['./.gitignore', './docker/compose.yml', './package.json', './scripts/tool.sh', './src/main.ts'];
const exportTo = (from, to, ...only) =>
  must('. "$1"; app_tree_export "$2" "$3" "$4" "${@:5}"', [APP_TREE, from, to, `${uid}:${gid}`, ...only]);

check('only what git tracks is copied from the checkout', () => {
  const from = checkout();
  const to = fs.mkdtempSync(path.join(TMP, 'app-'));
  exportTo(from, to);
  assert.deepStrictEqual(files(to), TRACKED);
  assert.strictEqual(fs.readFileSync(path.join(to, 'src/main.ts'), 'utf8'), 'edited\n', 'as in the working tree');
  assert.strictEqual(mode(path.join(to, 'src/main.ts')), '644');
  assert.strictEqual(mode(path.join(to, 'scripts/tool.sh')), '755');
});

check('what the service account built is copied, and every tracked file comes from the checkout', () => {
  const from = checkout();
  const built = fs.mkdtempSync(path.join(TMP, 'built-'));
  exportTo(from, built);
  // The build's output, in modes a build may leave.
  write(path.join(built, 'dist-ts/src/main.js'), 'built\n', 0o666);
  write(path.join(built, 'node_modules/.bin-real'), 'x\n', 0o4777);
  fs.symlinkSync('.bin-real', path.join(built, 'node_modules/link'));
  // And what a hostile step could leave. The times are kept, so only the content tells.
  const outside = path.join(TMP, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  const original = fs.statSync(path.join(built, 'package.json'));
  write(path.join(built, 'package.json'), '[]\n');
  fs.utimesSync(path.join(built, 'package.json'), original.atime, original.mtime);
  write(path.join(built, 'docker/.env'), 'COMPOSE_FILE=mine\n');
  write(path.join(built, 'docker/compose.yml'), 'mine\n');
  fs.rmSync(path.join(built, 'scripts'), { recursive: true });
  fs.symlinkSync(outside, path.join(built, 'scripts'));
  fs.rmSync(path.join(built, 'src'), { recursive: true });
  fs.symlinkSync(outside, path.join(built, 'src'));

  const app = fs.mkdtempSync(path.join(TMP, 'app-'));
  must('. "$1"; app_tree_take "$2" "$3"', [APP_TREE, built, app]);
  exportTo(from, app);
  assert.deepStrictEqual(
    files(app),
    [...TRACKED, './dist-ts/src/main.js', './node_modules/.bin-real', './node_modules/link'].sort((a, b) =>
      a < b ? -1 : 1,
    ),
  );
  assert.strictEqual(fs.readFileSync(path.join(app, 'package.json'), 'utf8'), '{}\n');
  assert.strictEqual(fs.readFileSync(path.join(app, 'docker/compose.yml'), 'utf8'), 'services: {}\n');
  assert.ok(fs.lstatSync(path.join(app, 'src')).isDirectory());
  assert.deepStrictEqual(fs.readdirSync(outside), [], 'nothing was written through a link');
  assert.strictEqual(mode(path.join(app, 'dist-ts/src/main.js')), '644');
  assert.strictEqual(mode(path.join(app, 'node_modules/.bin-real')), '755', 'no setuid bit, no write for others');
  assert.notStrictEqual(
    fs.statSync(path.join(app, 'dist-ts/src/main.js')).ino,
    fs.statSync(path.join(built, 'dist-ts/src/main.js')).ino,
    'a copy, which a file left open in the build does not reach',
  );
});

check('the check lists each file the account could change, and each directory above', () => {
  const list = (account, ...paths) =>
    must('. "$1"; app_tree_writable_by "$2" "${@:3}"', [APP_TREE, account, ...paths])
      .split('\n')
      .filter(Boolean);
  const root = fs.mkdtempSync(path.join(TMP, 'own-'));
  fs.chmodSync(root, 0o755);
  const app = path.join(root, 'app');
  write(path.join(app, 'fine'), 'x', 0o644);
  write(path.join(app, 'sub/open'), 'x', 0o644);
  fs.chmodSync(app, 0o755);
  fs.chmodSync(path.join(app, 'sub'), 0o755);
  // Files of this account, looked at for another one.
  assert.deepStrictEqual(list('nobody', app, path.join(root, 'absent')), []);
  fs.chmodSync(path.join(app, 'sub/open'), 0o646);
  assert.deepStrictEqual(list('nobody', app), [path.join(app, 'sub/open')]);
  fs.chmodSync(path.join(app, 'sub/open'), 0o644);
  fs.chmodSync(root, 0o757);
  assert.deepStrictEqual(list('nobody', app), [root], 'who can write the directory above can replace the tree');
  fs.chmodSync(root, 0o755);
  // Its own files, for itself, whatever their mode.
  fs.chmodSync(path.join(app, 'fine'), 0o444);
  assert.ok(list(username, app).includes(path.join(app, 'fine')));
  // And the installer ends with it.
  const last = installer.indexOf('check_install_ownership.sh")"; then');
  assert.ok(last > installer.indexOf('systemctl restart "$SERVICE_NAME"'));
  assert.match(installer.slice(last), /^[^\n]*\n\techo "\$writable" >&2\n\tdie /);
});

check('root sources and runs nothing from a tree the service account can write', () => {
  // Every file the installer sources, and every script it starts, by the variable it is named with.
  const sourced = [...installer.matchAll(/^\s*(?:\.|source)\s+"?([^"\s]+)"?/gm)].map((m) => m[1]);
  assert.deepStrictEqual(sourced.sort(), [
    '$env_merge_lib',
    '${source_root}/scripts/lib/app_tree.sh',
    '${source_root}/scripts/lib/broker.sh',
    '${source_root}/scripts/lib/pins.env',
    '/etc/os-release',
  ]);
  assert.match(installer, /^env_merge_lib="\$\{source_root\}\/scripts\/lib\/env_merge\.sh"$/m);
  assert.match(installer, /^template="\$\{source_root\}\/scripts\/server\.env\.template"$/m);
  // Nothing hands the tree to the account, and nothing builds in the live one.
  assert.doesNotMatch(installer, /chown[^\n]*APP_USER[^\n]*"?\$\{?APP_DIR/);
  assert.doesNotMatch(installer, /runuser|as_app_user/);
  // The copy goes live only after the tracked files were put back over it.
  const order = [
    'app_tree_take "$build_tree" "$new_tree"',
    'app_tree_export "$source_root" "$new_tree" root:root',
    'mv -- "$new_tree" "$APP_DIR"',
    'docker compose -f "${APP_DIR}/docker/compose.yml"',
  ].map((text) => installer.indexOf(text));
  assert.ok(order[0] > 0 && order.every((at, i) => i === 0 || at > order[i - 1]), String(order));
});

check('the installer builds in the same confinement as od-deploy, with a clean environment', () => {
  const confinement = (text) => {
    const start = text.indexOf('systemd-run --quiet');
    return [...text.slice(start, text.indexOf('-- "$@"', start)).matchAll(/-p ("[^"]*"|\S+(?:"[^"]*")?)/g)].map((m) =>
      m[1].replace(/"/g, ''),
    );
  };
  const mine = confinement(installer);
  assert.ok(mine.length > 15, String(mine));
  assert.deepStrictEqual(mine, confinement(fs.readFileSync(OD_DEPLOY, 'utf8')));

  // Run it with a stand-in for systemd-run that prints what it was given.
  const stubs = fs.mkdtempSync(path.join(TMP, 'stubs-'));
  write(path.join(stubs, 'systemd-run'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', 0o755);
  const given = must(`${installerFunction('build_step')}\nbuild_step /t npm ci`, [], {
    env: {
      PATH: `${stubs}${path.delimiter}${process.env.PATH}`,
      APP_USER: 'mcpod',
      BUILD_HOME: '/b/home',
      DATA_DIR: '/d',
      ENV_FILE: '/e',
      HTTPS_PROXY: 'http://user:secret@proxy.example.com',
      npm_config_registry: 'https://registry.example.com',
      NODE_OPTIONS: '--require /x',
    },
  }).split('\n');
  assert.deepStrictEqual(
    given.filter((arg) => arg.startsWith('--setenv') && !arg.includes('nodedir')),
    ['--setenv=HOME=/b/home', '--setenv=HTTPS_PROXY', '--setenv=npm_config_build_from_source=true'],
    'a proxy goes in by name, without its value; no npm or Node.js setting of the caller goes in',
  );
  assert.deepStrictEqual(given.slice(-3), ['--', 'npm', 'ci']);
});

check('a file with secrets is private from the moment it exists', () => {
  const dir = fs.mkdtempSync(path.join(TMP, 'secret-'));
  const target = path.join(dir, 'keycloak-admin.env');
  // Written before, readable by all; and a umask that hides nothing.
  write(target, 'old\n', 0o666);
  const reader = fs.openSync(target, 'r');
  must(
    `umask 000\n${installerFunction('secret_file')}\n` +
      '{ for i in 1 2 3 4 5 6 7 8 9 10; do set -- "$1" "$1"/.secret.*; [[ ! -e "$2" ]] || break; sleep 0.1; done; stat -c %a "$2"; } | secret_file "$1/keycloak-admin.env"',
    [dir],
  );
  assert.strictEqual(fs.readFileSync(target, 'utf8'), '600\n', 'its mode while it was being written');
  assert.strictEqual(mode(target), '600');
  assert.strictEqual(
    fs.readFileSync(reader, 'utf8'),
    'old\n',
    'whoever had the old file open does not see the new one',
  );
  assert.deepStrictEqual(fs.readdirSync(dir), ['keycloak-admin.env']);

  // Both files of secrets are written with it, and server.env is staged under umask 077.
  assert.match(installer, /\} \| secret_file "\$\{ENV_DIR\}\/keycloak-admin\.env"/);
  assert.match(installer, /secret_file "\$compose_env" <<-ENVEOF/);
  const staged = installer.slice(
    installer.indexOf('env_stage="$(mktemp'),
    installer.indexOf('mv -f "${env_stage}/merged"'),
  );
  assert.match(staged, /^[^\n]*\numask 077\n/);
  assert.doesNotMatch(staged, /umask 0?22/);
});

check('no command line of the installer holds a secret', () => {
  // The broker part, run with a rabbitmqctl that records what it is given.
  const start = installer.indexOf('\trabbit_out=""');
  const end = installer.indexOf('\tok "configured broker user');
  assert.ok(start > 0 && end > start);
  const dir = fs.mkdtempSync(path.join(TMP, 'rabbit-'));
  for (const [known, verb] of [
    ['', 'add_user'],
    ['mcp\t[]', 'change_password'],
  ]) {
    const log = path.join(dir, verb);
    write(
      path.join(dir, 'rabbitmqctl'),
      `#!/bin/bash\necho "argv: $*" >>'${log}'\ncase "$1" in\n  list_users) printf '%s\\n' '${known}' ;;\n` +
        `  add_user | change_password) echo "stdin: $(cat)" >>'${log}' ;;\nesac\n`,
      0o755,
    );
    must(`info() { :; }; warn() { :; }; die() { exit 1; }\n${installer.slice(start, end)}`, [], {
      env: { PATH: `${dir}${path.delimiter}${process.env.PATH}`, AMQP_USER: 'mcp', amqp_password: 'the-password' },
    });
    const recorded = fs.readFileSync(log, 'utf8');
    assert.match(recorded, new RegExp(`^argv: ${verb} mcp\\nstdin: the-password$`, 'm'));
    assert.doesNotMatch(recorded, /argv:.*the-password/);
  }

  // Elsewhere a secret is only ever assigned, printed by a builtin, written in a heredoc, or put in
  // the environment of one command. A line that uses one any other way is a new one to look at.
  const secret =
    /\$\{?(?:amqp_password|creds_key|oauth_client_secret|keycloak_admin_password|keycloak_db_password|realm_user_password|amqp_url|rendered)\b/;
  const allowed = [
    /^\s*(?:\[\[|if \[\[)/, // tests are a keyword of the shell
    /^\s*printf /,
    /^\s*rendered="/,
    /^\s*[A-Z_]+=\$\{\w+\}$/, // the heredoc
    /^\s*(?:[A-Z_]+="[^"]*" ?)+\\$/, // NAME="$value" \ before a command
    /^\s*(?:if realm_output="\$\()?KEYCLOAK_ADMIN_PASSWORD="\$keycloak_admin_password"[^|;]*\\$/,
    /rabbitmqctl (?:add_user|change_password) "\$AMQP_USER" <<<"\$amqp_password"/,
    /^\s*amqp_url="/,
    /^\s*die "unsubstituted placeholder.*<<<"\$rendered"/,
  ];
  const odd = installer
    .split('\n')
    .filter((line) => !/^\s*#/.test(line) && secret.test(line) && !allowed.some((shape) => shape.test(line)));
  assert.deepStrictEqual(odd, []);
});

check('the compose network keeps its range on a second run, and a first run picks a free one', () => {
  // docker, for the two questions the function asks: which networks there are, and their ranges.
  // Each network is "<id> <range> [own]"; the filters name the one compose made for this stack.
  const pick = (...networks) => {
    const box = fs.mkdtempSync(path.join(TMP, 'networks-'));
    write(path.join(box, 'networks'), networks.map((line) => `${line}\n`).join(''));
    write(
      path.join(box, 'docker'),
      [
        '#!/usr/bin/env bash',
        `list='${path.join(box, 'networks')}'`,
        'if [[ "$2" == ls ]]; then',
        '  case "$*" in',
        '    *compose.project=docker*compose.network=mcp-network*) awk \'$3 == "own" { print $1 }\' "$list" ;;',
        '    *--filter*) exit 0 ;;',
        '    *) awk \'{ print $1 }\' "$list" ;;',
        '  esac',
        'else',
        '  shift 2',
        '  [[ "$1" != --format ]] || { echo "requires at least 1 argument" >&2; exit 1; }',
        '  while [[ $# -gt 0 && "$1" != --format ]]; do awk -v id="$1" \'$1 == id { print $2 " " }\' "$list"; shift; done',
        'fi',
      ].join('\n'),
      0o755,
    );
    const helpers = `info() { echo "$*"; }\nwarn() { echo "$*"; }\n${installerFunction('compose_subnet_prefix')}`;
    const env = { ...ENV, PATH: `${box}${path.delimiter}${ENV.PATH}` };
    return must(`${helpers}\ncompose_subnet_prefix`, [], { env });
  };
  assert.strictEqual(pick(), '10.253.0');
  assert.strictEqual(pick('a 172.17.0.0/16', 'b 10.253.0.0/24'), '10.199.0', "another stack's network is in the way");
  assert.strictEqual(pick('a 172.17.0.0/16', 'b 10.253.0.0/24 own'), '10.253.0');
  assert.strictEqual(pick('b 10.253.0.0/24', 'c 10.77.8.0/24 own'), '10.77.8', 'one passed as an option stays too');
  assert.strictEqual(pick('b 10.253.0.0/16 own'), '10.199.0', 'a range this file could not have made is not kept');
  const all = ['10.253.0', '10.199.0', '10.198.0', '172.31.240', '192.168.243'];
  assert.strictEqual(pick(...all.map((prefix, i) => `n${i} ${prefix}.0/24`)), '', 'none is free');
});

check('the installer changes who may register clients only when it is told to', () => {
  const at = installer.indexOf('\tprovision_args=(');
  const lines = installer.slice(at, installer.indexOf('\n\t#', at));
  const args = (chosen) =>
    must(`DCR_DEFAULT_HOSTS=claude.ai; DCR_TRUSTED_HOSTS="$1"\n${lines}\necho "\${provision_args[@]}"`, [chosen]);
  assert.strictEqual(args(''), '--dcr-default-hosts claude.ai');
  assert.strictEqual(args('a.example,b.example'), '--dcr-trusted-hosts a.example,b.example');
  assert.match(installer, /^DCR_TRUSTED_HOSTS=""$/m, 'nothing is chosen unless the option is given');
  assert.match(installer, /provision "\$\{realm_args\[@\]\}" "\$\{provision_args\[@\]\}"/);
});

check('no script that runs as root writes to a fixed name in a shared directory', () => {
  for (const name of must('git ls-files "scripts/*.sh"', [], { cwd: REPO }).split('\n')) {
    const code = fs
      .readFileSync(path.join(REPO, name), 'utf8')
      .split('\n')
      .filter((line) => !/^\s*#/.test(line));
    assert.deepStrictEqual(
      code.filter((line) => /["'=\s>](?:\/var)?\/tmp\/|\/dev\/shm\/|\/run\/lock\//.test(line)),
      [],
      name,
    );
  }
});

console.log(`\ninstalled application tree: ${checks} checks passed`);
