'use strict';

// The snmp plugin on a host, with a real docker daemon: a command that times out or is cancelled leaves
// no process in the container. test_snmp_docker_exec.js covers the same code with a stand-in for
// docker, which cannot show what happens on the other side of `docker exec`.
//
// NOT PART OF THE MERGE BAR: it needs a docker daemon and an image. Run it by hand:
//
//   MCPOD_TEST_SNMP_IMAGE=<image> node testing/test_snmp_container_live.js
//
// The image needs `sh`, `timeout`, `snmpget` and `sleep`; the server's own image has them. The
// container this starts is removed at the end, and nothing else on the daemon is touched.

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { runChecks, callTool } = require('./helpers/fake_programs');

const IMAGE = process.env.MCPOD_TEST_SNMP_IMAGE;
const NAME = `mcpod-snmp-live-${process.pid}`;
/** Nothing answers here: it is an address for documentation. */
const SILENT = '192.0.2.1';

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Process ids in the container of the program, and of the timer around it. */
function leftovers() {
  const listing = docker('top', NAME, '-eo', 'pid,args');
  return listing.split('\n').filter((line) => /snmpget/.test(line));
}
async function until(what, condition, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeoutMs} ms: ${leftovers()}`);
    await sleep(100);
  }
}
/** Stops the program where it is, so that it neither gives up by itself nor reacts to SIGTERM. */
const freeze = () => docker('exec', NAME, 'sh', '-c', 'kill -STOP $(pidof snmpget)');

async function main() {
  if (!IMAGE) {
    throw new Error('Set MCPOD_TEST_SNMP_IMAGE to an image that has sh, timeout, snmpget and sleep');
  }
  docker('run', '-d', '--rm', '--name', NAME, '--entrypoint', 'sleep', IMAGE, '600');
  try {
    process.env.MCP_OD_SNMP_IN_CONTAINER = 'false';
    process.env.MCP_OD_SNMP_DOCKER_CONTAINER = NAME;
    const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');
    const plugin = await captureTypedPlugin('snmp');
    const open = async (options) =>
      (await callTool(plugin, 'mcp_od_snmp_create_session', { host: SILENT, ...options })).data.sessionId;
    const get = (sessionId, signal) =>
      callTool(plugin, 'mcp_od_snmp_get', { sessionId, oids: ['1.3.6.1.2.1.1.5.0'] }, { signal });

    await runChecks('test_snmp_container_live', [
      [
        'a command that times out leaves no process in the container',
        async () => {
          const pending = get(await open({ timeout: 1000, retries: 0 }));
          await until('the program starts', () => leftovers().length > 0, 5000);
          freeze();
          assert.match(String((await pending).refused), /did not finish within 3 seconds/);
          await until('the program ends', () => leftovers().length === 0, 1000);
        },
      ],
      [
        'a cancelled command leaves no process in the container',
        async () => {
          const controller = new AbortController();
          const pending = get(await open({ timeout: 60_000, retries: 5 }), controller.signal);
          await until('the program starts', () => leftovers().length > 0, 5000);
          controller.abort();
          assert.match(String((await pending).refused), /cancelled/);
          await until('the program ends', () => leftovers().length === 0, 1000);
        },
      ],
      [
        'the timer in the container ends the program when nothing outside is left to do it',
        async () => {
          const pending = get(await open({ timeout: 2000, retries: 0 }));
          await until('the program starts', () => leftovers().length > 0, 5000);
          freeze();
          // The client this process started, by its command line, which has the container's name in it.
          spawnSync('pkill', ['-KILL', '-P', String(process.pid), '-f', `docker exec ${NAME} sh`]);
          await pending;
          await until('the program ends', () => leftovers().length === 0, 8000);
        },
      ],
    ]);
  } finally {
    docker('kill', NAME);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
