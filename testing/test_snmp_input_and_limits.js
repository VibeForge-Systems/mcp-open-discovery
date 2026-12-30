'use strict';

// The snmp tools: what reaches the Net-SNMP argument list, how a device's answer is read, and the
// limits on sessions, time, processes and range. The programs are stand-ins (helpers/fake_programs.js).

const assert = require('node:assert/strict');
const path = require('node:path');
const { installFakePrograms, runChecks, callTool } = require('./helpers/fake_programs');

process.env.MCP_OD_SNMP_IN_CONTAINER = 'true';
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');
const REPO = path.resolve(__dirname, '..');
const { parseVarbinds, isOid } = require(path.join(REPO, 'dist-ts/plugins/src/snmp/src/varbinds.js'));

const HOST = '192.0.2.10';
const V3 = {
  version: '3',
  user: 'reader',
  authProtocol: 'sha256',
  authKey: 'auth-passphrase',
  privProtocol: 'aes',
  privKey: 'priv-passphrase',
};

/** Answers as an agent would; the host picks a behaviour. */
function agent(args) {
  const at = args.indexOf('--');
  const [address, ...oids] = args.slice(at + 1);
  if (address.includes('192.0.2.66')) {
    setInterval(() => {}, 1000);
    return;
  }
  if (address.includes('192.0.2.77') && oids[0].endsWith('.2.2.1.1')) {
    // Three thousand interfaces.
    for (let index = 1; index <= 3000; index += 1) print(`${oids[0]}.${index} = INTEGER: ${index}\n`);
    return;
  }
  if (address.includes('192.0.2.88')) {
    const line = `${oids[0]}.1 = STRING: "${'x'.repeat(990)}"\n`;
    print(line.repeat(2200));
    return;
  }
  if (address.includes('198.51.100.') && oids[0].endsWith('.2.2.1')) {
    // Three devices with 400 KB of interface names each, and one that fails on the table.
    if (address.includes('198.51.100.4:')) process.exitCode = 1;
    else for (let index = 1; index <= 800; index += 1) print(`${oids[0]}.2.${index} = STRING: "${'n'.repeat(500)}"\n`);
    return;
  }
  if (address.includes('192.0.2.55')) {
    // An agent that adds two values nobody asked for to every answer.
    for (const oid of oids) print(`${oid} = STRING: "answer"\n`);
    print('.1.3.6.1.4.1.99.1 = STRING: "extra"\n.1.3.6.1.4.1.99.2 = STRING: "extra"\n');
    return;
  }
  if (address.includes('192.0.2.99')) {
    for (const oid of oids) print(`${oid} = No Such Object available on this agent at this OID\n`);
    return;
  }
  if (address.includes('192.0.2.98')) {
    for (const oid of oids) print(`${oid} = Hex-STRING: 73 77 2D 6B C3 BC 63 68 65 \n`);
    return;
  }
  for (const oid of oids) print(`${oid} = STRING: "answer"\n`);
}

async function main() {
  const programs = installFakePrograms({
    snmpget: agent,
    snmpgetnext: agent,
    snmpwalk: agent,
    snmptable: agent,
    snmptranslate: (args) => {
      for (const name of args.slice(args.indexOf('--') + 1)) {
        if (name.startsWith('nosuch')) process.exitCode = 2;
        else print('.1.3.6.1.2.1.1.5.0\n\n');
      }
    },
  });
  const plugin = await captureTypedPlugin('snmp');
  const call = (tool, input, extra) => callTool(plugin, `mcp_od_snmp_${tool}`, input, extra);
  const open = async (options = {}) => {
    const { data, refused } = await call('create_session', { host: HOST, ...options });
    assert.equal(refused, undefined);
    return data.sessionId;
  };
  /** The arguments one GET runs with. */
  const argsOf = async (options, oids = ['1.3.6.1.2.1.1.5.0']) => {
    const sessionId = await open(options);
    programs.reset();
    const { refused } = await call('get', { sessionId, oids });
    assert.equal(refused, undefined);
    await call('close_session', { sessionId });
    return programs.calls('snmpget')[0].args;
  };
  const after = (args, option) => args[args.indexOf(option) + 1];

  await runChecks('test_snmp_input_and_limits', [
    [
      'a host is a host: no option, no transport, no port',
      async () => {
        for (const host of ['-V', '-Dall', 'tcp:192.0.2.1', 'unix:/tmp/x', '192.0.2.1:162', 'a b', '']) {
          assert.ok((await call('create_session', { host })).refused, host);
          for (const tool of ['device_inventory', 'interface_discovery', 'system_health', 'service_discovery']) {
            assert.ok((await call(tool, { host })).refused, `${tool} ${host}`);
          }
        }
        assert.equal(programs.calls().length, 0, 'nothing may run');
      },
    ],
    [
      'an OID is an OID',
      async () => {
        for (const oid of ['1.3.6.1', '.1.3.6.1', 'iso.3.6.1', 'sysName.0', 'SNMPv2-MIB::sysName.0']) {
          assert.ok(isOid(oid), oid);
        }
        const sessionId = await open();
        for (const oid of [
          '-V',
          '-Oq',
          '1.3.6 -V',
          '1..3',
          '',
          'a::b::c',
          '1.3.6.1\n',
          `1${'.1'.repeat(200)}`,
          '1.3.05',
          '1.3.4294967296',
          'sysName.00',
        ]) {
          assert.equal(isOid(oid), false, JSON.stringify(oid));
          assert.ok((await call('get', { sessionId, oids: [oid] })).refused, oid);
          assert.ok((await call('get_next', { sessionId, oids: [oid] })).refused, oid);
          assert.ok((await call('walk', { sessionId, oid })).refused, oid);
          assert.ok((await call('table', { sessionId, oid })).refused, oid);
        }
        assert.ok((await call('get', { sessionId, oids: Array(101).fill('1.3') })).refused);
        assert.equal(programs.calls().length, 0, 'nothing may run');
      },
    ],
    [
      'the transport is named and the options end before the agent',
      async () => {
        const v4 = await argsOf({ port: 1161 });
        assert.deepEqual(v4.slice(-3), ['--', `udp:${HOST}:1161`, '.1.3.6.1.2.1.1.5.0']);
        assert.equal(after(await argsOf({ host: '2001:db8::1' }), '--'), 'udp6:[2001:db8::1]:161');
        assert.equal(after(await argsOf({ host: '[2001:db8::1]' }), '--'), 'udp6:[2001:db8::1]:161');
        assert.equal(after(await argsOf({ host: 'tcp' }), '--'), 'udp:tcp:161');
      },
    ],
    [
      'version 3 states its security level, and the keys go only with the level that uses them',
      async () => {
        const full = await argsOf(V3);
        assert.equal(after(full, '-l'), 'authPriv');
        assert.deepEqual([after(full, '-a'), after(full, '-x')], ['SHA256', 'AES']);
        assert.equal(full.includes('-c'), false);
        const { privProtocol, privKey, ...authOnly } = V3;
        assert.ok(privProtocol && privKey);
        assert.equal(after(await argsOf(authOnly), '-l'), 'authNoPriv');
        assert.equal(after(await argsOf({ version: '3', user: 'u' }), '-l'), 'noAuthNoPriv');
        const lowered = await argsOf({ ...V3, securityLevel: 'authNoPriv' });
        assert.equal(after(lowered, '-l'), 'authNoPriv');
        assert.equal(lowered.includes('-X'), false);
      },
    ],
    [
      'options that contradict each other are refused',
      async () => {
        const without = (...names) => Object.fromEntries(Object.entries(V3).filter(([name]) => !names.includes(name)));
        const contradictions = [
          without('user'),
          without('authKey'),
          without('authProtocol'),
          without('privKey'),
          without('privProtocol'),
          without('authKey', 'authProtocol'),
          { ...without('privKey', 'privProtocol'), securityLevel: 'authPriv' },
          { version: '3', user: 'u', securityLevel: 'authNoPriv' },
          { ...V3, version: '2c' },
          { ...V3, authKey: 'short' },
        ];
        for (const options of contradictions) {
          assert.ok((await call('create_session', { host: HOST, ...options })).refused, JSON.stringify(options));
        }
        for (const [tool, field] of [
          ['discover', 'targetRange'],
          ['network_topology', 'networkRange'],
        ]) {
          assert.ok((await call(tool, { [field]: '192.0.2.0/30', version: '3' })).refused, tool);
        }
        assert.ok((await call('device_inventory', { host: HOST, version: '3' })).refused);
      },
    ],
    [
      'time, retries and port are bounded',
      async () => {
        for (const options of [
          { timeout: 999 },
          { timeout: 60_001 },
          { timeout: 1500.5 },
          { retries: -1 },
          { retries: 6 },
          { port: 0 },
          { port: 65536 },
        ]) {
          assert.ok((await call('create_session', { host: HOST, ...options })).refused, JSON.stringify(options));
        }
        const sessionId = await open({ host: '192.0.2.66', timeout: 1000, retries: 0 });
        const started = Date.now();
        assert.match((await call('get', { sessionId, oids: ['1.3'] })).refused, /did not finish within 3 seconds/);
        assert.ok(Date.now() - started < 6000);
      },
    ],
    [
      'text from a device cannot add a value',
      async () => {
        const device = [
          '.1.3.6.1.2.1.1.6.0 = STRING: "rack 1',
          '.1.3.6.1.2.1.1.5.0 = STRING: \\"forged\\"',
          'end \\\\"',
          '.1.3.6.1.2.1.1.7.0 = INTEGER: 72',
        ].join('\n');
        const { items } = parseVarbinds(device, null);
        assert.deepEqual(
          items.map((item) => item.oid),
          ['.1.3.6.1.2.1.1.6.0', '.1.3.6.1.2.1.1.7.0'],
        );
        assert.equal(items[0].value, 'rack 1\n.1.3.6.1.2.1.1.5.0 = STRING: "forged"\nend \\');
        // Nor can it pass for an answer without a value.
        assert.equal(parseVarbinds('.1.3.1 = STRING: "No Such Object"', null).items[0].type, 'STRING');
        // A value outside what was asked for is left out and counted, and a similar prefix is outside.
        const strays = '.1.3.6.1.2.1.1.5.0 = STRING: "a"\n.1.3.6.1.2.1.11.1 = INTEGER: 1\n.1.3.6.1.4.1 = INTEGER: 1';
        const asked = parseVarbinds(strays, ['.1.3.6.1.2.1.1']);
        assert.deepEqual([asked.items.length, asked.dropped], [1, 2]);
        assert.equal(parseVarbinds(strays, null).dropped, 0);
        // The tools ask for the format this relies on.
        const args = await argsOf({});
        assert.equal(after(args, '-m'), '');
        assert.ok(args.includes('-On'));
      },
    ],
    [
      'every tool says how many values a device sent that were not asked for',
      async () => {
        const host = '192.0.2.55';
        const sessionId = await open({ host });
        const { data, response } = await call('get', { sessionId, oids: ['1.3.6.1.2.1.1.5.0'] });
        assert.deepEqual(data, {
          items: [{ oid: '.1.3.6.1.2.1.1.5.0', type: 'STRING', value: 'answer' }],
          droppedVarbinds: 2,
        });
        assert.deepEqual(JSON.parse(response.content[0].text), data);
        assert.equal((await call('walk', { sessionId, oid: '1.3.6.1.2.1.1' })).data.droppedVarbinds, 2);
        for (const tool of ['device_inventory', 'interface_discovery', 'system_health', 'service_discovery']) {
          const dropped = (await call(tool, { host })).data.droppedVarbinds;
          assert.ok(dropped >= 2 && dropped % 2 === 0, `${tool}: ${dropped}`);
        }
        const [device] = (await call('discover', { targetRange: `${host}/32` })).data.items;
        assert.equal(device.droppedVarbinds, 2);
        const [node] = (await call('network_topology', { networkRange: `${host}/32` })).data.nodes;
        assert.ok(node.droppedVarbinds >= 2);
        assert.doesNotMatch(JSON.stringify([device, node]), /extra/);
        // A device that answers what it was asked has nothing to report.
        const quiet = await call('get', { sessionId: await open(), oids: ['1.3.6.1.2.1.1.5.0'] });
        assert.equal(Object.hasOwn(quiet.data, 'droppedVarbinds'), false);
      },
    ],
    [
      'a session is checked again whenever it is used, and one that no longer passes runs nothing',
      async () => {
        // A session kept from before a check existed, or changed since, is not trusted for being there.
        const stored = [];
        const realSet = Map.prototype.set;
        Map.prototype.set = function set(key, value) {
          if (value?.options?.host) stored.push(value);
          return realSet.call(this, key, value);
        };
        const spoiled = [];
        try {
          for (const change of [{ host: '-Dall' }, { host: '192.0.2.1:162' }, { host: 'tcp:192.0.2.1' }, { port: 0 }]) {
            const sessionId = await open();
            Object.assign(stored.pop().options, change);
            spoiled.push([sessionId, JSON.stringify(change)]);
          }
        } finally {
          Map.prototype.set = realSet;
        }
        programs.reset();
        for (const [sessionId, change] of spoiled) {
          for (const [tool, input] of [
            ['get', { oids: ['1.3.6.1'] }],
            ['get_next', { oids: ['1.3.6.1'] }],
            ['walk', { oid: '1.3.6.1' }],
            ['table', { oid: '1.3.6.1' }],
          ]) {
            assert.match(
              String((await call(tool, { sessionId, ...input })).refused),
              /host|port/i,
              `${tool} ${change}`,
            );
          }
        }
        assert.equal(programs.calls().length, 0, 'nothing may run');
      },
    ],
    [
      'types, wrapped hex and answers without a value are read whole',
      () => {
        const output = [
          '.1.3.1 = Hex-STRING: 00 01 02 ',
          '03 04 ',
          '.1.3.2 = ""',
          '.1.3.3 = Timeticks: (202) 0:00:02.02',
          '.1.3.4 = No Such Object available on this agent at this OID',
          '.1.3.5 = STRING: "a = b: c"',
          '.1.3.6 = OID: .1.3.6.1',
        ].join('\n');
        assert.deepEqual(
          parseVarbinds(output, null).items.map(({ type, value }) => [type, value]),
          [
            ['Hex-STRING', '00 01 02 03 04'],
            ['STRING', ''],
            ['Timeticks', '(202) 0:00:02.02'],
            ['noSuchObject', 'No Such Object available on this agent at this OID'],
            ['STRING', 'a = b: c'],
            ['OID', '.1.3.6.1'],
          ],
        );
        assert.equal(
          parseVarbinds(output, null, true).items.length,
          5,
          'the last value of cut-off output is incomplete',
        );
      },
    ],
    [
      'reading takes time in proportion to the length',
      () => {
        const started = Date.now();
        parseVarbinds(`.1.3 = ${'a '.repeat(500_000)}`, null);
        parseVarbinds(`${'= '.repeat(500_000)}\n.1.3 = STRING: "${'\\"'.repeat(250_000)}`, null);
        parseVarbinds('.1.3 = \n'.repeat(120_000), ['.1.3']);
        assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
      },
    ],
    [
      'names are turned into numeric OIDs first',
      async () => {
        const args = await argsOf({}, ['1.3.6.1.2.1.1.1.0', 'SNMPv2-MIB::sysName.0', 'iso.3.6']);
        assert.deepEqual(args.slice(-3), ['.1.3.6.1.2.1.1.1.0', '.1.3.6.1.2.1.1.5.0', '.1.3.6']);
        const sessionId = await open();
        assert.ok((await call('get', { sessionId, oids: ['nosuch.0'] })).refused);
      },
    ],
    [
      'a device with many interfaces does not start many programs',
      async () => {
        for (const [tool, programsRun] of [
          ['interface_discovery', 7],
          ['system_health', 8],
        ]) {
          programs.reset();
          const { data } = await call(tool, { host: '192.0.2.77' });
          assert.equal(programs.calls().length, programsRun, tool);
          const rows = tool === 'interface_discovery' ? data.interfaces : data.interfaces.list;
          assert.equal(rows.length, 2000);
          assert.equal(tool === 'interface_discovery' ? data.truncated : data.interfaces.truncated, true);
        }
      },
    ],
    [
      'long output is cut off and says so',
      async () => {
        const sessionId = await open({ host: '192.0.2.88' });
        const { data, response } = await call('walk', { sessionId, oid: '1.3.6' });
        assert.equal(data.truncated, true);
        assert.ok(data.items.length > 500 && data.items.length < 1100);
        assert.match(response.content[0].text, /smaller subtree/);
      },
    ],
    [
      'discovery takes a /24 at most, probes 16 at a time, and covers /31 and /32',
      async () => {
        for (const range of [
          '10.0.0.0/23',
          '10.0.0.0/8',
          '10.0.0.0/33',
          '10.0.0.0',
          '-V/24',
          '10.0.0.300/24',
          '::/120',
        ]) {
          assert.ok((await call('discover', { targetRange: range })).refused, range);
          assert.ok((await call('network_topology', { networkRange: range })).refused, range);
        }
        const count = async (range) => (await call('discover', { targetRange: range })).data.items.map(({ ip }) => ip);
        assert.deepEqual(await count('192.0.2.9/32'), ['192.0.2.9']);
        assert.deepEqual(await count('192.0.2.9/31'), ['192.0.2.8', '192.0.2.9']);
        assert.deepEqual(await count('192.0.2.9/30'), ['192.0.2.9', '192.0.2.10']);

        const gate = globalThis[Symbol.for('mcp-open-discovery.external-commands.v1')];
        let peak = 0;
        const watch = setInterval(() => (peak = Math.max(peak, gate.running + gate.waiting.length)), 1);
        try {
          assert.equal((await count('198.51.100.0/26')).length, 62);
        } finally {
          clearInterval(watch);
        }
        assert.ok(peak > 1 && peak <= 16, `peak ${peak}`);
      },
    ],
    [
      'the operator can let discovery cover more than a /24, up to the ceiling',
      async () => {
        const { discoveryAddresses } = require(path.join(REPO, 'dist-ts/plugins/src/snmp/src/tools.js'));
        const setting = 'MCP_OD_MAX_SNMP_DISCOVERY_ADDRESSES';
        assert.match(
          (await call('discover', { targetRange: '10.0.0.0/23' })).refused,
          /512 addresses.*at most 256.*4096/,
        );
        try {
          process.env[setting] = '4096';
          assert.equal(discoveryAddresses('10.0.0.0/20').length, 4094);
          assert.throws(() => discoveryAddresses('10.0.0.0/19'), /8192 addresses/);
          process.env[setting] = '16';
          assert.equal(discoveryAddresses('10.0.0.0/28').length, 14);
          assert.throws(() => discoveryAddresses('10.0.0.0/27'), /at most 16/);
          programs.reset();
          for (const value of ['4097', '0', '-1', 'all', '1e3']) {
            process.env[setting] = value;
            for (const [tool, field] of [
              ['discover', 'targetRange'],
              ['network_topology', 'networkRange'],
            ]) {
              const { refused } = await call(tool, { [field]: '192.0.2.9/32' });
              assert.match(String(refused), /must be a whole number from 1 to 4096/, `${tool} ${value}`);
            }
          }
          assert.equal(programs.calls().length, 0, 'nothing may run');
        } finally {
          delete process.env[setting];
        }
      },
    ],
    [
      'cancelling a sweep is an error, not a range with no devices',
      async () => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 300);
        const { refused } = await call('discover', { targetRange: '192.0.2.66/32' }, { signal: controller.signal });
        assert.match(String(refused), /cancelled/);
      },
    ],
    [
      'a failure of the server itself is an error, not a range with no devices',
      async () => {
        const realPath = process.env.PATH;
        process.env.PATH = '/nonexistent';
        try {
          for (const [tool, field] of [
            ['discover', 'targetRange'],
            ['network_topology', 'networkRange'],
          ]) {
            assert.match(String((await call(tool, { [field]: '192.0.2.9/32' })).refused), /ENOENT/, tool);
          }
        } finally {
          process.env.PATH = realPath;
        }
      },
    ],
    [
      'a topology stays within one result, and says what is missing',
      async () => {
        const { data } = await call('network_topology', { networkRange: '198.51.100.0/29' });
        assert.equal(data.nodes.length, 6);
        assert.ok(JSON.stringify(data).length < 1.1 * 1024 * 1024);
        const failed = data.nodes.find(({ ip }) => ip === '198.51.100.4');
        assert.match(failed.notCollected.interfaces, /not retrieved/);
        assert.ok(data.nodes.filter(({ truncated }) => truncated).length >= 3);
      },
    ],
    [
      'an absent table is no row, and text outside ASCII is read as text',
      async () => {
        const absent = (await call('device_inventory', { host: '192.0.2.99' })).data;
        assert.deepEqual(absent.interfaces, {});
        assert.equal(absent.system.name, undefined);
        assert.deepEqual((await call('service_discovery', { host: '192.0.2.99' })).data.services, []);
        assert.equal((await call('device_inventory', { host: '192.0.2.98' })).data.system.name, 'sw-küche');
      },
    ],
    [
      'version 3 has time for the exchanges that come before the request',
      async () => {
        const sessionId = await open({ ...V3, host: '192.0.2.66', timeout: 1000, retries: 0 });
        assert.match((await call('get', { sessionId, oids: ['1.3'] })).refused, /did not finish within 5 seconds/);
      },
    ],
    [
      'the session table is bounded, forgets idle sessions, and empties at activation',
      async () => {
        await captureTypedPlugin('snmp');
        const sessions = [];
        for (let index = 0; index < 256; index += 1) sessions.push(await open());
        assert.match((await call('create_session', { host: HOST })).refused, /256 SNMP sessions are open/);
        assert.equal((await call('discover', { targetRange: '192.0.2.9/32' })).refused, undefined);

        const realNow = Date.now;
        Date.now = () => realNow() + 11 * 60 * 1000;
        try {
          assert.match((await call('get', { sessionId: sessions[0], oids: ['1.3'] })).refused, /not found/);
          await open();
        } finally {
          Date.now = realNow;
        }
        const sessionId = await open();
        await captureTypedPlugin('snmp');
        assert.match((await call('get', { sessionId, oids: ['1.3'] })).refused, /not found/);
      },
    ],
  ]);
  programs.restore();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
