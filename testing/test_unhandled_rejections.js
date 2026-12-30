'use strict';

// ONE FAILED OPERATION DOES NOT STOP THE SERVER, AND CLIENTS ARE NOT SENT ITS DETAILS.
//
//   1. after a promise rejection nobody handled, the server answers the next tools/list. The message
//      and stack are on stderr, and a connected client is sent a fixed notice without either;
//   2. more than REJECTION_BUDGET.limit of them within its window stop the server with a non-zero
//      exit code, and its sandbox child is gone;
//   3. an uncaught exception still stops it at once, with the same notice.
//
// Drives the real server in a child process, told over IPC what to throw.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { LoggingMessageNotificationSchema } = require('@modelcontextprotocol/sdk/types.js');
const { REJECTION_BUDGET, RejectionBudget } = require('../dist-ts/src/runtime/rejection-budget.js');
const { expectCompletion } = require('./helpers/suite-completion');

const REPO = path.join(__dirname, '..');
const done = expectCompletion('test_unhandled_rejections');

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${name}\n       ${String(error.message).split('\n').join('\n       ')}`);
  }
}

async function until(predicate, what, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const DETAIL = 'could not read the thing called zanzibar';
const PROGRAM = `
  const server = require('./dist-ts/src/server.js');
  process.on('message', ({ kind, times }) => {
    const error = () => new Error(${JSON.stringify(DETAIL)});
    if (kind === 'throw') setImmediate(() => { throw error(); });
    else for (let i = 0; i < times; i += 1) void Promise.reject(error());
  });
  server.runServerAsMain().then(() => {
    const { port } = server.getManagedTransports().http.server.address();
    process.send({ port });
  });
`;

/** The server in a child process, with one connected client that keeps every notification it is sent. */
async function withServer(fn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unhandled-rejections-'));
  const env = { ...process.env, TRANSPORT_MODE: 'http', HTTP_HOST: '127.0.0.1', HTTP_PORT: '0', DATA_DIR: dataDir };
  for (const name of Object.keys(env)) {
    if (/^(OAUTH_|HTTP_ALLOW|HTTP_MAX|LOG_LEVEL)/.test(name)) delete env[name];
  }
  const child = spawn(process.execPath, ['-e', PROGRAM], {
    cwd: REPO,
    env: { ...env, PLUGINS_ROOT: path.join(dataDir, 'plugins') },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  let exit = null;
  child.on('exit', (code, signal) => (exit = { code, signal }));
  let port = null;
  child.on('message', (message) => (port = message.port));

  const notices = [];
  const client = new Client({ name: 'unhandled-rejections', version: '1.0.0' }, { capabilities: {} });
  client.setNotificationHandler(LoggingMessageNotificationSchema, (notice) => notices.push(notice.params));
  client.onerror = () => {};
  try {
    await until(() => port !== null || exit !== null, 'the server to start', 30000);
    assert.equal(exit, null, `the server stopped while starting:\n${stderr}`);
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    await fn({ child, client, notices, health, stderr: () => stderr, exit: () => exit });
  } finally {
    await client.close().catch(() => undefined);
    if (exit === null) {
      child.kill('SIGTERM');
      await until(() => exit !== null, 'the server to stop').catch(() => child.kill('SIGKILL'));
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The client learned that something failed, and none of what. */
function assertNoticeWithoutDetail(notices) {
  const errors = notices.filter((notice) => notice.level === 'error');
  assert.ok(errors.length > 0);
  for (const { data } of errors) {
    assert.deepEqual(Object.keys(data).sort(), ['message', 'timestamp']);
    assert.equal(data.message, 'Internal server error');
  }
  const everything = JSON.stringify(notices);
  assert.ok(!everything.includes('zanzibar'), 'the message reached a client');
  assert.ok(!everything.includes(REPO) && !/\bat .*:\d+:\d+/.test(everything), 'a path or stack reached a client');
}

async function main() {
  console.log('test_unhandled_rejections');

  await check('one rejection: the server keeps serving, and tells clients only that something failed', async () => {
    await withServer(async ({ child, client, notices, stderr, exit }) => {
      const before = (await client.listTools()).tools.length;
      assert.ok(before > 0);
      // Until the client's notification stream is open, a notice has nowhere to go.
      await until(async () => {
        child.send({ kind: 'reject', times: 1 });
        await new Promise((resolve) => setTimeout(resolve, 200));
        return notices.length > 0 || exit() !== null;
      }, 'a notice');
      assert.equal(exit(), null, 'the server stopped');
      assert.equal((await client.listTools()).tools.length, before);
      assertNoticeWithoutDetail(notices);
      assert.match(stderr(), /Unhandled rejection.*zanzibar/);
      assert.match(stderr(), /Unhandled rejection.*\\n +at /, 'the stack is in the log');
    });
  });

  await check('more than the budget: the server exits non-zero and leaves no sandbox child', async () => {
    await withServer(async ({ child, health, stderr, exit }) => {
      assert.ok(health.sandbox.pid && isAlive(health.sandbox.pid), 'CONTROL: a sandbox child is running');
      child.send({ kind: 'reject', times: REJECTION_BUDGET.limit });
      await until(() => (stderr().match(/Unhandled rejection/g) ?? []).length >= REJECTION_BUDGET.limit, 'the log');
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(exit(), null, 'the budget itself is not too many');
      child.send({ kind: 'reject', times: 1 });
      await until(() => exit() !== null, 'the server to exit');
      assert.deepEqual(exit(), { code: 1, signal: null });
      await until(() => !isAlive(health.sandbox.pid), 'the sandbox child to be gone', 5000);
      assert.match(stderr(), /Too many unhandled rejections/);
    });
  });

  await check('an uncaught exception still stops the server at once', async () => {
    await withServer(async ({ child, client, notices, stderr, exit }) => {
      await client.listTools();
      await new Promise((resolve) => setTimeout(resolve, 300));
      child.send({ kind: 'throw' });
      await until(() => exit() !== null, 'the server to exit');
      assert.deepEqual(exit(), { code: 1, signal: null });
      assertNoticeWithoutDetail(notices);
      assert.match(stderr(), /Uncaught exception.*zanzibar/);
    });
  });

  await check('rejections older than the window no longer count', () => {
    let clock = 0;
    const budget = new RejectionBudget({ limit: 2, windowMs: 1000 }, () => clock);
    assert.equal(budget.record().exhausted, false);
    assert.equal(budget.record().exhausted, false);
    clock = 1000;
    assert.deepEqual(budget.record(), { total: 3, inWindow: 1, exhausted: false });
    budget.record();
    assert.equal(budget.record().exhausted, true);
  });

  if (failures > 0) {
    console.error(`FAIL test_unhandled_rejections (${failures} check(s) failed)`);
    process.exitCode = 1;
  } else {
    console.log('PASS test_unhandled_rejections');
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
  done();
});
