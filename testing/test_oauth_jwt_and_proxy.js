'use strict';

// Regression tests for two OAuth deployment blockers found while building the
// bare-metal + Cloudflare Tunnel path:
//
//   (1) JWT access tokens were rejected before introspection ever ran. The
//       token-format gate allowed only [A-Za-z0-9-_=], but a JWT is
//       dot-separated base64url. Every token from a JWT-issuing authorization
//       server (Keycloak, Auth0, Entra) 401'd with 'Token format invalid',
//       so the documented Keycloak setup could never have worked.
//
//   (2) Behind a TLS-terminating proxy the origin hop is plain HTTP, so
//       request.protocol is 'http' and the requireHttps check 400'd every
//       request. Express only honours X-Forwarded-Proto once 'trust proxy'
//       is configured, and it was never set.
//
// Everything is asserted against a SINGLE server with requireHttps enabled,
// which is the shape of a real tunnelled deployment. One server is deliberate:
// starting and stopping the transport twice in one process leaves a handle
// behind and the process never exits.

const http = require('http');
const assert = require('assert');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const {
  startConfiguredTransports,
  stopConfiguredTransports,
} = require('../dist-ts/src/transports/core/transport-manager.js');
const {
  createOauthMiddlewareFactory,
  createProtectedResourceMetadataHandler,
} = require('../dist-ts/src/runtime/oauth.js');

const PORT = 7811;
const INTROSPECT_PORT = 7812;

// Structurally a real JWT: three dot-separated base64url segments.
const JWT_TOKEN = [
  'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9',
  'eyJzdWIiOiJ1c2VyLTEiLCJzY29wZSI6Im1jcDpyZWFkIn0',
  'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
].join('.');

// Must still be refused: relaxing the gate to accept '.' must not turn it into
// a pass-through for arbitrary header content.
const MALFORMED_TOKEN = 'bad token! has spaces & bangs $$$$$$$$$$$';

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
    // No `amqp` key: supplying one arms the AMQP transport's timers even when
    // disabled, which keeps the event loop alive after teardown.
    oauth: {
      enabled: true,
      realm: 'test',
      protectedEndpoints: ['/mcp'],
      supportedScopes: ['mcp:read', 'mcp:tools', 'mcp:resources'],
      authorizationServer: null,
      introspectionEndpoint: `http://127.0.0.1:${INTROSPECT_PORT}/introspect`,
      clientId: 'test-client',
      clientSecret: 'test-secret',
      resourceServerUri: `http://127.0.0.1:${PORT}`,
      tokenCacheTtl: 300,
      requireHttps: true,
    },
  };
}

function startIntrospectionStub() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const token = new URLSearchParams(body).get('token');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (token === JWT_TOKEN) {
          res.end(JSON.stringify({ active: true, sub: 'user-1', scope: 'mcp:read mcp:tools' }));
        } else {
          res.end(JSON.stringify({ active: false }));
        }
      });
    });
    server.listen(INTROSPECT_PORT, '127.0.0.1', () => resolve(server));
  });
}

function request(headers) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        path: '/mcp',
        method: 'POST',
        // agent:false keeps pooled sockets from outliving the server teardown.
        agent: false,
        headers: { 'Content-Type': 'application/json', ...headers },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
  });
}

async function main() {
  const introspectionStub = await startIntrospectionStub();
  const config = makeConfig();
  const server = new McpServer({ name: 'test', version: '0.0.0' }, { capabilities: {} });
  const managed = await startConfiguredTransports(server, config, {
    oauthMiddleware: createOauthMiddlewareFactory(config.oauth),
    protectedResourceMetadataHandler: createProtectedResourceMetadataHandler(config.oauth),
  });

  const proxied = { 'X-Forwarded-Proto': 'https' };

  try {
    // (1) A JWT-shaped bearer must clear the format gate, be introspected, and
    //     be accepted. Before the fix this was 401 'Token format invalid'.
    const jwt = await request({ Authorization: `Bearer ${JWT_TOKEN}`, ...proxied });
    assert.notStrictEqual(jwt.status, 401, `JWT must not be rejected by the format gate (401: ${jwt.body})`);
    assert.notStrictEqual(jwt.status, 403, `JWT introspects with mcp:read, must not 403 (${jwt.body})`);
    console.log('  ok JWT-shaped bearer clears the token-format gate and introspects');

    // (2) The same request without X-Forwarded-Proto is a genuine plain-HTTP
    //     request and must still be refused, proving the relaxation is scoped
    //     to a trusted proxy hop rather than disabling the HTTPS requirement.
    const direct = await request({ Authorization: `Bearer ${JWT_TOKEN}` });
    assert.strictEqual(direct.status, 400, `plain HTTP under requireHttps must 400, got ${direct.status}`);
    console.log('  ok X-Forwarded-Proto trusted from loopback; unproxied plain HTTP still refused');

    // (3) The gate must still reject tokens that are not plausibly base64url.
    const malformed = await request({ Authorization: `Bearer ${MALFORMED_TOKEN}`, ...proxied });
    assert.strictEqual(malformed.status, 401, `malformed token must still 401, got ${malformed.status}`);
    console.log('  ok malformed token still rejected before introspection');

    console.log('PASS test_oauth_jwt_and_proxy');
  } finally {
    await stopConfiguredTransports(managed);
    await new Promise((resolve) => introspectionStub.close(() => resolve()));
  }

  // stopConfiguredTransports leaves at least one handle referenced, so the loop
  // never drains and the process hangs after the assertions have all passed.
  // Reproducible with no requests issued at all, so it is a shutdown-path
  // artifact rather than a leaked session. Exit explicitly to keep the suite
  // from stalling; see the note in docs/OAUTH_DEPLOYMENT.md.
  process.exit(0);
}

main().catch((error) => {
  console.error('FAIL test_oauth_jwt_and_proxy');
  console.error(error);
  process.exit(1);
});
