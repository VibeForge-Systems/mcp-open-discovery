'use strict';

// AN ERROR THAT REACHES EXPRESS IS ANSWERED AS A JSON-RPC ERROR, WITH NO STACK TRACE.
//
// Express's own final handler answers with an HTML page, and outside NODE_ENV=production that page
// carries the error's stack. NODE_ENV defaults to development, and docker/compose.yml passes that
// default through, so a body that was not valid JSON got the stack back on a default deployment.
//
// Run with NODE_ENV=development, the default, over a real socket against the real transport:
//   1. CONTROL: a bare Express app here does send the stack, so the checks below mean something;
//   2. a body that does not parse is answered 400 with JSON-RPC -32700;
//   3. an unknown Content-Encoding is answered 415, and a body over the limit 413, each -32600;
//   4. an error a route raises is answered 500 with -32603 and logged once, without its stack;
//   5. no answer carries a stack frame, an error class name or a path from this host.
//
// Binds only kernel-assigned ports (see helpers/ephemeral).

process.env.NODE_ENV = 'development';

const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const express = require('express');

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const {
  startConfiguredTransports,
  stopConfiguredTransports,
} = require('../dist-ts/src/transports/core/transport-manager.js');
const { answerUnhandledError } = require('../dist-ts/src/transports/core/streamable-http-transport.js');
const { boundPort, listenEphemeral } = require('./helpers/ephemeral');
const { expectCompletion } = require('./helpers/suite-completion');

const done = expectCompletion('test_http_error_responses');
const REPO = path.resolve(__dirname, '..');
// Express's JSON limit in setupCors().
const BODY_LIMIT_BYTES = 10 * 1024 * 1024;
// A stack frame as plain text, or as Express's HTML page writes it (`<br> &nbsp; &nbsp;at …`).
const STACK_FRAME = /(?:\n\s+|&nbsp;)at \S/;

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

function makeConfig() {
  return {
    nodeEnv: 'development',
    transportModes: ['http'],
    port: 0,
    host: '127.0.0.1',
    pluginsRoot: './plugins',
    dataDir: './data',
    logLevel: 'error',
    oauth: {
      enabled: false,
      realm: 'test',
      protectedEndpoints: ['/mcp'],
      supportedScopes: ['mcp:read'],
      authorizationServer: null,
      introspectionEndpoint: null,
      clientId: null,
      clientSecret: null,
      resourceServerUri: 'http://127.0.0.1',
      tokenCacheTtl: 300,
      requireHttps: false,
    },
  };
}

/** POST raw bytes and collect the answer. A write the server stopped reading is not an error here. */
function send(port, body, headers = {}, requestPath = '/mcp') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method: 'POST',
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Content-Length': Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          resolve({ statusCode: res.statusCode, contentType: String(res.headers['content-type'] ?? ''), body: data });
          req.destroy();
        });
      },
    );
    req.on('error', (error) => {
      if (error.code !== 'EPIPE' && error.code !== 'ECONNRESET') reject(error);
    });
    req.end(body);
  });
}

/** What no error answer may carry. */
function assertNoStack(body) {
  assert.doesNotMatch(body, STACK_FRAME, 'a stack frame');
  assert.doesNotMatch(body, /SyntaxError|TypeError|PayloadTooLargeError|UnsupportedMediaTypeError/, 'an error class');
  assert.doesNotMatch(body, /node_modules/, 'a module path');
  assert.ok(!body.includes(REPO), 'the app root');
  assert.doesNotMatch(body, /<html|<pre>/i, 'an HTML error page');
}

async function captureStderr(fn) {
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = function capture(chunk, ...rest) {
    written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    const callback = rest.find((arg) => typeof arg === 'function');
    if (callback) callback();
    return true;
  };
  try {
    return { value: await fn(), stderr: written.join('') };
  } finally {
    process.stderr.write = original;
  }
}

async function main() {
  // 1. CONTROL: what Express answers on its own, in this environment.
  await check('CONTROL: a bare Express app sends the stack for a body that does not parse', async () => {
    const bare = express();
    bare.use(express.json());
    bare.post('/mcp', (_request, response) => response.json({}));
    const server = http.createServer(bare);
    const port = await listenEphemeral(server);
    try {
      const answer = await send(port, '{"jsonrpc":');
      assert.equal(answer.statusCode, 400);
      assert.match(answer.body, /SyntaxError/);
      assert.match(answer.body, STACK_FRAME);
      assert.match(answer.body, /node_modules/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  const factory = {
    async create() {
      return new McpServer({ name: 'http-error-responses', version: '1.0.0' });
    },
    release() {},
  };
  const { managed } = await startConfiguredTransports(factory, makeConfig(), {});
  try {
    const port = boundPort(managed);

    await check('a body that does not parse is answered 400 with JSON-RPC -32700 and no stack', async () => {
      const answer = await send(port, '{"jsonrpc": "2.0", "method": ');
      assert.equal(answer.statusCode, 400);
      assert.match(answer.contentType, /^application\/json/);
      assert.deepEqual(JSON.parse(answer.body), {
        jsonrpc: '2.0',
        error: { code: -32700, message: 'Parse error' },
        id: null,
      });
      assertNoStack(answer.body);
    });

    await check('an unknown Content-Encoding is answered 415 with JSON-RPC -32600 and no stack', async () => {
      const answer = await send(port, '{}', { 'Content-Encoding': 'not-an-encoding' });
      assert.equal(answer.statusCode, 415);
      assert.deepEqual(JSON.parse(answer.body).error, { code: -32600, message: 'Unsupported request body encoding' });
      assertNoStack(answer.body);
    });

    await check('a body over the 10 MB limit is answered 413 with JSON-RPC -32600 and no stack', async () => {
      const answer = await send(port, `"${'a'.repeat(BODY_LIMIT_BYTES)}"`);
      assert.equal(answer.statusCode, 413);
      assert.deepEqual(JSON.parse(answer.body).error, { code: -32600, message: 'Request body too large' });
      assertNoStack(answer.body);
    });

    await check('CONTROL: a valid one-shot request is still answered', async () => {
      const answer = await send(port, JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }));
      assert.equal(answer.statusCode, 200, answer.body.slice(0, 200));
    });
  } finally {
    await stopConfiguredTransports(managed);
  }

  // 4. A route that throws, behind the transport's own final handler.
  await check(
    'an error a route raises is answered 500 with JSON-RPC -32603, logged once without its stack',
    async () => {
      const app = express();
      app.post('/boom', () => {
        throw new Error('route exploded on purpose');
      });
      app.use(answerUnhandledError);
      const server = http.createServer(app);
      const port = await listenEphemeral(server);
      try {
        const { value: answer, stderr } = await captureStderr(() => send(port, '{}', {}, '/boom'));
        assert.equal(answer.statusCode, 500);
        assert.deepEqual(JSON.parse(answer.body), {
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
        assertNoStack(answer.body);
        assert.ok(!answer.body.includes('route exploded'), 'the error message must not reach the client');
        const lines = stderr.split('\n').filter((line) => line.includes('Unhandled HTTP request error'));
        assert.equal(lines.length, 1, `expected one log line, got:\n${stderr}`);
        assert.match(lines[0], /route exploded on purpose/);
        assert.doesNotMatch(stderr, STACK_FRAME, 'the log line must not carry the stack');
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    },
  );

  if (failures > 0) {
    console.error(`FAIL test_http_error_responses (${failures} check(s) failed)`);
    done();
    process.exit(1);
  }
  console.log('PASS test_http_error_responses');
  done();
}

main().catch((error) => {
  console.error('FAIL test_http_error_responses (suite error)', error instanceof Error ? error.stack : error);
  done();
  process.exit(1);
});
