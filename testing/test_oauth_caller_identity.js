'use strict';

// A tool handler learns WHO called it, and never the token that proved it.
//
// THE LEAK, found while closing the gap below. The SDK copies every request header into each
// handler's extra.requestInfo.headers, and extra reaches plugin code unfiltered: a host-tier plugin,
// which is every installed marketplace bundle, receives the SDK's (args, extra) directly. So the
// caller's raw bearer token sat at extra.requestInfo.headers.authorization, readable by third-party
// code and replayable against this server. Measured on main before this change.
//
// THE GAP. The SDK's HTTP transport also forwards `request.auth` to every handler as
// extra.authInfo, and the OAuth middleware never set it. No handler could name its caller, so every
// audit actor in this server was a constant and a key revocation recorded no actor at all.
//
// Closing the gap the obvious way would have repeated the leak: AuthInfo.token is meant to carry the
// raw bearer. So identity is attached with the token REDACTED, credential headers are withheld from
// the MCP layer, and the central check is a scan of EVERYTHING a handler is handed for the bearer.
//
// Real HTTP transport, real middleware, and a local RFC 7662 introspection stub, as in
// test_oauth_scope_enforcement.js. The probe tool records the extra the SDK hands it.

const assert = require('node:assert/strict');
const http = require('node:http');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const {
  startConfiguredTransports,
  stopConfiguredTransports,
} = require('../dist-ts/src/transports/core/transport-manager.js');
const {
  REDACTED_TOKEN,
  createOauthMiddlewareFactory,
  createProtectedResourceMetadataHandler,
} = require('../dist-ts/src/runtime/oauth.js');
const { boundPort, listenEphemeral } = require('./helpers/ephemeral');

// isValidTokenFormat: at least 20 characters of [A-Za-z0-9-_=].
const BEARER = 'caller_identity_token_abcdefghij_0123456789';
const EXPIRES_AT = Math.floor(Date.now() / 1000) + 3600;
const CALL = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } };

let failures = 0;
function check(label, fn) {
  try {
    fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

async function startIntrospectionStub() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const token = new URLSearchParams(body).get('token');
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify(
          token === BEARER
            ? { active: true, sub: 'user-42', client_id: 'claude-ai', scope: 'mcp:read mcp:tools', exp: EXPIRES_AT }
            : { active: false },
        ),
      );
    });
  });
  return { server, port: await listenEphemeral(server) };
}

/** An HTTP transport whose probe tool records every extra it is handed. */
async function startProbeServer(oauth) {
  const seen = [];
  const config = {
    nodeEnv: 'test',
    transportModes: ['http'],
    port: 0,
    host: '127.0.0.1',
    pluginsRoot: './plugins',
    dataDir: './data',
    logLevel: 'error',
    requireSignatures: false,
    allowRuntimeDependencies: true,
    strictCapabilities: false,
    strictIntegrity: false,
    oauth,
  };
  const create = async () => {
    const server = new McpServer({ name: 'oauth-caller-identity-test', version: '1.0.0' });
    server.registerTool('whoami', { description: 'Records the request context it was handed' }, (extra) => {
      seen.push(extra);
      return { content: [{ type: 'text', text: 'recorded' }] };
    });
    return server;
  };
  const { managed } = await startConfiguredTransports({ create }, config, {
    oauthMiddleware: createOauthMiddlewareFactory(oauth),
    protectedResourceMetadataHandler: createProtectedResourceMetadataHandler(oauth),
  });
  const port = boundPort(managed);
  oauth.resourceServerUri = `http://127.0.0.1:${port}`;
  return { managed, port, seen };
}

function post(port, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(CALL));
  });
}

/** Everything the handler was handed, as text, so a leak through ANY field is found. */
const flatten = (extra) => JSON.stringify(extra, (_key, value) => (value instanceof URL ? String(value) : value));

async function main() {
  delete process.env.OAUTH_ALLOW_DEV_TOKENS;
  const stub = await startIntrospectionStub();
  const servers = [];
  try {
    // ---- OAuth on --------------------------------------------------------------------------------
    const secured = await startProbeServer({
      enabled: true,
      realm: 'caller-identity-realm',
      protectedEndpoints: ['/mcp'],
      supportedScopes: ['mcp:read', 'mcp:tools'],
      authorizationServer: null,
      introspectionEndpoint: `http://127.0.0.1:${stub.port}/introspect`,
      clientId: 'resource-server',
      clientSecret: 'resource-server-secret',
      resourceServerUri: 'http://127.0.0.1',
      tokenCacheTtl: 300,
      requireHttps: false,
    });
    servers.push(secured);

    const response = await post(secured.port, { Authorization: `Bearer ${BEARER}` });
    check('CONTROL: an authenticated tools/call still succeeds and reaches the handler', () => {
      assert.equal(response.status, 200, response.body);
      assert.equal(secured.seen.length, 1, `the probe ran ${secured.seen.length} times`);
    });

    const extra = secured.seen[0] ?? {};
    check('the handler is told who called it', () => {
      assert.ok(extra.authInfo, 'extra.authInfo is missing: the middleware did not attach request.auth');
      assert.equal(extra.authInfo.extra?.sub, 'user-42');
      assert.equal(extra.authInfo.clientId, 'claude-ai');
      assert.deepEqual(extra.authInfo.scopes, ['mcp:read', 'mcp:tools']);
      assert.equal(extra.authInfo.expiresAt, EXPIRES_AT);
      assert.equal(extra.authInfo.token, REDACTED_TOKEN);
    });
    check('the bearer token is nowhere in what the handler is handed', () => {
      assert.equal(extra.requestInfo?.headers?.authorization, undefined, 'requestInfo still carries Authorization');
      assert.ok(!flatten(extra).includes(BEARER), 'the bearer token is reachable from the handler');
    });
    check('CONTROL: ordinary request headers still reach the handler', () => {
      assert.match(String(extra.requestInfo?.headers?.['content-type']), /application\/json/);
    });

    const anonymous = await post(secured.port, {});
    check('CONTROL: without a bearer the request is still refused and the handler never runs', () => {
      assert.equal(anonymous.status, 401, anonymous.body);
      assert.equal(secured.seen.length, 1);
    });

    // ---- OAuth off -------------------------------------------------------------------------------
    const open = await startProbeServer({ enabled: false, protectedEndpoints: [], supportedScopes: [] });
    servers.push(open);
    const unchecked = await post(open.port, { Authorization: `Bearer ${BEARER}`, Cookie: `session=${BEARER}` });
    check(
      'with OAuth off, a bearer or cookie a client sends anyway is withheld too, and no identity is invented',
      () => {
        assert.equal(unchecked.status, 200, unchecked.body);
        assert.equal(open.seen.length, 1);
        assert.equal(open.seen[0].authInfo, undefined, 'an unauthenticated request must not carry an identity');
        assert.ok(!flatten(open.seen[0]).includes(BEARER), 'a credential reached the handler');
      },
    );
  } finally {
    for (const { managed } of servers) await stopConfiguredTransports(managed);
    await new Promise((resolve) => stub.server.close(() => resolve()));
  }

  if (failures > 0) {
    console.error(`FAIL test_oauth_caller_identity (${failures} assertion(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_oauth_caller_identity');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
