'use strict';

// AN HTTP SESSION BELONGS TO THE CALLER WHO OPENED IT.
//
//   1. a request that names a session with another client's token, or another subject's, is answered
//      404 like an unknown session, for POST, GET and DELETE, and does not reach the session;
//   2. a session opened without a subject takes the first one its own client presents, and from then
//      on belongs to it;
//   3. a notification stream ends when the token that opened it expires. The session stays, and a new
//      token opens another stream;
//   4. with OAuth off the session id alone selects the session, as before.
//
// Everything runs through the real transport over a real socket. The introspection stub reads the
// identity out of the token's name.

const assert = require('node:assert/strict');
const http = require('node:http');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');

const { createOauthMiddlewareFactory } = require('../dist-ts/src/runtime/oauth.js');
const {
  startConfiguredTransports,
  stopConfiguredTransports,
} = require('../dist-ts/src/transports/core/transport-manager.js');
const { boundPort, listenEphemeral } = require('./helpers/ephemeral');
const { expectCompletion } = require('./helpers/suite-completion');

const done = expectCompletion('test_http_session_owner');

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

let serial = 0;
/** A token the stub answers for: `client`, an optional `sub`, and a lifetime in seconds. */
function token({ client = 'app', sub = '', ttl = 3600 } = {}) {
  serial += 1;
  return ['token', client, sub || 'none', Math.floor(Date.now() / 1000) + ttl, String(serial).padStart(8, '0')].join(
    '.',
  );
}

const NOT_FOUND = { code: -32001, message: 'Session not found' };

async function serve(oauth, fn) {
  let calls = 0;
  const factory = {
    async create() {
      const server = new McpServer({ name: 'session-owner', version: '1.0.0' });
      server.registerTool('touch', { description: 'counts' }, async () => {
        calls += 1;
        return { content: [{ type: 'text', text: 'touched' }] };
      });
      return server;
    },
  };
  const config = {
    nodeEnv: 'test',
    transportModes: ['http'],
    port: 0,
    host: '127.0.0.1',
    allowedHosts: null,
    allowedOrigins: null,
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
  const url = `http://127.0.0.1:${boundPort(managed)}/mcp`;
  const send = (method, { bearer, session, body } = {}) =>
    fetch(url, {
      method,
      headers: {
        Accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        ...(session ? { 'mcp-session-id': session } : {}),
      },
      body: body && JSON.stringify({ jsonrpc: '2.0', ...body }),
    });
  const open = async (bearer) => {
    const response = await send('POST', {
      bearer,
      body: {
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'o', version: '1' } },
      },
    });
    await response.text();
    assert.equal(response.status, 200);
    const session = response.headers.get('mcp-session-id');
    assert.ok(session);
    return session;
  };
  const touch = async (session, bearer) => {
    const response = await send('POST', {
      bearer,
      session,
      body: { id: 9, method: 'tools/call', params: { name: 'touch', arguments: {} } },
    });
    return { status: response.status, text: await response.text() };
  };
  try {
    await fn({ send, open, touch, calls: () => calls });
  } finally {
    await stopConfiguredTransports(managed);
  }
}

async function main() {
  console.log('test_http_session_owner');

  const authority = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const [, client, sub, exp] = new URLSearchParams(body).get('token').split('.');
      response.end(
        JSON.stringify({
          active: true,
          scope: 'mcp:read',
          client_id: client,
          exp: Number(exp),
          ...(sub === 'none' ? {} : { sub }),
        }),
      );
    });
  });
  const authorityPort = await listenEphemeral(authority);
  const oauth = {
    enabled: true,
    realm: 'test',
    supportedScopes: ['mcp:read'],
    authorizationServer: null,
    introspectionEndpoint: `http://127.0.0.1:${authorityPort}/introspect`,
    clientId: null,
    clientSecret: null,
    resourceServerUri: 'http://127.0.0.1',
    audience: null,
    allowedClientIds: null,
    validateIssuer: false,
    tokenCacheTtl: 300,
    requireHttps: false,
  };

  try {
    await serve(oauth, async ({ send, open, touch, calls }) => {
      await check("another subject's or client's token is answered 404 and does not reach the session", async () => {
        const session = await open(token({ sub: 'ada' }));
        const strangers = {
          'another subject': token({ sub: 'bob' }),
          'another client with the same subject': token({ client: 'other', sub: 'ada' }),
          'no subject': token(),
        };
        for (const [name, bearer] of Object.entries(strangers)) {
          const before = calls();
          const post = await touch(session, bearer);
          assert.equal(post.status, 404, `POST, ${name}: ${post.text}`);
          assert.deepEqual(JSON.parse(post.text), { jsonrpc: '2.0', error: NOT_FOUND, id: 9 });
          assert.equal(calls(), before, `${name}: the tool ran`);
          for (const method of ['GET', 'DELETE']) {
            const response = await send(method, { session, bearer });
            assert.equal(response.status, 404, `${method}, ${name}`);
            assert.deepEqual((await response.json()).error, NOT_FOUND);
          }
        }
        const own = await touch(session, token({ sub: 'ada' }));
        assert.equal(own.status, 200, `the owner, with a new token: ${own.text}`);
        assert.match(own.text, /touched/);
      });

      await check('a session opened without a subject takes the first its client presents', async () => {
        const session = await open(token());
        assert.equal((await touch(session, token())).status, 200, 'still without one');
        assert.equal((await touch(session, token({ client: 'other', sub: 'ada' }))).status, 404, 'another client');
        assert.equal((await touch(session, token({ sub: 'ada' }))).status, 200, 'the first subject');
        assert.equal((await touch(session, token({ sub: 'bob' }))).status, 404, 'a second subject');
        assert.equal((await touch(session, token())).status, 404, 'none any more');
        assert.equal((await touch(session, token({ sub: 'ada' }))).status, 200);
      });

      await check('a stream ends by the time its token expires; the session lives on', async () => {
        const session = await open(token({ sub: 'ada' }));
        const shortLived = token({ sub: 'ada', ttl: 2 });
        const expiresAt = Number(shortLived.split('.')[3]) * 1000;
        const stream = await send('GET', { session, bearer: shortLived });
        assert.equal(stream.status, 200);
        const endedAt = await Promise.race([
          stream.text().then(() => Date.now()),
          new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
        ]);
        assert.ok(endedAt, 'the stream was still open three seconds after its token expired');
        assert.ok(endedAt >= expiresAt - 50, 'and not before');
        assert.ok(endedAt < expiresAt + 1000, `it ended ${endedAt - expiresAt} ms after the expiry`);

        assert.equal((await touch(session, token({ sub: 'ada' }))).status, 200);
        const again = await send('GET', { session, bearer: token({ sub: 'ada' }) });
        assert.equal(again.status, 200, 'a new token opens another stream');
        await again.body.cancel();
        assert.equal((await send('DELETE', { session, bearer: token({ sub: 'ada' }) })).status, 200);
      });

      await check('a token that expires beyond the longest timer keeps its stream', async () => {
        const session = await open(token({ sub: 'ada' }));
        const stream = await send('GET', { session, bearer: token({ sub: 'ada', ttl: 60 * 24 * 3600 }) });
        const ended = await Promise.race([
          stream.text().then(() => true),
          new Promise((resolve) => setTimeout(() => resolve(false), 300)),
        ]);
        assert.equal(ended, false);
      });
    });

    await check('OAuth off: the session id alone selects the session', async () => {
      await serve(null, async ({ send, open, touch }) => {
        const session = await open();
        assert.equal((await touch(session)).status, 200);
        assert.equal((await touch(session, 'any-bearer-0123456789')).status, 200);
        const stream = await send('GET', { session });
        assert.equal(stream.status, 200);
        await stream.body.cancel();
        assert.equal((await send('DELETE', { session })).status, 200);
      });
    });
  } finally {
    authority.closeAllConnections();
    await new Promise((resolve) => authority.close(resolve));
  }

  if (failures > 0) {
    console.error(`FAIL test_http_session_owner (${failures} check(s) failed)`);
    process.exitCode = 1;
  } else {
    console.log('PASS test_http_session_owner');
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
  done();
});
