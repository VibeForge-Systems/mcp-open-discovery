'use strict';

// Turning ONE tool off must not mean withdrawing the ten beside it.
//
// activate/deactivate was all-or-nothing per plugin, so silencing a single risky tool meant
// deactivating its whole plugin. The SDK has always had the finer control — RegisteredTool /
// RegisteredResource / RegisteredPrompt each carry enable()/disable(), and the SDK enforces the
// flag on BOTH paths: a disabled tool is filtered out of tools/list and rejected by tools/call.
//
// THE FAILURE MODE THIS SUITE EXISTS FOR IS REPLAY. A registration handle belongs to the server
// that issued it, and every fresh application creates NEW handles that default to enabled — the
// fan-out to a live session, the replay onto a session that connects later, a re-activation. A
// gate applied only to the servers that happened to be connected at the time silently lapses for
// the next client, which is indistinguishable from it never having worked. So the database is the
// authority and it is re-applied at every apply.
//
// Asserted against real MCP clients over InMemoryTransport rather than by reading server
// internals, matching test_plugin_deactivate_unregisters:
//   1. a disabled tool leaves tools/list while every sibling stays
//   2. it is REJECTED by tools/call, not merely hidden
//   3. a session that connects AFTER the disable never sees it either
//   4. re-enabling restores it on old and new sessions alike
//   5. another plugin is untouched
//   6. the gate survives deactivate -> activate, and a restart (the row, not the handle)
//   7. resources and prompts gate the same way
//   8. a name with no row is refused instead of reporting a success that does nothing
//   9. a server that cannot honour the gate is REPORTED, not silently counted as done
//  10. a database created before is_enabled existed gains the column instead of throwing
//
// Binds no ports (in-memory transports only).

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const GATED_TOOL = 'regression_gated_tool';
const SIBLING_TOOL = 'regression_sibling_tool';
const GATED_RESOURCE = 'regression_gated_resource';
const GATED_RESOURCE_URI = 'test://regression/gated';
const GATED_PROMPT = 'regression_gated_prompt';
const OTHER_TOOL = 'regression_other_plugin_tool';

const PLUGIN_ENTRY = `module.exports.createPlugin = async (server) => {
  server.registerTool('${GATED_TOOL}', { description: 'The tool under gate.' },
    async () => ({ content: [{ type: 'text', text: 'gated-live' }] }));
  server.registerTool('${SIBLING_TOOL}', { description: 'Must never be disturbed.' },
    async () => ({ content: [{ type: 'text', text: 'sibling-live' }] }));
  server.registerResource('${GATED_RESOURCE}', '${GATED_RESOURCE_URI}', { description: 'Gateable resource.' },
    async (uri) => ({ contents: [{ uri: uri.href, text: 'resource-live' }] }));
  server.registerPrompt('${GATED_PROMPT}', { description: 'Gateable prompt.' },
    async () => ({ messages: [{ role: 'user', content: { type: 'text', text: 'prompt-live' } }] }));
};
`;

const OTHER_PLUGIN_ENTRY = `module.exports.createPlugin = async (server) => {
  server.registerTool('${OTHER_TOOL}', { description: 'Belongs to a different plugin entirely.' },
    async () => ({ content: [{ type: 'text', text: 'other-live' }] }));
};
`;

function computeDistHash(distDir) {
  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.isFile()) files.push(path.relative(distDir, fullPath).replace(/\\/g, '/'));
    }
  })(distDir);

  files.sort();
  const hash = crypto.createHash('sha256');
  for (const relPath of files) {
    hash.update(relPath);
    hash.update('\n');
    hash.update(fs.readFileSync(path.join(distDir, relPath)));
  }
  return `sha256:${hash.digest('hex')}`;
}

// FIXTURE SIGNING. A local-path install is signature-checked UNCONDITIONALLY now
// (src/plugins/plugin-manager.ts, pinned by testing/test_local_install_requires_signature.js), so
// a third-party fixture has to be signed exactly as a real third-party plugin would be. That is
// the only correct fix available: no environment variable re-opens the local path any more, and
// marking a fixture builtin would change the dist-hash check, the root resolution and the tier
// decision — silently moving the goalposts of what this suite tests.
//
// ONE EPHEMERAL KEYPAIR PER RUN, never a committed private key: nothing in this public repository
// should carry key material, and a per-run key also keeps two suites from sharing trust.
const FIXTURE_KEY_ID = 'capability-gate-fixture-key';
const fixtureKeys = crypto.generateKeyPairSync('ed25519');
const FIXTURE_PUBLIC_KEY_PEM = fixtureKeys.publicKey.export({ type: 'spki', format: 'pem' });

function signatureFor(distHash) {
  return [
    {
      alg: 'Ed25519',
      keyId: FIXTURE_KEY_ID,
      signature: crypto.sign(null, Buffer.from(distHash, 'utf8'), fixtureKeys.privateKey).toString('base64'),
    },
  ];
}

function trustFixtureKey(pluginDb) {
  pluginDb.insertTrustedKey({
    id: FIXTURE_KEY_ID,
    key_type: 'enterprise',
    algorithm: 'Ed25519',
    public_key_pem: FIXTURE_PUBLIC_KEY_PEM,
    owner: 'test fixtures',
    enterprise_id: null,
    added_at: new Date().toISOString(),
    added_by: 'test',
  });
}

async function writeFixturePlugin(rootDir, name, entrySource, capabilities) {
  const distDir = path.join(rootDir, 'dist');
  await fsp.mkdir(distDir, { recursive: true });
  await fsp.writeFile(path.join(distDir, 'index.js'), entrySource, 'utf8');
  const distHash = computeDistHash(distDir);
  await fsp.writeFile(
    path.join(rootDir, 'mcp-plugin.json'),
    JSON.stringify(
      {
        manifestVersion: '2',
        name,
        version: '1.0.0',
        entry: 'dist/index.js',
        dist: { hash: distHash },
        signatures: signatureFor(distHash),
        capabilities,
      },
      null,
      2,
    ),
    'utf8',
  );
}

// A session server whose registrations can be REMOVED but not DISABLED — the shape of the legacy
// tool()/resource()/prompt() shims and of any future SDK that drops enable/disable. Every gate
// change it receives is a no-op, so a result that counts it as honoured is lying.
function createUngateableSessionServer() {
  const registered = [];
  const handleFor = (kind, name) => {
    registered.push(`${kind}:${name}`);
    return { remove() {} };
  };
  return {
    registered,
    registerTool: (name) => handleFor('tool', name),
    registerResource: (name) => handleFor('resource', name),
    registerPrompt: (name) => handleFor('prompt', name),
  };
}

// The SDK reports a gated capability differently per path: tools/call raises McpError
// "Tool X disabled", while prompts/get and resources/read raise their own not-found style errors.
// Both mean "not served"; neither may be reported as success.
async function assertDenied(promise, message) {
  let result;
  try {
    result = await promise;
  } catch (error) {
    assert.match(
      String(error && error.message),
      /disabled|not found|unknown|invalid/i,
      `${message} (unexpected error)`,
    );
    return;
  }
  assert.equal(result.isError, true, `${message} (it succeeded instead)`);
  assert.match(JSON.stringify(result.content ?? result), /disabled|not found|unknown|invalid/i, `${message}`);
}

let failures = 0;
function ok(label) {
  console.log(`  ok ${label}`);
}

async function main() {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mcpod-gate-'));
  const dataDir = path.join(tempRoot, 'data');
  const pluginsRoot = path.join(tempRoot, 'plugins');
  const fixtureRoot = path.join(tempRoot, 'fixture');
  const otherRoot = path.join(tempRoot, 'fixture-other');

  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.mkdir(pluginsRoot, { recursive: true });
  await writeFixturePlugin(fixtureRoot, 'gate-regression', PLUGIN_ENTRY, {
    tools: [GATED_TOOL, SIBLING_TOOL],
    resources: [GATED_RESOURCE],
    prompts: [GATED_PROMPT],
  });
  await writeFixturePlugin(otherRoot, 'gate-regression-other', OTHER_PLUGIN_ENTRY, {
    tools: [OTHER_TOOL],
    resources: [],
    prompts: [],
  });

  process.env.DATA_DIR = dataDir;
  process.env.PLUGIN_DB_PATH = path.join(dataDir, 'plugin_store.db');
  process.env.PLUGINS_ROOT = pluginsRoot;
  delete process.env.REQUIRE_SIGNATURES;
  delete process.env.PLUGIN_REQUIRE_SIGNED;
  delete process.env.STRICT_CAPABILITIES;
  delete process.env.PLUGIN_STRICT_CAPABILITIES;

  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  const pluginManager = require('../dist-ts/src/plugins/plugin-manager');
  const pluginDb = require('../dist-ts/src/plugins/db/plugin-db');
  trustFixtureKey(pluginDb);

  const buildServer = (name) =>
    new McpServer(
      { name, version: '1.0.0' },
      {
        capabilities: {
          tools: { listChanged: true },
          resources: { listChanged: true },
          prompts: { listChanged: true },
        },
      },
    );

  pluginManager.setMcpServer(buildServer('gate-regression-template'));

  const sessions = [];
  const openSession = async (label) => {
    const server = buildServer(label);
    await pluginManager.attachSessionServer(server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: `${label}-client`, version: '1.0.0' }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const session = { label, server, client };
    sessions.push(session);
    return session;
  };

  const toolNames = async (s) => (await s.client.listTools()).tools.map((t) => t.name);
  const resourceNames = async (s) => (await s.client.listResources()).resources.map((r) => r.name);
  const promptNames = async (s) => (await s.client.listPrompts()).prompts.map((p) => p.name);

  // The invariant asserted after EVERY gate change: whatever happened to the gated tool, none of
  // these moved. Isolation is the point of per-capability control.
  async function assertUndisturbed(session, when) {
    assert.ok((await toolNames(session)).includes(SIBLING_TOOL), `${session.label}: sibling tool must survive ${when}`);
    const sibling = await session.client.callTool({ name: SIBLING_TOOL, arguments: {} });
    assert.equal(sibling.content[0].text, 'sibling-live', `${session.label}: sibling must stay callable ${when}`);
    assert.ok(
      (await toolNames(session)).includes(OTHER_TOOL),
      `${session.label}: the other plugin must survive ${when}`,
    );
    const other = await session.client.callTool({ name: OTHER_TOOL, arguments: {} });
    assert.equal(other.content[0].text, 'other-live', `${session.label}: the other plugin must stay callable ${when}`);
  }

  async function assertToolServed(session, when) {
    assert.ok((await toolNames(session)).includes(GATED_TOOL), `${session.label}: gated tool must be listed ${when}`);
    const called = await session.client.callTool({ name: GATED_TOOL, arguments: {} });
    assert.equal(called.content[0].text, 'gated-live', `${session.label}: gated tool must be callable ${when}`);
    await assertUndisturbed(session, when);
  }

  async function assertToolGated(session, when) {
    assert.ok(
      !(await toolNames(session)).includes(GATED_TOOL),
      `${session.label}: gated tool must leave tools/list ${when}`,
    );
    // Listing is the advertisement; callability is the exposure. Hidden-but-invocable is not off.
    await assertDenied(
      session.client.callTool({ name: GATED_TOOL, arguments: {} }),
      `${session.label}: calling the gated tool must fail ${when}`,
    );
    await assertUndisturbed(session, when);
  }

  const installed = await pluginManager.install(fixtureRoot, { actor: 'gate_regression' });
  const pluginId = installed.pluginId;
  const otherInstalled = await pluginManager.install(otherRoot, { actor: 'gate_regression' });
  await pluginManager.activate(pluginId, { actor: 'gate_regression' });
  await pluginManager.activate(otherInstalled.pluginId, { actor: 'gate_regression' });

  const early = await openSession('session-early');
  await assertToolServed(early, 'before any gate change');
  ok('baseline: every capability is served before anything is gated');

  // ---- 1 & 2: disable removes it from the list AND refuses the call ------------------------
  const disabled = await pluginManager.setCapabilityEnabled(pluginId, 'tool', GATED_TOOL, false, {
    actor: 'gate_regression',
  });
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.gateFailures, [], 'every live server should have honoured the gate');
  assert.deepEqual(disabled.disabled.tools, [GATED_TOOL], 'the result must report the plugin-wide disabled set');
  // Exactly two: the template and the single session open at this point. The template is counted
  // because registrationTargets() includes it — no client is ever served FROM the template (it is
  // never connected to a transport, and every session replays from the captured set rather than
  // from its handles), but leaving it out of step with the database would make it the one target
  // whose registration state disagrees with every other.
  assert.equal(
    disabled.registrationsGated,
    2,
    `template + session-early should both toggle; got ${disabled.registrationsGated}`,
  );
  await assertToolGated(early, 'after disabling it');
  ok('a disabled tool leaves tools/list, refuses tools/call, and disturbs nothing else');

  // ---- 3: the replay path — a session that connects AFTER the disable ----------------------
  // This is the one that silently regressed if the gate lived only on live handles.
  const late = await openSession('session-late');
  await assertToolGated(late, 'on a session that connected after the disable');
  ok('a session connecting after the disable never receives the tool (replay honours the gate)');

  // ---- 6a: the gate survives a deactivate/activate cycle -----------------------------------
  await pluginManager.deactivate(pluginId, { actor: 'gate_regression' });
  await pluginManager.activate(pluginId, { actor: 'gate_regression' });
  for (const session of sessions) {
    await assertToolGated(session, 'after a deactivate/activate cycle');
  }
  const afterCycle = await openSession('session-after-cycle');
  await assertToolGated(afterCycle, 'on a session that connected after the reactivation');
  ok('the gate survives a full deactivate/activate cycle, on old and new sessions');

  // ---- 4: re-enabling restores it everywhere ------------------------------------------------
  const enabled = await pluginManager.setCapabilityEnabled(pluginId, 'tool', GATED_TOOL, true, {
    actor: 'gate_regression',
  });
  assert.equal(enabled.enabled, true);
  assert.deepEqual(enabled.disabled.tools, [], 'nothing should remain disabled');
  for (const session of sessions) {
    await assertToolServed(session, 'after re-enabling');
  }
  const afterEnable = await openSession('session-after-enable');
  await assertToolServed(afterEnable, 'on a session that connected after the re-enable');
  ok('re-enabling restores the tool on existing sessions and on later ones');

  // ---- 7: resources and prompts gate the same way ------------------------------------------
  await pluginManager.setCapabilityEnabled(pluginId, 'resource', GATED_RESOURCE, false, { actor: 'gate_regression' });
  await pluginManager.setCapabilityEnabled(pluginId, 'prompt', GATED_PROMPT, false, { actor: 'gate_regression' });
  const afterOthers = await openSession('session-after-other-kinds');
  for (const session of [early, afterOthers]) {
    assert.ok(!(await resourceNames(session)).includes(GATED_RESOURCE), `${session.label}: resource must be gated`);
    assert.ok(!(await promptNames(session)).includes(GATED_PROMPT), `${session.label}: prompt must be gated`);
    await assertDenied(
      session.client.readResource({ uri: GATED_RESOURCE_URI }),
      `${session.label}: reading a gated resource must fail`,
    );
    await assertDenied(
      session.client.getPrompt({ name: GATED_PROMPT }),
      `${session.label}: getting a gated prompt must fail`,
    );
    // The tool was re-enabled above and must not have been dragged off by gating other kinds.
    await assertToolServed(session, 'while a resource and a prompt are gated');
  }
  const mixed = pluginDb.getDisabledCapabilities(pluginId);
  assert.deepEqual(mixed, { tools: [], resources: [GATED_RESOURCE], prompts: [GATED_PROMPT] });
  await pluginManager.setCapabilityEnabled(pluginId, 'resource', GATED_RESOURCE, true, { actor: 'gate_regression' });
  await pluginManager.setCapabilityEnabled(pluginId, 'prompt', GATED_PROMPT, true, { actor: 'gate_regression' });
  ok('resources and prompts gate independently of tools and of each other');

  // ---- 8: a name with no row is refused ------------------------------------------------------
  // Every other write in plugin-db is `WHERE plugin_id = ?`, wholesale. A per-row setter that
  // matched nothing would report exactly what a real disable reports, leaving the tool live and
  // the operator certain it was off.
  await assert.rejects(
    () => pluginManager.setCapabilityEnabled(pluginId, 'tool', 'regression_typo_tool', false, {}),
    /not registered by/,
    'a name this plugin does not serve must be refused, not silently recorded',
  );
  await assert.rejects(
    () => pluginManager.setCapabilityEnabled('no-such-plugin@1.0.0', 'tool', GATED_TOOL, false, {}),
    /Plugin not found/,
  );
  await assertToolServed(early, 'after a refused gate change');
  ok('a name with no row, and an unknown plugin, are refused instead of reported as done');

  // ---- 9: a server that cannot honour the gate is reported -----------------------------------
  const ungateable = createUngateableSessionServer();
  await pluginManager.deactivate(pluginId, { actor: 'gate_regression' });
  await pluginManager.attachSessionServer(ungateable);
  await pluginManager.activate(pluginId, { actor: 'gate_regression' });
  assert.ok(ungateable.registered.includes(`tool:${GATED_TOOL}`), 'guard: the ungateable session must hold the tool');

  const partial = await pluginManager.setCapabilityEnabled(pluginId, 'tool', GATED_TOOL, false, {
    actor: 'gate_regression',
  });
  assert.equal(partial.enabled, false, 'the row is still written — the operator decision is recorded');
  assert.equal(
    partial.gateFailures.length,
    1,
    `the ungateable target must be named; got ${JSON.stringify(partial.gateFailures)}`,
  );
  assert.equal(partial.gateFailures[0].kind, 'tool');
  assert.equal(partial.gateFailures[0].name, GATED_TOOL);
  assert.match(
    partial.gateFailures[0].error,
    /disable\(\)/,
    'the report must say WHY, not just that something happened',
  );
  assert.match(partial.gateFailures[0].error, /still serving/i, 'the report must say the capability is still exposed');
  // The targets that CAN honour it still must.
  for (const session of sessions) {
    await assertToolGated(session, 'when another session could not honour the gate');
  }
  ok('a target that cannot honour the gate is reported, and does not spare the others');

  pluginManager.detachSessionServer(ungateable);

  // ---- counts stop claiming a gated tool is served -------------------------------------------
  // The same class of defect PR #34 fixed: a number that looks measured but is stale.
  assert.ok(
    !pluginDb.getActiveToolNames().includes(GATED_TOOL),
    'getActiveToolNames feeds the /health tool count and must not report a gated tool as served',
  );
  assert.ok(pluginDb.getActiveToolNames().includes(SIBLING_TOOL), 'its siblings must still be counted');
  ok('the served-capability counts exclude a gated tool');

  for (const session of sessions) {
    await session.client.close();
    await session.server.close();
    pluginManager.detachSessionServer(session.server);
  }

  // ---- 6b & 10: the row is the authority, and an old database gains the column ---------------
  // Two things at once, both about a RESTART. The gate has to be a row rather than a handle, and
  // the column has to exist on a database created before it did: schema.sql is all CREATE TABLE
  // IF NOT EXISTS, which is a no-op against an existing table, so an upgraded server would read
  // is_enabled off a three-column table and take the plugin subsystem down on boot.
  assert.deepEqual(pluginDb.getDisabledCapabilities(pluginId).tools, [GATED_TOOL], 'the gate persisted as a row');
  pluginDb.closeDb();

  const legacyDir = path.join(tempRoot, 'legacy');
  await fsp.mkdir(legacyDir, { recursive: true });
  const legacyDbPath = path.join(legacyDir, 'plugin_store.db');
  const Database = require('better-sqlite3');
  const legacy = new Database(legacyDbPath);
  // The pre-gate shape, exactly: no is_enabled anywhere.
  legacy.exec(`
    CREATE TABLE plugin_tools (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plugin_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      tool_title TEXT,
      is_active INTEGER NOT NULL DEFAULT 0,
      UNIQUE(plugin_id, tool_name)
    );
    INSERT INTO plugin_tools (plugin_id, tool_name, is_active) VALUES ('legacy@1.0.0', 'legacy_tool', 1);
  `);
  legacy.close();

  process.env.PLUGIN_DB_PATH = legacyDbPath;
  const distDb = path.join(__dirname, '..', 'dist-ts', 'src', 'plugins', 'db');
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(path.resolve(distDb) + path.sep)) delete require.cache[key];
  }
  const upgraded = require(path.join(distDb, 'plugin-db.js'));
  assert.deepEqual(
    upgraded.getActiveToolNames(),
    ['legacy_tool'],
    'an upgraded database must read is_enabled, and its existing rows must default to SERVED',
  );
  assert.equal(upgraded.setCapabilityRowEnabled('legacy@1.0.0', 'tool', 'legacy_tool', false), true);
  assert.deepEqual(upgraded.getActiveToolNames(), [], 'the migrated column must actually gate');
  upgraded.closeDb();
  ok('a database created before the gate column gains it, with existing rows defaulting to served');

  await fsp.rm(tempRoot, { recursive: true, force: true });

  if (failures > 0) {
    console.error(`FAIL test_capability_enable_disable (${failures} failed)`);
    process.exit(1);
  }
  console.log('PASS test_capability_enable_disable');
}

main().catch((error) => {
  console.error('FAIL test_capability_enable_disable');
  console.error(error);
  process.exit(1);
});
