'use strict';

// The nmap ping scan's argv, for each option. No nmap binary runs here.
//
// Why `privileged` exists: unprivileged, `nmap -sn` probes TCP 80 and 443 and nothing else, so a
// host that firewalls both reads as down. Measured on a /24 home LAN through this tool: the
// unprivileged sweep missed three hosts that drop 80 and 443; a privileged sweep of the same /24
// found them by ARP. It stays opt-in because it needs raw sockets, so the default argv must not
// change: a deployment without CAP_NET_RAW that works today keeps working.

const assert = require('node:assert/strict');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const { buildPingScanCommand } = require(path.join(REPO, 'plugins', 'src', 'nmap', 'dist', 'tools.js'));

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

check('the default argv is unchanged: -sn, the end-of-options marker and the target', () => {
  assert.deepEqual(buildPingScanCommand({ target: '192.168.1.0/24' }), ['nmap', '-sn', '--', '192.168.1.0/24']);
});

check('privileged: false adds nothing', () => {
  assert.deepEqual(buildPingScanCommand({ target: '10.0.0.1', privileged: false }), ['nmap', '-sn', '--', '10.0.0.1']);
});

check('privileged: true adds --privileged before the target', () => {
  assert.deepEqual(buildPingScanCommand({ target: '10.0.0.0/24', privileged: true }), [
    'nmap',
    '-sn',
    '--privileged',
    '--',
    '10.0.0.0/24',
  ]);
});

check('timing_template becomes -T<n>, including 0', () => {
  assert.deepEqual(buildPingScanCommand({ target: '10.0.0.1', timing_template: 4 }), [
    'nmap',
    '-sn',
    '-T4',
    '--',
    '10.0.0.1',
  ]);
  assert.deepEqual(buildPingScanCommand({ target: '10.0.0.1', timing_template: 0 }), [
    'nmap',
    '-sn',
    '-T0',
    '--',
    '10.0.0.1',
  ]);
});

check('a target that is not a target is refused, not rewritten', () => {
  for (const target of ['10.0.0.1 --script=x', '--version', '10.0.0.1;rm', '-iL/etc/hosts']) {
    assert.throws(() => buildPingScanCommand({ target, privileged: true }), /Invalid target/, target);
  }
});

check('fields outside the schema (claim flags, response_format) do not reach argv', () => {
  const argv = buildPingScanCommand({ target: '10.0.0.1', dry_run: true, batch_id: 'b', response_format: 'json' });
  assert.deepEqual(argv, ['nmap', '-sn', '--', '10.0.0.1']);
});

if (failures > 0) {
  console.error(`FAIL test_nmap_ping_scan_command (${failures} check(s) failed)`);
  process.exit(1);
}
console.log('PASS test_nmap_ping_scan_command');
