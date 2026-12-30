'use strict';

// Whatever a caller writes, what nmap and the Net-SNMP programs get from it is a target, a number, an
// OID or the value of an option, never an option. Checked with random input against the argument
// builders themselves, so it holds for a caller that did not come through the input schema.

const assert = require('node:assert/strict');
const path = require('node:path');
const { runChecks } = require('./helpers/fake_programs');
const { randomInputs, testSeed } = require('./helpers/random_inputs');

process.env.MCP_OD_SNMP_IN_CONTAINER = 'true';
const built = (plugin, file) => require(path.resolve(__dirname, '../dist-ts/plugins/src', plugin, 'src', file));
const nmap = { ...built('nmap', 'tools.js'), ...built('nmap', 'types.js') };
const snmp = { ...built('snmp', 'tools.js'), ...built('snmp', 'types.js'), ...built('snmp', 'varbinds.js') };
const { z } = require('zod');

const ROUNDS = 20_000;
const SCANS = [
  ['ping_scan', nmap.buildPingScanCommand, nmap.PingScanInputShape],
  ['tcp_syn_scan', nmap.buildTcpSynScanCommand, nmap.TcpSynScanInputShape],
  ['tcp_connect_scan', nmap.buildTcpConnectScanCommand, nmap.TcpConnectScanInputShape],
  ['udp_scan', nmap.buildUdpScanCommand, nmap.UdpScanInputShape],
  ['version_scan', nmap.buildVersionScanCommand, nmap.VersionScanInputShape],
];
const TARGETS = [
  '192.0.2.1',
  '192.0.2.0/24',
  '192.0.2.8-20',
  '2001:db8::1',
  'host.example.com',
  '192.0.2.1, 192.0.2.2',
];
const PORTS = ['80', '22,80,443', '1-1024', '65535'];
const OIDS = ['1.3.6.1.2.1.1.5.0', '.1.3.6.1', 'sysName.0', 'SNMPv2-MIB::sysName.0', 'iso.3.6'];
const HOSTS = ['192.0.2.1', 'switch.example.com', '2001:db8::1', '[2001:db8::1]', 'tcp'];

const seed = testSeed();
const random = randomInputs(seed);
const attempt = (build) => {
  try {
    return build();
  } catch {
    return null;
  }
};
/** Both answers have to come up often, or the property was tested on nothing. */
const assertMixed = (accepted, total) =>
  assert.ok(accepted > total / 20 && accepted < (total * 19) / 20, `${accepted} of ${total} were accepted`);

async function main() {
  console.log(`  seed ${seed}`);
  await runChecks('test_command_argument_properties', [
    [
      'nmap: a target is refused by the input schema and by the argument builder alike',
      () => {
        const refused = [
          '-iL/etc/hosts',
          '--script=x',
          '192.0.2.1 -oN/tmp/x',
          '192.0.2.1,--version',
          '\u22121',
          'a b;c',
        ];
        for (const [name, build, shape] of SCANS) {
          for (const target of refused) {
            assert.equal(z.object(shape).safeParse({ target }).success, false, `${name} schema: ${target}`);
            assert.throws(() => build({ target }), /target/i, `${name} builder: ${target}`);
          }
          assert.ok(z.object(shape).safeParse({ target: '192.0.2.1' }).success);
        }
      },
    ],
    [
      'nmap: after the options come targets only, and none starts with a hyphen',
      () => {
        let accepted = 0;
        for (let round = 0; round < ROUNDS; round += 1) {
          const [name, build, shape] = SCANS[round % SCANS.length];
          const target = random.any(TARGETS);
          const args = attempt(() => build({ target }));
          const shown = `${name} ${JSON.stringify(target)}: ${JSON.stringify(args)}`;
          // The number of addresses is the server's setting, so only the builder refuses for that.
          if (args) assert.ok(shape.target.safeParse(target).success, shown);
          if (!args) continue;
          accepted += 1;
          const given = args.slice(args.indexOf('--') + 1);
          assert.deepEqual(given, target.split(/[\s,]+/).filter(Boolean), shown);
          for (const text of given) assert.match(text, /^[0-9A-Za-z:][0-9A-Za-z.:/%_-]*$/, shown);
          for (const option of args.slice(1, args.indexOf('--'))) {
            assert.ok(['-sn', '-sS', '-sT', '-sU', '-sV', '-6', '--privileged'].includes(option), shown);
          }
        }
        assertMixed(accepted, ROUNDS);
      },
    ],
    [
      'nmap: a port list is numbers, commas and ranges',
      () => {
        let accepted = 0;
        for (let round = 0; round < ROUNDS; round += 1) {
          const ports = random.any(PORTS);
          const args = attempt(() => nmap.buildTcpConnectScanCommand({ target: '192.0.2.1', ports }));
          if (!args) continue;
          accepted += 1;
          assert.deepEqual(args, ['nmap', '-sT', '-p', ports, '--', '192.0.2.1']);
          assert.match(ports, /^\d+(-\d+)?(,\d+(-\d+)?)*$/);
        }
        assertMixed(accepted, ROUNDS);
      },
    ],
    [
      'SNMP: what a caller writes is the value of an option, the agent or an OID',
      () => {
        const takesValue = new Set(['-v', '-c', '-l', '-u', '-a', '-A', '-x', '-X', '-t', '-r', '-m']);
        let accepted = 0;
        for (let round = 0; round < ROUNDS; round += 1) {
          const secret = () => random.oneOf(['-V', '--help', '-Dall-passphrase', '-c', random.text(8)]);
          const v3 = random.next() < 0.5;
          const options = {
            host: random.any(HOSTS),
            port: 161,
            timeout: 5000,
            retries: 1,
            version: v3 ? '3' : '2c',
            community: secret(),
            ...(v3
              ? {
                  user: secret(),
                  authProtocol: 'sha',
                  authKey: `-${secret()}--------`,
                  privProtocol: 'aes',
                  privKey: '-X-X-X-X-X',
                }
              : {}),
          };
          const oids = [random.any(OIDS)];
          const args = attempt(() => snmp.buildSnmpArgs({ options, lastUsed: 0, dropped: 0 }, oids));
          if (!args) continue;
          accepted += 1;
          const shown = JSON.stringify({ options, oids, args });
          let at = 0;
          while (args[at] !== '--') {
            assert.ok(takesValue.has(args[at]) || args[at] === '-On', shown);
            at += args[at] === '-On' ? 1 : 2;
            assert.ok(at < args.length, shown);
          }
          const [agent, ...asked] = args.slice(at + 1);
          assert.match(agent, /^(udp:[0-9A-Za-z][0-9A-Za-z.-]*|udp6:\[[0-9a-f:.]+(%[0-9a-z._-]+)?\]):161$/i, shown);
          assert.deepEqual(asked, oids, shown);
          assert.ok(snmp.isOid(asked[0]) && !asked[0].startsWith('-'), shown);
        }
        assertMixed(accepted, ROUNDS);
      },
    ],
  ]);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
