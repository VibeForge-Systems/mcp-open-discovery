'use strict';

// Regression tests for the OAuth introspection + scope enforcement path (launch-readiness audit).
// A local HTTP stub stands in for the RFC 7662 introspection endpoint and is wired into
// config.oauth.introspectionEndpoint. The real HTTP transport is started via
// startConfiguredTransports (as in test_oauth_enforcement.js), then POST /mcp is exercised to
// prove the middleware's introspection branches behave:
//   (a) a known, well-formed token that introspects active with the required 'mcp:read' scope
//       PASSES the auth layer (no 401/403);
//   (b) an unknown token introspects inactive -> 401 invalid_token;
//   (c) a malformed-format token is rejected BEFORE introspection -> 401 invalid_token;
//   (d) a well-formed token that introspects active but WITHOUT 'mcp:read' -> 403 insufficient_scope.
//   (e) with OAUTH_ALLOWED_CLIENT_IDS set, a token issued to an unlisted client, or naming none -> 401.
// The middleware mounts requiredScope='mcp:read' (streamable-http-transport registerTool mount).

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
  parseAllowedClientIds,
} = require('../dist-ts/src/runtime/oauth.js');
const { boundPort, listenEphemeral } = require('./helpers/ephemeral');

// Assigned once the transport has bound; every request below runs after that.
// A stale 0 would surface as ECONNREFUSED, never as a silent pass.
let httpPort = 0;

// Tokens must satisfy isValidTokenFormat: length >= 20 and only [A-Za-z0-9-_=].
const KNOWN_TOKEN = 'known_read_token_abcdefghij_0123456789'; // introspects active + mcp:read
const NOSCOPE_TOKEN = 'active_noscope_token_abcdefghij_012345'; // introspects active but wrong scope
const UNKNOWN_TOKEN = 'unknown_token_abcdefghij_0123456789ABC'; // introspects inactive
const LISTED_CLIENT_TOKEN = 'listed_client_token_abcdefghij_0123456';
const UNLISTED_CLIENT_TOKEN = 'unlisted_client_token_abcdefghij_01234';
const MALFORMED_TOKEN = 'bad token! has spaces & bangs $$$$$$$$$$$'; // fails token-format regex

function makeConfig(introspectPort) {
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
      realm: 'scope-test-realm',
      protectedEndpoints: ['/mcp'],
      supportedScopes: ['mcp:read', 'mcp:tools', 'mcp:resources'],
      authorizationServer: null,
      introspectionEndpoint: `http://127.0.0.1:${introspectPort}/introspect`,
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      // Rewritten to the real listening URI in main(); the OAuth code reads this
      // object per request, so it is accurate by the time anything consults it.
      resourceServerUri: 'http://127.0.0.1',
      tokenCacheTtl: 300,
      requireHttps: false,
    },
  };
}

// RFC 7662-style introspection stub. The middleware POSTs an
// application/x-www-form-urlencoded body of `token=<value>`.
// Resolves { server, port } — the port is kernel-assigned and read back, so the
// stub cannot collide with a second suite run.
async function startIntrospectionStub() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const params = new URLSearchParams(body);
      const token = params.get('token');
      res.setHeader('Content-Type', 'application/json');
      if (token === LISTED_CLIENT_TOKEN || token === UNLISTED_CLIENT_TOKEN) {
        const client_id = token === LISTED_CLIENT_TOKEN ? 'listed-client' : 'someone-else';
        res.end(JSON.stringify({ active: true, sub: 'user-1', scope: 'mcp:read', client_id }));
      } else if (token === KNOWN_TOKEN) {
        res.end(JSON.stringify({ active: true, sub: 'user-1', scope: 'mcp:read mcp:tools' }));
      } else if (token === NOSCOPE_TOKEN) {
        res.end(JSON.stringify({ active: true, sub: 'user-2', scope: 'some:other-scope' }));
      } else {
        res.end(JSON.stringify({ active: false }));
      }
    });
  });

  const port = await listenEphemeral(server);
  return { server, port };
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
  // The stub binds first so its assigned port can be wired into the config.
  const introspectionStub = await startIntrospectionStub();
  const config = makeConfig(introspectionStub.port);
  const createServer = async () => new McpServer({ name: 'oauth-scope-test', version: '1.0.0' });
  const { managed } = await startConfiguredTransports({ create: createServer }, config, {
    oauthMiddleware: createOauthMiddlewareFactory(config.oauth),
    protectedResourceMetadataHandler: createProtectedResourceMetadataHandler(config.oauth),
  });

  try {
    httpPort = boundPort(managed);
    config.oauth.resourceServerUri = `http://127.0.0.1:${httpPort}`;
    await new Promise((resolve) => setTimeout(resolve, 500));

    // (a) Known active token WITH the required mcp:read scope must PASS the auth layer.
    //     It must not be rejected at auth (401) or scope (403); it proceeds to the MCP handler.
    const good = await request('POST', '/mcp', { Authorization: `Bearer ${KNOWN_TOKEN}` });
    assert.notStrictEqual(
      good.status,
      401,
      `Known mcp:read token must not 401 at auth (got ${good.status}: ${good.body})`,
    );
    assert.notStrictEqual(
      good.status,
      403,
      `Known mcp:read token must not 403 at scope (got ${good.status}: ${good.body})`,
    );

    // (b) Unknown token introspects inactive -> 401 invalid_token.
    const unknown = await request('POST', '/mcp', { Authorization: `Bearer ${UNKNOWN_TOKEN}` });
    assert.strictEqual(unknown.status, 401, `Unknown (inactive) token must 401, got ${unknown.status}`);
    assert.ok(/invalid_token/.test(unknown.body), `Unknown token 401 must be invalid_token, got: ${unknown.body}`);

    // (c) Malformed-format token is rejected before introspection -> 401 invalid_token.
    const malformed = await request('POST', '/mcp', { Authorization: `Bearer ${MALFORMED_TOKEN}` });
    assert.strictEqual(malformed.status, 401, `Malformed-format token must 401, got ${malformed.status}`);
    assert.ok(
      /invalid_token/.test(malformed.body),
      `Malformed token 401 must be invalid_token, got: ${malformed.body}`,
    );

    // (d) Active token that LACKS the required mcp:read scope -> 403 insufficient_scope.
    const noScope = await request('POST', '/mcp', { Authorization: `Bearer ${NOSCOPE_TOKEN}` });
    assert.strictEqual(noScope.status, 403, `Active token without mcp:read must 403, got ${noScope.status}`);
    assert.ok(
      /insufficient_scope/.test(noScope.body),
      `Wrong-scope 403 must be insufficient_scope, got: ${noScope.body}`,
    );

    // (e) The client allowlist. The middleware reads the config per request, so it is set in place.
    config.oauth.allowedClientIds = parseAllowedClientIds(' other-client , listed-client ');
    const listed = await request('POST', '/mcp', { Authorization: `Bearer ${LISTED_CLIENT_TOKEN}` });
    assert.strictEqual(listed.status, good.status, `A listed client must get in, got ${listed.status}: ${listed.body}`);
    const unlisted = await request('POST', '/mcp', { Authorization: `Bearer ${UNLISTED_CLIENT_TOKEN}` });
    assert.strictEqual(unlisted.status, 401, `An unlisted client must 401, got ${unlisted.status}`);
    assert.match(unlisted.body, /Token client not accepted/);
    const nameless = await request('POST', '/mcp', { Authorization: `Bearer ${KNOWN_TOKEN}` });
    assert.strictEqual(nameless.status, 401, `A token naming no client must 401, got ${nameless.status}`);
    config.oauth.allowedClientIds = parseAllowedClientIds('');
    const any = await request('POST', '/mcp', { Authorization: `Bearer ${UNLISTED_CLIENT_TOKEN}` });
    assert.strictEqual(any.status, good.status, 'With no list, any client gets in');
    assert.strictEqual(parseAllowedClientIds(undefined), null);
    assert.throws(
      () => parseAllowedClientIds(' , '),
      /names no client/,
      'a list that names nobody is not "any client"',
    );

    console.log(
      'PASS test_oauth_scope_enforcement (mcp:read passes, inactive=401, malformed=401, wrong-scope=403, unlisted client=401)',
    );
  } finally {
    await stopConfiguredTransports(managed);
    await new Promise((resolve) => introspectionStub.server.close(() => resolve()));
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
