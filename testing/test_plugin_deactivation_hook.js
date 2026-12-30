'use strict';

// The optional `deactivatePlugin` export of a plugin's entry: when the server calls it, on both tiers,
// and what a hook that throws or never finishes can and cannot do.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const distHashV2 = require('./helpers/dist_hash_v2.js');
const { runChecks } = require('./helpers/fake_programs.js');
const { createRoutedDeployment, ROUTED, HOSTED } = require('./helpers/routed_builtin_fixture.js');
const done = require('./helpers/suite-completion.js').expectCompletion('test_plugin_deactivation_hook');

const CHILD_ENTRY = path.join(__dirname, '..', 'dist-ts', 'src', 'sandbox', 'child-host.js');

// The `where` tool sets how the hook behaves. The hook reports on stderr, which both tiers have.
const HOOK_ENTRY = `
let mode = 'ok';
let calls = 0;
const create = module.exports.createPlugin;
module.exports.createPlugin = (server) =>
  create({
    registerTool: (name, config, handler) =>
      server.registerTool(name, config, name.endsWith('_where') ? (args) => ((mode = args.echo), handler(args)) : handler),
    registerResource: (...args) => server.registerResource(...args),
    registerPrompt: (...args) => server.registerPrompt(...args),
  });
module.exports.deactivatePlugin = async () => {
  calls += 1;
  process.stderr.write('HOOK ' + mode + ' ' + calls + '\\n');
  if (mode === 'throw') throw new Error('the hook\\nfailed');
  if (mode === 'odd') throw { toString: () => { throw new Error('no text'); } };
  if (mode === 'hang') await new Promise(() => {});
};
`;

/** A signed third-party plugin, whose hook adds a line to a file. */
function writeReleased(root, version, log, privateKey, body = '') {
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  const source = `const fs = require('node:fs');
const note = (text) => fs.appendFileSync(${JSON.stringify(log)}, text + '\\n');
module.exports.default = {
  createPlugin: async (server) => {
    note('create ${version}');
    server.registerTool('hook_probe', { description: 'x' }, async () => ({ content: [] }));
    ${body}
  },
  deactivatePlugin: () => note('deactivate ${version}'),
};`;
  fs.writeFileSync(path.join(root, 'dist', 'index.js'), source);
  const hash = distHashV2.distHashOf(path.join(root, 'dist'));
  const manifest = {
    manifestVersion: '2',
    name: 'hook-released',
    version,
    entry: 'dist/index.js',
    dist: { hash },
    signatures: [
      {
        alg: 'Ed25519',
        keyId: 'hook-key',
        signature: crypto.sign(null, Buffer.from(hash), privateKey).toString('base64'),
      },
    ],
    capabilities: { tools: ['hook_probe'] },
    permissions: { fsRead: true, fsWrite: true },
  };
  fs.writeFileSync(path.join(root, 'mcp-plugin.json'), JSON.stringify(manifest));
  return root;
}

/** Whether a signal ends a sandbox child, idle or in a loop that never yields. A child of its own. */
async function signalEndsChild(signal, { hook, loop }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-hook-signal-'));
  const plugin = path.join(root, 'plugin');
  fs.mkdirSync(path.join(plugin, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(plugin, 'mcp-plugin.json'), JSON.stringify({ name: 'p', entry: 'dist/index.js' }));
  fs.writeFileSync(
    path.join(plugin, 'dist', 'index.js'),
    `exports.createPlugin = async () => { if (${loop}) setTimeout(() => { process.stderr.write('LOOP'); for (;;); }, 50); };
     ${hook ? 'exports.deactivatePlugin = () => {};' : ''}`,
  );
  const child = spawn(process.execPath, [CHILD_ENTRY], { stdio: ['pipe', 'pipe', 'pipe'] });
  const ended = new Promise((resolve) => child.once('exit', (_code, by) => resolve(by)));
  try {
    const answered = new Promise((resolve, reject) => {
      let text = '';
      child.once('exit', () => reject(new Error('the child ended before the signal')));
      const read = (stream, wanted) =>
        stream.on('data', (chunk) => {
          text += chunk;
          if (text.includes(wanted)) {
            resolve(text);
          }
        });
      read(child.stdout, loop ? 'never' : '"id":1');
      read(child.stderr, 'LOOP');
    });
    const params = { pluginId: 'p@1.0.0', rootDir: plugin };
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'sandbox/activate', params })}\n`);
    assert.doesNotMatch(await answered, /"error"/);
    child.kill(signal);
    return (await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 1000))])) === signal;
  } finally {
    child.kill('SIGKILL');
    await ended;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  const deployment = createRoutedDeployment({ label: 'hook', extraEntry: HOOK_ENTRY });
  const { manager, runtime, routedId, hostId, tempRoot } = deployment;

  // The host's own stderr and log lines, for the tier that runs in this process.
  let output = '';
  const realWrite = process.stderr.write.bind(process.stderr);
  const realStdout = process.stdout.write.bind(process.stdout);
  process.stderr.write = (chunk, ...rest) => ((output += chunk), realWrite(chunk, ...rest));
  process.stdout.write = (chunk, ...rest) => ((output += chunk), realStdout(chunk, ...rest));

  const ran = () => (output.match(/HOOK \w+ \d+/g) ?? []).length;
  const hooksIn = async (work) => {
    const before = ran();
    const started = Date.now();
    await work();
    // The child's stderr arrives beside its answers, not in order with them.
    await new Promise((resolve) => setTimeout(resolve, 150));
    return { hooks: ran() - before, took: Date.now() - started - 150 };
  };

  try {
    manager.setMcpServer(deployment.buildServer('template'));
    const session = await deployment.openSession('client');
    const setMode = async (names, echo) => {
      const result = await session.client.callTool({ name: names.where, arguments: { echo } });
      return JSON.parse(result.content[0].text).pid;
    };
    for (const root of [deployment.routedRoot, deployment.hostRoot]) {
      await manager.install(root, { isBuiltin: true, actor: 'test' });
    }

    const tiers = [
      ['sandbox child', routedId, ROUTED],
      ['server process', hostId, HOSTED],
    ];
    const checks = tiers.flatMap(([tier, id, names]) => [
      [
        `${tier}: deactivating runs the hook once, in the plugin's own process`,
        async () => {
          await manager.activate(id);
          const pid = await setMode(names, 'ok');
          assert.equal(pid === process.pid, tier === 'server process');
          assert.equal((await hooksIn(() => manager.deactivate(id))).hooks, 1);
          assert.equal((await session.toolNames()).includes(names.where), false);
          assert.equal((await hooksIn(() => manager.deactivate(id))).hooks, 0, 'it is not active any more');
        },
      ],
      [
        `${tier}: a hook that throws is logged on one line, and the plugin is deactivated`,
        async () => {
          for (const [mode, logged] of [
            ['throw', /hook of a plugin failed.*the hook.{0,4}failed/],
            ['odd', /hook of a plugin failed.*no text/],
          ]) {
            await manager.activate(id);
            await setMode(names, mode);
            output = '';
            const result = await manager.deactivate(id);
            assert.equal(result.deactivated, true);
            assert.match(output, logged);
            assert.equal((await session.toolNames()).includes(names.where), false);
          }
        },
      ],
      [
        `${tier}: a hook that never finishes delays the deactivation by five seconds and no more`,
        async () => {
          await manager.activate(id);
          await setMode(names, 'hang');
          output = '';
          let result;
          const { took } = await hooksIn(async () => {
            result = await manager.deactivate(id);
          });
          assert.equal(result.deactivated, true);
          assert.ok(took >= 4900 && took < 6500, `${took} ms`);
          assert.match(output, /did not finish within 5000 ms/);
          await manager.activate(id);
          await setMode(names, 'ok');
        },
      ],
    ]);

    checks.push([
      'an update runs the old version’s hook before the new one is created, and a removal runs it too',
      async () => {
        const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
        deployment.requireFromDeployment('plugins', 'db', 'plugin-db.js').insertTrustedKey({
          id: 'hook-key',
          key_type: 'enterprise',
          algorithm: 'Ed25519',
          public_key_pem: publicKey.export({ type: 'spki', format: 'pem' }),
          owner: 'test',
          enterprise_id: null,
          added_at: new Date().toISOString(),
          added_by: 'test',
        });
        const log = path.join(tempRoot, 'hook.log');
        const release = (version, body) =>
          writeReleased(path.join(tempRoot, `released-${version}`), version, log, privateKey, body);
        const lines = () => fs.readFileSync(log, 'utf8').trim().split('\n');
        const { pluginId } = await manager.install(release('1.0.0'), { actor: 'test' });
        await manager.activate(pluginId);
        await manager.update('hook-released', release('1.1.0'), { actor: 'test' });
        assert.deepEqual(lines(), ['create 1.0.0', 'deactivate 1.0.0', 'create 1.1.0']);
        await manager.uninstall('hook-released@1.1.0');
        assert.equal(lines().at(-1), 'deactivate 1.1.0');

        // Registered and then refused by the server, so createPlugin ran and there is something to undo.
        fs.writeFileSync(log, '');
        const twice = "server.registerTool('hook_probe', { description: 'x' }, async () => ({ content: [] }));";
        const broken = await manager.install(release('1.2.0', twice), { actor: 'test' });
        await assert.rejects(manager.activate(broken.pluginId), /already registered/);
        assert.deepEqual(lines(), ['create 1.2.0', 'deactivate 1.2.0']);
      },
    ]);

    checks.push([
      'a shutdown runs every hook, once, at the same time, and before the child is stopped',
      async () => {
        await setMode(ROUTED, 'hang');
        await setMode(HOSTED, 'hang');
        const child = runtime.sandboxStatus().pid;
        const stop = () => Promise.all([runtime.stopPluginSandbox(), runtime.runHostDeactivationHooks()]);
        let outcome;
        const { hooks, took } = await hooksIn(async () => {
          // What systemd does: the signal goes to the child as well.
          process.kill(child, 'SIGTERM');
          [outcome] = await stop();
        });
        assert.equal(hooks, 2);
        assert.ok(took >= 4900 && took < 8500, `${took} ms`);
        assert.equal(outcome.stopSettled, true);
        assert.throws(() => process.kill(child, 0), { code: 'ESRCH' });
        const again = await hooksIn(stop);
        assert.equal(again.hooks, 0);
      },
    ]);
    checks.push([
      'a signal to the group ends a child without a hook, even in an endless loop, and not one with a hook',
      async () => {
        for (const signal of ['SIGTERM', 'SIGINT']) {
          for (const loop of [false, true]) {
            const [without, withHook] = await Promise.all(
              [false, true].map((hook) => signalEndsChild(signal, { hook, loop })),
            );
            assert.equal(without, true, `${signal}, no hook, loop ${loop}`);
            assert.equal(withHook, false, `${signal}, hook, loop ${loop}`);
          }
        }
      },
    ]);
    await runChecks('test_plugin_deactivation_hook', checks);
  } finally {
    process.stderr.write = realWrite;
    process.stdout.write = realStdout;
    await deployment.cleanup();
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
  done();
});
