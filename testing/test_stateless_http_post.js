'use strict';

// A STATELESS ONE-SHOT POST TO /mcp MUST BE ANSWERED, NOT 500'D.
//
// The stateless branch of handlePostRequest served every one-shot request
// through two synthetic HTTP objects: a hand-built "initialize" request played
// into a mock response, then a spread copy of the real request
// ({ ...request }, which drops the IncomingMessage prototype and with it
// .on()). That worked under SDK 1.12.1, whose transport only read headers and
// the pre-parsed body. From the 1.26.0 bump (3734ed6) the SDK converts Node
// requests to Web-standard ones via @hono/node-server, which subscribes to
// stream events on the incoming object — the synthetic objects have no .on(),
// the converter's listener registration blew up, and EVERY stateless one-shot
// POST answered a blank 500. No suite exercised the path, so it stayed broken.
// Under @hono/node-server 2.x (SDK >= 1.30) the same defect got louder: an
// uncaught 'incoming.on is not a function' thrown from the response-close
// cleanup — the error that sank the July SDK-1.30 upgrade attempt.
//
// The fix builds the per-request transport in the SDK's stateless mode (no
// sessionIdGenerator) and hands it the REAL request and response, so there is
// nothing synthetic left to die inside the converter. Asserted here, over a
// real socket against the real transport stack:
//
//   1. a one-shot POST with no session and no initialize is answered 200
//   2. the answer is the JSON-RPC result for the id that was sent
//   3. the per-request server is released after the response — the transport
//      close on the one-shot path still fires onclose -> release
//
// Binds only a kernel-assigned port (see helpers/ephemeral), so concurrent
// runs cannot collide.

const http = require('node:http');
const assert = require('node:assert');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const {
  startConfiguredTransports,
  stopConfiguredTransports,
} = require('../dist-ts/src/transports/core/transport-manager.js');
const { boundPort } = require('./helpers/ephemeral');

function makeConfig() {
  return {
    nodeEnv: 'test',
    transportModes: ['http'],
    // 0 = kernel-assigned; the real number is read back off the socket.
    port: 0,
    host: '127.0.0.1',
    pluginsRoot: './plugins',
    dataDir: './data',
    logLevel: 'error',
    requireSignatures: false,
    allowRuntimeDependencies: true,
    strictCapabilities: false,
    strictIntegrity: false,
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

function post(port, bodyObject) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(bodyObject);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => resolve({ statusCode: res.statusCode, body: data }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

// The streamable transport answers POSTs as SSE frames ("data: {...}") or as
// plain JSON depending on configuration; accept either shape here so the
// assertions are about the JSON-RPC payload, not the framing.
function parseJsonRpc(body) {
  const dataLines = body
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim());
  const raw = dataLines.length > 0 ? dataLines[dataLines.length - 1] : body;
  return JSON.parse(raw);
}

async function main() {
  const created = [];
  const released = [];
  const factory = {
    async create() {
      const server = new McpServer({ name: 'stateless-test', version: '1.0.0' });
      created.push(server);
      return server;
    },
    release(server) {
      released.push(server);
    },
  };

  const { managed } = await startConfiguredTransports(factory, makeConfig(), {});
  try {
    const port = boundPort(managed);

    // No initialize, no mcp-session-id: the defining shape of a one-shot client.
    const response = await post(port, { jsonrpc: '2.0', id: 7, method: 'ping' });

    assert.strictEqual(
      response.statusCode,
      200,
      `a stateless one-shot POST must be answered 200, got ${response.statusCode} (body: ${response.body.slice(0, 200)})`,
    );

    const message = parseJsonRpc(response.body);
    assert.strictEqual(message.id, 7, `the answer must carry the id that was sent, got ${JSON.stringify(message.id)}`);
    assert.ok(
      'result' in message,
      `the answer must be a JSON-RPC result, got ${JSON.stringify(message).slice(0, 200)}`,
    );
    console.log('  ok stateless one-shot ping answered 200 with its own id');

    // The one-shot transport is closed after the response; onclose must have
    // released the per-request server. The close is awaited before the route
    // handler returns, but the client can observe 'end' a beat earlier, so give
    // the release a bounded moment rather than asserting on a race.
    const deadline = Date.now() + 2000;
    while (released.length < created.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.strictEqual(
      released.length,
      created.length,
      `every one-shot server must be released after its response; created ${created.length}, released ${released.length}`,
    );
    console.log(`  ok ${created.length} one-shot server(s) created and ${released.length} released`);
  } finally {
    await stopConfiguredTransports(managed);
  }
}

main()
  .then(() => {
    console.log('stateless http post: PASS');
    process.exit(0);
  })
  .catch((error) => {
    console.error('stateless http post: FAIL');
    console.error(error && error.stack ? error.stack : error);
    process.exit(1);
  });
