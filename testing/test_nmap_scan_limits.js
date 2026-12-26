'use strict';

// The nmap tools: what reaches nmap's argument list, and the limits on one scan and on all of them.

const assert = require('node:assert/strict');
const { installFakePrograms, isRunning, runChecks, callTool } = require('./helpers/fake_programs');
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

const TOOLS = ['ping_scan', 'tcp_syn_scan', 'tcp_connect_scan', 'udp_scan', 'version_scan'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const programs = installFakePrograms({
    nmap: (args) => {
      if (args.includes('192.0.2.200')) setInterval(() => {}, 1000);
      else if (args.includes('192.0.2.201')) print('y'.repeat(3 * 1024 * 1024));
      else {
        if (args.includes('missing.example')) fs.writeSync(2, 'Failed to resolve "missing.example".\n');
        print('Nmap done');
      }
    },
  });
  const plugin = await captureTypedPlugin('nmap');
  const scan = (tool, input, extra) => callTool(plugin, `mcp_od_nmap_${tool}`, input, extra);
  /** The arguments of the one scan that ran. */
  const argsOf = async (tool, input) => {
    programs.reset();
    const result = await scan(tool, input);
    assert.equal(result.refused, undefined, `${tool} ${JSON.stringify(input)}`);
    const calls = programs.calls('nmap');
    assert.equal(calls.length, 1);
    return calls[0].args;
  };
  const refused = async (tool, input, pattern) => {
    programs.reset();
    const result = await scan(tool, input);
    assert.match(String(result.refused), pattern, `${tool} ${JSON.stringify(input)}`);
    assert.equal(programs.calls('nmap').length, 0, 'nothing may run');
  };

  await runChecks('test_nmap_scan_limits', [
    [
      'a target that is an option is refused by every tool',
      async () => {
        for (const tool of TOOLS) {
          for (const target of ['--version', '-iL/etc/hosts', '192.0.2.1 --script=x', '192.0.2.1,-oN/tmp/x', '']) {
            await refused(tool, { target }, /target|Too small|character/i);
          }
        }
      },
    ],
    [
      'targets come last, after the end-of-options marker',
      async () => {
        for (const tool of TOOLS) {
          const args = await argsOf(tool, { target: '192.0.2.1, 192.0.2.8-9 host.example.com' });
          assert.deepEqual(args.slice(-4), ['--', '192.0.2.1', '192.0.2.8-9', 'host.example.com']);
        }
      },
    ],
    [
      'IPv6 targets get -6, and do not mix with IPv4',
      async () => {
        assert.deepEqual(await argsOf('ping_scan', { target: '2001:db8::1' }), ['-sn', '-6', '--', '2001:db8::1']);
        assert.ok((await argsOf('ping_scan', { target: 'host.example,2001:db8::1' })).includes('-6'));
        await refused('ping_scan', { target: '2001:db8::1 192.0.2.1' }, /not both/);
      },
    ],
    [
      'the number of addresses is limited, over all targets, and the operator can change it',
      async () => {
        await argsOf('ping_scan', { target: '10.0.0.0/20' });
        await refused('ping_scan', { target: '10.0.0.0/19' }, /8192 addresses.*4096/);
        await refused('ping_scan', { target: '10.0-255.0-255.0-255' }, /16777216 addresses/);
        await refused('ping_scan', { target: '10.0.0.0/20 192.0.2.1' }, /4097 addresses/);
        await refused('ping_scan', { target: '2001:db8::/64' }, /addresses/);
        await refused('ping_scan', { target: Array(33).fill('192.0.2.1').join(' ') }, /1 to 32 targets/);
        try {
          process.env.MCP_OD_MAX_SCAN_ADDRESSES = '10000';
          await argsOf('ping_scan', { target: '10.0.0.0/19' });
          process.env.MCP_OD_MAX_SCAN_ADDRESSES = 'lots';
          await refused('ping_scan', { target: '192.0.2.1' }, /MCP_OD_MAX_SCAN_ADDRESSES must be/);
        } finally {
          delete process.env.MCP_OD_MAX_SCAN_ADDRESSES;
        }
      },
    ],
    [
      'ports are numbers and ranges from 1 to 65535',
      async () => {
        const args = await argsOf('tcp_connect_scan', { target: '192.0.2.1', ports: '22,80,8000-8100' });
        assert.deepEqual(args, ['-sT', '-p', '22,80,8000-8100', '--', '192.0.2.1']);
        for (const ports of ['0', '65536', '100-1', '80,', '', 'http*', '-1', '80;x', 'T:80', '1-2-3']) {
          await refused('tcp_connect_scan', { target: '192.0.2.1', ports }, /ports|ranges/i);
        }
        for (const top_ports of [0, 1.5, 1001]) {
          assert.ok((await scan('udp_scan', { target: '192.0.2.1', top_ports })).refused, String(top_ports));
        }
      },
    ],
    [
      'timing is 0 to 5 in whole steps, and 5 needs the operator',
      async () => {
        assert.ok((await argsOf('ping_scan', { target: '192.0.2.1', timing_template: 4 })).includes('-T4'));
        for (const timing_template of [-1, 2.5, 6]) {
          assert.ok((await scan('ping_scan', { target: '192.0.2.1', timing_template })).refused);
        }
        for (const tool of TOOLS) {
          await refused(tool, { target: '192.0.2.1', timing_template: 5 }, /MCP_OD_NMAP_ALLOW_T5/);
        }
        process.env.MCP_OD_NMAP_ALLOW_T5 = 'on';
        try {
          assert.ok((await argsOf('ping_scan', { target: '192.0.2.1', timing_template: 5 })).includes('-T5'));
        } finally {
          delete process.env.MCP_OD_NMAP_ALLOW_T5;
        }
      },
    ],
    [
      'a target nmap skipped is named in the result',
      async () => {
        const { data } = await scan('ping_scan', { target: 'missing.example,192.0.2.1' });
        assert.match(data.warnings, /Failed to resolve/);
        assert.match(data.output, /Nmap done[^]*Failed to resolve/);
        assert.equal((await scan('ping_scan', { target: '192.0.2.1' })).data.warnings, undefined);
      },
    ],
    [
      'long output is cut off and says so',
      async () => {
        const { data } = await scan('tcp_connect_scan', { target: '192.0.2.201' });
        assert.equal(data.truncated, true);
        assert.ok(data.output.length < 1024 * 1024 + 500);
        assert.match(data.output.slice(-200), /cut off at 1 MiB/);
      },
    ],
    [
      'the ninth scan at once is refused, and cancelling stops the scans',
      async () => {
        programs.reset();
        const controller = new AbortController();
        const scans = Array.from({ length: 8 }, () =>
          scan('ping_scan', { target: '192.0.2.200' }, { signal: controller.signal }),
        );
        for (let wait = 0; programs.calls('nmap').length < 8 && wait < 200; wait += 1) await sleep(50);
        assert.match((await scan('ping_scan', { target: '192.0.2.1' })).refused, /8 scans are already running/);
        controller.abort();
        for (const result of await Promise.all(scans)) assert.match(result.refused, /cancelled/);
        for (const { pid } of programs.calls('nmap')) assert.equal(isRunning(pid), false);
        await argsOf('ping_scan', { target: '192.0.2.1' });
      },
    ],
  ]);
  programs.restore();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
