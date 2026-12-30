'use strict';

// How large a result of the nmap and SNMP tools gets, and how much memory a call keeps, when the
// program behind it writes without end. Both formats, every tool, through the finished response.

const assert = require('node:assert/strict');
const v8 = require('node:v8');
const vm = require('node:vm');
const { installFakePrograms, runChecks, callTool } = require('./helpers/fake_programs');

process.env.MCP_OD_SNMP_IN_CONTAINER = 'true';
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

const MIB = 1024 * 1024;
const DEFAULT_LIMIT = 4 * MIB;
const SETTING = 'MCP_OD_MAX_RESULT_BYTES';
/**
 * What this process may refer to on top of what it did before, while a program writes without end and
 * after it. Measured on Node 22 at under 3 MiB in each case; 8 MiB leaves room for other versions and
 * is far below the hundreds of MiB the program writes meanwhile.
 */
const MOST_HELD = 8 * MIB;

v8.setFlagsFromString('--expose-gc');
const collectGarbage = vm.runInNewContext('gc');
/** The memory still referred to, not the resident size, which depends on when the collector ran. */
function heldBytes() {
  collectGarbage();
  collectGarbage();
  const { heapUsed, external } = process.memoryUsage();
  return heapUsed + external;
}

/** Quotes and line breaks: JSON writes each as two characters, so the response outgrows the output. */
function endlessScan(args) {
  // Goes on after being told to stop, until it is killed two seconds later.
  if (args.includes('192.0.2.250')) process.on('SIGTERM', () => {});
  const line = '"\n'.repeat(32 * 1024);
  for (;;) print(line);
}

/** Names of the longest kind a device can give, for as many rows as anything reads. */
function endlessAgent(args) {
  if (args.some((arg) => arg.includes('192.0.2.250'))) process.on('SIGTERM', () => {});
  const oids = args.slice(args.indexOf('--') + 2);
  if (oids.length > 1 || oids[0].endsWith('.0')) {
    for (const oid of oids) print(`${oid} = STRING: "${'\\"'.repeat(2000)}"\n`);
    return;
  }
  const text = '\\"'.repeat(60);
  for (let index = 1; ; index += 1) print(`${oids[0]}.${index} = STRING: "${text}"\n`);
}

async function main() {
  const programs = installFakePrograms({
    nmap: endlessScan,
    snmpget: endlessAgent,
    snmpgetnext: endlessAgent,
    snmpwalk: endlessAgent,
    snmptable: endlessAgent,
  });
  const nmap = await captureTypedPlugin('nmap');
  const snmp = await captureTypedPlugin('snmp');
  const { data } = await callTool(snmp, 'mcp_od_snmp_create_session', { host: '192.0.2.10' });
  const { sessionId } = data;
  const host = '192.0.2.10';
  const CALLS = [
    ...['ping_scan', 'tcp_syn_scan', 'tcp_connect_scan', 'udp_scan', 'version_scan'].map((tool) => [
      nmap,
      `mcp_od_nmap_${tool}`,
      { target: '192.0.2.1' },
    ]),
    [snmp, 'mcp_od_snmp_get', { sessionId, oids: Array(100).fill('1.3.6.1.2.1.1.1.0') }],
    [snmp, 'mcp_od_snmp_get_next', { sessionId, oids: ['1.3.6.1'] }],
    [snmp, 'mcp_od_snmp_walk', { sessionId, oid: '1.3.6.1' }],
    [snmp, 'mcp_od_snmp_table', { sessionId, oid: '1.3.6.1' }],
    [snmp, 'mcp_od_snmp_discover', { targetRange: '192.0.2.0/26' }],
    [snmp, 'mcp_od_snmp_device_inventory', { host }],
    [snmp, 'mcp_od_snmp_interface_discovery', { host }],
    [snmp, 'mcp_od_snmp_system_health', { host }],
    [snmp, 'mcp_od_snmp_service_discovery', { host }],
    [snmp, 'mcp_od_snmp_network_topology', { networkRange: '192.0.2.0/29' }],
  ];
  const sizeOf = (response) => Buffer.byteLength(JSON.stringify(response));
  const run = async ([plugin, tool, input], response_format) => {
    const { response, refused } = await callTool(plugin, tool, { ...input, response_format });
    assert.equal(refused, undefined, tool);
    return response;
  };

  await runChecks('test_discovery_result_limits', [
    [
      'no result is larger than the limit, in either format, and one that was cut says so',
      async () => {
        let cut = 0;
        for (const limit of [undefined, 64 * 1024]) {
          if (limit) process.env[SETTING] = String(limit);
          try {
            for (const call of CALLS) {
              for (const format of ['json', 'markdown']) {
                const response = await run(call, format);
                const size = sizeOf(response);
                assert.ok(size <= (limit ?? DEFAULT_LIMIT), `${call[1]} ${format}: ${size} bytes`);
                if (limit && size > limit / 2) {
                  cut += 1;
                  assert.match(response.content[0].text, /truncated": true|[Cc]ut off/, `${call[1]} ${format}`);
                }
                if (format === 'json') assert.doesNotThrow(() => JSON.parse(response.content[0].text), call[1]);
              }
            }
          } finally {
            delete process.env[SETTING];
          }
        }
        assert.ok(cut > CALLS.length, `only ${cut} results came near the limit`);
      },
    ],
    [
      'an endless output is held up to its cap, while it is written and after the call',
      async () => {
        const { data: stubborn } = await callTool(snmp, 'mcp_od_snmp_create_session', { host: '192.0.2.250' });
        for (const call of [
          [nmap, 'mcp_od_nmap_tcp_connect_scan', { target: '192.0.2.250' }],
          [snmp, 'mcp_od_snmp_walk', { sessionId: stubborn.sessionId, oid: '1.3.6.1' }],
        ]) {
          const started = Date.now();
          const before = heldBytes();
          let most = 0;
          let samples = 0;
          const sampler = setInterval(() => {
            most = Math.max(most, heldBytes() - before);
            samples += 1;
          }, 100);
          try {
            await run(call, 'json');
          } finally {
            clearInterval(sampler);
          }
          const after = heldBytes() - before;
          const shown = `${call[1]}: ${(most / MIB).toFixed(2)} MiB during, ${(after / MIB).toFixed(2)} MiB after`;
          console.log(`    ${shown}`);
          assert.ok(Date.now() - started > 1500 && samples >= 5, 'the program ended before it was measured');
          assert.ok(most < MOST_HELD && after < MOST_HELD, shown);
        }
      },
    ],
    [
      'the limit is a setting, and a wrong value is an error before anything runs',
      async () => {
        const walk = CALLS.find(([, tool]) => tool === 'mcp_od_snmp_walk');
        const small = sizeOf(await run(CALLS[0], 'json'));
        process.env[SETTING] = String(16 * MIB);
        try {
          assert.ok(sizeOf(await run(CALLS[0], 'json')) > small, 'a higher limit lets more through');
          for (const value of ['0', '65535', '67108865', 'lots', '-1']) {
            process.env[SETTING] = value;
            programs.reset();
            for (const [plugin, tool, input] of [CALLS[0], walk]) {
              const { refused } = await callTool(plugin, tool, input);
              assert.match(String(refused), /MCP_OD_MAX_RESULT_BYTES must be a whole number/, `${tool} ${value}`);
            }
            assert.equal(programs.calls().length, 0, 'nothing may run');
          }
        } finally {
          delete process.env[SETTING];
        }
      },
    ],
  ]);
  programs.restore();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
