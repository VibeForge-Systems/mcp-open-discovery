'use strict';

// WHAT A BARE LAUNCH EXPOSES, AND WHO MAY TALK TO THE HTTP PORT.
//
// A desktop MCP client launches its servers with stdin and stdout on pipes and no TRANSPORT_MODE.
// The server used to answer that launch with stdio AND HTTP, and HTTP_HOST defaulted to 0.0.0.0, so
// every such client also opened :6270 on every interface, with OAuth off and /mcp serving every
// tool. And the HTTP transport checked neither Host nor Origin, so even a loopback bind was
// reachable from any web page the operator opened, through DNS rebinding.
//
// Pinned here, through the same entry points the server uses (createAppConfig, then the transport
// manager over a real socket):
//
//   1. outside a container, TRANSPORT_MODE unset: stdio only, terminal or not, and the HTTP host
//      defaults to 127.0.0.1;
//   2. inside a container: http,amqp on 0.0.0.0, as before;
//   3. an explicit TRANSPORT_MODE and HTTP_HOST are used as given;
//   4. HTTP_ALLOWED_HOSTS and HTTP_ALLOWED_ORIGINS parse, and a malformed entry, a wildcard or a
//      list of commas stops the boot;
//   5. on a loopback bind, a foreign Host or Origin is refused with 403 before the MCP layer sees
//      it, and before the body is read, and localhost, 127.0.0.1 and [::1] are served. "Loopback" is
//      the address the socket bound, so HTTP_HOST=127.1 is checked like 127.0.0.1;
//   6. on a non-loopback bind with neither list set, which is how the image, compose and a host
//      behind a proxy run, nothing changes: a public Host and a foreign Origin are served;
//   7. the two lists replace the defaults, and `*` turns a check off.
//
// Binds only kernel-assigned ports (helpers/ephemeral).

const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');

const REPO = path.resolve(__dirname, '..');
const { createAppConfig } = require('../dist-ts/src/server.js');
const {
  determineEnabledTransports,
  startConfiguredTransports,
  stopConfiguredTransports,
} = require('../dist-ts/src/transports/core/transport-manager.js');
// Loaded by the checks that call it directly, so a tree without the module fails those checks and
// still reports every other one.
const validationModule = () => require('../dist-ts/src/transports/core/http-request-validation.js');
const { boundPort, listenEphemeral } = require('./helpers/ephemeral');
const { expectCompletion } = require('./helpers/suite-completion');

const done = expectCompletion('test_http_exposure_default');

// Everything the defaults are derived from. Cleared before each case so the suite reads the same on
// a developer machine, in CI and inside the image.
const ENV_NAMES = [
  'TRANSPORT_MODE',
  'HTTP_HOST',
  'HTTP_ALLOWED_HOSTS',
  'HTTP_ALLOWED_ORIGINS',
  'DOCKER_CONTAINER',
  'KUBERNETES_SERVICE_HOST',
  'container',
];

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

function withEnv(overrides, fn) {
  const saved = {};
  for (const name of ENV_NAMES) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  Object.assign(process.env, overrides);
  try {
    return fn();
  } finally {
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
}

function withTerminal(isTTY, fn) {
  const saved = [process.stdin.isTTY, process.stdout.isTTY];
  process.stdin.isTTY = isTTY;
  process.stdout.isTTY = isTTY;
  try {
    return fn();
  } finally {
    [process.stdin.isTTY, process.stdout.isTTY] = saved;
  }
}

/**
 * createAppConfig in a child whose stdin and stdout are pipes, which is exactly how an MCP client
 * starts a stdio server. Answers what that launch would serve and where.
 */
function bareLaunchConfig(overrides = {}) {
  const env = { ...process.env };
  for (const name of ENV_NAMES) delete env[name];
  Object.assign(env, overrides);
  const script =
    "const c = require('./dist-ts/src/server.js').createAppConfig();" +
    'process.stdout.write(JSON.stringify({ modes: c.transportModes, host: c.host, isTTY: Boolean(process.stdout.isTTY) }));';
  const child = spawnSync(process.execPath, ['-e', script], {
    cwd: REPO,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(child.status, 0, `child exited ${child.status}: ${child.stderr}`);
  return JSON.parse(child.stdout);
}

function request(port, { method = 'GET', path: target = '/health', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: target, method, agent: false, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function ping(port, headers = {}) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  return request(port, {
    method: 'POST',
    path: '/mcp',
    body,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Content-Length': Buffer.byteLength(body),
      ...headers,
    },
  });
}

/**
 * Start the real HTTP transport from what createAppConfig makes of `env`, on a kernel-assigned port.
 * `created` counts MCP servers the transport asked for, so a refusal can be shown to have happened
 * before the MCP layer.
 */
async function startFromEnv(env) {
  const appConfig = withEnv({ TRANSPORT_MODE: 'http', ...env }, () => createAppConfig());
  const config = {
    nodeEnv: 'test',
    transportModes: ['http'],
    port: 0,
    host: appConfig.host,
    allowedHosts: appConfig.allowedHosts,
    allowedOrigins: appConfig.allowedOrigins,
    pluginsRoot: './plugins',
    dataDir: './data',
    logLevel: 'error',
    // No `amqp` key: one arms the AMQP runtime's timers even while it is disabled.
    oauth: { enabled: false, realm: 'test', protectedEndpoints: ['/mcp'] },
  };
  const counter = { created: 0 };
  const factory = {
    async create() {
      counter.created += 1;
      return new McpServer({ name: 'http-exposure-test', version: '1.0.0' });
    },
  };
  const { managed } = await startConfiguredTransports(factory, config, {});
  return { managed, port: boundPort(managed), counter, host: config.host };
}

async function withServer(env, fn) {
  const server = await startFromEnv(env);
  try {
    await fn(server);
  } finally {
    await stopConfiguredTransports(server.managed);
  }
}

async function main() {
  console.log('test_http_exposure_default');

  // --- 1-3. The defaults createAppConfig picks --------------------------------------------------

  await check('a bare launch on pipes, outside a container, serves stdio only on 127.0.0.1', () => {
    const launched = bareLaunchConfig();
    assert.equal(launched.isTTY, false, 'the child must see a pipe, as an MCP client gives it');
    assert.deepEqual(launched.modes, ['stdio'], 'a stdio launch must not also open HTTP');
    assert.equal(launched.host, '127.0.0.1');
  });

  await check('in process, without a terminal: stdio only', () => {
    const config = withTerminal(false, () => withEnv({}, () => createAppConfig()));
    assert.deepEqual(config.transportModes, ['stdio']);
    assert.equal(config.host, '127.0.0.1');
  });

  await check('in process, from a terminal: stdio only, as before', () => {
    const config = withTerminal(true, () => withEnv({}, () => createAppConfig()));
    assert.deepEqual(config.transportModes, ['stdio']);
  });

  await check('a container still defaults to http,amqp on 0.0.0.0', () => {
    for (const marker of [
      { DOCKER_CONTAINER: 'true' },
      { KUBERNETES_SERVICE_HOST: '10.0.0.1' },
      { container: 'podman' },
    ]) {
      const config = withTerminal(false, () => withEnv(marker, () => createAppConfig()));
      const label = JSON.stringify(marker);
      assert.deepEqual(config.transportModes, ['http', 'amqp'], `${label}: transports`);
      assert.equal(config.host, '0.0.0.0', `${label}: host`);
    }
  });

  await check('an explicit TRANSPORT_MODE and HTTP_HOST are used as given, in a container or not', () => {
    for (const marker of [{}, { DOCKER_CONTAINER: 'true' }]) {
      const config = withTerminal(false, () =>
        withEnv({ ...marker, TRANSPORT_MODE: 'stdio,http', HTTP_HOST: '0.0.0.0' }, () => createAppConfig()),
      );
      assert.deepEqual(config.transportModes, ['stdio', 'http']);
      assert.equal(config.host, '0.0.0.0');
    }
    const launched = bareLaunchConfig({ TRANSPORT_MODE: 'http', HTTP_HOST: '192.0.2.10' });
    assert.deepEqual(launched.modes, ['http']);
    assert.equal(launched.host, '192.0.2.10');
  });

  await check('determineEnabledTransports falls back to stdio outside a container', () => {
    const environment = { isContainer: false, isInteractive: false, nodeEnv: 'test' };
    assert.deepEqual(determineEnabledTransports({ transportModes: [] }, environment), ['stdio']);
    assert.deepEqual(determineEnabledTransports({ transportModes: [] }, { ...environment, isContainer: true }), [
      'http',
      'amqp',
    ]);
  });

  // --- 4. Parsing the two lists -------------------------------------------------------------------

  await check('HTTP_ALLOWED_HOSTS and HTTP_ALLOWED_ORIGINS parse, normalise and default to unset', () => {
    const unset = withEnv({}, () => createAppConfig());
    assert.equal(unset.allowedHosts, null);
    assert.equal(unset.allowedOrigins, null);
    const empty = withEnv({ HTTP_ALLOWED_HOSTS: ' ', HTTP_ALLOWED_ORIGINS: '' }, () => createAppConfig());
    assert.equal(empty.allowedHosts, null, 'empty means unset, not an empty list');
    assert.equal(empty.allowedOrigins, null);
    const set = withEnv(
      {
        HTTP_ALLOWED_HOSTS: ' MCP.Example.com , ::1,localhost ',
        HTTP_ALLOWED_ORIGINS: 'https://App.Example.com, http://dev.example:8080/',
      },
      () => createAppConfig(),
    );
    assert.deepEqual(set.allowedHosts, ['mcp.example.com', '[::1]', 'localhost']);
    assert.deepEqual(set.allowedOrigins, ['https://app.example.com', 'http://dev.example:8080']);
    const off = withEnv({ HTTP_ALLOWED_HOSTS: '*', HTTP_ALLOWED_ORIGINS: 'https://a.example, *' }, () =>
      createAppConfig(),
    );
    assert.deepEqual(off.allowedHosts, ['*']);
    assert.deepEqual(off.allowedOrigins, ['*']);
  });

  await check('a malformed list entry stops the boot, naming the variable', () => {
    for (const bad of ['mcp.example.com:443', 'https://mcp.example.com', '*.example.com', 'a b', ',', ' , ']) {
      assert.throws(
        () => withEnv({ HTTP_ALLOWED_HOSTS: bad }, () => createAppConfig()),
        /HTTP_ALLOWED_HOSTS/,
        `HTTP_ALLOWED_HOSTS=${bad} must be refused`,
      );
    }
    for (const bad of [
      'app.example.com',
      'ftp://app.example.com',
      'https://app.example.com/path',
      'null',
      'https://*.example.com',
      ',',
    ]) {
      assert.throws(
        () => withEnv({ HTTP_ALLOWED_ORIGINS: bad }, () => createAppConfig()),
        /HTTP_ALLOWED_ORIGINS/,
        `HTTP_ALLOWED_ORIGINS=${bad} must be refused`,
      );
    }
  });

  await check('the bound address decides loopback, however HTTP_HOST spells it', () => {
    const { resolveHttpRequestValidation } = validationModule();
    const on = (host, boundAddress) => resolveHttpRequestValidation({ host, boundAddress }).allowedHosts;
    for (const [host, boundAddress] of [
      ['127.1', '127.0.0.1'],
      ['localhost', '::1'],
      ['ip6-localhost', '::1'],
      ['workstation', '127.0.1.1'],
      ['::ffff:127.0.0.1', '::ffff:127.0.0.1'],
    ]) {
      const allowed = on(host, boundAddress);
      assert.ok(Array.isArray(allowed), `HTTP_HOST=${host} bound ${boundAddress}: the Host check must be on`);
      assert.ok(allowed.includes('localhost') && allowed.includes('127.0.0.1'), `${host}: ${allowed}`);
    }
    assert.ok(on('workstation', '127.0.1.1').includes('workstation'), 'the configured name is allowed too');
    assert.ok(on('127.1', '127.0.0.1').includes('127.0.0.1'));
    for (const [host, boundAddress] of [
      ['0.0.0.0', '0.0.0.0'],
      ['::', '::'],
      ['192.0.2.10', '192.0.2.10'],
      ['127.0.0.1', '192.0.2.10'],
    ]) {
      const policy = resolveHttpRequestValidation({ host, boundAddress });
      assert.deepEqual(policy, { allowedHosts: null, allowedOrigins: null }, `${host} bound ${boundAddress}`);
    }
  });

  await check('a request before the bind is decided is refused with 503, never served unchecked', async () => {
    const { createHttpRequestValidation } = validationModule();
    const express = require('express');
    const app = express();
    const validation = createHttpRequestValidation({ host: '127.0.0.1' });
    app.use(validation.handler);
    app.get('/health', (_request, response) => response.json({ ok: true }));
    const server = http.createServer(app);
    const port = await listenEphemeral(server);
    try {
      const early = await request(port, { headers: { Host: `127.0.0.1:${port}` } });
      assert.equal(early.status, 503, `before decide: got ${early.status}`);
      validation.decide('127.0.0.1');
      assert.equal((await request(port, { headers: { Host: `127.0.0.1:${port}` } })).status, 200);
      assert.equal((await request(port, { headers: { Host: 'attacker.example' } })).status, 403);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  // --- 5. The loopback default: Host and Origin checked --------------------------------------------

  await withServer({}, async ({ port, counter, host }) => {
    await check('the default bind is loopback', () => {
      assert.equal(host, '127.0.0.1');
    });

    await check('loopback: localhost, 127.0.0.1 and [::1] are served', async () => {
      for (const name of ['127.0.0.1', 'localhost', '[::1]', 'LOCALHOST']) {
        const response = await request(port, { headers: { Host: `${name}:${port}` } });
        assert.equal(response.status, 200, `Host ${name} must be served, got ${response.status} ${response.body}`);
      }
      const response = await ping(port, { Host: `127.0.0.1:${port}` });
      assert.equal(response.status, 200, `ping over loopback must be answered, got ${response.status}`);
    });

    await check('loopback: a foreign Host is refused with 403 before the MCP layer', async () => {
      const before = counter.created;
      for (const name of ['attacker.example', 'mcp.example.com', '192.0.2.10']) {
        const health = await request(port, { headers: { Host: `${name}:${port}` } });
        assert.equal(health.status, 403, `GET /health with Host ${name} must be refused, got ${health.status}`);
        assert.equal(
          health.headers['access-control-allow-origin'],
          undefined,
          'the refusal must not carry a CORS header a page could use to read it',
        );
        const mcp = await ping(port, { Host: name });
        assert.equal(mcp.status, 403, `POST /mcp with Host ${name} must be refused, got ${mcp.status}`);
      }
      assert.equal(counter.created, before, 'a refused request must not reach the MCP server factory');
    });

    await check('loopback: a foreign Origin is refused with 403, preflight included', async () => {
      const before = counter.created;
      for (const origin of ['http://attacker.example', `http://attacker.example:${port}`, 'null']) {
        const mcp = await ping(port, { Host: `127.0.0.1:${port}`, Origin: origin });
        assert.equal(mcp.status, 403, `POST /mcp with Origin ${origin} must be refused, got ${mcp.status}`);
        const preflight = await request(port, {
          method: 'OPTIONS',
          path: '/mcp',
          headers: { Host: `127.0.0.1:${port}`, Origin: origin, 'Access-Control-Request-Method': 'POST' },
        });
        assert.equal(preflight.status, 403, `preflight from ${origin} must be refused, got ${preflight.status}`);
      }
      assert.equal(counter.created, before, 'a refused request must not reach the MCP server factory');
    });

    await check('loopback: a refused request is answered before its body is read', async () => {
      const body = '{not json';
      const send = (hostHeader) =>
        request(port, {
          method: 'POST',
          path: '/mcp',
          body,
          headers: {
            Host: hostHeader,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'Content-Length': Buffer.byteLength(body),
          },
        });
      const refused = await send('attacker.example');
      assert.equal(refused.status, 403, `a foreign Host with a bad body must get 403, got ${refused.status}`);
      const parsed = await send(`127.0.0.1:${port}`);
      assert.equal(parsed.status, 400, `a loopback Host with a bad body reaches the parser, got ${parsed.status}`);
    });

    await check('loopback: a loopback Origin on any port is served', async () => {
      for (const origin of [`http://localhost:${port + 1}`, `http://127.0.0.1:${port}`, 'https://[::1]']) {
        const mcp = await ping(port, { Host: `localhost:${port}`, Origin: origin });
        assert.equal(mcp.status, 200, `POST /mcp with Origin ${origin} must be served, got ${mcp.status}`);
      }
    });
  });

  await withServer({ HTTP_HOST: '127.0.0.1' }, async ({ port }) => {
    await check('an explicit HTTP_HOST=127.0.0.1 is checked the same way', async () => {
      assert.equal((await request(port, { headers: { Host: `127.0.0.1:${port}` } })).status, 200);
      assert.equal((await request(port, { headers: { Host: 'mcp.example.com' } })).status, 403);
    });
  });

  await withServer({ HTTP_HOST: '127.1' }, async ({ port }) => {
    await check('HTTP_HOST=127.1 binds loopback and is checked the same way', async () => {
      assert.equal((await request(port, { headers: { Host: `127.0.0.1:${port}` } })).status, 200);
      assert.equal((await request(port, { headers: { Host: `127.1:${port}` } })).status, 200);
      assert.equal((await request(port, { headers: { Host: 'attacker.example' } })).status, 403);
      const origin = await ping(port, { Host: `127.0.0.1:${port}`, Origin: 'https://a.example.com' });
      assert.equal(origin.status, 403, `a foreign Origin must be refused, got ${origin.status}`);
    });
  });

  // --- 6. An explicit non-loopback bind with no list: unchanged ------------------------------------

  await withServer({ HTTP_HOST: '0.0.0.0' }, async ({ port }) => {
    await check('0.0.0.0 without a list: a public Host and a foreign Origin are served, CORS still *', async () => {
      const health = await request(port, { headers: { Host: 'mcp.example.com' } });
      assert.equal(health.status, 200, `a proxied Host must be served as before, got ${health.status}`);
      assert.equal(health.headers['access-control-allow-origin'], '*');
      const mcp = await ping(port, { Host: 'mcp.example.com', Origin: 'https://client.example' });
      assert.equal(mcp.status, 200, `a foreign Origin must be served as before, got ${mcp.status}`);
    });
  });

  // --- 7. The lists replace the defaults; * turns a check off --------------------------------------

  await withServer({ HTTP_ALLOWED_HOSTS: 'mcp.example.com' }, async ({ port }) => {
    await check('loopback with HTTP_ALLOWED_HOSTS: the list replaces the loopback names', async () => {
      assert.equal((await request(port, { headers: { Host: 'mcp.example.com' } })).status, 200);
      assert.equal((await request(port, { headers: { Host: `127.0.0.1:${port}` } })).status, 403);
      assert.equal((await ping(port, { Host: 'mcp.example.com', Origin: 'https://mcp.example.com' })).status, 200);
      assert.equal((await ping(port, { Host: 'mcp.example.com', Origin: 'https://attacker.example' })).status, 403);
    });
  });

  await withServer({ HTTP_HOST: '0.0.0.0', HTTP_ALLOWED_ORIGINS: 'https://app.example.com' }, async ({ port }) => {
    await check('0.0.0.0 with HTTP_ALLOWED_ORIGINS: Origin checked, Host not', async () => {
      assert.equal((await ping(port, { Host: 'any.example', Origin: 'https://app.example.com' })).status, 200);
      assert.equal((await ping(port, { Host: 'any.example', Origin: 'https://other.example' })).status, 403);
      assert.equal((await ping(port, { Host: 'any.example' })).status, 200, 'no Origin header is never refused');
    });
  });

  await withServer({ HTTP_ALLOWED_HOSTS: '*' }, async ({ port }) => {
    await check('loopback with HTTP_ALLOWED_HOSTS=*: both checks off', async () => {
      assert.equal((await ping(port, { Host: 'mcp.example.com', Origin: 'https://client.example' })).status, 200);
    });
  });

  if (failures > 0) {
    console.error(`FAIL test_http_exposure_default (${failures} check(s) failed)`);
    process.exitCode = 1;
  } else {
    console.log('PASS test_http_exposure_default');
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
  done();
});
