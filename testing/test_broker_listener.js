'use strict';

// Who can reach the RabbitMQ that scripts/install_ubuntu.sh installs.
//
// Whoever holds a broker login can call every tool, so a broker the installer brings listens on
// loopback and has no guest account. A broker that was there before keeps its listener and its
// accounts: changing them could cut off a client the installer knows nothing of. Then the run says
// what is open instead.
//
// The functions are bash and are run as bash, with stand-ins for ss and rabbitmqctl.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const LIB = path.join(REPO, 'scripts', 'lib', 'broker.sh');
const installer = fs.readFileSync(path.join(REPO, 'scripts', 'install_ubuntu.sh'), 'utf8');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'od-broker-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

for (const name of ['ss', 'rabbitmqctl']) {
  const answer = path.join(TMP, `${name}.out`);
  fs.writeFileSync(path.join(TMP, name), `#!/bin/sh\n[ -f '${answer}' ] || exit 1\ncat '${answer}'\n`, { mode: 0o755 });
}
function bash(script, args = [], env = {}) {
  return spawnSync('bash', ['-c', `set -euo pipefail\n. "$1"; shift\n${script}`, 'bash', LIB, ...args], {
    encoding: 'utf8',
    env: { PATH: `${TMP}${path.delimiter}${process.env.PATH}`, ...env },
  });
}
const answers = (name, text) => fs.writeFileSync(path.join(TMP, `${name}.out`), text);
const settings = (...args) =>
  bash('broker_listener_conf "$@"', args)
    .stdout.split('\n')
    .filter((line) => line && !line.startsWith('#'));

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log(`  ok  ${name}`);
}

check('the listener settings open what was asked for and nothing else', () => {
  const local = 'listeners.tcp.local = 127.0.0.1:5672';
  assert.deepStrictEqual(settings('127.0.0.1', ''), [local]);
  assert.deepStrictEqual(settings('192.0.2.5', ''), [local, 'listeners.tcp.remote = 192.0.2.5:5672']);
  // The broker refuses two listeners on one port when one of them covers the other.
  assert.deepStrictEqual(settings('0.0.0.0', ''), ['listeners.tcp.any = 0.0.0.0:5672']);
  // With a certificate, plaintext stays on loopback whatever the address.
  for (const address of ['192.0.2.5', '0.0.0.0']) {
    assert.deepStrictEqual(settings(address, '/tls'), [
      local,
      `listeners.ssl.remote = ${address}:5671`,
      'ssl_options.certfile = /tls/cert.pem',
      'ssl_options.keyfile = /tls/key.pem',
      'ssl_options.versions.1 = tlsv1.3',
      'ssl_options.versions.2 = tlsv1.2',
    ]);
  }
});

check('every address other than loopback counts as open', () => {
  const exposed = (text) => {
    answers('ss', text);
    const result = bash('broker_exposed_addresses 5672');
    assert.strictEqual(result.status, 0, result.stderr);
    return result.stdout.split('\n').filter(Boolean);
  };
  const line = (address) => `LISTEN 0      128    ${address}:5672      0.0.0.0:*\n`;
  assert.deepStrictEqual(exposed(''), []);
  assert.deepStrictEqual(exposed(line('127.0.0.1') + line('[::1]') + line('[::ffff:127.0.0.1]')), []);
  assert.deepStrictEqual(exposed(line('127.0.0.1') + line('192.0.2.5')), ['192.0.2.5']);
  assert.deepStrictEqual(exposed(line('0.0.0.0') + line('*') + line('[::]')), ['0.0.0.0', '*', '::']);
  // A list that could not be made is not an empty list.
  fs.rmSync(path.join(TMP, 'ss.out'));
  assert.strictEqual(bash('broker_exposed_addresses 5672').status, 2);
});

check('a broker that does not answer is not a broker without guest', () => {
  const status = () => bash('broker_has_guest').status;
  answers('rabbitmqctl', 'Listing users ...\nuser\ttags\nguest\t[administrator]\nmcp\t[]\n');
  assert.strictEqual(status(), 0);
  answers('rabbitmqctl', 'Listing users ...\nuser\ttags\nmcp\t[]\nguest2\t[]\n');
  assert.strictEqual(status(), 1);
  fs.rmSync(path.join(TMP, 'rabbitmqctl.out'));
  assert.strictEqual(status(), 2);
});

/** The installer's check at the end of a run, with the broker in the state given. */
function finalCheck({ isNew, exposed = [], guest = false, bind = '', cert = '' }) {
  const start = installer.indexOf('\tstep "Checking who can reach the broker"');
  const end = installer.indexOf('\nfi\n\nstep "Checking who can write what root runs"', start);
  assert.ok(start > 0 && end > start, 'the installer no longer ends with a check of the broker');
  answers('ss', exposed.map((address) => `LISTEN 0 128 ${address}:5672 0.0.0.0:*\n`).join(''));
  answers('rabbitmqctl', guest ? 'guest\t[administrator]\n' : 'mcp\t[]\n');
  const result = bash(
    'step() { :; }; ok() { echo "ok $*"; }; warn() { echo "warn $*"; }; die() { echo "die $*"; exit 1; }\n' +
      installer.slice(start, end),
    [],
    { broker_is_new: String(isNew), AMQP_BIND: bind, AMQP_TLS_CERT: cert, guest_url: '' },
  );
  return `${result.status} ${result.stdout}${result.stderr}`;
}

check('a new broker that is open, or has guest, fails the run', () => {
  assert.match(finalCheck({ isNew: true }), /^0 ok port 5672 is on loopback/);
  assert.match(finalCheck({ isNew: true, exposed: ['0.0.0.0'] }), /^1 die .*0\.0\.0\.0/);
  assert.match(finalCheck({ isNew: true, guest: true }), /^1 die .*guest/);
  assert.match(finalCheck({ isNew: true, exposed: ['192.0.2.5'], bind: '192.0.2.5' }), /^0 warn .*192\.0\.2\.5/);
  // The certificate moves other machines to 5671, so plaintext elsewhere is still a failure.
  assert.match(finalCheck({ isNew: true, exposed: ['192.0.2.5'], bind: '192.0.2.5', cert: '/c' }), /^1 die /);
});

check('a broker that was there keeps what it has, and the run says what is open', () => {
  const said = finalCheck({ isNew: false, exposed: ['0.0.0.0'], guest: true });
  assert.match(said, /^0 /);
  assert.match(said, /warn .*guest/);
  assert.match(said, /warn .*--amqp-bind 127\.0\.0\.1/);
  // Nothing but --amqp-bind or a new broker writes the listener, and only a new one loses guest.
  const writes = [...installer.matchAll(/install -m 644 "\$\{WORK_DIR\}\/broker\.conf" "\$BROKER_CONF"/g)];
  assert.strictEqual(writes.length, 2);
  const before = (at) =>
    installer
      .slice(0, at)
      .match(/^\tif \[\[.*$/gm)
      .pop();
  assert.strictEqual(before(writes[0].index), '\tif [[ "$broker_is_new" == true ]]; then');
  assert.strictEqual(before(writes[1].index), '\tif [[ -n "$AMQP_BIND" ]]; then');
  assert.match(before(installer.indexOf('rabbitmqctl delete_user guest 2>&1')), /"\$broker_is_new" == true/);
  // The package starts the broker, so its listener is written first.
  assert.ok(writes[0].index < installer.indexOf('apt-get install -y -qq rabbitmq-server'));
});

console.log(`\nbroker listener: ${checks} checks passed`);
