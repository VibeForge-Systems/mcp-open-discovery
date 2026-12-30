'use strict';

// update() must move a host-tier plugin to a new version that registers the SAME names, and an
// update that fails must leave the server serving what it served before.
//
// The defect this guards, measured on the live server on 2026-10-25 (prometheus 1.0.0 -> 1.0.1):
// updateInner installed the new version with autoActivate BEFORE deactivating the old one. Both
// versions register the same tool, resource and prompt names on the same template and session
// servers, so the SDK refused the first of them ("Tool prometheus_query is already registered").
// The update threw half way through:
//   - the new row said 'active' with nothing registered, because install() writes the row 'active'
//     before it activates;
//   - the old row said 'updating' while its registrations went on serving;
//   - nothing was reclaimed.
// The update cases in test_install_root_sweep.js never saw it, because their fixtures register no
// tools at all.
//
// Asserted against real MCP clients over InMemoryTransport:
//   1. v1 -> v2 with identical names: every connected session, and one that attaches afterwards,
//      gets v2's answers. v2 is 'active' and v1 'inactive'.
//   2. a source that fails to install: v2 keeps serving and is 'active' again, not 'updating'.
//   3. a v3 that throws while activating: update() rejects, v2 is serving and 'active' again, and v3
//      is removed rather than left behind as the newest row of the name.
//   4. install(autoActivate) of a plugin whose activation throws records 'installed', not 'active'.
//   5. an unsigned network v4, which must wait for manual review: update() refuses to swap, v2
//      keeps serving, and v4 is left installed but not 'active'. The old order withdrew v2 here
//      and activated nothing.
//   6. install(autoActivate) of an unsigned network plugin that awaits review records 'installed'.
//      The row used to be written 'active' and then never activated.
//   7. with v4 still awaiting review as the NEWEST row of the name, an update to v5 replaces v2,
//      the version actually serving, and not v4.
//
// Binds one loopback port, for cases 5 and 6.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const AdmZip = require('adm-zip');
const { LOOPBACK_DOWNLOADS } = require('./helpers/loopback_downloads.js');

const PLUGIN_NAME = 'update-probe';
const TOOL_NAME = 'update_probe_version';
const RESOURCE_NAME = 'update_probe_resource';
const RESOURCE_URI = 'test://update-probe/version';
const PROMPT_NAME = 'update_probe_prompt';
const CAPABILITIES = { tools: [TOOL_NAME], resources: [RESOURCE_NAME], prompts: [PROMPT_NAME] };

// Every version answers all three capabilities with its own version string, so a client can tell
// which version is serving it without looking at any server internals.
function entryFor(version, { throwAfterTool = false } = {}) {
  return `module.exports.createPlugin = async (server) => {
  server.registerTool(
    '${TOOL_NAME}',
    { description: 'Reports which version of the plugin is serving.' },
    async () => ({ content: [{ type: 'text', text: '${version}' }] }),
  );
  ${throwAfterTool ? "throw new Error('v" + version + " refuses to start');" : ''}
  server.registerResource(
    '${RESOURCE_NAME}',
    '${RESOURCE_URI}',
    { description: 'Reports which version of the plugin is serving.' },
    async (uri) => ({ contents: [{ uri: uri.href, text: '${version}' }] }),
  );
  server.registerPrompt(
    '${PROMPT_NAME}',
    { description: 'Reports which version of the plugin is serving.' },
    async () => ({ messages: [{ role: 'user', content: { type: 'text', text: '${version}' } }] }),
  );
};
`;
}

const distHashV2 = require('./helpers/dist_hash_v2.js');

// mcpod-dist-v2 of a { relPath: text } map, by the core itself (testing/helpers/dist_hash_v2.js).
// The independent check on the core is testing/test_dist_hash_v2_parity.js.
function distHashOf(files) {
  return distHashV2.distHashOfFiles(Object.entries(files).map(([rel, content]) => ({ rel, content })));
}

// One ephemeral keypair per run, trusted only by this run's throwaway store. A second key that is
// never trusted gives the install-failure case a real signature that does not verify.
const FIXTURE_KEY_ID = 'update-fixture-key';
const fixtureKeys = crypto.generateKeyPairSync('ed25519');
const untrustedKeys = crypto.generateKeyPairSync('ed25519');

function signaturesFor(distHash, keys) {
  return [
    {
      alg: 'Ed25519',
      keyId: FIXTURE_KEY_ID,
      signature: crypto.sign(null, Buffer.from(distHash, 'utf8'), keys.privateKey).toString('base64'),
    },
  ];
}

function manifestFor(name, version, files, capabilities, keys) {
  const distHash = distHashOf(files);
  return {
    manifestVersion: '2',
    name,
    version,
    entry: 'dist/index.js',
    dist: { hash: distHash },
    ...(keys ? { signatures: signaturesFor(distHash, keys) } : {}),
    capabilities,
  };
}

async function writeFixtureDir(rootDir, name, version, entrySource, capabilities, keys = fixtureKeys) {
  const files = { 'index.js': entrySource };
  await fsp.mkdir(path.join(rootDir, 'dist'), { recursive: true });
  await fsp.writeFile(path.join(rootDir, 'dist', 'index.js'), entrySource, 'utf8');
  const manifest = manifestFor(name, version, files, capabilities, keys);
  await fsp.writeFile(path.join(rootDir, 'mcp-plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return rootDir;
}

function unsignedZip(name, version, entrySource, capabilities) {
  const zip = new AdmZip();
  zip.addFile('dist/index.js', Buffer.from(entrySource, 'utf8'));
  const manifest = manifestFor(name, version, { 'index.js': entrySource }, capabilities, null);
  zip.addFile('mcp-plugin.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
  return zip.toBuffer();
}

function serveZips(bodies) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const body = bodies[req.url];
      if (!body) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(body.length) });
      res.end(body);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mcpod-update-'));
  const dataDir = path.join(tempRoot, 'data');
  const pluginsRoot = path.join(tempRoot, 'plugins');
  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.mkdir(pluginsRoot, { recursive: true });

  const v1 = await writeFixtureDir(path.join(tempRoot, 'v1'), PLUGIN_NAME, '1.0.0', entryFor('1.0.0'), CAPABILITIES);
  const v2 = await writeFixtureDir(path.join(tempRoot, 'v2'), PLUGIN_NAME, '2.0.0', entryFor('2.0.0'), CAPABILITIES);
  const v3 = await writeFixtureDir(
    path.join(tempRoot, 'v3'),
    PLUGIN_NAME,
    '3.0.0',
    entryFor('3.0.0', { throwAfterTool: true }),
    CAPABILITIES,
  );
  const badSignature = await writeFixtureDir(
    path.join(tempRoot, 'v9-bad-signature'),
    PLUGIN_NAME,
    '9.0.0',
    entryFor('9.0.0'),
    CAPABILITIES,
    untrustedKeys,
  );
  // Another plugin that wants the probe's tool name. Its activation can only ever fail.
  const collider = await writeFixtureDir(
    path.join(tempRoot, 'collider'),
    'update-collider',
    '1.0.0',
    `module.exports.createPlugin = async (server) => {
  server.registerTool('${TOOL_NAME}', { description: 'Collides.' }, async () => ({ content: [{ type: 'text', text: 'collider' }] }));
};
`,
    { tools: [TOOL_NAME] },
  );

  process.env.DATA_DIR = dataDir;
  process.env.PLUGIN_DB_PATH = path.join(dataDir, 'plugin_store.db');
  process.env.PLUGINS_ROOT = pluginsRoot;
  Object.assign(process.env, LOOPBACK_DOWNLOADS);
  delete process.env.REQUIRE_SIGNATURES;
  delete process.env.PLUGIN_REQUIRE_SIGNED;
  delete process.env.PLUGIN_ALLOW_UNSIGNED_NETWORK;
  delete process.env.PLUGIN_ALLOW_NETWORK_AUTOACTIVATE;
  delete process.env.STRICT_CAPABILITIES;
  delete process.env.PLUGIN_STRICT_CAPABILITIES;

  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  const pluginManager = require('../dist-ts/src/plugins/plugin-manager');
  const pluginDb = require('../dist-ts/src/plugins/db/plugin-db');
  pluginDb.insertTrustedKey({
    id: FIXTURE_KEY_ID,
    key_type: 'enterprise',
    algorithm: 'Ed25519',
    public_key_pem: fixtureKeys.publicKey.export({ type: 'spki', format: 'pem' }),
    owner: 'test fixtures',
    enterprise_id: null,
    added_at: new Date().toISOString(),
    added_by: 'test',
  });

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
  pluginManager.setMcpServer(buildServer('update-template'));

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

  async function assertServedBy(version, when) {
    for (const session of sessions) {
      const called = await session.client.callTool({ name: TOOL_NAME, arguments: {} });
      assert.notEqual(
        called.isError,
        true,
        `${session.label}: the tool must answer ${when}: ${JSON.stringify(called)}`,
      );
      assert.equal(called.content[0].text, version, `${session.label}: the tool must be ${version}'s ${when}`);
      const read = await session.client.readResource({ uri: RESOURCE_URI });
      assert.equal(read.contents[0].text, version, `${session.label}: the resource must be ${version}'s ${when}`);
      const prompt = await session.client.getPrompt({ name: PROMPT_NAME });
      assert.equal(
        prompt.messages[0].content.text,
        version,
        `${session.label}: the prompt must be ${version}'s ${when}`,
      );
      const listed = (await session.client.listTools()).tools.filter((tool) => tool.name === TOOL_NAME);
      assert.equal(listed.length, 1, `${session.label}: the tool must be listed exactly once ${when}`);
    }
  }

  const stateOf = (id) => pluginDb.getPlugin(id)?.lifecycle_state;
  const events = (id) => pluginDb.getAuditLog(id, 100).map((entry) => entry.event);

  await openSession('session-a');
  await openSession('session-b');

  const installed = await pluginManager.install(v1, { actor: 'update_regression', autoActivate: true });
  assert.equal(installed.pluginId, `${PLUGIN_NAME}@1.0.0`);
  await assertServedBy('1.0.0', 'after installing v1');

  // 1. The update that failed live: the same names, both versions host tier.
  const swapped = await pluginManager.update(PLUGIN_NAME, v2, { actor: 'update_regression' });
  assert.equal(swapped.newVersion, `${PLUGIN_NAME}@2.0.0`);
  assert.equal(swapped.previousVersion, `${PLUGIN_NAME}@1.0.0`);
  await assertServedBy('2.0.0', 'after updating to v2');
  await openSession('session-late');
  await assertServedBy('2.0.0', 'after updating to v2, including a session attached afterwards');
  assert.equal(stateOf(`${PLUGIN_NAME}@2.0.0`), 'active');
  assert.equal(stateOf(`${PLUGIN_NAME}@1.0.0`), 'inactive');
  assert.ok(events(`${PLUGIN_NAME}@2.0.0`).includes('hot_swap_completed'), 'a completed update must be audited');
  console.log('  ok update() moves v1 -> v2 when both register the same names, on every session');

  // 2. The new version never installs. Nothing may change, and the old row must not stay 'updating'.
  await assert.rejects(
    pluginManager.update(PLUGIN_NAME, badSignature, { actor: 'update_regression' }),
    /Signature verification failed/,
  );
  await assertServedBy('2.0.0', 'after an update whose source failed to install');
  assert.equal(stateOf(`${PLUGIN_NAME}@2.0.0`), 'active', "v2 must be 'active' again, not left 'updating'");
  assert.equal(stateOf(`${PLUGIN_NAME}@9.0.0`), undefined, 'a refused install leaves no row');
  assert.ok(events(`${PLUGIN_NAME}@2.0.0`).includes('hot_swap_failed'), 'a failed update must be audited');
  console.log("  ok an update whose source fails to install leaves v2 serving and 'active'");

  // 3. The new version installs but throws while activating, after registering its tool.
  await assert.rejects(pluginManager.update(PLUGIN_NAME, v3, { actor: 'update_regression' }), (error) => {
    assert.match(error.message, /v3\.0\.0 refuses to start/, 'the activation error must be carried through');
    assert.match(
      error.message,
      new RegExp(`${PLUGIN_NAME}@2\\.0\\.0 is active again`),
      'the error must say what serves now',
    );
    return true;
  });
  await assertServedBy('2.0.0', 'after an update whose new version failed to activate');
  assert.equal(stateOf(`${PLUGIN_NAME}@2.0.0`), 'active');
  assert.equal(
    stateOf(`${PLUGIN_NAME}@3.0.0`),
    undefined,
    'the version that failed to activate must be removed, not left as the newest row of the name',
  );
  console.log('  ok an update whose new version fails to activate restores v2 and removes v3');

  // 4. install(autoActivate) whose activation throws: the row must not claim 'active'.
  await assert.rejects(
    pluginManager.install(collider, { actor: 'update_regression', autoActivate: true }),
    /already registered/,
  );
  assert.equal(
    stateOf('update-collider@1.0.0'),
    'installed',
    "a plugin whose activation threw must be recorded 'installed', not 'active' with nothing registered",
  );
  assert.ok(events('update-collider@1.0.0').includes('activation_failed'), 'the failed activation must be audited');
  await assertServedBy('2.0.0', 'after a colliding plugin failed to activate');
  console.log("  ok install(autoActivate) whose activation throws records 'installed'");

  // 5. An unsigned network version, which the operator must review before it runs.
  process.env.PLUGIN_ALLOW_UNSIGNED_NETWORK = 'true';
  const server = await serveZips({
    '/v4.zip': unsignedZip(PLUGIN_NAME, '4.0.0', entryFor('4.0.0'), CAPABILITIES),
    '/other.zip': unsignedZip(
      'review-probe',
      '1.0.0',
      `module.exports.createPlugin = async (server) => {
  server.registerTool('review_probe_tool', { description: 'Awaits review.' }, async () => ({ content: [{ type: 'text', text: 'ran' }] }));
};
`,
      { tools: ['review_probe_tool'] },
    ),
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    await assert.rejects(
      pluginManager.update(PLUGIN_NAME, `${base}/v4.zip`, { actor: 'update_regression' }),
      (error) => {
        assert.match(error.message, /PLUGIN_ALLOW_NETWORK_AUTOACTIVATE/, 'the error must name the setting');
        assert.match(
          error.message,
          new RegExp(`${PLUGIN_NAME}@2\\.0\\.0 is still active`),
          'the error must say what serves now',
        );
        return true;
      },
    );
    await assertServedBy('2.0.0', 'after an update to an unsigned network version that awaits review');
    assert.equal(stateOf(`${PLUGIN_NAME}@2.0.0`), 'active');
    assert.equal(stateOf(`${PLUGIN_NAME}@4.0.0`), 'installed', 'the version awaiting review stays installed, inactive');
    console.log('  ok an unsigned network version is installed for review and v2 keeps serving');

    // 6. The same review rule on a plain install(autoActivate).
    const reviewed = await pluginManager.install(`${base}/other.zip`, {
      actor: 'update_regression',
      autoActivate: true,
    });
    assert.equal(reviewed.signatureVerified, false, 'guard: the fixture must be unsigned');
    assert.equal(
      stateOf('review-probe@1.0.0'),
      'installed',
      "an install that awaits review must be recorded 'installed', not 'active' with nothing registered",
    );
    const listed = (await sessions[0].client.listTools()).tools.map((tool) => tool.name);
    assert.ok(!listed.includes('review_probe_tool'), 'guard: the plugin awaiting review must not be serving');
    console.log("  ok install(autoActivate) of a plugin awaiting review records 'installed'");
  } finally {
    server.close();
    delete process.env.PLUGIN_ALLOW_UNSIGNED_NETWORK;
  }

  // 7. v4 is now the newest row of the name, and serves nothing. The update must replace v2.
  const v5 = await writeFixtureDir(path.join(tempRoot, 'v5'), PLUGIN_NAME, '5.0.0', entryFor('5.0.0'), CAPABILITIES);
  const fifth = await pluginManager.update(PLUGIN_NAME, v5, { actor: 'update_regression' });
  assert.equal(fifth.previousVersion, `${PLUGIN_NAME}@2.0.0`, 'the version replaced must be the one serving');
  await assertServedBy('5.0.0', 'after updating past a version that awaits review');
  assert.equal(stateOf(`${PLUGIN_NAME}@5.0.0`), 'active');
  assert.equal(stateOf(`${PLUGIN_NAME}@2.0.0`), 'inactive');
  assert.equal(stateOf(`${PLUGIN_NAME}@4.0.0`), 'installed', 'the version awaiting review is left alone');
  console.log('  ok an update replaces the serving version, not a newer one awaiting review');

  for (const session of sessions) {
    await session.client.close();
    await session.server.close();
    pluginManager.detachSessionServer(session.server);
  }
  await fsp.rm(tempRoot, { recursive: true, force: true });
  console.log('PASS test_plugin_update_same_names');
}

main().catch((error) => {
  console.error('FAIL test_plugin_update_same_names');
  console.error(error);
  process.exit(1);
});
