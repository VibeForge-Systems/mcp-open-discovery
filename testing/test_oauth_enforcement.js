'use strict';

// Regression tests for the OAuth HTTP enforcement fixes (launch-readiness audit):
//   1. OAuth middleware must NOT be bypassed on /mcp (mount-prefix stripping bug).
//   2. GET /health must not leak OAuth clientId/clientSecret.
//   3. The mcp_ dev-token backdoor must be disabled unless OAUTH_ALLOW_DEV_TOKENS=true.
//   4. That flag follows the one boolean rule: `yes` opts in (it used to be ignored), and a value
//      that is neither on nor off fails CLOSED — the token is refused, never accepted on a guess.
//   5. The protected-resource metadata's resource_documentation names a page that exists: a file of
//      this repository, and not an address on this server, which serves no documentation.

const http = require('http');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const {
  startConfiguredTransports,
  stopConfiguredTransports,
} = require('../dist-ts/src/transports/core/transport-manager.js');
const {
  createOauthMiddlewareFactory,
  createProtectedResourceMetadataHandler,
} = require('../dist-ts/src/runtime/oauth.js');
const { boundPort } = require('./helpers/ephemeral');

const REPO_ROOT = path.resolve(__dirname, '..');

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
    oauth: {
      enabled: true,
      realm: 'test-realm',
      supportedScopes: ['mcp:read', 'mcp:tools', 'mcp:resources'],
      authorizationServer: null,
      // No introspection endpoint configured: introspection must fail closed.
      introspectionEndpoint: null,
      clientId: 'super-secret-client-id',
      clientSecret: 'super-secret-client-secret-value',
      // Rewritten to the real listening URI in main(); the OAuth code reads this
      // object per request, so it is accurate by the time anything consults it.
      resourceServerUri: 'http://127.0.0.1',
      tokenCacheTtl: 300,
      requireHttps: false,
    },
  };
}

function request(method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: httpPort, path, method, headers }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    if (method === 'POST') {
      req.setHeader('Content-Type', 'application/json');
      req.end(JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 1 }));
    } else {
      req.end();
    }
  });
}

async function main() {
  delete process.env.OAUTH_ALLOW_DEV_TOKENS;
  const config = makeConfig();
  const createServer = async () => new McpServer({ name: 'oauth-enforcement-test', version: '1.0.0' });
  const { managed } = await startConfiguredTransports({ create: createServer }, config, {
    oauthMiddleware: createOauthMiddlewareFactory(config.oauth),
    protectedResourceMetadataHandler: createProtectedResourceMetadataHandler(config.oauth),
  });

  try {
    httpPort = boundPort(managed);
    config.oauth.resourceServerUri = `http://127.0.0.1:${httpPort}`;
    await new Promise((resolve) => setTimeout(resolve, 500));

    // 1. Tokenless POST /mcp must be rejected (not bypassed).
    const noToken = await request('POST', '/mcp');
    assert.strictEqual(
      noToken.status,
      401,
      `Expected tokenless POST /mcp to return 401, got ${noToken.status} (OAuth bypass regression)`,
    );

    // 2. /health must not leak OAuth secrets.
    const health = await request('GET', '/health');
    assert.strictEqual(health.status, 200, 'Expected /health 200');
    assert.ok(!health.body.includes('super-secret-client-secret-value'), '/health leaked the OAuth clientSecret');
    assert.ok(!health.body.includes('super-secret-client-id'), '/health leaked the OAuth clientId');

    // 3. The mcp_ dev-token must be rejected when OAUTH_ALLOW_DEV_TOKENS is unset.
    const devToken = await request('POST', '/mcp', { Authorization: 'Bearer mcp_anything_at_all_1234567890' });
    assert.strictEqual(
      devToken.status,
      401,
      `Expected mcp_ dev-token to be rejected (401) without OAUTH_ALLOW_DEV_TOKENS, got ${devToken.status}`,
    );

    // 4. `yes` is an opt-in like `true`. Each case uses its own token: an accepted dev token is
    //    cached, and a later case reusing it would be answered from the cache, not the gate.
    process.env.OAUTH_ALLOW_DEV_TOKENS = 'yes';
    const devYes = await request('POST', '/mcp', { Authorization: 'Bearer mcp_opted_in_with_yes_1234567890' });
    assert.notStrictEqual(
      devYes.status,
      401,
      'Expected OAUTH_ALLOW_DEV_TOKENS=yes to accept an mcp_ dev-token, as =true does; it was refused',
    );

    // 5. An unreadable value is refused, not read as either answer, and refusal here means 401.
    process.env.OAUTH_ALLOW_DEV_TOKENS = 'maybe';
    const devMaybe = await request('POST', '/mcp', { Authorization: 'Bearer mcp_unreadable_opt_in_1234567890' });
    assert.strictEqual(
      devMaybe.status,
      401,
      `Expected OAUTH_ALLOW_DEV_TOKENS=maybe to fail closed (401), got ${devMaybe.status}`,
    );

    // 6. The documentation address in the metadata leads to a file in this repository.
    const metadata = JSON.parse((await request('GET', '/.well-known/oauth-protected-resource')).body);
    const { repository } = require('../package.json');
    const docsBase = `${repository.url.replace(/^git\+/, '').replace(/\.git$/, '')}/blob/main/`;
    const documentation = String(metadata.resource_documentation);
    assert.ok(
      documentation.startsWith(docsBase) && fs.existsSync(path.join(REPO_ROOT, documentation.slice(docsBase.length))),
      `Expected resource_documentation to name a file under ${docsBase}, got ${documentation}`,
    );

    console.log(
      'PASS test_oauth_enforcement (bypass=401, no secret leak, dev-token rejected, yes opts in, unreadable fails closed, documentation address exists)',
    );
  } finally {
    delete process.env.OAUTH_ALLOW_DEV_TOKENS;
    await stopConfiguredTransports(managed);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
