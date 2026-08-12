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
//
// The port is kernel-assigned so two suite runs cannot collide, and that MUST NOT
// weaken the above: the transport binds 0, the number it landed on is read back
// off the live socket, and it is THAT SPECIFIC number the probe re-binds after
// shutdown. Probing a second, independently kernel-assigned port would succeed
// whether or not the transport released anything, turning this into a test that
// cannot fail.

const net = require('net');
const assert = require('assert');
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
    // 0 = kernel-assigned. The real number is read back via boundPort().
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

// Resolves true when nothing holds `port`, false if the bind is refused.
// The caller always passes the exact port the transport was listening on.
function portIsFree(port) {
  assert.ok(port > 0, 'portIsFree needs the concrete port the transport bound, not 0');
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, '127.0.0.1');
  });
}

async function start() {
  const createServer = async () => new McpServer({ name: 'test', version: '0.0.0' }, { capabilities: {} });
  return startConfiguredTransports({ create: createServer }, makeConfig(), {});
}

async function main() {
  // (1) Correct usage releases the port.
  let started = await start();
  // Learned once, before the shutdown, and reused for both probes below: the
  // "held" and "released" assertions must be about the SAME socket.
  let port = boundPort(started.managed);
  assert.strictEqual(await portIsFree(port), false, 'port should be held while the transport runs');

  await stopConfiguredTransports(started.managed);
  assert.strictEqual(await portIsFree(port), true, 'port must be released after stopConfiguredTransports');
  console.log('  ok shutdown releases the listening socket');

  // (2) The wrapper-shaped misuse must not leave the port bound. The guard
  //     unwraps and warns instead of skipping every branch in silence.
  started = await start();
  port = boundPort(started.managed);
  assert.strictEqual(await portIsFree(port), false, 'port should be held while the transport runs');

  await stopConfiguredTransports(started);
  assert.strictEqual(
    await portIsFree(port),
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
