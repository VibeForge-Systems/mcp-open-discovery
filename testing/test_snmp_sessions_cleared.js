'use strict';

// SNMP sessions hold community strings and keys. The real server, with its shipped plugins, forgets
// them when the snmp plugin is deactivated and when the server stops. The session table is private to
// the plugin, so the test learns which Map it is when the plugin stores a session in it.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { boundPort } = require('./helpers/ephemeral.js');
const { runChecks } = require('./helpers/fake_programs.js');
const done = require('./helpers/suite-completion.js').expectCompletion('test_snmp_sessions_cleared');

const COMMUNITY = 'example-community';
const tables = new Set();
const realSet = Map.prototype.set;
Map.prototype.set = function set(key, value) {
  if (value?.options?.community === COMMUNITY) tables.add(this);
  return realSet.call(this, key, value);
};

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-snmp-sessions-'));
  Object.assign(process.env, {
    DATA_DIR: dataDir,
    PLUGIN_DB_PATH: path.join(dataDir, 'plugin_store.db'),
    PLUGINS_ROOT: path.join(dataDir, 'plugins'),
    TRANSPORT_MODE: 'http',
    HTTP_HOST: '127.0.0.1',
    HTTP_PORT: '0',
    AMQP_ENABLED: 'false',
    MCP_OD_SNMP_IN_CONTAINER: 'true',
  });
  delete process.env.REQUIRE_SIGNATURES;
  delete process.env.PLUGIN_REQUIRE_SIGNED;

  const server = require('../dist-ts/src/server.js');
  const manager = require('../dist-ts/src/plugins/plugin-manager.js');
  const transportManager = require('../dist-ts/src/transports/core/transport-manager.js');
  let managed;
  const realStart = transportManager.startConfiguredTransports;
  transportManager.startConfiguredTransports = async (...args) => {
    const started = await realStart(...args);
    managed = started.managed;
    return started;
  };

  const client = new Client({ name: 'snmp-sessions', version: '1.0.0' });
  const open = async () => {
    const result = await client.callTool({
      name: 'mcp_od_snmp_create_session',
      arguments: { host: '192.0.2.10', community: COMMUNITY },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
  };
  /** How many sessions there are, over every table the plugin has used. */
  const held = () => [...tables].reduce((total, table) => total + table.size, 0);

  try {
    await server.startServer();
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${boundPort(managed)}/mcp`)));
    const snmp = manager.list().find((plugin) => plugin.name === 'snmp');

    await runChecks('test_snmp_sessions_cleared', [
      [
        'deactivating the plugin forgets its sessions, before it is activated again',
        async () => {
          await open();
          await open();
          assert.equal(held(), 2);
          await manager.deactivate(snmp.id);
          assert.equal(held(), 0, 'sessions outlived the plugin');
          await manager.activate(snmp.id);
        },
      ],
      [
        'stopping the server forgets them too',
        async () => {
          await open();
          assert.equal(held(), 1);
          await client.close();
          await server.stopServer();
          assert.equal(held(), 0, 'sessions outlived the server');
        },
      ],
    ]);
  } finally {
    transportManager.startConfiguredTransports = realStart;
    await client.close().catch(() => undefined);
    await server.stopServer().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  done();
}

main().catch((error) => {
  console.error(error);
  done();
  process.exit(1);
});
