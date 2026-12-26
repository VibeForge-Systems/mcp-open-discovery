'use strict';

// What counts as a network target (plugins/scripts/net-target-canonical.ts). A value is accepted as it
// stands or refused; none is rewritten into another target.

const assert = require('node:assert/strict');
const path = require('node:path');
const { runChecks } = require('./helpers/fake_programs');

const REPO = path.resolve(__dirname, '..');
const target = require(path.join(REPO, 'plugins', 'src', 'nmap', 'dist', 'net-target.js'));

const HOSTS = {
  '192.0.2.1': 'ipv4',
  '::1': 'ipv6',
  '2001:db8::1': 'ipv6',
  'fe80::1%eth0': 'ipv6',
  localhost: 'name',
  'host.example.com': 'name',
  'host.example.com.': 'name',
  '_dmarc.example.com': 'name',
  compose_service_1: 'name',
  '3com.example': 'name',
  AS64496: 'name',
};
const NOT_HOSTS = [
  '',
  '-V',
  '--script=x',
  '-iL/etc/hosts',
  'a.-b.example',
  'a b',
  'a;b',
  'a/b',
  '$(id)',
  'a\nb',
  'localhost\n',
  'udp:192.0.2.1',
  '192.0.2.1:161',
  '300.0.2.1',
  '1234',
  '0x7f000001',
  '127.1',
  '10.0-255.0-255.1-9',
  '192.0.2.1-9.',
  'fe80::1%-x',
  'fe80::1%a%b',
  '[::1]',
  'é.example',
  `${'a'.repeat(64)}.example`,
  `${'a.'.repeat(127)}example`,
];
const RANGES = {
  '192.0.2.0/24': 256,
  '192.0.2.1/32': 1,
  '10.0.0.0/8': 2 ** 24,
  '192.0.2.10-20': 11,
  '192.0.2-3.0-255': 512,
  '2001:db8::/120': 256,
  'host.example.com': 1,
};
const NOT_RANGES = [
  '192.0.2.0/33',
  '192.0.2.0/',
  '2001:db8::/129',
  '192.0.2.20-10',
  '192.0.2.0-256',
  '192.0.2.-5',
  '-1.0.2.5',
  '010.0.0.1',
  'host.example.com/24',
  '192.0.2.0/24/24',
  '192.0.2.1\n',
  '10.0-255.0-255.0-256',
  '10.0-255.0-255.1-9.',
];

runChecks('test_net_target_validation', [
  [
    'hosts are recognised',
    () => {
      for (const [host, kind] of Object.entries(HOSTS)) {
        assert.equal(target.hostKind(host), kind, host);
        assert.equal(target.requireHost(host), host);
      }
    },
  ],
  [
    'anything else is refused',
    () => {
      for (const value of NOT_HOSTS) {
        assert.equal(target.hostKind(value), null, JSON.stringify(value));
        assert.throws(() => target.requireHost(value), /Invalid host/, JSON.stringify(value));
      }
    },
  ],
  [
    'brackets hold an IPv6 address and nothing else',
    () => {
      assert.equal(target.unbracketHost('[2001:db8::1]'), '2001:db8::1');
      assert.equal(target.unbracketHost('192.0.2.1'), '192.0.2.1');
      for (const value of ['[192.0.2.1]', '[host]', '[::1', '[-V]'])
        assert.equal(target.unbracketHost(value), null, value);
    },
  ],
  [
    'a scan target is counted in addresses',
    () => {
      for (const [text, addresses] of Object.entries(RANGES)) {
        assert.equal(target.parseScanTarget(text)?.addresses, addresses, text);
      }
      const familyOf = (text) => target.parseScanTarget(text).family;
      assert.deepEqual(['192.0.2.0/24', '::1', 'localhost'].map(familyOf), [4, 6, null]);
      for (const text of [...NOT_RANGES, '-V', '--script=x']) {
        assert.equal(target.parseScanTarget(text), null, JSON.stringify(text));
      }
    },
  ],
  [
    'interface names follow the kernel rules',
    () => {
      for (const name of ['eth0', 'br-lan', 'eth0.10', 'eth0:1', 'veth@if2', 'br#1'])
        assert.ok(target.isInterfaceName(name), name);
      for (const name of ['', '-a', 'eth0 up', 'eth0\n', 'a'.repeat(16), '../x']) {
        assert.equal(target.isInterfaceName(name), false, JSON.stringify(name));
      }
    },
  ],
]);
