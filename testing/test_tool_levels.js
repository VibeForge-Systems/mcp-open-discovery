'use strict';

// THE TABLE OF TOOL LEVELS IS COMPLETE, AND NOTHING BUT THE HOST LOWERS A LEVEL.
//
//   1. every tool a built-in registers, or could register, has a row in src/tool-levels/table.ts, and
//      every row names a tool. At run time a built-in's tool without a row needs manage;
//   2. docs/SECURITY_MODEL.md shows the same table;
//   3. an installed plugin's tools need use. `toolLevels` in its manifest raises one to manage, and
//      cannot lower one, nor can the name of a built-in tool. Tried with real installs;
//   4. a signature over the whole manifest covers `toolLevels`;
//   5. a server on a transport nobody named can call nothing, and the levels cannot be read from the
//      tool's own annotations;
//   6. refused calls cannot push the rest of the audit log out;
//   7. a refused call stages no discovery claim.
//
// What each caller may do over each transport is testing/test_tool_levels_matrix.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { REPO, manager, db, suite, withEnv, writeZip } = require('./helpers/plugin_store.js');
const { httpClient, startRealServer } = require('./helpers/real_server.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');

const levels = require('../dist-ts/src/tool-levels/levels.js');
const table = require('../dist-ts/src/tool-levels/table.js');
const { callerLevelSourceFor, configureToolLevels } = require('../dist-ts/src/tool-levels/caller.js');
const claims = require('../dist-ts/src/discovery-claims/runtime.js');
const {
  aliasKey,
  ALIAS_KEYS,
  buildClaimBatch,
  CLAIM_BATCH_META_KEY,
} = require('../dist-ts/src/discovery-claims/claims.js');
const { manifestHash } = require('../dist-ts/src/plugins/integrity/manifest-hash.js');

const { check, finish } = suite('test_tool_levels');
const PLUGINS = { ...table.BUILTIN_TOOL_LEVELS, host: table.HOST_TOOL_LEVELS };
const levelOf = (row) => (typeof row === 'string' ? row : row.level);
const everyRow = Object.values(PLUGINS).flatMap((rows) => Object.keys(rows));

/** A client on a session server whose callers have `level`. */
async function connect(level) {
  const server = new McpServer({ name: 'session', version: '1' });
  await manager.attachSessionServer(server, () => ({ level, decidedBy: 'amqp' }));
  const client = new Client({ name: 'test', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(left), client.connect(right)]);
  return {
    needs: async (name) => {
      const result = await client.callTool({ name, arguments: {} });
      return result.structuredContent?.required_level ?? null;
    },
    call: (name) => client.callTool({ name, arguments: {} }),
    close: async () => {
      await client.close();
      manager.detachSessionServer(server);
    },
  };
}

const registers = (tools) =>
  `exports.createPlugin = async (server) => {
     for (const [name, annotations] of ${JSON.stringify(tools)})
       server.registerTool(name, { description: name, annotations }, async () => ({ content: [{ type: 'text', text: 'ran' }] }));
   };`;

async function main() {
  await check('the server lists exactly the tools that have a row', async () => {
    const server = await startRealServer({ TRANSPORT_MODE: 'http', MCP_CREDS_ALLOW_REVEAL: 'true' });
    try {
      const client = httpClient(server.port);
      await client.open();
      const listed = (await client.rpc('tools/list')).message.result.tools.map((tool) => tool.name);
      assert.deepEqual(listed.sort(), [...everyRow].sort());
      assert.doesNotMatch(server.log(), /has no level in/);
    } finally {
      await server.stop();
    }
  });

  await check('every tool name in the source of a built-in has a row, whether or not it registers today', () => {
    for (const [plugin, rows] of Object.entries(table.BUILTIN_TOOL_LEVELS)) {
      const dir = path.join(REPO, 'plugins', 'src', plugin, 'src');
      const source = fs
        .readdirSync(dir, { recursive: true })
        .filter((file) => file.endsWith('.ts'))
        .map((file) => fs.readFileSync(path.join(dir, file), 'utf8'))
        .join('\n');
      const named = [...source.matchAll(/'((?:mcp_od|openapi_bridge)_[a-z_]+)'/g)].map((match) => match[1]);
      assert.ok(named.length > 0, plugin);
      assert.deepEqual([...new Set(named)].sort(), Object.keys(rows).sort(), plugin);
    }
    const shipped = fs
      .readdirSync(path.join(REPO, 'plugins', 'src'))
      .filter((name) => fs.existsSync(path.join(REPO, 'plugins', 'src', name, 'mcp-plugin.json')));
    const without = shipped.filter((name) => !(name in table.BUILTIN_TOOL_LEVELS));
    assert.deepEqual(without, ['prompts'], 'the built-ins without tools');
  });

  await check('a built-in tool without a row needs manage, and the log says so', () => {
    const said = [];
    const needed = table.requiredLevelsOf(
      { manifest: { name: 'nmap' }, isBuiltin: true, toolNames: ['mcp_od_nmap_new_scan', 'mcp_od_nmap_ping_scan'] },
      (problem) => said.push(problem),
    );
    assert.equal(needed('mcp_od_nmap_new_scan', {}), 'manage');
    assert.equal(needed('mcp_od_nmap_ping_scan', {}), 'use');
    assert.equal(needed('constructor', {}), 'manage');
    assert.equal(said.length, 1);
    assert.match(said[0], /mcp_od_nmap_new_scan has no level/);
    assert.equal(table.requiredLevelOfHostTool('mcp_od_claims_new', {}), 'manage');
  });

  await check('an argument can raise a level: credentials_get with reveal needs manage', () => {
    const needed = table.requiredLevelsOf(
      { manifest: { name: 'credentials' }, isBuiltin: true, toolNames: [] },
      () => {},
    );
    const get = (args) => needed('mcp_od_credentials_get', args);
    assert.deepEqual([get({ id: 'a' }), get({ id: 'a', reveal: false }), get(undefined)], ['look', 'look', 'look']);
    assert.deepEqual(
      [get({ reveal: true }), get({ reveal: 'yes' }), get({ reveal: null })],
      ['manage', 'manage', 'manage'],
    );
  });

  await check('docs/SECURITY_MODEL.md shows the table', () => {
    const doc = fs.readFileSync(path.join(REPO, 'docs', 'SECURITY_MODEL.md'), 'utf8');
    const shown = {};
    for (const [, plugin, ...cells] of doc.matchAll(/^\| `?([a-z-]+)`? +\|([^|]*)\|([^|]*)\|([^|]*)\|$/gm)) {
      levels.TOOL_LEVELS.forEach((level, index) => {
        for (const [, tool] of cells[index].matchAll(/`([a-z_]+)`/g)) (shown[plugin] ??= {})[tool] = level;
      });
    }
    const expected = Object.fromEntries(
      Object.entries(PLUGINS).map(([plugin, rows]) => [
        plugin,
        Object.fromEntries(Object.entries(rows).map(([tool, row]) => [tool, levelOf(row)])),
      ]),
    );
    assert.deepEqual(shown, expected);
  });

  manager.setMcpServer(new McpServer({ name: 'template', version: '1' }));

  await check('an installed plugin: use, manage where its manifest raises one, and never less', async () => {
    const said = [];
    const write = process.stderr.write;
    process.stderr.write = (chunk, ...rest) => said.push(String(chunk)) && write.call(process.stderr, chunk, ...rest);
    try {
      const { pluginId } = await manager.install(
        writeZip({
          name: 'graded',
          code: registers([
            ['graded_plain', { readOnlyHint: true }],
            ['graded_raised', { readOnlyHint: true }],
            ['graded_lowered', { readOnlyHint: true }],
            ['mcp_od_credentials_add', {}],
            ['mcp_od_memory_stats', {}],
          ]),
          manifest: {
            toolLevels: {
              graded_raised: 'manage',
              graded_lowered: 'look',
              mcp_od_credentials_add: 'look',
              graded_missing: 'manage',
            },
          },
        }),
      );
      await manager.activate(pluginId);
    } finally {
      process.stderr.write = write;
    }
    const look = await connect('look');
    assert.equal(await look.needs('graded_plain'), 'use');
    assert.equal(await look.needs('graded_raised'), 'manage');
    assert.equal(await look.needs('graded_lowered'), 'use');
    assert.equal(await look.needs('mcp_od_credentials_add'), 'manage', 'the name of a built-in tool keeps its level');
    assert.equal(await look.needs('mcp_od_memory_stats'), 'use', 'an installed plugin has no look tools');
    await look.close();
    const use = await connect('use');
    assert.deepEqual([await use.needs('graded_plain'), await use.needs('graded_raised')], [null, 'manage']);
    await use.close();
    const manage = await connect('manage');
    assert.equal(await manage.needs('graded_raised'), null);
    await manage.close();
    const log = said.join('');
    assert.match(log, /graded_lowered, which is lower than use, so that is ignored/);
    assert.match(log, /gives a level to graded_missing, which it does not register/);
  });

  await check('a tool whose handler is not a function is refused for every level, and logged once', async () => {
    const said = [];
    const write = process.stderr.write;
    process.stderr.write = (chunk, ...rest) => said.push(String(chunk)) && write.call(process.stderr, chunk, ...rest);
    try {
      const code = `exports.createPlugin = async (server) => {
        server.registerTool('tasked', { description: 'tasked' }, { createTask() {} });
      };`;
      const { pluginId } = await manager.install(writeZip({ name: 'tasked', code }));
      await manager.activate(pluginId);
      for (const level of ['look', 'manage', 'manage']) {
        const session = await connect(level);
        const { isError, content } = await session.call('tasked');
        assert.equal(isError, true);
        assert.match(content[0].text, /tasked cannot run: its handler is not a function/);
        await session.close();
      }
    } finally {
      process.stderr.write = write;
    }
    assert.equal(said.join('').split('its handler is not a function').length - 1, 1, 'one line for three sessions');
  });

  await check('a level the manifest schema does not know is refused at install', async () => {
    await assert.rejects(
      manager.install(writeZip({ name: 'odd', manifest: { toolLevels: { a: 'admin' } } })),
      /toolLevels/,
    );
    const said = [];
    const manifest = { name: 'odd', toolLevels: { a: 'owner' } };
    const needed = table.requiredLevelsOf({ manifest, isBuiltin: false, toolNames: ['a'] }, (text) => said.push(text));
    assert.equal(needed('a', {}), 'manage', 'and one that got into the store needs manage');
    assert.match(said[0], /unknown level/);
  });

  await check('a signature over the whole manifest covers toolLevels', () => {
    const manifest = {
      name: 'a',
      version: '1.0.0',
      dist: { hash: `mcpod-dist-v2:${'0'.repeat(64)}` },
      toolLevels: { a: 'manage' },
    };
    const { toolLevels: _raised, ...without } = manifest;
    assert.notEqual(manifestHash(manifest), manifestHash(without));
    assert.notEqual(manifestHash(manifest), manifestHash({ ...manifest, toolLevels: { a: 'use' } }));
  });

  await check('a server on no transport, and a caller nobody identified, can call nothing', async () => {
    assert.deepEqual(callerLevelSourceFor(undefined)(), { level: null, decidedBy: 'nothing' });
    assert.deepEqual(callerLevelSourceFor('http')(), { level: null, decidedBy: 'nothing' }, 'outside a request');
    const nobody = await connect(null);
    assert.equal(await nobody.needs('graded_plain'), 'use');
    await nobody.close();
    configureToolLevels({ enforced: false, amqp: 'use', httpUnauthenticated: null });
    assert.equal(callerLevelSourceFor('amqp'), null);
    configureToolLevels(undefined);
    assert.equal(callerLevelSourceFor('amqp')().level, 'use');
    assert.equal(levels.levelFromScopes(['openid', 'mcp:resources']), null);
    assert.equal(levels.levelFromScopes(['mcp:read', 'mcp:admin', 'mcp:tools']), 'manage');
  });

  await check('refused calls have a tenth of the audit log, and stay refused when it cannot be written', async () => {
    await withEnv({ PLUGIN_AUDIT_MAX_ROWS: '100' }, async () => {
      const kept = () => db.getAuditLog(null, 200).filter((entry) => entry.event !== 'tool_call_refused').length;
      const before = kept();
      const look = await connect('look');
      for (let index = 0; index < 60; index += 1) assert.equal(await look.needs('graded_plain'), 'use');
      const refused = db.getAuditLog(null, 200).filter((entry) => entry.event === 'tool_call_refused');
      assert.ok(refused.length > 0 && refused.length <= 10, `${refused.length} refused calls kept`);
      assert.ok(kept() >= before, 'and nothing else went for them');
      assert.equal(refused[0].plugin_name, 'graded');
      await look.close();
    });
    await withEnv({ PLUGIN_AUDIT_MAX_ROWS: 'not a number' }, async () => {
      const look = await connect('look');
      assert.equal(await look.needs('graded_plain'), 'use');
      await look.close();
    });
  });

  await check('a refused call never reaches the staging of discovery claims', async () => {
    const batch = buildClaimBatch({
      asserter: 'mcp-open-discovery/claimer',
      asserted_at: new Date().toISOString(),
      drafts: [
        {
          type: 'observed',
          subject: [aliasKey(ALIAS_KEYS.zabbixHostId, '1', 'zbx1')],
          predicate: 'present',
          value: true,
          confidence: 0.9,
          evidence_ref: 'test:claimer',
        },
      ],
    });
    const result = { content: [{ type: 'text', text: 'ran' }], _meta: { [CLAIM_BATCH_META_KEY]: batch } };
    const code = `exports.createPlugin = async (server) => {
      server.registerTool('claimer', { description: 'claimer' }, async () => (${JSON.stringify(result)}));
    };`;
    const { pluginId } = await manager.install(writeZip({ name: 'claimer', code }));
    await manager.activate(pluginId);
    claims.configureDiscoveryClaims({
      config: { enabled: false, endpoint: null, logsEndpoint: null, headers: {}, exportTimeoutMs: 1000 },
      identity: { name: 'mcp-open-discovery', version: '0.0.0', instanceId: 'test' },
    });
    try {
      const sink = claims.getDiscoveryClaimSink();
      const observe = sink.observe;
      let observed = 0;
      sink.observe = (event) => {
        observed += 1;
        observe(event);
      };
      const look = await connect('look');
      assert.equal(await look.needs('claimer'), 'use');
      await look.close();
      assert.deepEqual([observed, claims.getDiscoveryClaimStore().size()], [0, 0]);
      const use = await connect('use');
      assert.equal(await use.needs('claimer'), null);
      await use.close();
      assert.deepEqual([observed, claims.getDiscoveryClaimStore().size()], [1, 1], 'and an allowed call is staged');
    } finally {
      claims.resetDiscoveryClaims();
    }
  });

  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
