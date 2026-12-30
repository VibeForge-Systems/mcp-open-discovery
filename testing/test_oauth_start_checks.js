'use strict';

// WHAT A SERVER WITH OAUTH ON REQUIRES BEFORE IT STARTS, AND OF THE HOP A TOKEN ARRIVES ON.
//
//   1. createAppConfig refuses OAuth without OAUTH_AUDIENCE, and without OAUTH_AUTHORIZATION_SERVER
//      while the issuer is validated, naming the variable and its opt-out. A deployment that sets
//      both, as the installer's --with-oauth --public-url does, starts with nothing added;
//   2. a token whose introspection names no issuer is refused, unless OAUTH_ALLOW_MISSING_ISSUER;
//   3. HTTPS is required on every bind but loopback, whatever NODE_ENV says, and a token that
//      arrives without it is not introspected. OAUTH_REQUIRE_HTTPS decides either way when set, and
//      turning it off is logged at startup;
//   4. /health reports the path that is protected, and none while OAuth is off.
//
// Everything runs through createAppConfig and the real transport over a real socket, against an
// introspection stub that counts what it is asked.

const assert = require('node:assert/strict');
const http = require('node:http');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');

const { createAppConfig } = require('../dist-ts/src/server.js');
const { createOauthMiddlewareFactory, logTokenValidationPosture } = require('../dist-ts/src/runtime/oauth.js');
const {
  startConfiguredTransports,
  stopConfiguredTransports,
} = require('../dist-ts/src/transports/core/transport-manager.js');
const { boundPort, listenEphemeral } = require('./helpers/ephemeral');
const { expectCompletion } = require('./helpers/suite-completion');

const done = expectCompletion('test_oauth_start_checks');

const ISSUER = 'https://auth.example.com/realms/mcp';
const AUDIENCE = 'https://mcp.example.com';
const TOKEN = 'a-valid-looking-token-0123456789';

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

/** createAppConfig with exactly these OAuth, HTTP and AMQP variables set, and NODE_ENV as given. */
function configFrom(overrides) {
  const saved = { ...process.env };
  for (const name of Object.keys(process.env)) {
    if (/^(OAUTH_|HTTP_|AMQP_|NODE_ENV$|TRANSPORT_MODE$|DOCKER_CONTAINER$)/.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { TRANSPORT_MODE: 'http' }, overrides);
  try {
    return createAppConfig();
  } finally {
    for (const name of Object.keys(process.env)) delete process.env[name];
    Object.assign(process.env, saved);
  }
}

const COMPLETE = { OAUTH_ENABLED: 'true', OAUTH_AUDIENCE: AUDIENCE, OAUTH_AUTHORIZATION_SERVER: ISSUER };

function captureStderr(fn) {
  const original = process.stderr.write;
  let text = '';
  process.stderr.write = (chunk) => {
    text += String(chunk);
    return true;
  };
  try {
    fn();
  } finally {
    process.stderr.write = original;
  }
  return text;
}

async function main() {
  console.log('test_oauth_start_checks');

  // --- 1. What createAppConfig requires ------------------------------------------------------------

  await check('OAuth without OAUTH_AUDIENCE refuses to start, naming it and the opt-out', () => {
    const { OAUTH_AUDIENCE, ...rest } = COMPLETE;
    assert.ok(OAUTH_AUDIENCE);
    for (const env of [rest, { ...rest, OAUTH_AUDIENCE: '' }]) {
      assert.throws(() => configFrom(env), /Refusing to start[\s\S]*OAUTH_AUDIENCE[\s\S]*OAUTH_ALLOW_ANY_AUDIENCE/);
    }
    assert.equal(configFrom({ ...rest, OAUTH_ALLOW_ANY_AUDIENCE: 'true' }).oauth.audience, null);
  });

  await check('OAuth without OAUTH_AUTHORIZATION_SERVER refuses to start, naming it and the opt-out', () => {
    const { OAUTH_AUTHORIZATION_SERVER, ...rest } = COMPLETE;
    assert.ok(OAUTH_AUTHORIZATION_SERVER);
    assert.throws(
      () => configFrom(rest),
      /Refusing to start[\s\S]*OAUTH_AUTHORIZATION_SERVER[\s\S]*OAUTH_VALIDATE_ISSUER/,
    );
    assert.equal(configFrom({ ...rest, OAUTH_VALIDATE_ISSUER: 'false' }).oauth.authorizationServer, null);
  });

  await check('both problems are named in one refusal', () => {
    assert.throws(
      () => configFrom({ OAUTH_ENABLED: '1' }),
      (error) => error.message.includes('OAUTH_AUDIENCE') && error.message.includes('OAUTH_AUTHORIZATION_SERVER'),
    );
  });

  await check('a deployment that sets both starts as it is, and OAuth off needs neither', () => {
    assert.equal(configFrom(COMPLETE).oauth.audience, AUDIENCE);
    assert.equal(configFrom({}).oauth.enabled, false);
  });

  // --- 2-4. Over a socket ----------------------------------------------------------------------------

  let introspections = 0;
  let claims = {};
  const stub = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      introspections += 1;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ active: true, scope: 'mcp:read', ...claims }));
    });
  });
  const stubPort = await listenEphemeral(stub);
  let serial = 0;

  /** Serve one configuration, and send one ping per entry of `requests`, each with a fresh token. */
  async function serve(env, requests) {
    const config = configFrom({
      ...COMPLETE,
      OAUTH_INTROSPECTION_ENDPOINT: `http://127.0.0.1:${stubPort}/introspect`,
      HTTP_PORT: '0',
      ...env,
    });
    config.port = 0;
    delete config.amqp;
    const { managed } = await startConfiguredTransports(
      { create: async () => new McpServer({ name: 'oauth-start-checks', version: '1.0.0' }) },
      config,
      { oauthMiddleware: createOauthMiddlewareFactory(config.oauth) },
    );
    try {
      const url = `http://127.0.0.1:${boundPort(managed)}`;
      const answers = [];
      for (const headers of requests) {
        introspections = 0;
        serial += 1;
        const response = await fetch(`${url}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${TOKEN}${serial}`,
            ...headers,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
        answers.push({ status: response.status, body: await response.text(), introspections });
      }
      const health = await (await fetch(`${url}/health`)).json();
      return { answers, health };
    } finally {
      await stopConfiguredTransports(managed);
    }
  }

  const PLAIN = {};
  const VIA_TLS_PROXY = { 'X-Forwarded-Proto': 'https' };
  const VIA_PLAIN_PROXY = { 'X-Forwarded-Proto': 'http' };
  const WIDE = { HTTP_HOST: '0.0.0.0' };

  try {
    await check('a token that names no issuer is refused, unless OAUTH_ALLOW_MISSING_ISSUER', async () => {
      claims = { aud: AUDIENCE };
      const [refused] = (await serve({}, [PLAIN])).answers;
      assert.equal(refused.status, 401, refused.body);
      assert.match(refused.body, /issuer/i);
      const [accepted] = (await serve({ OAUTH_ALLOW_MISSING_ISSUER: 'true' }, [PLAIN])).answers;
      assert.equal(accepted.status, 200, accepted.body);
    });

    claims = { aud: AUDIENCE, iss: ISSUER };

    await check('a wide bind refuses a token over plain HTTP under any NODE_ENV, without introspection', async () => {
      for (const env of [WIDE, { ...WIDE, NODE_ENV: 'development' }, { ...WIDE, NODE_ENV: 'production' }]) {
        const [plain, proxied] = (await serve(env, [PLAIN, VIA_TLS_PROXY])).answers;
        assert.equal(plain.status, 400, `${JSON.stringify(env)}: ${plain.status} ${plain.body}`);
        assert.match(plain.body, /HTTPS required/);
        assert.equal(plain.introspections, 0, 'a token that arrived in the clear must not be introspected');
        assert.equal(proxied.status, 200, `behind a TLS proxy: ${proxied.status} ${proxied.body}`);
        assert.equal(proxied.introspections, 1);
      }
    });

    await check('a loopback bind serves plain HTTP, but not what a proxy passed on without saying https', async () => {
      const [plain, tls, forwarded] = (await serve({}, [PLAIN, VIA_TLS_PROXY, VIA_PLAIN_PROXY])).answers;
      assert.equal(plain.status, 200, plain.body);
      assert.equal(tls.status, 200, tls.body);
      assert.equal(forwarded.status, 400, forwarded.body);
      assert.equal(forwarded.introspections, 0);
      // Proxies that name the client but not the scheme.
      const silent = [
        { 'X-Forwarded-For': '192.0.2.1' },
        { 'X-Real-IP': '192.0.2.1' },
        { Forwarded: 'for=192.0.2.1' },
        { 'CF-Connecting-IP': '192.0.2.1' },
      ];
      const { answers } = await serve({}, [...silent, { ...silent[0], ...VIA_TLS_PROXY }]);
      assert.deepEqual(
        answers.map(({ status, introspections }) => [status, introspections]),
        [...silent.map(() => [400, 0]), [200, 1]],
      );
    });

    await check('OAUTH_REQUIRE_HTTPS decides either way when it is set', async () => {
      const [off] = (await serve({ ...WIDE, OAUTH_REQUIRE_HTTPS: 'off' }, [PLAIN])).answers;
      assert.equal(off.status, 200, off.body);
      const [on] = (await serve({ OAUTH_REQUIRE_HTTPS: 'on' }, [PLAIN])).answers;
      assert.equal(on.status, 400, on.body);
    });

    await check('OAUTH_REQUIRE_HTTPS=off is warned about at startup, and only then', () => {
      const posture = (env) =>
        captureStderr(() => logTokenValidationPosture(configFrom({ ...COMPLETE, ...env }).oauth));
      assert.match(posture({ OAUTH_REQUIRE_HTTPS: 'off' }), /WARN[^\n]*OAUTH_REQUIRE_HTTPS is off/i);
      assert.doesNotMatch(posture({}), /OAUTH_REQUIRE_HTTPS is off/);
    });

    await check('/health reports the protected path, and none while OAuth is off', async () => {
      const on = await serve({ OAUTH_PROTECTED_ENDPOINTS: '/mcp,/health' }, []);
      assert.deepEqual(on.health.oauth.protectedEndpoints, ['/mcp']);
      const off = await serve({ OAUTH_ENABLED: 'false' }, []);
      assert.deepEqual(off.health.oauth.protectedEndpoints, []);
    });
  } finally {
    await new Promise((resolve) => stub.close(resolve));
  }

  if (failures > 0) {
    console.error(`FAIL test_oauth_start_checks (${failures} check(s) failed)`);
    process.exitCode = 1;
  } else {
    console.log('PASS test_oauth_start_checks');
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
  done();
});
