'use strict';

// The runner that nmap, snmp and net-utils start every external program with
// (plugins/scripts/command-canonical.ts): what a program inherits, how much it may print, how long it
// may run, how many run at once, and that a cancelled call stops its program.

const assert = require('node:assert/strict');
const path = require('node:path');
const { isRunning, runChecks } = require('./helpers/fake_programs');

const REPO = path.resolve(__dirname, '..');
const load = (plugin) => require(path.join(REPO, 'plugins', 'src', plugin, 'dist', 'command.js'));
const runner = load('nmap');
const otherCopy = load('snmp');
const node = process.execPath;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

runChecks('test_command_runner', [
  [
    'a program does not inherit the secrets in the server environment',
    async () => {
      const secrets = { MCP_CREDS_KEY: 'k', ZABBIX_PASSWORD: 'z', AMQP_URL: 'a', NMAPDIR: '/x', SNMPCONFPATH: '/x' };
      Object.assign(process.env, secrets, { LC_ALL: 'C', MIBS: 'M' });
      try {
        const print = ['-e', 'process.stdout.write(JSON.stringify(process.env))'];
        const plain = JSON.parse((await runner.runCommand(node, print, { deadlineMs: 5000 })).stdout);
        for (const name of [...Object.keys(secrets), 'MIBS']) assert.equal(plain[name], undefined, name);
        assert.equal(plain.PATH, process.env.PATH);
        assert.equal(plain.LC_ALL, 'C');
        const added = JSON.parse((await runner.runCommand(node, print, { deadlineMs: 5000, env: ['MIBS'] })).stdout);
        assert.equal(added.MIBS, 'M');
      } finally {
        for (const name of [...Object.keys(secrets), 'LC_ALL', 'MIBS']) delete process.env[name];
      }
    },
  ],
  [
    'output past the cap stops the program and is reported',
    async () => {
      const forever = "const b = 'x'.repeat(65536); (function go() { process.stdout.write(b, go); })();";
      const result = await runner.runCommand(node, ['-e', forever], { deadlineMs: 20_000 });
      assert.equal(result.truncated, true);
      assert.equal(result.stdout.length, runner.MAX_OUTPUT_BYTES);
    },
  ],
  [
    'text split between two reads keeps its characters',
    async () => {
      const split =
        "const b = Buffer.from('aé€z'); process.stdout.write(b.subarray(0, 2)); setTimeout(() => process.stdout.write(b.subarray(2)), 100);";
      assert.equal((await runner.runCommand(node, ['-e', split], { deadlineMs: 5000 })).stdout, 'aé€z');
    },
  ],
  [
    'a non-zero exit is a result, and a missing program is an error',
    async () => {
      const failed = "process.stderr.write('why'); process.exitCode = 3";
      const result = await runner.runCommand(node, ['-e', failed], { deadlineMs: 5000 });
      assert.deepEqual([result.exitCode, result.stderr, result.truncated], [3, 'why', false]);
      await assert.rejects(runner.runCommand('od-no-such-program', [], { deadlineMs: 5000 }), /ENOENT/);
    },
  ],
  [
    'a program that ignores SIGTERM is killed after its deadline',
    async () => {
      const stubborn =
        "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); require('fs').writeSync(1, 'up');";
      const started = Date.now();
      await assert.rejects(
        runner.runCommand(node, ['-e', stubborn], { deadlineMs: 1000 }),
        /did not finish within 1 s/,
      );
      assert.ok(Date.now() - started < 8000, 'it must be force-stopped');
    },
  ],
  [
    'cancelling the call stops the program, even one that ignores SIGTERM',
    async () => {
      const controller = new AbortController();
      const pidFile = path.join(require('node:os').tmpdir(), `od-runner-${process.pid}`);
      const fs = require('node:fs');
      const script =
        "process.on('SIGTERM', () => {}); require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);";
      const run = runner.runCommand(node, ['-e', script, pidFile], { deadlineMs: 20_000, signal: controller.signal });
      const outcome = assert.rejects(run, /cancelled/);
      while (!fs.existsSync(pidFile) || !fs.readFileSync(pidFile, 'utf8')) await sleep(20);
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      fs.rmSync(pidFile);
      controller.abort();
      await outcome;
      assert.equal(isRunning(pid), false);
      await assert.rejects(
        runner.runCommand(node, ['-e', ''], { deadlineMs: 5000, signal: controller.signal }),
        /cancelled/,
      );
    },
  ],
  [
    'a program that cannot start for lack of file descriptors is an error, and the server goes on',
    async () => {
      const { spawnSync } = require('node:child_process');
      const script = `
        const fs = require('node:fs');
        const { runCommand } = require(process.argv[1]);
        const held = [];
        try { for (;;) held.push(fs.openSync('/dev/null', 'r')); } catch {}
        fs.closeSync(held.pop());
        runCommand('true', [], { deadlineMs: 5000 }).then(() => 'ran', (error) => error.code).then((outcome) => {
          for (const fd of held) fs.closeSync(fd);
          const gate = globalThis[Symbol.for('mcp-open-discovery.external-commands.v1')];
          console.log(outcome, gate.running);
        });`;
      const child = spawnSync('sh', ['-c', 'ulimit -n 64; exec "$NODE" -e "$SCRIPT" "$MODULE"'], {
        encoding: 'utf8',
        env: {
          NODE: node,
          SCRIPT: script,
          MODULE: path.join(REPO, 'plugins/src/nmap/dist/command.js'),
          PATH: process.env.PATH,
        },
      });
      assert.equal(child.stdout, 'EMFILE 0\n', child.stderr);
    },
  ],
  [
    'one limit covers every plugin, and a cancelled call leaves the queue',
    async () => {
      const gate = globalThis[Symbol.for('mcp-open-discovery.external-commands.v1')];
      const hold = new AbortController();
      const options = { deadlineMs: 20_000, signal: hold.signal };
      const held = Array.from({ length: runner.MAX_RUNNING_COMMANDS }, (_, index) =>
        (index % 2 ? runner : otherCopy).runCommand('sleep', ['20'], options).catch(() => {}),
      );
      await sleep(50);
      assert.equal(gate.running, runner.MAX_RUNNING_COMMANDS);

      const impatient = new AbortController();
      const left = assert.rejects(
        otherCopy.runCommand('true', [], { deadlineMs: 5000, signal: impatient.signal }),
        /cancelled/,
      );
      let done = false;
      const patient = runner.runCommand('true', [], { deadlineMs: 5000 }).then(() => {
        done = true;
      });
      await sleep(100);
      assert.equal(done, false, 'a command past the limit must wait');
      assert.equal(gate.waiting.length, 2);
      impatient.abort();
      await left;
      assert.equal(gate.waiting.length, 1);
      hold.abort();
      await Promise.all([...held, patient]);
      assert.deepEqual([gate.running, gate.waiting.length], [0, 0]);
    },
  ],
  [
    'a pool runs no more than its limit at once and keeps the order',
    async () => {
      let running = 0;
      let peak = 0;
      const results = await runner.mapPool([5, 4, 3, 2, 1, 0], 2, async (item) => {
        peak = Math.max(peak, (running += 1));
        await sleep(item * 5);
        running -= 1;
        return item * 2;
      });
      assert.deepEqual(results, [10, 8, 6, 4, 2, 0]);
      assert.equal(peak, 2);
    },
  ],
]);
