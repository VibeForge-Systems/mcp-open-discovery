'use strict';

// AN HTTP SESSION NOBODY USES IS CLOSED, AND ONE SOMEBODY USES IS NOT.
//
// The SDK ends a session on DELETE and at no other time, so a client that went away without one left
// its transport and its McpServer behind until the process stopped. HTTP_SESSION_IDLE_TIMEOUT_MS
// closes those, and HTTP_MAX_SESSIONS bounds how many are open at once.
//
// Asserted over real HTTP sessions against the real transport stack:
//   1. an unused session is closed, its server is released, and its id answers 404 on every method,
//      which is how the client learns to open another; the MCP SDK's client can then do so;
//   2. an open GET stream, a tool call longer than the timeout, and regular use each keep a session;
//   3. at the cap the session unused for longest gives way, and its id answers 404; with every session in use the answer is
//      503; a burst of initializes cannot pass the cap; a refused initialize does not use a place;
//   4. 0 turns each limit off, and /health reports how many sessions are open;
//   5. a session id that names an Object.prototype member is an unknown session;
//   6. TCP keepalive is on for every connection, so a client that vanished cannot hold a session.
// And without a socket, on a clock the test holds:
//   7. the timeout counts from the end of the last response, and a response that had already closed
//      does not hold its session;
//   8. the settings parse, and anything but a whole number is refused.
//
// Binds only a kernel-assigned port (see helpers/ephemeral).

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const net = require('node:net');

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const {
  startConfiguredTransports,
  stopConfiguredTransports,
} = require('../dist-ts/src/transports/core/transport-manager.js');
const {
  DEFAULT_HTTP_SESSION_LIMITS,
  SessionLimiter,
  parseSessionLimit,
} = require('../dist-ts/src/transports/core/session-limits.js');
const { boundPort } = require('./helpers/ephemeral');
const { expectCompletion } = require('./helpers/suite-completion');

const done = expectCompletion('test_http_session_limits');

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await sleep(10);
  }
}

function makeConfig(sessionLimits) {
  return {
    nodeEnv: 'test',
    transportModes: ['http'],
    port: 0,
    host: '127.0.0.1',
    pluginsRoot: './plugins',
    dataDir: './data',
    logLevel: 'error',
    sessionLimits,
    oauth: {
      enabled: false,
      realm: 'test',
      protectedEndpoints: ['/mcp'],
      supportedScopes: ['mcp:read'],
      authorizationServer: null,
      introspectionEndpoint: null,
      clientId: null,
      clientSecret: null,
      resourceServerUri: 'http://127.0.0.1',
      tokenCacheTtl: 300,
      requireHttps: false,
    },
  };
}

/** Run `fn` against a server with these limits. `live` holds the servers created and not released. */
async function withServer(sessionLimits, fn) {
  const live = new Set();
  const stats = { created: 0 };
  const factory = {
    create: async () => {
      // Long enough that a burst of initializes overlaps, as it does when real plugins are replayed.
      await sleep(20);
      const server = new McpServer({ name: 'limits-test', version: '1.0.0' });
      server.registerTool('slow', { description: 'Answers after a while.' }, async () => {
        await sleep(600);
        return { content: [{ type: 'text', text: 'finished' }] };
      });
      live.add(server);
      stats.created += 1;
      return server;
    },
    release: (server) => live.delete(server),
  };
  const { managed } = await startConfiguredTransports(factory, makeConfig(sessionLimits));
  try {
    await fn({ port: boundPort(managed), runtime: managed.http, live, stats });
  } finally {
    await stopConfiguredTransports(managed);
  }
}

function send(port, method, { sessionId, body, keepOpen = false } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method,
        agent: false,
        headers: {
          Accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (response) => {
        const result = { status: response.statusCode, headers: response.headers, request, text: '' };
        response.on('data', (chunk) => (result.text += chunk));
        response.on('error', () => undefined);
        if (keepOpen) resolve(result);
        else response.on('end', () => resolve(result));
      },
    );
    request.on('error', (error) => (keepOpen ? undefined : reject(error)));
    request.end(payload);
  });
}

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'limits', version: '1.0.0' } },
};
const LIST = { jsonrpc: '2.0', id: 2, method: 'tools/list' };

async function open(port) {
  const answer = await send(port, 'POST', { body: INITIALIZE });
  assert.equal(answer.status, 200, `initialize answered ${answer.status}: ${answer.text}`);
  assert.ok(answer.headers['mcp-session-id'], 'initialize returned no session id');
  return answer.headers['mcp-session-id'];
}

/** Every method, and an initialize too, must say that the session has gone. */
async function assertGone(port, sessionId) {
  for (const body of [LIST, INITIALIZE, { ...LIST, id: 'a-string' }]) {
    const post = await send(port, 'POST', { sessionId, body });
    assert.equal(post.status, 404, `POST ${body.method} with id ${sessionId}`);
    assert.equal(post.headers['mcp-session-id'], undefined, 'no session may be opened');
    assert.deepEqual(JSON.parse(post.text), {
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Session not found' },
      id: body.id,
    });
  }
  const notification = { jsonrpc: '2.0', method: 'notifications/initialized' };
  const note = await send(port, 'POST', { sessionId, body: notification });
  assert.equal(note.status, 404, `a notification with id ${sessionId}`);
  assert.equal(JSON.parse(note.text).id, null);
  for (const method of ['GET', 'DELETE']) {
    const answer = await send(port, method, { sessionId });
    assert.equal(answer.status, 404, `${method} with id ${sessionId}`);
    assert.equal(JSON.parse(answer.text).error.code, -32001);
  }
}

async function overTheWire() {
  let fromEarlierServer;
  await withServer({ idleTimeoutMs: 200, maxSessions: 0 }, async ({ port, runtime, live, stats }) => {
    await check('an unused session is closed and its server released', async () => {
      const id = await open(port);
      assert.ok(runtime.sessions[id], 'the session must exist before it can expire');
      await until('the session is closed', () => !runtime.sessions[id]);
      assert.equal(live.size, 0, 'the session server must be released');
      assert.equal(runtime.sessionLimiter.size, 0);

      const created = stats.created;
      await assertGone(port, id);
      assert.equal(stats.created, created, 'a request for a closed session must not build a server');

      const post = await send(port, 'POST', { body: LIST });
      assert.equal(post.status, 200, 'a POST with no session id is still served as a one-shot');
      assert.match(post.text, /"name":"slow"/);
      assert.equal(live.size, 0, 'the one-shot must leave nothing behind');
    });

    await check('an SDK client whose session expired is told so, and can open another', async () => {
      const connect = async () => {
        // No GET stream, so that the session goes idle: such a client is the one that expires.
        const noStream = (url, init) =>
          init?.method === 'GET' ? Promise.resolve(new Response(null, { status: 405 })) : fetch(url, init);
        const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
          fetch: noStream,
        });
        const client = new Client({ name: 'expired-client', version: '1.0.0' });
        await client.connect(transport);
        return { client, id: transport.sessionId };
      };
      const first = await connect();
      assert.equal((await first.client.listTools()).tools.length, 1);
      await until('the session is closed', () => !runtime.sessions[first.id]);
      await assert.rejects(first.client.listTools(), (error) => error.code === 404);
      await first.client.close();

      const second = await connect();
      assert.notEqual(second.id, first.id);
      const answer = await second.client.callTool({ name: 'slow', arguments: {} });
      assert.equal(answer.content[0].text, 'finished');
      await second.client.close();
    });

    await check('an open GET stream keeps its session, and closing the stream lets it go', async () => {
      const id = await open(port);
      const stream = await send(port, 'GET', { sessionId: id, keepOpen: true });
      assert.equal(stream.status, 200);
      await sleep(700);
      assert.ok(runtime.sessions[id], 'a session with an open stream was closed as idle');
      stream.request.destroy();
      await until('the session is closed once its stream has gone', () => !runtime.sessions[id]);
    });

    await check('a tool call longer than the timeout finishes in its session', async () => {
      const id = await open(port);
      const call = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'slow', arguments: {} } };
      const answer = await send(port, 'POST', { sessionId: id, body: call });
      assert.match(answer.text, /finished/);
      assert.ok(runtime.sessions[id], 'the session was closed while its call was running');
      await until('the session is closed afterwards', () => !runtime.sessions[id]);
    });

    await check('a session in regular use stays open', async () => {
      const id = await open(port);
      for (let i = 0; i < 8; i += 1) {
        await sleep(80);
        assert.ok(runtime.sessions[id], `the session was closed although it was used ${i} times`);
        assert.equal((await send(port, 'POST', { sessionId: id, body: LIST })).status, 200);
      }
      assert.equal((await send(port, 'DELETE', { sessionId: id })).status, 200);
      assert.equal(runtime.sessionLimiter.size, 0, 'a deleted session must not be tracked');
      await assertGone(port, id);
      fromEarlierServer = id;
    });

    await check('TCP keepalive is on for every connection', async () => {
      const original = net.Socket.prototype.setKeepAlive;
      const probed = [];
      net.Socket.prototype.setKeepAlive = function setKeepAlive(on, delay) {
        // The client's sockets live in this process too; the server's are the ones on its port.
        if (this.localPort === port) probed.push({ on, delay });
        return original.call(this, on, delay);
      };
      try {
        await send(port, 'POST', { body: LIST });
      } finally {
        net.Socket.prototype.setKeepAlive = original;
      }
      assert.equal(probed.length, 1);
      assert.equal(probed[0].on, true);
      assert.ok(probed[0].delay > 0);
    });

    await check('a missing session id is still 400, and a prototype member is an unknown session', async () => {
      assert.equal((await send(port, 'GET')).status, 400);
      assert.equal((await send(port, 'DELETE')).status, 400);
      for (const id of ['constructor', 'toString', '__proto__']) {
        await assertGone(port, id);
      }
    });
  });

  await withServer({ idleTimeoutMs: 0, maxSessions: 3 }, async ({ port, runtime, live }) => {
    await check('a session from before a restart is gone', () => assertGone(port, fromEarlierServer));

    await check('at the cap the session unused for longest gives way', async () => {
      const [first, second, third] = [await open(port), await open(port), await open(port)];
      await sleep(5);
      await send(port, 'POST', { sessionId: first, body: LIST });
      await sleep(5);
      const fourth = await open(port);
      assert.deepEqual(Object.keys(runtime.sessions).sort(), [first, third, fourth].sort());
      assert.ok(!runtime.sessions[second]);
      assert.equal(live.size, 3);
      await assertGone(port, second);
    });

    await check('a burst of initializes does not pass the cap', async () => {
      await Promise.all(Array.from({ length: 12 }, () => send(port, 'POST', { body: INITIALIZE })));
      assert.ok(Object.keys(runtime.sessions).length <= 3, `${Object.keys(runtime.sessions).length} sessions open`);
      assert.equal(live.size, Object.keys(runtime.sessions).length);
      assert.equal(runtime.sessionLimiter.size, live.size);
    });

    await check('with every session in use a new one is refused with 503, and a place frees up', async () => {
      for (const id of Object.keys(runtime.sessions)) await send(port, 'DELETE', { sessionId: id });
      const streams = [];
      for (let i = 0; i < 3; i += 1) {
        streams.push(await send(port, 'GET', { sessionId: await open(port), keepOpen: true }));
      }
      const refused = await send(port, 'POST', { body: INITIALIZE });
      assert.equal(refused.status, 503);
      assert.ok(refused.headers['retry-after']);
      assert.equal(JSON.parse(refused.text).id, INITIALIZE.id);
      assert.equal((await send(port, 'POST', { body: LIST })).status, 200, 'one-shot requests are not capped');
      assert.equal(live.size, 3, 'the refused request must not leave a server behind');
      streams[0].request.destroy();
      await sleep(100);
      await open(port);
      streams.forEach((stream) => stream.request.destroy());
    });

    await check('an initialize the SDK rejects does not use up a place', async () => {
      const wrongAccept = () =>
        new Promise((resolve, reject) => {
          const payload = JSON.stringify(INITIALIZE);
          const headers = {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          };
          const request = http.request(
            { host: '127.0.0.1', port, path: '/mcp', method: 'POST', agent: false, headers },
            (response) => response.resume().on('end', () => resolve(response.statusCode)),
          );
          request.on('error', reject);
          request.end(payload);
        });
      for (let i = 0; i < 5; i += 1) assert.equal(await wrongAccept(), 406);
      await open(port);
    });
  });

  await withServer({ idleTimeoutMs: 0, maxSessions: 0 }, async ({ port, runtime }) => {
    await check('0 turns both limits off', async () => {
      for (let i = 0; i < 8; i += 1) await open(port);
      await sleep(300);
      assert.equal(Object.keys(runtime.sessions).length, 8);
    });

    await check('/health reports how many sessions are open', async () => {
      const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      assert.deepEqual(health.http, { openSessions: 8 });
    });
  });
}

/** A response as `hold` sees it. */
function fakeResponse(closed = false) {
  return Object.assign(new EventEmitter(), { destroyed: closed, closed });
}

async function onAHeldClock() {
  await check('the timeout counts from the end of the last response', async () => {
    let now = 0;
    const ended = [];
    const limiter = new SessionLimiter({
      idleTimeoutMs: 100,
      maxSessions: 0,
      now: () => now,
      close: async (id) => ended.push(id),
    });
    limiter.opened('a');
    const [one, two] = [fakeResponse(), fakeResponse()];
    limiter.hold('a', one);
    limiter.hold('a', two);
    now = 500;
    one.emit('close');
    now = 1000;
    assert.equal(await limiter.sweep(), 0, 'one response is still open');
    two.emit('close');
    now = 1099;
    assert.equal(await limiter.sweep(), 0, 'one millisecond early');
    now = 1100;
    assert.equal(await limiter.sweep(), 1);
    assert.deepEqual(ended, ['a']);
    assert.equal(limiter.size, 0);
  });

  await check('a response that had already closed does not hold its session', async () => {
    let now = 0;
    const limiter = new SessionLimiter({ idleTimeoutMs: 100, maxSessions: 0, now: () => now, close: async () => {} });
    limiter.opened('a');
    limiter.hold('a', fakeResponse(true));
    now = 100;
    assert.equal(await limiter.sweep(), 1);
  });

  await check('one session that fails to close does not stop the others', async () => {
    let now = 0;
    const ended = [];
    const limiter = new SessionLimiter({
      idleTimeoutMs: 100,
      maxSessions: 0,
      now: () => now,
      close: async (id) => {
        if (id === 'a') throw new Error('stuck');
        ended.push(id);
      },
    });
    limiter.opened('a');
    limiter.opened('b');
    now = 100;
    assert.equal(await limiter.sweep(), 2);
    assert.deepEqual(ended, ['b']);
  });

  await check('the settings parse, and anything but a whole number is refused', () => {
    const parse = (raw) => parseSessionLimit(raw, 'HTTP_MAX_SESSIONS', 7);
    assert.equal(parse(undefined), 7);
    assert.equal(parse(' '), 7);
    assert.equal(parse('0'), 0);
    assert.equal(parse(' 250 '), 250);
    for (const bad of ['1h', '-1', '1.5', '1e3', 'off', '99999999999999999999']) {
      assert.throws(() => parse(bad), /HTTP_MAX_SESSIONS/, `${bad} must be refused`);
    }
    assert.ok(DEFAULT_HTTP_SESSION_LIMITS.idleTimeoutMs > 0, 'the idle timeout must be on by default');
    assert.ok(DEFAULT_HTTP_SESSION_LIMITS.maxSessions > 0, 'the cap must be on by default');
  });
}

async function main() {
  await onAHeldClock();
  await overTheWire();
  assert.equal(failures, 0, `${failures} check(s) failed`);
  console.log('PASS test_http_session_limits');
}

main()
  .then(() => done())
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
