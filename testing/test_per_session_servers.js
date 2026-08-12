'use strict';

// Guards the invariant behind the per-session server refactor: one McpServer is
// bound to exactly one transport.
//
// Sharing a single server across sessions is the reuse pattern named in the MCP
// SDK's cross-client data-leak advisory. From SDK 1.26 the SDK enforces it and
// rejects the second bind with "Already connected to a transport", which broke
// AMQP reconnection outright — every retry failed and recovery gave up.
//
// Asserted here:
//   1. each HTTP session calls the factory, so no two share a server
//   2. a closed session releases its server, so tracking does not grow forever
//   3. a server that fails to connect is released too, since onclose never
//      fires for a transport that never connected

const http = require('http');
const assert = require('assert');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const {
  startConfiguredTransports,
  stopConfiguredTransports,
} = require('../dist-ts/src/transports/core/transport-manager.js');
const {
  attachSessionServer,
  detachSessionServer,
  getSessionServerCount,
} = require('../dist-ts/src/plugins/plugin-manager.js');
const { boundPort } = require('./helpers/ephemeral');

// Assigned once the transport has bound; every request below runs after that.
// A stale 0 would surface as ECONNREFUSED, never as a silent pass.
let httpPort = 0;

function makeConfig() {
  return {
    nodeEnv: 'test',
    transportModes: ['http'],
    // 0 = kernel-assigned, so concurrent suite runs cannot collide. The real
    // number is read back off the listening socket after startup.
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
      // OAuth is disabled here, so this URI is never read; it carries no port
      // because the listening one is not known until after the bind.
      resourceServerUri: 'http://127.0.0.1',
      tokenCacheTtl: 300,
      requireHttps: false,
    },
  };
}

// A POST that initializes a session. The response is irrelevant — what matters
// is that handling it caused a server to be created.
function initSession() {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'per-session-test', version: '1.0.0' },
      },
    });
    const req = http.request(
      {
        host: '127.0.0.1',
        port: httpPort,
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
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

// POST an arbitrary body. Used for bodies that name "initialize" but do not
// satisfy the SDK's InitializeRequest schema.
function rawPost(bodyObject, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(bodyObject);
    const req = http.request(
      {
        host: '127.0.0.1',
        port: httpPort,
        path: '/mcp',
        method: 'POST',
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Content-Length': Buffer.byteLength(body),
          ...extraHeaders,
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const VALID_INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'per-session-test', version: '1.0.0' },
  },
};

async function main() {
  const created = [];
  const released = [];

  let failNextConnect = false;
  let releasedBeforeShutdown = 0;
  let liveSessions = 0;

  const factory = {
    async create() {
      const server = new McpServer({ name: 'per-session-test', version: '1.0.0' });
      if (failNextConnect) {
        failNextConnect = false;
        server.connect = async () => {
          throw new Error('simulated connect failure');
        };
      }
      created.push(server);
      return server;
    },
    release(server) {
      released.push(server);
    },
  };

  const { managed } = await startConfiguredTransports(factory, makeConfig(), {});

  try {
    httpPort = boundPort(managed);
    await initSession();
    await initSession();

    assert.ok(
      created.length >= 2,
      `each session must get its own server; factory was called ${created.length} time(s)`,
    );

    // Identity, not just count: two sessions holding the same instance is the
    // exact defect this refactor removes.
    const unique = new Set(created);
    assert.strictEqual(
      unique.size,
      created.length,
      'the factory must return a distinct server per call, never a shared instance',
    );

    console.log(`  ok ${created.length} sessions produced ${unique.size} distinct servers`);

    // (3) a server whose connect throws must still be released. onclose does not
    //     fire for a transport that never connected, so without an explicit
    //     release on the failure path the server would be tracked forever.
    failNextConnect = true;
    const releasedBefore = released.length;
    await initSession();
    assert.ok(
      released.length > releasedBefore,
      'a server whose connect() throws must still be released, not leaked',
    );
    console.log('  ok a server that fails to connect is released, not leaked');

    // (4) a body that names "initialize" but fails the SDK's InitializeRequest
    //     schema is answered 400 without initializing: onsessioninitialized and
    //     onclose never fire. Dispatching on the method name alone therefore
    //     created a server per request that nothing would ever release — an
    //     unbounded leak reachable by anyone able to POST /mcp.
    const beforeMalformed = { created: created.length, released: released.length };
    for (const body of [
      { jsonrpc: '2.0', method: 'initialize' },
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    ]) {
      await rawPost(body);
    }
    const leaked =
      (created.length - beforeMalformed.created) - (released.length - beforeMalformed.released);
    assert.strictEqual(
      leaked,
      0,
      `malformed initialize must not leak servers; ${leaked} created without release`,
    );
    console.log('  ok malformed initialize leaks no servers');

    // (5) A schema-valid initialize the SDK still rejects — here by omitting the
    //     text/event-stream Accept, which 406s BEFORE a sessionId is assigned.
    //     This is the case the `!transport.sessionId` close guard exists for;
    //     without it, one server leaks per request.
    {
      const before = { created: created.length, released: released.length };
      await rawPost(VALID_INITIALIZE, { Accept: 'application/json' });
      const net = (created.length - before.created) - (released.length - before.released);
      assert.strictEqual(net, 0, `a rejected initialize must not leak a server; net ${net}`);
      console.log('  ok initialize rejected after session setup leaks no servers');
    }

    // (6) A schema-valid initialize sent as a NOTIFICATION (no id). The SDK
    //     assigns a sessionId and answers 202, so the sessionId guard does not
    //     catch it — only requiring an id does. initialize is a request in MCP.
    {
      const before = { created: created.length, released: released.length };
      const { id: _omitted, ...asNotification } = VALID_INITIALIZE;
      await rawPost(asNotification);
      await rawPost(asNotification);
      const net = (created.length - before.created) - (released.length - before.released);
      assert.strictEqual(
        net,
        0,
        `initialize without an id must not open sessions; ${net} server(s) accumulated`,
      );
      console.log('  ok notification-shaped initialize opens no sessions');
    }

    liveSessions = created.length - released.length;
  } finally {
    releasedBeforeShutdown = released.length;
    await stopConfiguredTransports(managed);
  }

  // (2) shutdown must release the servers still live at that point. Asserting on
  //     the total would pass on its own from the failure-path release above.
  const releasedByShutdown = released.length - releasedBeforeShutdown;
  assert.strictEqual(
    releasedByShutdown,
    liveSessions,
    `shutdown must release the ${liveSessions} live session server(s); released ${releasedByShutdown}`,
  );
  assert.strictEqual(
    created.length,
    released.length,
    `every created server must be released; created ${created.length}, released ${released.length}`,
  );
  console.log(`  ok all ${created.length} server(s) released, none leaked`);

  // The registry's own bookkeeping: attach is idempotent and detach removes,
  // so a server that connects and disconnects leaves no residue. Without this
  // the sessionServers Set would grow for the lifetime of the process.
  {
    const base = getSessionServerCount();
    const a = new McpServer({ name: 'bookkeeping-a', version: '1.0.0' });
    const b = new McpServer({ name: 'bookkeeping-b', version: '1.0.0' });

    await attachSessionServer(a);
    await attachSessionServer(a); // idempotent: must not double-count
    await attachSessionServer(b);
    assert.strictEqual(
      getSessionServerCount(),
      base + 2,
      'attach must be idempotent and count each distinct server once',
    );

    detachSessionServer(a);
    detachSessionServer(b);
    detachSessionServer(b); // detaching twice must not underflow
    assert.strictEqual(
      getSessionServerCount(),
      base,
      'detach must remove every attached server, leaving no residue',
    );
    console.log('  ok session bookkeeping: attach idempotent, detach complete');
  }

  console.log('PASS test_per_session_servers');
}

main().catch((error) => {
  console.error('FAIL test_per_session_servers');
  console.error(error);
  process.exit(1);
});
