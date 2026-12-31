'use strict';

// THE SANDBOX CHILD CANNOT USE THE SERVER IT RUNS UNDER.
//
// The child's network is not restricted, and with OAuth off the server asks nobody for a token, so
// without a check a routed plugin could call every tool over HTTP. The transport asks the kernel who
// holds the other end of a connection and refuses the child. A local client without a token is what
// must keep working, so each refusal here is paired with the same request from another process.
// The same goes for /health: the child gets the short answer and another local process the details.
//
// The child is the shipped one with a plugin that sends requests; the HTTP transport is the shipped one
// with a server factory that counts what reaches it. The parsing is checked separately, on tables
// written by hand, because the kernel of one machine shows only its own byte order and addresses.
//
// BINDS 127.0.0.1:0 and, when the machine has another address, that address on port 0.

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const done = require('./helpers/suite-completion.js').expectCompletion('test_sandbox_loopback_refused');
const REPO_ROOT = path.resolve(__dirname, '..');
const built = (...parts) => require(path.join(REPO_ROOT, 'dist-ts', 'src', ...parts));
const guard = built('sandbox', 'loopback-guard.js');
const { SandboxSupervisor } = built('sandbox', 'supervisor.js');
const { computeSharedTierGrants } = built('sandbox', 'grants.js');
const { startStreamableHttpTransport, stopStreamableHttpTransport } = built(
  'transports',
  'core',
  'streamable-http-transport.js',
);
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');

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

/**
 * Sends one tools/call in the way `how` names, or asks for /health and gives back the body. The same
 * source runs in the child and in a local client.
 */
const SEND = `
const http = require('node:http');
const net = require('node:net');
const send = (host, port, how) => new Promise((resolve) => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'touch', arguments: {} } });
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (how === 'close' || how === 'reset') {
    const socket = net.connect(port, host, () => {
      const lines = Object.entries({ host: 'localhost', ...headers, 'content-length': body.length }).map(([k, v]) => k + ': ' + v);
      socket.write('POST /mcp HTTP/1.1\\r\\n' + lines.join('\\r\\n') + '\\r\\n\\r\\n' + body, () => {
        if (how === 'reset') socket.resetAndDestroy(); else socket.destroy();
        setTimeout(() => resolve(0), 300);
      });
    });
    socket.on('error', () => resolve(-1));
    return;
  }
  if (how === 'health' || how === 'health-with-token') {
    const headers = how === 'health' ? {} : { authorization: 'Bearer valid' };
    http.get({ host, port, path: '/health', headers, agent: false }, (response) => {
      let text = '';
      response.on('data', (chunk) => (text += chunk));
      response.on('end', () => resolve(text));
    }).on('error', () => resolve(-1));
    return;
  }
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const once = (then) => http.request({ host, port, path: '/mcp', method: 'POST', headers, agent }, (response) => {
    let text = '';
    response.on('data', (chunk) => (text += chunk));
    response.on('end', () => then(response.statusCode, text));
  }).on('error', () => resolve(-1)).end(body);
  once((status) => (how === 'twice' ? once((second) => { agent.destroy(); resolve(second); }) : (agent.destroy(), resolve(status))));
});
`;

const PLUGIN = `${SEND}
const { z } = require(${JSON.stringify(require.resolve('zod'))});
module.exports.createPlugin = (server) => {
  server.registerTool('send', { description: 'Calls a server.', inputSchema: { host: z.string(), port: z.number(), how: z.string() } },
    async ({ host, port, how }) => ({ content: [{ type: 'text', text: String(await send(host, port, how)) }] }));
};
`;

const LOCAL_CLIENT = `${SEND}
const [host, port, how] = process.argv.slice(1);
send(host, Number(port), how).then((status) => console.log(status));`;

const askLocally = (host, port, how) =>
  new Promise((resolve, reject) => {
    execFile(process.execPath, ['-e', LOCAL_CLIENT, host, String(port), how], { timeout: 30000 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout.trim()),
    );
  });
const localClient = async (host, port, how) => Number(await askLocally(host, port, how));

async function onARunningTransport() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-loopback-'));
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'dist', 'index.js'), PLUGIN);
  fs.writeFileSync(path.join(root, 'mcp-plugin.json'), JSON.stringify({ name: 'caller', entry: 'dist/index.js' }));
  const supervisor = new SandboxSupervisor({
    repoRoot: REPO_ROOT,
    computeGrants: () =>
      computeSharedTierGrants({
        repoRoot: REPO_ROOT,
        plugins: ['caller'],
        resolvePluginRoot: () => root,
        derivedFsReads: [],
        derivedAuthEnvVars: [],
      }),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });

  let touched = 0;
  const create = async () => {
    const server = new McpServer({ name: 'counter', version: '1' }, { capabilities: { tools: {} } });
    server.registerTool('touch', { description: 'Counts.' }, async () => {
      touched += 1;
      return { content: [{ type: 'text', text: 'touched' }] };
    });
    return server;
  };
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .find((entry) => entry.family === 'IPv4' && !entry.internal)?.address;
  const runtimes = [];
  const listen = async (host, settings = {}, options = {}) => {
    const { runtime } = await startStreamableHttpTransport(
      { create, release: async () => {} },
      {
        port: 0,
        host,
        healthPath: '/health',
        mcpPath: '/mcp',
        oauthEnabled: false,
        allowedHosts: ['*'],
        ...settings,
      },
      options,
    );
    runtimes.push(runtime);
    return runtime.server.address().port;
  };

  try {
    const loopback = await listen('127.0.0.1');
    const everywhere = await listen('0.0.0.0', { allowUnauthenticated: true });
    await check('before a child exists, a local client is served', async () => {
      assert.equal(await localClient('127.0.0.1', loopback, 'once'), 200);
      assert.equal(touched, 1);
    });

    await supervisor.start();
    const captured = await supervisor.activate('caller', root);
    const askFromChild = async (host, port, how) =>
      (await captured.tools[0].handler({ host, port, how })).content[0].text;
    const fromChild = async (host, port, how) => Number(await askFromChild(host, port, how));

    const targets = [['127.0.0.1', loopback], ['127.0.0.1', everywhere], ...(lan ? [[lan, everywhere]] : [])];
    for (const [host, port] of targets) {
      const where =
        host === '127.0.0.1' ? `loopback, port ${port === loopback ? 'on it' : 'on every address'}` : 'its own address';
      await check(`the child is refused, and a local client is served (${where})`, async () => {
        touched = 0;
        assert.equal(await fromChild(host, port, 'once'), 403);
        assert.equal(await fromChild(host, port, 'twice'), 403, 'the second request on a connection got through');
        assert.equal(touched, 0, 'a tool ran for the sandbox child');
        assert.equal(await localClient(host, port, 'once'), 200);
        assert.equal(await localClient(host, port, 'twice'), 200);
        assert.equal(touched, 3);
      });
    }

    for (const [host, port] of targets) {
      await check(
        `the child reads the status alone from /health, a local client the details (${host}:${port === loopback ? 'loopback' : 'every address'})`,
        async () => {
          assert.deepEqual(JSON.parse(await askFromChild(host, port, 'health')), { status: 'healthy' });
          const details = JSON.parse(await askLocally(host, port, 'health'));
          assert.equal(details.status, 'healthy');
          assert.ok('version' in details && 'sandbox' in details, 'a local client lost the details');
        },
      );
    }

    await check('a token does not get the child the details of /health', async () => {
      const acceptAnyToken = () => (_request, _response, next) => next();
      const withOAuth = await listen('0.0.0.0', { oauthEnabled: true }, { oauthMiddleware: acceptAnyToken });
      const answer = JSON.parse(await askFromChild('127.0.0.1', withOAuth, 'health-with-token'));
      assert.deepEqual(answer, { status: 'healthy' });
      assert.ok('version' in JSON.parse(await askLocally('127.0.0.1', withOAuth, 'health-with-token')));
    });

    await check('with OAuth on, the child is refused before it is asked for a token', async () => {
      touched = 0;
      const askForToken = () => (_request, response) => response.status(401).end();
      const withOAuth = await listen('0.0.0.0', { oauthEnabled: true }, { oauthMiddleware: askForToken });
      assert.equal(await fromChild('127.0.0.1', withOAuth, 'once'), 403);
      assert.equal(await localClient('127.0.0.1', withOAuth, 'once'), 401);
      assert.equal(touched, 0);
    });

    await check('a request whose sender has gone does not run a tool', async () => {
      touched = 0;
      for (let round = 0; round < 10; round += 1) {
        await fromChild('127.0.0.1', loopback, round % 2 ? 'close' : 'reset');
      }
      assert.equal(touched, 0, 'the child got a tool to run by closing the connection early');
    });

    await check('many local clients at once are all served while the child is refused', async () => {
      const answers = await Promise.all([
        ...Array.from({ length: 6 }, () => localClient('127.0.0.1', loopback, 'once')),
        ...Array.from({ length: 6 }, () => fromChild('127.0.0.1', loopback, 'once')),
      ]);
      assert.deepEqual(answers, [...Array(6).fill(200), ...Array(6).fill(403)]);
    });

    await check('the check works here, and says why where it cannot', () => {
      assert.equal(guard.sandboxPeerCheckProblem(), null);
      assert.match(guard.sandboxPeerCheckProblem('darwin'), /needs Linux/);
    });
  } finally {
    await supervisor.stop();
    for (const runtime of runtimes) await stopStreamableHttpTransport(runtime);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function parsing() {
  const HEAD = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
  const row = (local, remote, state, inode) =>
    `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0 20 4 30 10 -1\n`;
  const v4 = '0'.repeat(20) + 'ffff7f000001';
  const v6 = '0'.repeat(31) + '1';

  await check('IPv4, IPv4-mapped and IPv6 rows are found, in either byte order', () => {
    const peer = `${v4}:c350`;
    const own = `${v4}:187e`;
    const plain = HEAD + row('0100007F:C350', '0100007F:187E', '01', '77');
    assert.deepEqual(guard.findPeer([plain], peer, own), { inode: '77', established: false });
    const mapped =
      HEAD +
      row('0000000000000000FFFF00000100007F:187E', '0000000000000000FFFF00000100007F:C350', '01', '78') +
      row('0000000000000000FFFF00000100007F:C350', '0000000000000000FFFF00000100007F:187E', '01', '79');
    assert.deepEqual(guard.findPeer(['', mapped], peer, own), { inode: '79', established: true });
    const six =
      HEAD + row('00000000000000000000000001000000:C350', '00000000000000000000000001000000:187E', '01', '80');
    assert.equal(guard.findPeer([six], `${v6}:c350`, `${v6}:187e`).inode, '80');
    const big = HEAD + row('7F000001:C350', '7F000001:187E', '01', '81');
    assert.equal(guard.findPeer([big], peer, own, false).inode, '81');
  });

  await check('another connection, a cut row and an empty table match nothing', () => {
    const other = HEAD + row('0100007F:C351', '0100007F:187E', '01', '77') + '   1: 0100007F:C350 0100007F:18';
    for (const table of [other, HEAD, '']) {
      assert.deepEqual(guard.findPeer([table], `${v4}:c350`, `${v4}:187e`), { inode: null, established: false });
    }
  });
}

async function main() {
  console.log('test_sandbox_loopback_refused: the sandbox child cannot use the server it runs under');
  await parsing();
  if (process.platform === 'linux') {
    await onARunningTransport();
  } else {
    console.log('  skip - the check needs /proc');
  }
  if (failures > 0) {
    console.error(`${failures} check(s) failed`);
    process.exitCode = 1;
  }
  done();
}

void main();
