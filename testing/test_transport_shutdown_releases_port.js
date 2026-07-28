'use strict';

// Proves that shutting the HTTP transport down actually releases its listening
// socket, and that the known misuse of the stop API cannot silently leave the
// port bound.
//
// startConfiguredTransports returns { results, managed }. Passing that wrapper
// straight to stopConfiguredTransports leaves managed.http undefined, so every
// stop branch is skipped: no error, no log, and the server keeps accepting
// connections. Every caller in src/ and testing/ unwraps correctly today, so
// this guards the invariant rather than reporting a live defect.
//
// Rebinding the port is the assertion that matters. Checking a handle count or
// trusting the absence of an error would both pass against a still-open socket.

const net = require('net');
const assert = require('assert');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const {
  startConfiguredTransports,
  stopConfiguredTransports,
} = require('../dist-ts/src/transports/core/transport-manager.js');

const PORT = 7861;

function makeConfig() {
  return {
    nodeEnv: 'test',
    transportModes: ['http'],
    port: PORT,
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
      resourceServerUri: `http://127.0.0.1:${PORT}`,
      tokenCacheTtl: 300,
      requireHttps: false,
    },
  };
}

// Resolves true when nothing holds PORT, false if the bind is refused.
function portIsFree() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(PORT, '127.0.0.1');
  });
}

async function start() {
  const createServer = async () => new McpServer({ name: 'test', version: '0.0.0' }, { capabilities: {} });
  return startConfiguredTransports({ create: createServer }, makeConfig(), {});
}

async function main() {
  // (1) Correct usage releases the port.
  let started = await start();
  assert.strictEqual(await portIsFree(), false, 'port should be held while the transport runs');

  await stopConfiguredTransports(started.managed);
  assert.strictEqual(await portIsFree(), true, 'port must be released after stopConfiguredTransports');
  console.log('  ok shutdown releases the listening socket');

  // (2) The wrapper-shaped misuse must not leave the port bound. The guard
  //     unwraps and warns instead of skipping every branch in silence.
  started = await start();
  assert.strictEqual(await portIsFree(), false, 'port should be held while the transport runs');

  await stopConfiguredTransports(started);
  assert.strictEqual(
    await portIsFree(),
    true,
    'passing the { results, managed } wrapper must still release the port, not no-op',
  );
  console.log('  ok stop API misuse is caught rather than silently leaving the port open');

  console.log('PASS test_transport_shutdown_releases_port');
}

main().catch((error) => {
  console.error('FAIL test_transport_shutdown_releases_port');
  console.error(error);
  process.exit(1);
});
