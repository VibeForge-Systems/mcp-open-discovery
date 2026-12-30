'use strict';

// WHAT A REQUEST TO /mcp MAY COST BEFORE AND AFTER THE CALLER IS KNOWN.
//
//   1. with OAuth on, a POST without a valid token is answered 401 while its body is still being
//      sent, so the body is not read, let alone parsed;
//   2. a body over HTTP_MAX_BODY_BYTES is answered 413 with a JSON-RPC error;
//   3. no more than HTTP_MAX_STATELESS_REQUESTS one-shot POSTs, and as many servers, exist at once.
//      The excess is answered 503, and a place is free again once a request ends or its client leaves;
//   4. HTTP_MAX_CONCURRENT_REQUESTS bounds the POSTs in progress, those of open sessions included.
//      An open notification stream does not count;
//   5. 0 turns a limit off, and anything but a whole number stops the boot.
//
// Everything runs through the real transport over a real socket.

const assert = require('node:assert/strict');
const http = require('node:http');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');

const { createAppConfig } = require('../dist-ts/src/server.js');
const { createOauthMiddlewareFactory } = require('../dist-ts/src/runtime/oauth.js');
const {
  startConfiguredTransports,
  stopConfiguredTransports,
} = require('../dist-ts/src/transports/core/transport-manager.js');
const { boundPort } = require('./helpers/ephemeral');
const { expectCompletion } = require('./helpers/suite-completion');

const done = expectCompletion('test_http_request_limits');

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

const LIMITS = { maxBodyBytes: 1024 * 1024, maxConcurrentRequests: 256, maxStatelessRequests: 64 };
const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
const rpc = (method, params, id = 1) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
const INITIALIZE = rpc('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'limits', version: '1.0.0' },
});

async function until(predicate, what) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A server whose one tool, `wait`, answers when `finish()` is called. `live` counts servers in existence. */
async function serve({ limits = {}, oauth = null } = {}, fn) {
  const state = { live: 0, mostLive: 0, waiting: [] };
  const factory = {
    async create() {
      state.live += 1;
      state.mostLive = Math.max(state.mostLive, state.live);
      const server = new McpServer({ name: 'http-request-limits', version: '1.0.0' });
      server.registerTool('wait', { description: 'waits' }, async () => {
        await new Promise((resolve) => state.waiting.push(resolve));
        return { content: [{ type: 'text', text: 'done' }] };
      });
      return server;
    },
    release() {
      state.live -= 1;
    },
  };
  const config = {
    nodeEnv: 'test',
    transportModes: ['http'],
    port: 0,
    host: '127.0.0.1',
    allowedHosts: null,
    allowedOrigins: null,
    requestLimits: { ...LIMITS, ...limits },
    pluginsRoot: './plugins',
    dataDir: './data',
    logLevel: 'error',
    oauth: oauth ?? { enabled: false, realm: 'test' },
  };
  const { managed } = await startConfiguredTransports(
    factory,
    config,
    oauth ? { oauthMiddleware: createOauthMiddlewareFactory(oauth) } : {},
  );
  const port = boundPort(managed);
  const post = async (body, headers = {}, signal) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { ...HEADERS, ...headers },
      body,
      signal,
    });
    return { status: response.status, headers: response.headers, body: await response.text() };
  };
  try {
    await fn({
      port,
      post,
      state,
      finish: () => state.waiting.splice(0).forEach((resolve) => resolve()),
      callWait: (headers, signal) => post(rpc('tools/call', { name: 'wait', arguments: {} }), headers, signal),
    });
  } finally {
    state.waiting.splice(0).forEach((resolve) => resolve());
    await stopConfiguredTransports(managed);
  }
}

async function main() {
  console.log('test_http_request_limits');

  const OAUTH = {
    enabled: true,
    realm: 'test',
    supportedScopes: ['mcp:read'],
    authorizationServer: null,
    introspectionEndpoint: null,
    clientId: null,
    clientSecret: null,
    resourceServerUri: 'http://127.0.0.1',
    audience: null,
    allowedClientIds: null,
    validateIssuer: false,
    tokenCacheTtl: 300,
    requireHttps: false,
  };

  await check('OAuth: a POST without a valid token is answered 401 before its body has arrived', async () => {
    await serve({ oauth: OAUTH }, async ({ port }) => {
      for (const authorization of [undefined, 'Bearer an-unknown-token-0123456789']) {
        const status = await new Promise((resolve, reject) => {
          const request = http.request(
            {
              host: '127.0.0.1',
              port,
              path: '/mcp',
              method: 'POST',
              agent: false,
              headers: {
                ...HEADERS,
                'Content-Length': 5 * 1024 * 1024,
                ...(authorization ? { Authorization: authorization } : {}),
              },
            },
            (response) => {
              resolve(response.statusCode);
              request.destroy();
            },
          );
          request.setTimeout(3000, () => {
            reject(new Error('no answer while the body was still being sent, so the server is reading it'));
            request.destroy();
          });
          request.on('error', reject);
          // The first bytes of 5 MiB. The rest never comes.
          request.write('{"jsonrpc":"2.0","padding":"');
        });
        assert.equal(status, 401);
      }
    });
  });

  await check('a body over the limit is answered 413 with a JSON-RPC error; one within it is served', async () => {
    await serve({ limits: { maxBodyBytes: 2048 } }, async ({ post, state }) => {
      const refused = await post(rpc('ping', { padding: 'x'.repeat(2048) }));
      assert.equal(refused.status, 413, refused.body);
      assert.deepEqual(JSON.parse(refused.body), {
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Request body too large' },
        id: null,
      });
      assert.equal(state.mostLive, 0, 'no server is built for it');
      assert.equal((await post(rpc('ping', { padding: 'x'.repeat(1024) }))).status, 200);
    });
  });

  await check('the default limit is 1 MiB, and 0 turns it off', async () => {
    const large = rpc('ping', { padding: 'x'.repeat(1024 * 1024) });
    await serve({}, async ({ post }) => assert.equal((await post(large)).status, 413));
    await serve({ limits: { maxBodyBytes: 0 } }, async ({ post }) => assert.equal((await post(large)).status, 200));
  });

  await check('one-shot POSTs over the limit are answered 503, and servers never outnumber it', async () => {
    await serve({ limits: { maxStatelessRequests: 3 } }, async ({ post, state, callWait, finish }) => {
      const held = [callWait(), callWait(), callWait()];
      await until(() => state.waiting.length === 3, 'three calls to start');
      for (const refused of await Promise.all(Array.from({ length: 10 }, () => post(rpc('ping', {}, 7))))) {
        assert.equal(refused.status, 503, refused.body);
        assert.ok(refused.headers.get('retry-after'));
        assert.equal(JSON.parse(refused.body).id, 7);
      }
      assert.equal(state.mostLive, 3);
      finish();
      assert.deepEqual(
        (await Promise.all(held)).map((answer) => answer.status),
        [200, 200, 200],
      );
      await until(() => state.live === 0, 'the servers to be released');
      assert.equal((await post(rpc('ping'))).status, 200, 'the places are free again');
    });
  });

  await check('a client that leaves gives its place back', async () => {
    const limits = { maxStatelessRequests: 1, maxConcurrentRequests: 1 };
    await serve({ limits }, async ({ post, state, callWait, finish }) => {
      const leaving = new AbortController();
      const abandoned = callWait({}, leaving.signal).catch((error) => error.name);
      await until(() => state.waiting.length === 1, 'the call to start');
      assert.equal((await post(rpc('ping'))).status, 503);
      leaving.abort();
      assert.equal(await abandoned, 'AbortError');
      finish();
      const deadline = Date.now() + 5000;
      let status;
      do status = (await post(rpc('ping'))).status;
      while (status !== 200 && Date.now() < deadline);
      assert.equal(status, 200);
    });
  });

  await check('the limit on all POSTs counts those of a session, and not its notification stream', async () => {
    await serve({ limits: { maxConcurrentRequests: 2 } }, async ({ port, post, state, callWait, finish }) => {
      const opened = await post(INITIALIZE);
      assert.equal(opened.status, 200, opened.body);
      const session = { 'mcp-session-id': opened.headers.get('mcp-session-id') };
      const stream = await fetch(`http://127.0.0.1:${port}/mcp`, {
        headers: { ...session, Accept: 'text/event-stream' },
      });
      assert.equal(stream.status, 200);
      const held = [callWait(session), callWait()];
      await until(() => state.waiting.length === 2, 'both calls to start');
      const refused = await post(rpc('ping'), session);
      assert.equal(refused.status, 503, refused.body);
      assert.equal(JSON.parse(refused.body).error.code, -32000);
      finish();
      assert.deepEqual(
        (await Promise.all(held)).map((answer) => answer.status),
        [200, 200],
      );
      await stream.body.cancel();
    });
  });

  await check('the settings are read, default when unset, and refuse anything but a whole number', () => {
    const names = {
      HTTP_MAX_BODY_BYTES: 'maxBodyBytes',
      HTTP_MAX_CONCURRENT_REQUESTS: 'maxConcurrentRequests',
      HTTP_MAX_STATELESS_REQUESTS: 'maxStatelessRequests',
    };
    const saved = { ...process.env };
    try {
      for (const name of Object.keys(names)) delete process.env[name];
      assert.deepEqual(createAppConfig().requestLimits, LIMITS);
      for (const [name, field] of Object.entries(names)) {
        process.env[name] = '17';
        assert.equal(createAppConfig().requestLimits[field], 17);
        for (const bad of ['1mb', '-1', 'many']) {
          process.env[name] = bad;
          assert.throws(() => createAppConfig(), new RegExp(name), `${name}=${bad}`);
        }
        delete process.env[name];
      }
    } finally {
      for (const name of Object.keys(names)) delete process.env[name];
      Object.assign(process.env, saved);
    }
  });

  if (failures > 0) {
    console.error(`FAIL test_http_request_limits (${failures} check(s) failed)`);
    process.exitCode = 1;
  } else {
    console.log('PASS test_http_request_limits');
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
  done();
});
