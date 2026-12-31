'use strict';

// WHO READS THE DETAILED /health BODY.
//
//   1. a caller on another host is told the status and nothing else, with OAuth on or off;
//   2. a caller on this host reads the detailed body, on loopback or on the host's own address, which
//      is where od-deploy and the container health check ask;
//   3. a request that a proxy or tunnel on this host forwards is not such a caller;
//   4. with OAuth on, a caller with a valid token reads it from anywhere, and a bad token is refused;
//   5. an AMQP error is one of a fixed set of words in it, never the error's text;
//   6. GET / does not name the version.
//
// A connection made to 127.0.0.1 from this machine's other address has two different ends, neither
// of them loopback on the caller's side, so the server sees what it sees of another host.

const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');

const { createOauthMiddlewareFactory } = require('../dist-ts/src/runtime/oauth.js');
const { isSameHostCaller, amqpErrorKind } = require('../dist-ts/src/transports/core/health-disclosure.js');
const {
  startConfiguredTransports,
  stopConfiguredTransports,
} = require('../dist-ts/src/transports/core/transport-manager.js');
const { boundPort, listenEphemeral } = require('./helpers/ephemeral');
const { expectCompletion } = require('./helpers/suite-completion');

const done = expectCompletion('test_health_disclosure');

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

const DETAILED_KEYS = ['amqp', 'http', 'oauth', 'registry', 'sandbox', 'status', 'timestamp', 'uptime', 'version'];
const AMQP_FAILURE = 'Handshake terminated: 403 (ACCESS-REFUSED) for amqp://lab:hunter2@broker.internal:5672';

/** An AMQP runtime that started and then lost its broker, with a login in its error text. */
const amqpRuntime = {
  start: async () => ({ mode: 'amqp', started: true }),
  stop: async () => {},
  getStatus: () => ({
    enabled: true,
    connected: false,
    exchange: 'lab.exchange',
    queuePrefix: 'lab.queue',
    error: AMQP_FAILURE,
    recovery: { enabled: true, state: 'waiting', retryCount: 2, lastError: 'connect ECONNREFUSED 10.1.2.3:5672' },
  }),
};

async function serve(oauth, fn) {
  const config = {
    nodeEnv: 'test',
    transportModes: ['http'],
    port: 0,
    host: '0.0.0.0',
    allowUnauthenticated: true,
    allowedHosts: null,
    allowedOrigins: null,
    pluginsRoot: './plugins',
    dataDir: './data',
    logLevel: 'error',
    oauth: oauth ?? { enabled: false, realm: 'test' },
  };
  const { managed } = await startConfiguredTransports(
    { create: async () => new McpServer({ name: 'health-disclosure', version: '1.0.0' }) },
    config,
    { amqpRuntime, ...(oauth ? { oauthMiddleware: createOauthMiddlewareFactory(oauth) } : {}) },
  );
  const port = boundPort(managed);
  const get = ({ path = '/health', headers = {}, host = '127.0.0.1', from } = {}) =>
    new Promise((resolve, reject) => {
      http
        .get({ host, port, path, headers, agent: false, ...(from ? { localAddress: from } : {}) }, (response) => {
          let body = '';
          response.on('data', (chunk) => (body += chunk));
          response.on('end', () => resolve({ status: response.statusCode, text: body, json: JSON.parse(body) }));
        })
        .on('error', reject);
    });
  try {
    await fn(get);
  } finally {
    await stopConfiguredTransports(managed);
  }
}

async function main() {
  console.log('test_health_disclosure');

  const ownAddress = Object.values(os.networkInterfaces())
    .flat()
    .find((entry) => entry && entry.family === 'IPv4' && !entry.internal)?.address;
  // A second loopback-range address is loopback too, so without a network there is nothing to ask from.
  const elsewhere = ownAddress ? { from: ownAddress } : null;
  if (!elsewhere) {
    console.log('  note no non-loopback address here: another host is represented by the forwarded requests alone');
  }

  await serve(null, async (get) => {
    if (elsewhere) {
      await check('another host is told the status and nothing else', async () => {
        const answer = await get(elsewhere);
        assert.equal(answer.status, 200);
        assert.deepEqual(answer.json, { status: 'healthy' });
      });

      await check("this host's own address counts as this host", async () => {
        const answer = await get({ host: ownAddress });
        assert.deepEqual(Object.keys(answer.json).sort(), DETAILED_KEYS);
      });
    }

    await check('loopback reads the detailed body, with AMQP errors as fixed words', async () => {
      const answer = await get();
      assert.deepEqual(Object.keys(answer.json).sort(), DETAILED_KEYS);
      assert.equal(answer.json.amqp.error, 'access-refused');
      assert.equal(answer.json.amqp.recovery.lastError, 'connection-refused');
      assert.equal(answer.json.amqp.recovery.retryCount, 2);
      for (const secret of ['hunter2', 'broker.internal', '10.1.2.3']) {
        assert.ok(!answer.text.includes(secret), `the body holds ${secret}`);
      }
    });

    await check('what a proxy or tunnel on this host forwards is told the status alone', async () => {
      for (const header of [
        'X-Forwarded-For',
        'X-Forwarded-Proto',
        'X-Forwarded-Host',
        'Forwarded',
        'CF-Connecting-IP',
        'X-Real-IP',
        'Via',
      ]) {
        const answer = await get({ headers: { [header]: '127.0.0.1' } });
        assert.deepEqual(answer.json, { status: 'healthy' }, header);
      }
    });

    await check('with OAuth off an Authorization header changes nothing', async () => {
      const answer = await get({ headers: { 'X-Forwarded-For': '192.0.2.1', Authorization: 'Bearer anything' } });
      assert.deepEqual(answer.json, { status: 'healthy' });
    });

    await check('GET / names the endpoints and not the version', async () => {
      const answer = await get({ path: '/' });
      assert.deepEqual(Object.keys(answer.json).sort(), ['endpoints', 'oauth', 'service']);
    });
  });

  const authority = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const good = new URLSearchParams(body).get('token').startsWith('good');
      response.end(JSON.stringify(good ? { active: true, scope: 'mcp:read' } : { active: false }));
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
    requireHttps: null,
  };
  try {
    await serve(oauth, async (get) => {
      const viaTls = { 'X-Forwarded-Proto': 'https' };

      await check('OAuth on: without a token the status alone, with a valid one the detailed body', async () => {
        assert.deepEqual((await get({ headers: viaTls })).json, { status: 'healthy' });
        const answer = await get({ headers: { ...viaTls, Authorization: 'Bearer good-token-0123456789' } });
        assert.deepEqual(Object.keys(answer.json).sort(), DETAILED_KEYS);
      });

      await check('OAuth on: a token that is not accepted is refused, as on /mcp', async () => {
        const bad = await get({ headers: { ...viaTls, Authorization: 'Bearer bad-token-0123456789' } });
        assert.equal(bad.status, 401);
        const plain = await get({
          headers: { 'X-Forwarded-For': '192.0.2.1', Authorization: 'Bearer good-token-0123456789' },
        });
        assert.equal(plain.status, 400, 'a token over plain HTTP');
      });

      await check('OAuth on: this host still needs no token', async () => {
        assert.deepEqual(Object.keys((await get()).json).sort(), DETAILED_KEYS);
      });
    });
  } finally {
    await new Promise((resolve) => authority.close(resolve));
  }

  await check('the decision is made from the socket: every spelling of loopback, and no address at all', () => {
    const caller = (remoteAddress, localAddress, headers = {}) =>
      isSameHostCaller({ socket: { remoteAddress, localAddress }, headers });
    for (const loopback of ['127.0.0.1', '127.0.0.2', '::1', '::ffff:127.0.0.1']) {
      assert.equal(caller(loopback, '127.0.0.1'), true, loopback);
    }
    assert.equal(caller('fd00::5', 'fd00::5'), true);
    assert.equal(caller('192.0.2.7', '192.0.2.8'), false);
    assert.equal(caller('::ffff:192.0.2.7', '::ffff:192.0.2.8'), false);
    assert.equal(caller(undefined, undefined), false, 'the client has gone');
    assert.equal(caller('127.0.0.1', '127.0.0.1', { 'cf-connecting-ip': '192.0.2.7' }), false);
  });

  await check('every AMQP error has a word, an unknown one included', () => {
    const words = {
      'connect ECONNREFUSED 127.0.0.1:5672': 'connection-refused',
      'getaddrinfo ENOTFOUND broker': 'host-not-found',
      'connect ETIMEDOUT': 'timed-out',
      'Connection closed: 320 (CONNECTION-FORCED)': 'connection-lost',
      'self-signed certificate': 'tls-failed',
      'something nobody foresaw': 'other',
    };
    for (const [text, word] of Object.entries(words)) assert.equal(amqpErrorKind(text), word, text);
    assert.equal(amqpErrorKind(undefined), undefined);
  });

  if (failures > 0) {
    console.error(`FAIL test_health_disclosure (${failures} check(s) failed)`);
    process.exitCode = 1;
  } else {
    console.log('PASS test_health_disclosure');
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
  done();
});
