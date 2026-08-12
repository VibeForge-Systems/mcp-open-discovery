'use strict';

// Ephemeral-port helpers for the test suite.
//
// A test that names a fixed TCP port cannot run twice at once: the second run
// hits EADDRINUSE and the failure looks like a transport defect rather than two
// runs colliding. Every listener in testing/ therefore binds 0 (let the kernel
// pick) and reads the assigned number back off the live socket.
//
// Reading it back is the part that matters. Picking a "probably free" number,
// or binding 0 twice and assuming both calls refer to the same listener, both
// produce tests that pass no matter what the code under test does.

const assert = require('node:assert');

/**
 * Bind a net/http server on a kernel-assigned port and resolve its number.
 *
 * @param {import('node:net').Server} server
 * @param {string} host
 * @returns {Promise<number>} the port the kernel assigned
 */
function listenEphemeral(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address !== 'object' || typeof address.port !== 'number' || address.port <= 0) {
        reject(new Error(`listen(0) did not yield a numeric port; address() returned ${JSON.stringify(address)}`));
        return;
      }
      resolve(address.port);
    });
  });
}

/**
 * The port the managed HTTP transport actually bound.
 *
 * startConfiguredTransports is given port 0, so the configured value is never
 * the real one — it has to come off the listening socket. Throws rather than
 * returning a placeholder, because a test that silently fell back to 0 would
 * fail later with a confusing ECONNREFUSED.
 *
 * @param {{ http?: { server?: import('node:net').Server } }} managed the `managed`
 *   half of startConfiguredTransports' return value (not the whole wrapper).
 * @returns {number}
 */
function boundPort(managed) {
  const server = managed && managed.http && managed.http.server;
  assert.ok(server, 'no managed HTTP transport: pass the `managed` object, not the { results, managed } wrapper');
  const address = server.address();
  assert.ok(
    address && typeof address === 'object' && typeof address.port === 'number' && address.port > 0,
    `HTTP transport is not listening on a resolvable port; address() returned ${JSON.stringify(address)}`,
  );
  return address.port;
}

module.exports = { listenEphemeral, boundPort };
