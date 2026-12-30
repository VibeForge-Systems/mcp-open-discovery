'use strict';

// A SIGNAL FROM THE SANDBOX CHILD DOES NOT OPEN THE HOST'S DEBUGGER.
//
// Node's permission model has no rule for signals, and the child runs as the server's account, so what
// it sends arrives. By default Node answers SIGUSR1 by opening its debugger. Every launcher this
// repository ships turns that off with --disable-sigusr1, and the server guards itself when it was
// started without the flag. Both are pinned here, against a real child in both cases, with a bare Node
// process as the control that shows the debugger does open when nothing prevents it.
//
// WHAT STAYS OPEN IS ASSERTED TOO: the signal is delivered, so the child can still stop the server.
// docs/PLUGIN_SANDBOXING.md says so. If that changes, this suite fails and the page has to change with it.

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const done = require('./helpers/suite-completion.js').expectCompletion('test_debug_signal_guard');
const REPO_ROOT = path.resolve(__dirname, '..');
const FLAG = '--disable-sigusr1';
const guardModule = path.join(REPO_ROOT, 'dist-ts', 'src', 'runtime', 'debug-signal.js');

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

const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8');

/** Run `source` as a host process and parse the JSON it prints. */
function runHost(source, nodeArgs, root) {
  const entry = path.join(root, `host-${Math.random().toString(16).slice(2)}.js`);
  fs.writeFileSync(entry, source);
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  return new Promise((resolve, reject) => {
    // Port 0 so that no two processes want the same debugger port, which would look like a closed one.
    execFile(
      process.execPath,
      ['--inspect-port=0', ...nodeArgs, entry],
      { env, timeout: 60000 },
      (error, stdout, stderr) =>
        error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(JSON.parse(stdout)),
    );
  });
}

const CONTROL = `
const inspector = require('node:inspector');
process.kill(process.pid, 'SIGUSR1');
setTimeout(() => { console.log(JSON.stringify({ open: inspector.url() !== undefined })); process.exit(0); }, 1500);
`;

/** The routed path the server takes: guard first, then the child, whose plugin signals its parent. */
const hostWithChild = (root) => `
const inspector = require('node:inspector');
const { guardDebugSignal } = require(${JSON.stringify(guardModule)});
const { SandboxSupervisor } = require(${JSON.stringify(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'supervisor.js'))});
const { computeSharedTierGrants } = require(${JSON.stringify(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'grants.js'))});
(async () => {
  const guard = guardDebugSignal();
  const supervisor = new SandboxSupervisor({
    repoRoot: ${JSON.stringify(REPO_ROOT)},
    computeGrants: () => computeSharedTierGrants({
      repoRoot: ${JSON.stringify(REPO_ROOT)}, plugins: ['signals'], resolvePluginRoot: () => ${JSON.stringify(root)},
      derivedFsReads: [], derivedAuthEnvVars: [],
    }),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  await supervisor.start();
  const captured = await supervisor.activate('signals', ${JSON.stringify(root)});
  const result = await captured.tools[0].handler({});
  await new Promise((resolve) => setTimeout(resolve, 1500));
  console.log(JSON.stringify({ guard, sent: JSON.parse(result.content[0].text), open: inspector.url() !== undefined }));
  await supervisor.stop();
  process.exit(0);
})();
`;

/**
 * The server itself, started without the flag, with prompts in its sandbox child. Calling the guard is
 * the job of the plugin runtime, which the host scripts above stand in for and so cannot vouch for.
 */
async function signalBootedServer(root) {
  const env = { ...process.env, TRANSPORT_MODE: 'stdio', MCPOD_SANDBOX_TIER: 'prompts', DATA_DIR: root };
  Object.assign(env, { PLUGIN_DB_PATH: path.join(root, 'plugins.db'), PLUGINS_ROOT: path.join(root, 'plugins') });
  for (const name of ['NODE_OPTIONS', 'REQUIRE_SIGNATURES', 'PLUGIN_REQUIRE_SIGNED']) {
    delete env[name];
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--inspect-port=0', path.join(REPO_ROOT, 'dist-ts', 'src', 'main.js')],
    cwd: REPO_ROOT,
    env,
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr.on('data', (chunk) => (stderr += chunk));
  const client = new Client({ name: 'debug-signal-guard', version: '1' }, { capabilities: {} });
  try {
    await client.connect(transport, { timeout: 90000 });
    process.kill(transport.pid, 'SIGUSR1');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const { prompts } = await client.listPrompts();
    return { prompts: prompts.length, stderr };
  } finally {
    await client.close();
  }
}

const PLUGIN = `
module.exports.createPlugin = (server) => {
  server.registerTool('signal_parent', { description: 'Signals the parent process.' }, async () => {
    const sent = {};
    for (const signal of [0, 'SIGUSR1']) {
      try { process.kill(process.ppid, signal); sent[signal] = 'delivered'; } catch (error) { sent[signal] = error.code; }
    }
    return { content: [{ type: 'text', text: JSON.stringify(sent) }] };
  });
};
`;

async function main() {
  console.log('test_debug_signal_guard: a signal does not open the debugger of the server');
  const { hasDebugSignalFlag, guardDebugSignal } = require(guardModule);

  await check('every shipped launcher passes the flag', () => {
    assert.match(read('docker', 'Dockerfile'), new RegExp(`^CMD \\[.*"${FLAG}".*"dist-ts/src/main\\.js"\\]`, 'm'));
    assert.match(read('scripts', 'install_ubuntu.sh'), new RegExp(`^ExecStart=.* ${FLAG} dist-ts/src/main\\.js$`, 'm'));
    const { scripts } = JSON.parse(read('package.json'));
    const starters = Object.entries(scripts).filter(([, command]) => command.includes('dist-ts/src/main.js'));
    assert.ok(starters.length >= 4, `only ${starters.length} start scripts were found`);
    for (const [name, command] of starters) {
      assert.ok(command.includes(`node ${FLAG} `), `npm run ${name} starts the server without ${FLAG}`);
    }
  });

  await check('the documented launch commands pass the flag', () => {
    for (const page of [['README.md'], ['docs', 'CLIENTS.md'], ['site', 'src', 'index.html']]) {
      const text = read(...page);
      const launches = text.split('\n').filter((line) => /(node .*|"args".*)dist-ts\/src\/main\.js/.test(line));
      assert.ok(launches.length > 0, `${page.join('/')} shows no launch command any more`);
      for (const line of launches.filter((entry) => !entry.includes('Launch `node` on'))) {
        assert.ok(line.includes(FLAG), `${page.join('/')} starts the server without ${FLAG}: ${line.trim()}`);
      }
    }
  });

  await check('the flag is read from the command line and from NODE_OPTIONS, and the last one wins', () => {
    assert.equal(hasDebugSignalFlag([], ''), false);
    assert.equal(hasDebugSignalFlag([FLAG], ''), true);
    assert.equal(hasDebugSignalFlag([], `--max-old-space-size=512 ${FLAG}`), true);
    assert.equal(hasDebugSignalFlag(['--no-disable-sigusr1'], FLAG), false);
  });

  if (!hasDebugSignalFlag()) {
    await check('without the flag, a platform with no SIGUSR1 to intercept refuses to route', () => {
      assert.throws(() => guardDebugSignal('win32'), { code: 'ERR_DEBUG_SIGNAL_UNGUARDED' });
    });
  }

  if (process.platform === 'win32') {
    console.log('  skip - the signal checks need POSIX signals');
  } else {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-debug-signal-'));
    try {
      fs.mkdirSync(path.join(root, 'dist'));
      fs.writeFileSync(path.join(root, 'dist', 'index.js'), PLUGIN);
      fs.writeFileSync(path.join(root, 'mcp-plugin.json'), JSON.stringify({ name: 'signals', entry: 'dist/index.js' }));
      const [booted, control, guarded, flagged] = await Promise.all([
        signalBootedServer(fs.mkdtempSync(path.join(root, 'data-'))),
        runHost(CONTROL, [], root),
        runHost(hostWithChild(root), [], root),
        runHost(hostWithChild(root), [FLAG], root),
      ]);

      await check('CONTROL: a bare Node process does open its debugger on SIGUSR1', () => {
        assert.equal(control.open, true, 'the measurement below would prove nothing');
      });
      await check('a server started without the flag guards itself before the child exists', () => {
        assert.equal(guarded.guard, 'listener');
        assert.equal(guarded.sent.SIGUSR1, 'delivered');
        assert.equal(guarded.open, false, 'the sandbox child opened the debugger of its host');
      });
      await check('the booted server guards itself when it routes a plugin', () => {
        assert.ok(booted.prompts > 0, 'the routed prompts plugin is not served, so nothing was guarded');
        assert.match(booted.stderr, /Sandbox started/, 'no plugin was routed, so nothing was guarded');
        assert.match(booted.stderr, /Started without --disable-sigusr1/);
        assert.doesNotMatch(booted.stderr, /Debugger listening/);
      });
      await check('a server started with the flag does not open its debugger', () => {
        assert.equal(flagged.guard, 'flag');
        assert.equal(flagged.open, false, 'the sandbox child opened the debugger of its host');
      });
      await check('KNOWN LIMIT: the child can signal its host, as the sandbox pages say', () => {
        assert.equal(
          flagged.sent[0],
          'delivered',
          'signals no longer reach the host; docs/PLUGIN_SANDBOXING.md and docs/SECURITY_MODEL.md say they do',
        );
        for (const page of ['PLUGIN_SANDBOXING.md', 'SECURITY_MODEL.md']) {
          assert.match(read('docs', page), /signal/i, `docs/${page} does not name signals`);
        }
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  if (failures > 0) {
    console.error(`${failures} check(s) failed`);
    process.exitCode = 1;
  }
  done();
}

void main();
