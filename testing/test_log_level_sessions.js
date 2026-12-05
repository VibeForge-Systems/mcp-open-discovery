'use strict';

// A SESSION'S LOG LEVEL LIVES AS LONG AS THE SESSION, AND ONLY THE TRANSPORT NAMES THE SESSION.
//
// The per-session level map in src/runtime/logging.ts was never pruned, and its key came from
// request.params._meta.sessionId, which the client writes. So a session's entry outlived the
// session, a client could add an entry per request by naming a new id each time, and a client could
// set another session's level by naming that session's id.
//
// Asserted over real HTTP sessions against the real transport stack:
//   1. a session that sets its level holds one entry, keyed by its transport session id;
//   2. the entry is removed when the session is deleted, and every entry when the transport stops;
//   3. a `_meta.sessionId` the client invents adds no entry;
//   4. a `_meta.sessionId` naming another session does not change that session's level.
//
// Binds only a kernel-assigned port (see helpers/ephemeral).

const assert = require('node:assert/strict');

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { EmptyResultSchema, SetLevelRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const {
  startConfiguredTransports,
  stopConfiguredTransports,
} = require('../dist-ts/src/transports/core/transport-manager.js');
const logging = require('../dist-ts/src/runtime/logging.js');
const { boundPort } = require('./helpers/ephemeral');
const { expectCompletion } = require('./helpers/suite-completion');

const done = expectCompletion('test_log_level_sessions');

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
    nodeEnv: 'test',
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

/** What createSessionServer builds, minus the plugins: a server that answers logging/setLevel. */
const factory = {
  async create() {
    const server = new McpServer({ name: 'log-level-sessions', version: '1.0.0' }, { capabilities: { logging: {} } });
    server.server.setRequestHandler(SetLevelRequestSchema, logging.createSetLevelHandler());
    return server;
  },
  release() {},
};

async function connect(port) {
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
  const client = new Client({ name: 'log-level-client', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  assert.ok(transport.sessionId, 'the server must assign a session id');
  return { client, transport, sessionId: transport.sessionId };
}

async function disconnect(session) {
  await session.transport.terminateSession();
  await session.client.close();
}

/** Wait for a server-side close, which the DELETE response can beat by a tick. */
async function until(predicate, what) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function main() {
  const { managed } = await startConfiguredTransports(factory, makeConfig(), {});
  const open = [];
  try {
    const port = boundPort(managed);
    const first = await connect(port);
    open.push(first);
    const second = await connect(port);
    open.push(second);

    await check('CONTROL: no session holds a level before any sets one', () => {
      assert.equal(logging.sessionLevelCount(), 0);
    });

    await check('a session that sets its level holds one entry, under its transport session id', async () => {
      await first.client.setLoggingLevel('error');
      assert.equal(logging.sessionLevelCount(), 1);
      assert.equal(logging.getSessionLevel(first.sessionId), 'error');
    });

    await check('an invented _meta.sessionId adds no entry', async () => {
      for (let index = 0; index < 25; index += 1) {
        await second.client.request(
          { method: 'logging/setLevel', params: { level: 'warning', _meta: { sessionId: `invented-${index}` } } },
          EmptyResultSchema,
        );
      }
      assert.equal(logging.sessionLevelCount(), 2, 'one entry each for the two real sessions, and no more');
      assert.equal(logging.getSessionLevel('invented-0'), logging.getDefaultLevel());
      assert.equal(logging.getSessionLevel(second.sessionId), 'warning');
    });

    await check("a _meta.sessionId naming another session leaves that session's level alone", async () => {
      await second.client.request(
        { method: 'logging/setLevel', params: { level: 'debug', _meta: { sessionId: first.sessionId } } },
        EmptyResultSchema,
      );
      assert.equal(logging.getSessionLevel(first.sessionId), 'error');
      assert.equal(logging.getSessionLevel(second.sessionId), 'debug');
    });

    await check("deleting a session removes its entry and keeps the other session's", async () => {
      await disconnect(first);
      open.splice(open.indexOf(first), 1);
      await until(() => logging.sessionLevelCount() === 1, 'the closed session to lose its entry');
      assert.equal(logging.getSessionLevel(second.sessionId), 'debug');
    });

    await check('stopping the transport removes every entry', async () => {
      await stopConfiguredTransports(managed);
      assert.equal(logging.sessionLevelCount(), 0);
    });
  } finally {
    for (const session of open) await session.client.close().catch(() => undefined);
    await stopConfiguredTransports(managed).catch(() => undefined);
  }

  if (failures > 0) {
    console.error(`FAIL test_log_level_sessions (${failures} check(s) failed)`);
    done();
    process.exit(1);
  }
  console.log('PASS test_log_level_sessions');
  done();
}

main().catch((error) => {
  console.error('FAIL test_log_level_sessions (suite error)', error instanceof Error ? error.stack : error);
  done();
  process.exit(1);
});
