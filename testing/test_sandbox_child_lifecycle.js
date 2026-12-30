'use strict';

// WHAT BECOMES OF THE SANDBOX CHILD WHEN SOMETHING ENDS: the child itself, a call, the host.
//
//   1. a child that exits while nobody waits for it comes back by itself, a bounded number of times;
//      one that exits under a call does not;
//   2. a build without the child's entry file boots, and serves everything but the routed plugins;
//   3. a caller that cancels ends the handler in the child;
//   4. a host that is killed leaves no child behind, also when a plugin keeps the event loop busy;
//   5. a path with * in it is not granted.
//
// Real children throughout. Binds nothing.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');

const { stageAppTree } = require('./helpers/app_tree.js');
const { createRoutedDeployment, ROUTED } = require('./helpers/routed_builtin_fixture.js');
const { recordingLogger, REPO_ROOT } = require('./helpers/scripted_sandbox_child.js');
const done = require('./helpers/suite-completion.js').expectCompletion('test_sandbox_child_lifecycle');

const built = (...parts) => path.join(REPO_ROOT, 'dist-ts', 'src', ...parts);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
async function check(name, body) {
  try {
    await body();
    console.log(`  ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL - ${name}\n    ${error.stack}`);
  }
}

async function until(condition, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, message);
    await sleep(25);
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    // A killed process whose parent has not collected it yet has stopped running all the same.
    return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch {
    return process.platform !== 'linux';
  }
}

async function restarts() {
  const deployment = createRoutedDeployment({ label: 'lifecycle' });
  const { manager, runtime } = deployment;
  const { AUTO_RESTART_LIMIT } = runtime;
  try {
    manager.setMcpServer(deployment.buildServer('lifecycle-template'));
    await manager.install(deployment.routedRoot, { actor: 'suite', isBuiltin: true, autoActivate: true });
    const pluginId = deployment.routedId;
    const session = await deployment.openSession('lifecycle');
    const where = async () => {
      const result = await session.client.callTool({ name: ROUTED.where, arguments: { echo: 'x' } });
      return result.isError ? null : JSON.parse(result.content[0].text).pid;
    };
    const bringBack = async () => {
      await manager.deactivate(pluginId, { actor: 'suite' });
      await manager.activate(pluginId, { actor: 'suite' });
    };
    const down = () => until(() => !runtime.sandboxStatus().running, 5000, 'the host did not notice the exit');

    await check('a child that exits under a call is not brought back', async () => {
      const pid = await where();
      const call = session.client.callTool({ name: ROUTED.sleep, arguments: { ms: 30000 } });
      await sleep(250);
      process.kill(pid, 'SIGKILL');
      assert.equal((await call).structuredContent.sandbox.outcome, 'unknown');
      await sleep(2500);
      assert.equal(runtime.sandboxStatus().running, false, 'a child came back after it died under a call');
      await bringBack();
      assert.equal(typeof (await where()), 'number');
    });

    await check(`a child that exits idle is back within seconds, ${AUTO_RESTART_LIMIT} times and no more`, async () => {
      for (let round = 1; round <= AUTO_RESTART_LIMIT; round += 1) {
        const before = await where();
        process.kill(before, 'SIGKILL');
        await down();
        await until(() => runtime.sandboxStatus().running, 10000, `restart ${round} did not happen`);
        await until(async () => (await where()) !== null, 5000, 'the plugin is not served after the restart');
        assert.notEqual(await where(), before);
      }
      process.kill(await where(), 'SIGKILL');
      await down();
      await sleep(2500);
      assert.equal(runtime.sandboxStatus().running, false, 'the limit on automatic restarts did not hold');
    });

    await check('an operator can still bring it back after that, and a stopped sandbox stays stopped', async () => {
      await bringBack();
      const pid = await where();
      assert.equal(typeof pid, 'number');
      await runtime.stopPluginSandbox();
      await sleep(1500);
      assert.equal(runtime.sandboxStatus().running, false);
      assert.equal(isAlive(pid), false);
    });
  } finally {
    await deployment.cleanup();
  }
}

async function missingEntry() {
  await check('a build without the child entry serves everything but the routed plugins, and says why', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-no-child-'));
    const tree = stageAppTree(root, { builtins: true });
    fs.rmSync(tree.modulePath('sandbox', 'child-host.js'));
    const env = { ...process.env, TRANSPORT_MODE: 'stdio', DATA_DIR: path.join(root, 'data') };
    Object.assign(env, { PLUGIN_DB_PATH: path.join(root, 'plugins.db'), PLUGINS_ROOT: path.join(root, 'installed') });
    for (const name of ['MCPOD_SANDBOX_TIER', 'REQUIRE_SIGNATURES', 'PLUGIN_REQUIRE_SIGNED']) delete env[name];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--disable-sigusr1', tree.entry],
      env,
      stderr: 'pipe',
    });
    let stderr = '';
    transport.stderr.on('data', (chunk) => (stderr += chunk));
    const client = new Client({ name: 'no-child', version: '1' }, { capabilities: {} });
    try {
      await client.connect(transport, { timeout: 90000 });
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      assert.ok(names.includes('mcp_od_net_ping'), 'the other plugins are not served');
      assert.equal(names.includes('openapi_bridge_status'), false);
      assert.match(stderr, /"pluginId":"prompts@[^"]*","code":"ERR_SANDBOX_STARTUP_FAILED"/);
      assert.match(stderr, /"pluginId":"openapi-bridge@[^"]*","code":"ERR_SANDBOX_STARTUP_FAILED"/);
    } finally {
      await client.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

/** Handlers that end only when they are cancelled, and one that holds the event loop open. */
const PLUGIN = `
const { z } = require(${JSON.stringify(require.resolve('zod'))});
const { ResourceTemplate } = require(${JSON.stringify(require.resolve('@modelcontextprotocol/sdk/server/mcp.js'))});
const waiting = (name, extra, value) => new Promise((resolve) => {
  console.error('waiting ' + name);
  extra.signal.addEventListener('abort', () => { console.error('cancelled ' + name); resolve(value); });
});
module.exports.createPlugin = (server) => {
  server.registerTool('with_args', { description: 'd', inputSchema: { a: z.string() } }, (_, extra) => waiting('with_args', extra, { content: [] }));
  server.registerTool('no_args', { description: 'd' }, (extra) => waiting('no_args', extra, { content: [] }));
  server.registerPrompt('prompt', { description: 'd' }, (extra) => waiting('prompt', extra, { messages: [] }));
  server.registerResource('fixed', 'x://fixed', {}, (_, extra) => waiting('fixed', extra, { contents: [] }));
  server.registerResource('template', new ResourceTemplate('x://t/{id}', { list: undefined }), {}, (_, __, extra) => waiting('template', extra, { contents: [] }));
  server.registerTool('busy', { description: 'd' }, () => new Promise(() => setInterval(() => {}, 1000)));
};
`;

function writePlugin() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-lifecycle-'));
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'dist', 'index.js'), PLUGIN);
  fs.writeFileSync(path.join(root, 'mcp-plugin.json'), JSON.stringify({ name: 'p', entry: 'dist/index.js' }));
  return root;
}

const { SandboxSupervisor } = require(built('sandbox', 'supervisor.js'));
const { computeSharedTierGrants } = require(built('sandbox', 'grants.js'));
const grantsFor = (root) => () =>
  computeSharedTierGrants({
    repoRoot: REPO_ROOT,
    plugins: ['p'],
    resolvePluginRoot: () => root,
    derivedFsReads: [],
    derivedAuthEnvVars: [],
  });

async function cancellation() {
  const root = writePlugin();
  const logger = recordingLogger();
  const supervisor = new SandboxSupervisor({ repoRoot: REPO_ROOT, computeGrants: grantsFor(root), logger });
  const server = new McpServer({ name: 'session', version: '1' }, { capabilities: {} });
  const client = new Client({ name: 'c', version: '1' }, { capabilities: {} });
  try {
    await supervisor.start();
    const captured = await supervisor.activate('p', root);
    const { applyCapturedRegistrations } = require(built('plugins', 'plugin-loader.js'));
    await applyCapturedRegistrations(server, captured);
    const [near, far] = InMemoryTransport.createLinkedPair();
    await server.connect(far);
    await client.connect(near);
    const logged = (text) => logger.lines.some((line) => line.message.includes(text));
    const calls = {
      with_args: (options) => client.callTool({ name: 'with_args', arguments: { a: 'x' } }, undefined, options),
      no_args: (options) => client.callTool({ name: 'no_args' }, undefined, options),
      prompt: (options) => client.getPrompt({ name: 'prompt' }, options),
      fixed: (options) => client.readResource({ uri: 'x://fixed' }, options),
      template: (options) => client.readResource({ uri: 'x://t/1' }, options),
    };
    for (const [name, call] of Object.entries(calls)) {
      await check(`cancelling ends the handler in the child (${name})`, async () => {
        const cancel = new AbortController();
        const settled = assert.rejects(call({ signal: cancel.signal }));
        await until(() => logged(`waiting ${name}`), 5000, 'the call did not reach the child');
        cancel.abort();
        await settled;
        await until(() => logged(`cancelled ${name}`), 2000, 'the handler was not told');
        assert.equal(supervisor.running, true);
      });
    }
  } finally {
    await client.close();
    await supervisor.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function killedHost() {
  await check('a host that is killed leaves no child behind, also one that a plugin keeps busy', async () => {
    const root = writePlugin();
    const host = spawn(
      process.execPath,
      [
        '-e',
        `const { SandboxSupervisor } = require(${JSON.stringify(built('sandbox', 'supervisor.js'))});
         const { computeSharedTierGrants } = require(${JSON.stringify(built('sandbox', 'grants.js'))});
         const root = ${JSON.stringify(root)};
         (async () => {
           const supervisor = new SandboxSupervisor({ repoRoot: ${JSON.stringify(REPO_ROOT)}, computeGrants: () => computeSharedTierGrants({
             repoRoot: ${JSON.stringify(REPO_ROOT)}, plugins: ['p'], resolvePluginRoot: () => root, derivedFsReads: [], derivedAuthEnvVars: [] }) });
           await supervisor.start();
           const captured = await supervisor.activate('p', root);
           captured.tools.find((tool) => tool.name === 'busy').handler({}).catch(() => {});
           setTimeout(() => console.log('pid=' + supervisor.pid), 300);
           setInterval(() => {}, 1000);
         })();`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let pid = 0;
    try {
      let output = '';
      host.stdout.on('data', (chunk) => (output += chunk));
      await until(() => /pid=\d+\n/.test(output), 20000, 'the host did not start its child');
      pid = Number(/pid=(\d+)/.exec(output)[1]);
      assert.equal(isAlive(pid), true);
      host.kill('SIGKILL');
      await until(() => !isAlive(pid), 5000, 'the child outlived its host');
    } finally {
      host.kill('SIGKILL');
      if (pid && isAlive(pid)) process.kill(pid, 'SIGKILL');
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

async function wildcards() {
  await check('a specification path with * in it is refused, as configured and as resolved', () => {
    const { loadBridgeConfig } = require(
      path.join(REPO_ROOT, 'dist-ts', 'plugins', 'src', 'openapi-bridge', 'src', 'config.js'),
    );
    const before = process.env.OPENAPI_BRIDGE_CONFIG;
    try {
      for (const [file, allowed] of [
        ['/etc/*', false],
        ['/srv/specs/a*.json', false],
        ['/srv/specs/a.json', true],
      ]) {
        process.env.OPENAPI_BRIDGE_CONFIG = JSON.stringify({ specs: [{ apiId: 'a', file }] });
        if (allowed) assert.equal(loadBridgeConfig().specs.length, 1);
        else assert.throws(loadBridgeConfig, /OPENAPI_BRIDGE_CONFIG[\s\S]*must not contain \*/);
      }
    } finally {
      if (before === undefined) delete process.env.OPENAPI_BRIDGE_CONFIG;
      else process.env.OPENAPI_BRIDGE_CONFIG = before;
    }

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-wildcard-'));
    try {
      const target = path.join(root, 'a*');
      const link = path.join(root, 'spec.json');
      fs.writeFileSync(target, '{}');
      fs.symlinkSync(target, link);
      assert.throws(
        () =>
          computeSharedTierGrants({ repoRoot: REPO_ROOT, plugins: [], derivedFsReads: [link], derivedAuthEnvVars: [] }),
        /its path contains \*/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

async function main() {
  console.log('test_sandbox_child_lifecycle: what becomes of the sandbox child when something ends');
  await Promise.all([missingEntry(), cancellation(), killedHost(), wildcards()]);
  await restarts();
  if (failures > 0) {
    console.error(`${failures} check(s) failed`);
    process.exitCode = 1;
  }
  done();
}

void main();
