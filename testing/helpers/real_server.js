'use strict';

// The whole server, with its built-in plugins and a store of its own, in a process of its own. Each
// client here speaks MCP over one transport and offers `call(tool, args)`, so that a suite can ask the
// same question of all of them.

const { fork, spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..');
const BOOT_TIMEOUT_MS = 90_000;
const REPLY_TIMEOUT_MS = 60_000;
const INITIALIZE = {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'real-server-test', version: '1' },
};

/** Only what the server needs, so that nothing set in the shell that runs the suite decides a result. */
function environment(dir, env) {
  return {
    PATH: process.env.PATH,
    HOME: dir,
    DATA_DIR: path.join(dir, 'data'),
    PLUGINS_ROOT: path.join(dir, 'plugins'),
    PLUGIN_DB_PATH: path.join(dir, 'data', 'plugin_store.db'),
    LOG_LEVEL: 'info',
    HTTP_PORT: '0',
    ...env,
  };
}

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-real-server-'));
  for (const name of ['data', 'plugins']) fs.mkdirSync(path.join(dir, name));
  return dir;
}

function within(ms, what, start) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
    start(resolve, reject);
    timer.unref?.();
  });
}

/** Start the server. Rejects with its own message when it refuses to start. */
async function startRealServer(env = {}) {
  const dir = workspace();
  const child = fork(path.join(__dirname, 'real_server_child.js'), [], {
    env: environment(dir, env),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let log = '';
  child.stdout.on('data', (chunk) => (log += chunk));
  child.stderr.on('data', (chunk) => (log += chunk));
  const closed = new Promise((resolve) => child.once('close', resolve));
  const stop = async () => {
    child.kill('SIGKILL');
    await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    const { port } = await within(BOOT_TIMEOUT_MS, 'the server start', (resolve, reject) => {
      child.on('message', (message) => {
        if (message.ready) resolve(message);
        if (message.failed) reject(new Error(message.failed));
      });
      child.once('close', () => reject(new Error(`the server exited:\n${log.slice(-2000)}`)));
    });
    return { child, port, dir, stop, log: () => log };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** JSON-RPC over HTTP. `headers` is asked for at every request, so a session's token can change. */
function httpClient(port, headers = () => ({})) {
  let id = 0;
  let session = null;
  const send = (message) =>
    within(REPLY_TIMEOUT_MS, 'an HTTP reply', (resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/mcp',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...(session ? { 'Mcp-Session-Id': session, 'Mcp-Protocol-Version': INITIALIZE.protocolVersion } : {}),
            ...headers(),
          },
        },
        (response) => {
          let body = '';
          response.on('data', (chunk) => (body += chunk));
          response.on('end', () => {
            const data = body.startsWith('{') ? body : body.match(/^data: (\{.*)$/m)?.[1];
            resolve({
              status: response.statusCode,
              headers: response.headers,
              message: data ? JSON.parse(data) : null,
            });
          });
        },
      );
      request.on('error', reject);
      request.end(JSON.stringify(message));
    });
  const rpc = async (method, params = {}) => send({ jsonrpc: '2.0', id: ++id, method, params });
  return {
    async open() {
      const opened = await rpc('initialize', INITIALIZE);
      session = opened.headers['mcp-session-id'];
      if (session) await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      return opened;
    },
    rpc,
    session: () => session,
    call: async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).message?.result,
  };
}

/** JSON-RPC over the broker of real_server_child.js. */
function amqpClient(server) {
  let id = 0;
  const waiting = new Map();
  server.child.on('message', ({ reply }) => {
    waiting.get(reply?.id)?.(reply);
    waiting.delete(reply?.id);
  });
  const rpc = (method, params = {}) =>
    within(REPLY_TIMEOUT_MS, `an AMQP reply to ${method}`, (resolve) => {
      id += 1;
      waiting.set(id, resolve);
      server.child.send({ request: { jsonrpc: '2.0', id, method, params } });
    });
  return {
    open: () => rpc('initialize', INITIALIZE),
    rpc,
    call: async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result,
  };
}

/** The server as a desktop client starts it: main.js, spoken to over stdin and stdout. */
function stdioClient(env = {}) {
  const dir = workspace();
  const child = spawn(process.execPath, [path.join(REPO, 'dist-ts/src/main.js')], {
    env: environment(dir, { TRANSPORT_MODE: 'stdio', ...env }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let id = 0;
  let log = '';
  let buffered = '';
  const waiting = new Map();
  child.stderr.on('data', (chunk) => (log += chunk));
  child.stdout.on('data', (chunk) => {
    const lines = (buffered + chunk).split('\n');
    buffered = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const message = JSON.parse(line);
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  const rpc = (method, params = {}) =>
    within(BOOT_TIMEOUT_MS, `a stdio reply to ${method}`, (resolve, reject) => {
      id += 1;
      waiting.set(id, resolve);
      child.once('close', () => reject(new Error(`the server exited:\n${log.slice(-2000)}`)));
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  return {
    open: () => rpc('initialize', INITIALIZE),
    rpc,
    call: async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result,
    log: () => log,
    async stop() {
      child.kill('SIGKILL');
      await closed;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

module.exports = { REPO, startRealServer, httpClient, amqpClient, stdioClient };
