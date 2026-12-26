'use strict';

// The snmp plugin on a host, where it runs the Net-SNMP programs in a container: the command ends
// inside the container too, and the lookup for the container does not run before every command.

const assert = require('node:assert/strict');
const { installFakePrograms, runChecks, callTool } = require('./helpers/fake_programs');

process.env.MCP_OD_SNMP_IN_CONTAINER = 'false';
for (const name of ['MCP_OD_SNMP_DOCKER_CONTAINER', 'SNMP_DOCKER_CONTAINER']) delete process.env[name];
const childProcess = require('node:child_process');
const realSpawnSync = childProcess.spawnSync;
childProcess.spawnSync = (command) => {
  throw new Error(`${command} was run synchronously, which blocks every other session`);
};
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

async function main() {
  const programs = installFakePrograms({
    docker: (args) => {
      if (args[0] === 'ps') print('snmp-tools-1\nsnmp-tools-2\n');
      else if (args[2] === 'kill') print('');
      else {
        // What the container's shell writes first.
        fs.writeSync(2, '4242\n');
        const agent = args[args.indexOf('--') + 1];
        if (agent.includes('192.0.2.66')) setInterval(() => {}, 1000);
        else if (agent.includes('192.0.2.67')) process.exitCode = 124;
        else if (agent.includes('192.0.2.68')) {
          fs.writeSync(2, 'Error response from daemon: container is not running\n');
          process.exitCode = 1;
        } else print(`${args.at(-1)} = STRING: "from ${args[1]}"\n`);
      }
    },
  });
  process.env.DOCKER_HOST = 'unix:///run/example.sock';
  process.env.MCP_CREDS_KEY = 'not-for-children';
  const plugin = await captureTypedPlugin('snmp');
  const call = (tool, input) => callTool(plugin, `mcp_od_snmp_${tool}`, input);

  await runChecks('test_snmp_docker_exec', [
    [
      'the program runs under a timer in the container',
      async () => {
        const { data } = await call('create_session', { host: '192.0.2.10', timeout: 3000, retries: 1 });
        const result = await call('get', { sessionId: data.sessionId, oids: ['1.3.6.1.2.1.1.5.0'] });
        assert.equal(result.data.items[0].value, 'from snmp-tools-1');
        const run = programs.calls('docker').find(({ args }) => args[0] === 'exec');
        assert.deepEqual(run.args.slice(0, 4), ['exec', 'snmp-tools-1', 'sh', '-c']);
        assert.deepEqual(run.args.slice(5, 11), ['sh', 'timeout', '-k', '2', '8', 'snmpget']);
        // The container's shell, run for real: a process id first, then a program without the
        // container's own environment.
        const shell = realSpawnSync('sh', ['-c', run.args[4], 'sh', 'sh', '-c', 'echo $$; env'], {
          encoding: 'utf8',
          env: { PATH: process.env.PATH, HOME: '/h o', MIBS: '+ALL', MCP_CREDS_KEY: 'k' },
        });
        const [pid, ...environment] = shell.stdout.trim().split('\n');
        assert.equal(shell.stderr, `${pid}\n`);
        assert.ok(environment.includes('HOME=/h o') && environment.includes('MIBS=+ALL'));
        assert.equal(/MCP_CREDS_KEY/.test(shell.stdout), false);
        assert.equal(run.env.DOCKER_HOST, process.env.DOCKER_HOST);
        assert.equal(run.env.MCP_CREDS_KEY, undefined);
      },
    ],
    [
      'cancelling ends the program in the container',
      async () => {
        programs.reset();
        const { data } = await call('create_session', { host: '192.0.2.66' });
        const controller = new AbortController();
        const started = () => programs.calls('docker').some(({ args }) => args[2] === 'sh');
        const get = callTool(
          plugin,
          'mcp_od_snmp_get',
          { sessionId: data.sessionId, oids: ['1.3'] },
          { signal: controller.signal },
        );
        while (!started()) await new Promise((resolve) => setTimeout(resolve, 20));
        await new Promise((resolve) => setTimeout(resolve, 200));
        controller.abort();
        assert.match(String((await get).refused), /cancelled/);
        assert.deepEqual(programs.calls('docker').at(-1).args, ['exec', 'snmp-tools-1', 'kill', '4242']);
      },
    ],
    [
      'the timer in the container reads as a deadline, and a docker failure is not a silent device',
      async () => {
        const { data } = await call('create_session', { host: '192.0.2.67', timeout: 3000, retries: 1 });
        const { refused } = await call('get', { sessionId: data.sessionId, oids: ['1.3'] });
        assert.match(String(refused), /snmpget did not finish within 8 seconds/);
        assert.match(String((await call('discover', { targetRange: '192.0.2.68/32' })).refused), /not running/);
      },
    ],
    [
      'many commands share one lookup',
      async () => {
        programs.reset();
        await call('discover', { targetRange: '198.51.100.0/28' });
        const calls = programs.calls('docker').map(({ args }) => args[0]);
        assert.equal(calls.filter((verb) => verb === 'exec').length, 14);
        assert.ok(calls.filter((verb) => verb === 'ps').length <= 1);
      },
    ],
  ]);
  programs.restore();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
