'use strict';

// What an operator chose with mcp_od_registry_update and mcp_od_registry_disable_capability must
// hold after the update and after the next boot.
//
//   1. A built-in updated to an installed release leaves two rows of one name. Boot must activate
//      the release and leave the built-in off: both register the same names, and activating both
//      stops the server from starting.
//   2. A capability switched off on the old version must be off on the new one, for every session,
//      before and after a restart.
//   3. A server killed part way through an update serves, at the next boot, what it served before.
//   4. mcp_od_registry_install with auto_activate, and mcp_od_registry_activate, replace a built-in
//      that is serving, as an update does. Both used to fail with "Tool <name> is already
//      registered" and leave the release installed, which an update then refused as well.
//
// Driven through the compiled host (dist-ts/) on a real sqlite database and real MCP clients. A
// "boot" is a fresh copy of the host modules over the same data directory. The release is the
// shipped net-utils bundle under another version, signed with a key made for this run.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { LOOPBACK_DOWNLOADS } = require('./helpers/loopback_downloads.js');
const AdmZip = require('adm-zip');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const distHashV2 = require('./helpers/dist_hash_v2.js');

const REPO = path.resolve(__dirname, '..');
// The marketplace plugin's host-adapter fallback resolves the typed host as <cwd>/dist-ts/...
process.chdir(REPO);
const PLUGINS_DIST = path.join(REPO, 'dist-ts', 'src', 'plugins');
const BUILTIN = 'net-utils@1.0.0';
const RELEASE = 'net-utils@1.1.0';
const TOOL = 'mcp_od_net_ping';
const SIBLING = 'mcp_od_net_whois';
const KEY_ID = 'replaced-builtin-suite-key';
const keys = crypto.generateKeyPairSync('ed25519');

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

const sign = (hash) => [
  {
    alg: 'Ed25519',
    keyId: KEY_ID,
    signature: crypto.sign(null, Buffer.from(hash), keys.privateKey).toString('base64'),
  },
];

function release(dir, version) {
  const zip = new AdmZip(path.join(REPO, 'plugins', 'builtin', `${BUILTIN}.zip`));
  const manifest = JSON.parse(zip.readAsText('mcp-plugin.json'));
  manifest.version = version;
  manifest.signatures = sign(manifest.dist.hash);
  zip.updateFile('mcp-plugin.json', Buffer.from(JSON.stringify(manifest)));
  const file = path.join(dir, `net-utils-${version}.zip`);
  zip.writeZip(file);
  return file;
}

function purgeHost() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(PLUGINS_DIST + path.sep)) delete require.cache[key];
  }
}

const buildServer = (name) =>
  new McpServer(
    { name, version: '1.0.0' },
    {
      capabilities: { tools: { listChanged: true }, resources: { listChanged: true }, prompts: { listChanged: true } },
    },
  );

/** Fresh host modules on the current data directory. */
function host() {
  purgeHost();
  const manager = require(path.join(PLUGINS_DIST, 'plugin-manager.js'));
  const registry = require(path.join(PLUGINS_DIST, 'plugin-registry.js'));
  const db = require(path.join(PLUGINS_DIST, 'db', 'plugin-db.js'));
  if (!db.getDb().prepare('SELECT 1 FROM trusted_signing_keys WHERE id = ?').get(KEY_ID)) {
    db.insertTrustedKey({
      id: KEY_ID,
      key_type: 'enterprise',
      algorithm: 'Ed25519',
      public_key_pem: keys.publicKey.export({ type: 'spki', format: 'pem' }),
      owner: 'suite',
      enterprise_id: null,
      added_at: new Date().toISOString(),
      added_by: 'suite',
    });
  }
  const session = async () => {
    const server = buildServer('session');
    await manager.attachSessionServer(server);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'client', version: '1.0.0' }, { capabilities: {} });
    await server.connect(serverSide);
    await client.connect(clientSide);
    return client;
  };
  const state = (id) => db.getPlugin(id)?.lifecycle_state;
  return { manager, registry, db, session, state };
}

/** What server.ts does at startup: initialize, then the built-ins. */
async function boot() {
  const h = host();
  h.result = await h.registry.initialize(buildServer('template'));
  await h.registry.bootstrapBuiltinPlugins();
  return h;
}

async function withStore(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-replaced-'));
  const env = {
    ...LOOPBACK_DOWNLOADS,
    DATA_DIR: dir,
    PLUGIN_DB_PATH: path.join(dir, 'plugin_store.db'),
    PLUGINS_ROOT: path.join(dir, 'plugins'),
    PLUGIN_STAGING_DIR: path.join(dir, 'staging'),
    MCPOD_SANDBOX_TIER: 'off',
  };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    return await fn(dir);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    purgeHost();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const listed = async (client) => (await client.listTools()).tools.map((tool) => tool.name);

async function assertGate(client, when) {
  const names = await listed(client);
  assert.ok(!names.includes(TOOL), `${TOOL} is listed ${when}`);
  assert.ok(names.includes(SIBLING), `${SIBLING} is missing ${when}`);
  const answer = await client.callTool({ name: TOOL, arguments: {} }).catch((error) => error);
  assert.match(JSON.stringify(answer.content ?? answer.message), /disabled/, `${TOOL} answers ${when}`);
}

async function builtinCases() {
  await withStore(async (dir) => {
    const first = await boot();
    const before = await first.session();
    await first.manager.setCapabilityEnabled(BUILTIN, 'tool', TOOL, false, { actor: 'suite' });
    await first.manager.update('net-utils', release(dir, '1.1.0'), { actor: 'suite' });

    await check('an update of a built-in keeps a switched-off tool off, on old and new sessions', async () => {
      assert.equal(first.state(RELEASE), 'active');
      await assertGate(before, 'on the session that was connected');
      await assertGate(await first.session(), 'on a new session');
    });
    await check('the audit entry of the update names what it kept off', () => {
      const entry = first.db.getAuditLog(RELEASE, 50).find((row) => row.event === 'hot_swap_completed');
      assert.deepEqual(JSON.parse(entry.detail).keptDisabled, { tools: [TOOL], resources: [], prompts: [] });
    });

    await check('the server boots after it, with the release serving and the built-in off', async () => {
      for (const which of ['first', 'second']) {
        const next = await boot();
        assert.deepEqual(next.result.failed, [], `${which} boot`);
        assert.equal(next.state(RELEASE), 'active', `${which} boot`);
        assert.equal(next.state(BUILTIN), 'inactive', `${which} boot`);
        await assertGate(await next.session(), `after the ${which} boot`);
      }
    });

    await check('a release the operator deactivated is not replaced by the built-in at boot', async () => {
      await (await boot()).manager.deactivate(RELEASE, { actor: 'suite' });
      const next = await boot();
      assert.equal(next.state(RELEASE), 'inactive');
      assert.equal(next.state(BUILTIN), 'inactive');
      assert.ok(!(await listed(await next.session())).includes(SIBLING));
    });

    await check('a built-in the operator activates again stays on across boots', async () => {
      await (await boot()).manager.activate(BUILTIN, { actor: 'suite' });
      const next = await boot();
      assert.deepEqual(next.result.failed, []);
      assert.equal(next.state(BUILTIN), 'active');
      await next.manager.deactivate(BUILTIN, { actor: 'suite' });
      await next.manager.activate(RELEASE, { actor: 'suite' });
    });

    await check('a built-in in error does not take the names from the release at boot', async () => {
      host().db.setPluginLifecycleState(BUILTIN, 'error', 'SUITE: failed earlier');
      const next = await boot();
      assert.deepEqual(next.result.failed, []);
      assert.equal(next.state(RELEASE), 'active');
      assert.equal(next.state(BUILTIN), 'error');
    });

    await check('a release that fails at boot leaves the built-in off and the server up', async () => {
      const h = host();
      h.db.setPluginLifecycleState(BUILTIN, 'inactive');
      const hidden = path.join(dir, 'hidden');
      const installed = path.join(dir, 'plugins', '.installed', RELEASE);
      fs.renameSync(installed, hidden);
      const next = await boot();
      assert.deepEqual(
        next.result.failed.map((entry) => entry.id),
        [RELEASE],
      );
      assert.equal(next.state(BUILTIN), 'inactive');
      fs.renameSync(hidden, installed);
      assert.equal((await boot()).state(RELEASE), 'active', 'the release serves again once it can');
    });

    await check('removing the release brings the built-in back at the next boot', async () => {
      await (await boot()).manager.uninstall(RELEASE, { actor: 'suite' });
      const next = await boot();
      assert.equal(next.state(BUILTIN), 'active');
      assert.ok((await listed(await next.session())).includes(SIBLING));
    });

    await check('a release that was only installed replaces nothing', async () => {
      const h = await boot();
      await h.manager.install(release(dir, '1.2.0'), { actor: 'suite' });
      await h.manager.deactivate(BUILTIN, { actor: 'suite' });
      const next = await boot();
      assert.equal(next.state(BUILTIN), 'active');
      assert.equal(next.state('net-utils@1.2.0'), 'installed');
    });
  });

  await withStore(async (dir) => {
    const first = await boot();
    await first.manager.update('net-utils', release(dir, '1.1.0'), { actor: 'suite' });

    // The state a process killed while an update was downloading leaves behind.
    const killedWhileUpdating = (id) => host().db.setPluginLifecycleState(id, 'updating');

    await check('a release whose update was killed serves again, with its switches', async () => {
      const h = await boot();
      await h.manager.setCapabilityEnabled(RELEASE, 'tool', TOOL, false);
      killedWhileUpdating(RELEASE);
      const next = await boot();
      assert.deepEqual([next.state(RELEASE), next.state(BUILTIN)], ['active', 'inactive']);
      await assertGate(await next.session(), 'after the crash');
    });

    await check('so does a second release, whose predecessor has no files left', async () => {
      await (await boot()).manager.update('net-utils', release(dir, '1.2.0'), { actor: 'suite' });
      killedWhileUpdating('net-utils@1.2.0');
      const next = await boot();
      assert.deepEqual(next.result.failed, []);
      assert.deepEqual([next.state('net-utils@1.2.0'), next.state(BUILTIN)], ['active', 'inactive']);
      await assertGate(await next.session(), 'after the crash');
    });

    await check('an update that had finished before the crash is not undone', async () => {
      killedWhileUpdating(BUILTIN);
      const next = await boot();
      assert.deepEqual(next.result.failed, []);
      assert.equal(next.state('net-utils@1.2.0'), 'active');
    });

    await check('a built-in the operator went back to survives a killed update and a failed sandbox', async () => {
      const h = await boot();
      await h.manager.deactivate('net-utils@1.2.0');
      await h.manager.activate(BUILTIN);
      killedWhileUpdating(BUILTIN);
      const next = await boot();
      assert.equal(next.state(BUILTIN), 'active', 'after the killed update');
      await next.manager.reconcileAfterSandboxRestart({
        restarted: true,
        reactivated: [],
        capabilitiesChanged: [],
        failed: [{ pluginId: BUILTIN, reason: 'suite' }],
      });
      assert.equal(next.state(BUILTIN), 'inactive');
      assert.equal((await boot()).state(BUILTIN), 'active', 'after the failed sandbox restart');
    });
  });

  await withStore(async (dir) => {
    await check('a release that was turned off without ever serving replaces nothing', async () => {
      const h = await boot();
      await h.manager.install(release(dir, '1.1.0'), { actor: 'suite' });
      await h.manager.deactivate(RELEASE);
      await h.manager.deactivate(BUILTIN);
      assert.equal((await boot()).state(BUILTIN), 'active');
    });
  });

  await withStore(async (dir) => {
    await check('a release installed before the server had the built-in keeps serving', async () => {
      const h = host();
      h.manager.setMcpServer(buildServer('template'));
      await h.manager.install(release(dir, '1.1.0'), { actor: 'suite', autoActivate: true });
      const next = await boot();
      assert.equal(next.state(RELEASE), 'active');
      assert.equal(next.state(BUILTIN), 'installed');
      assert.equal((await boot()).state(BUILTIN), 'installed');
    });
  });
}

const ENTRY = `module.exports.createPlugin = async (server) => {
  server.registerTool('gate_probe_tool', { description: 'Probe.' }, async () => ({ content: [] }));
  server.registerTool('gate_probe_other', { description: 'Probe.' }, async () => ({ content: [] }));
  server.registerResource('gate_probe_resource', 'test://gate/probe', { description: 'Probe.' }, async (uri) => ({
    contents: [{ uri: uri.href, text: 'x' }],
  }));
  server.registerPrompt('gate_probe_prompt', { description: 'Probe.' }, async () => ({ messages: [] }));
};
`;
const DECLARED = {
  tools: ['gate_probe_tool', 'gate_probe_other'],
  resources: ['gate_probe_resource'],
  prompts: ['gate_probe_prompt'],
};
const ALL_OFF = { tools: ['gate_probe_tool'], resources: ['gate_probe_resource'], prompts: ['gate_probe_prompt'] };

function probe(dir, version, { name = 'gate-probe', entry = ENTRY, capabilities = DECLARED, signed = true } = {}) {
  const hash = distHashV2.distHashOfFiles([{ rel: 'index.js', content: entry }]);
  const manifest = {
    manifestVersion: '2',
    name,
    version,
    entry: 'dist/index.js',
    dist: { hash },
    ...(signed ? { signatures: sign(hash) } : {}),
    capabilities,
  };
  const zip = new AdmZip();
  zip.addFile('dist/index.js', Buffer.from(entry));
  zip.addFile('mcp-plugin.json', Buffer.from(JSON.stringify(manifest)));
  const file = path.join(dir, `probe-${version}.zip`);
  zip.writeZip(file);
  return file;
}

async function gateCases() {
  await withStore(async (dir) => {
    const h = host();
    h.manager.setMcpServer(buildServer('template'));
    const client = await h.session();
    const off = (version) => h.db.getDisabledCapabilities(`gate-probe@${version}`);
    const served = async () => ({
      tools: await listed(client),
      resources: (await client.listResources()).resources.map((entry) => entry.name),
      prompts: (await client.listPrompts()).prompts.map((entry) => entry.name),
    });
    const ONLY_OTHER = { tools: ['gate_probe_other'], resources: [], prompts: [] };

    await h.manager.install(probe(dir, '1.0.0'), { actor: 'suite', autoActivate: true });
    await h.manager.setCapabilityEnabled('gate-probe@1.0.0', 'tool', 'gate_probe_tool', false);
    await h.manager.setCapabilityEnabled('gate-probe@1.0.0', 'resource', 'gate_probe_resource', false);
    await h.manager.setCapabilityEnabled('gate-probe@1.0.0', 'prompt', 'gate_probe_prompt', false);

    await check('an update keeps a tool, a resource and a prompt off', async () => {
      await h.manager.update('gate-probe', probe(dir, '1.1.0'));
      assert.deepEqual(off('1.1.0'), ALL_OFF);
      assert.deepEqual(await served(), ONLY_OTHER);
    });

    await check('one the new manifest does not declare but the plugin registers stays off', async () => {
      const capabilities = { ...DECLARED, tools: ['gate_probe_other'] };
      await h.manager.update('gate-probe', probe(dir, '1.2.0', { capabilities }));
      assert.deepEqual(off('1.2.0'), ALL_OFF);
      assert.deepEqual(await served(), ONLY_OTHER);
    });

    await check('a version that fails to activate leaves the old one serving with its switches', async () => {
      const entry = `${ENTRY}module.exports.createPlugin = async () => { throw new Error('refuses to start'); };\n`;
      await assert.rejects(h.manager.update('gate-probe', probe(dir, '1.3.0', { entry })), /refuses to start/);
      assert.equal(h.state('gate-probe@1.2.0'), 'active');
      assert.deepEqual(await served(), ONLY_OTHER);
    });

    await check('a version waiting for review has them off when the operator activates it', async () => {
      const body = fs.readFileSync(probe(dir, '1.4.0', { signed: false }));
      const web = http.createServer((_req, res) => res.writeHead(200, { 'content-type': 'application/zip' }).end(body));
      await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve));
      process.env.PLUGIN_ALLOW_UNSIGNED_NETWORK = 'true';
      try {
        const url = `http://127.0.0.1:${web.address().port}/probe.zip`;
        await assert.rejects(h.manager.update('gate-probe', url), /waits for review/);
      } finally {
        web.close();
      }
      // The review takes days, and the operator goes on using the server.
      await h.manager.setCapabilityEnabled('gate-probe@1.2.0', 'tool', 'gate_probe_other', false);
      await h.manager.deactivate('gate-probe@1.2.0');
      try {
        await h.manager.activate('gate-probe@1.4.0');
      } finally {
        delete process.env.PLUGIN_ALLOW_UNSIGNED_NETWORK;
      }
      assert.deepEqual(off('1.4.0'), { ...ALL_OFF, tools: ['gate_probe_other', 'gate_probe_tool'] });
      assert.deepEqual(await served(), { tools: [], resources: [], prompts: [] });
      await h.manager.setCapabilityEnabled('gate-probe@1.4.0', 'tool', 'gate_probe_other', true);
    });

    await check('a name the new version does not register leaves a row only when it is switched off', async () => {
      const entry = `module.exports.createPlugin = async (server) => {
  server.registerTool('gate_probe_other', { description: 'Probe.' }, async () => ({ content: [] }));
};
`;
      const capabilities = { tools: ['gate_probe_other'], resources: [], prompts: [] };
      await h.manager.update('gate-probe', probe(dir, '1.5.0', { entry, capabilities }));
      const names = h.db.getCapabilityStates(['gate-probe@1.5.0']).map((row) => row.name);
      assert.deepEqual(names, ['gate_probe_other', 'gate_probe_tool', 'gate_probe_resource', 'gate_probe_prompt']);
      assert.deepEqual(off('1.5.0'), ALL_OFF);
      const entry150 = h.db.getAuditLog('gate-probe@1.5.0', 50).find((row) => row.event === 'hot_swap_completed');
      assert.deepEqual(JSON.parse(entry150.detail).keptDisabled, ALL_OFF);
    });

    await check('an update takes the switches of the version that served, not of a newer unused one', async () => {
      await h.manager.update('gate-probe', probe(dir, '2.0.0'));
      await h.manager.setCapabilityEnabled('gate-probe@2.0.0', 'tool', 'gate_probe_tool', false);
      await h.manager.install(probe(dir, '2.1.0'));
      await h.manager.deactivate('gate-probe@2.0.0');
      const result = await h.manager.update('gate-probe', probe(dir, '2.2.0'));
      assert.equal(result.previousVersion, 'gate-probe@2.0.0');
      assert.deepEqual(off('2.2.0').tools, ['gate_probe_tool']);
    });

    // The version being activated waits until the test lets it go on.
    const held = (version) => {
      const gate = {};
      gate.reached = new Promise((resolve) => (gate.arrive = resolve));
      gate.open = new Promise((resolve) => (gate.release = resolve));
      globalThis.__gateProbe = gate;
      const entry = `${ENTRY}const create = module.exports.createPlugin;
module.exports.createPlugin = async (server) => {
  globalThis.__gateProbe.arrive();
  await globalThis.__gateProbe.open;
  return create(server);
};
`;
      return { gate, file: probe(dir, version, { entry }) };
    };

    await check('a tool switched off while the new version is activating is off on it', async () => {
      const { gate, file } = held('2.3.0');
      const updating = h.manager.update('gate-probe', file);
      await gate.reached;
      const meanwhile = h.state('gate-probe@2.2.0');
      await h.manager.setCapabilityEnabled('gate-probe@2.2.0', 'tool', 'gate_probe_other', false);
      gate.release();
      await updating;
      assert.equal(meanwhile, 'updating', 'what a boot after a crash here has to serve');
      assert.equal(h.state('gate-probe@2.2.0'), 'inactive');
      assert.deepEqual(off('2.3.0').tools, ['gate_probe_other', 'gate_probe_tool']);
      assert.deepEqual((await served()).tools, []);
    });

    await check('an update of a version the operator turned off does not mark it as serving', async () => {
      await h.manager.deactivate('gate-probe@2.3.0');
      const body = fs.readFileSync(probe(dir, '2.4.0'));
      let meanwhile;
      const web = http.createServer((_req, res) => {
        meanwhile = h.state('gate-probe@2.3.0');
        res.writeHead(200, { 'content-type': 'application/zip' }).end(body);
      });
      await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve));
      await h.manager
        .update('gate-probe', `http://127.0.0.1:${web.address().port}/probe.zip`)
        .finally(() => web.close());
      assert.equal(meanwhile, 'inactive', 'a boot after a crash during the download must leave it off');
    });

    await check('installing and activating a release by hand keeps the switches too', async () => {
      await h.manager.deactivate('gate-probe@2.4.0');
      await h.manager.install(probe(dir, '2.5.0'), { actor: 'suite', autoActivate: true });
      assert.deepEqual(off('2.5.0').tools, ['gate_probe_other', 'gate_probe_tool']);
      assert.notEqual(h.db.getPlugin('gate-probe@2.5.0').last_activated, null);
    });
  });
}

/** A net-utils release that registers two of the built-in's tools, after running `first`. */
const takeover = (dir, version, first, options = {}) =>
  probe(dir, version, {
    name: 'net-utils',
    capabilities: { tools: [TOOL, SIBLING] },
    entry: `module.exports.createPlugin = async (server) => {
  server.registerTool('${TOOL}', { description: 'Probe.' }, async () => ({ content: [{ type: 'text', text: '${version}' }] }));
  ${first}
  server.registerTool('${SIBLING}', { description: 'Probe.' }, async () => ({ content: [{ type: 'text', text: '${version}' }] }));
};
`,
    ...options,
  });

const lastEntry = (h, id, event) => h.db.getAuditLog(id, 50).find((row) => row.event === event);

async function installCases() {
  for (const [how, bringIn] of [
    ['an install that activates', (h, file) => h.manager.install(file, { actor: 'suite', autoActivate: true })],
    [
      'an install and then an activation',
      async (h, file) => {
        const { pluginId } = await h.manager.install(file, { actor: 'suite' });
        assert.deepEqual([h.state(BUILTIN), h.state(pluginId)], ['active', 'installed'], 'after the install alone');
        return h.manager.activate(pluginId, { actor: 'suite' });
      },
    ],
  ]) {
    await withStore(async (dir) => {
      const h = await boot();
      const before = await h.session();
      const names = await listed(before);
      await h.manager.setCapabilityEnabled(BUILTIN, 'tool', TOOL, false, { actor: 'suite' });

      await check(`${how} replaces a built-in that is serving`, async () => {
        const result = await bringIn(h, release(dir, '1.1.0'));
        assert.equal(result.pluginId, RELEASE);
        assert.equal(result.replacedVersion, BUILTIN);
        assert.deepEqual([h.state(BUILTIN), h.state(RELEASE)], ['inactive', 'active']);
        assert.notEqual(h.db.getPlugin(RELEASE).last_activated, null);
        const withoutTool = names.filter((name) => name !== TOOL).sort();
        assert.deepEqual((await listed(before)).sort(), withoutTool, 'on the session that was connected');
        assert.deepEqual((await listed(await h.session())).sort(), withoutTool, 'on a new session');
      });
      await check(`${how} keeps a switched-off tool off, and is audited like an update`, async () => {
        await assertGate(before, 'after the release took over');
        assert.ok(lastEntry(h, BUILTIN, 'hot_swap_started'));
        const detail = JSON.parse(lastEntry(h, RELEASE, 'hot_swap_completed').detail);
        assert.equal(detail.previousVersion, BUILTIN);
        assert.deepEqual(detail.keptDisabled.tools, [TOOL]);
      });
      await check(`${how} holds after a restart`, async () => {
        const next = await boot();
        assert.deepEqual(next.result.failed, []);
        assert.deepEqual([next.state(BUILTIN), next.state(RELEASE)], ['inactive', 'active']);
        await assertGate(await next.session(), 'after the restart');
      });
    });
  }

  await withStore(async (dir) => {
    const h = await boot();
    const client = await h.session();
    const names = (await listed(client)).sort();
    const broken = takeover(dir, '3.0.0', "throw new Error('refuses to start');");

    await check('a release that does not start leaves the built-in serving, and stays installed', async () => {
      const says =
        /refuses to start\. net-utils@1\.0\.0 is active again, and net-utils@3\.0\.0 is installed but not active/;
      await assert.rejects(h.manager.install(broken, { actor: 'suite', autoActivate: true }), says);
      await assert.rejects(h.manager.activate('net-utils@3.0.0', { actor: 'suite' }), says);
      assert.deepEqual([h.state(BUILTIN), h.state('net-utils@3.0.0')], ['active', 'installed']);
      assert.deepEqual((await listed(client)).sort(), names);
      assert.equal(JSON.parse(lastEntry(h, BUILTIN, 'hot_swap_failed').detail).newVersionRemoved, false);
      const next = await boot();
      assert.deepEqual([next.state(BUILTIN), next.state('net-utils@3.0.0')], ['active', 'installed']);
    });
  });

  await withStore(async (dir) => {
    const h = await boot();
    const gate = {};
    gate.reached = new Promise((resolve) => (gate.arrive = resolve));
    gate.open = new Promise((resolve) => (gate.release = resolve));
    globalThis.__takeover = gate;

    await check('a server stopped while a release takes over serves the built-in at the next boot', async () => {
      const file = takeover(dir, '3.1.0', 'globalThis.__takeover.arrive(); await globalThis.__takeover.open;');
      const installing = h.manager.install(file, { actor: 'suite', autoActivate: true });
      await gate.reached;
      const meanwhile = [h.state(BUILTIN), h.state('net-utils@3.1.0')];
      gate.release();
      await installing;
      assert.deepEqual(meanwhile, ['updating', 'installed']);
      h.db.setPluginLifecycleState(BUILTIN, meanwhile[0]);
      h.db.setPluginLifecycleState('net-utils@3.1.0', meanwhile[1]);
      const next = await boot();
      assert.deepEqual(next.result.failed, []);
      assert.deepEqual([next.state(BUILTIN), next.state('net-utils@3.1.0')], ['active', 'installed']);
    });
  });

  await withStore(async (dir) => {
    const h = await boot();
    await h.manager.install(release(dir, '1.1.0'), { actor: 'suite', autoActivate: true });
    const next = release(dir, '1.2.0');

    await check('an install does not replace a release that is serving, and writes nothing', async () => {
      await assert.rejects(
        h.manager.install(next, { actor: 'suite', autoActivate: true }),
        /net-utils@1\.1\.0 is active, and an install does not replace it.*mcp_od_registry_update/,
      );
      assert.equal(h.state('net-utils@1.2.0'), undefined);
      assert.ok(!fs.existsSync(path.join(dir, 'plugins', '.installed', 'net-utils@1.2.0')));
      assert.equal(h.state(RELEASE), 'active');
    });
    await check('the update that refusal names works with the same source', async () => {
      const result = await h.manager.update('net-utils', next, { actor: 'suite' });
      assert.deepEqual(result, { hotSwapped: true, previousVersion: RELEASE, newVersion: 'net-utils@1.2.0' });
      assert.equal(h.state('net-utils@1.2.0'), 'active');
    });
    await check('activating a release does not replace another release that is serving', async () => {
      await h.manager.install(release(dir, '1.5.0'), { actor: 'suite' });
      await assert.rejects(h.manager.activate('net-utils@1.5.0', { actor: 'suite' }), /already registered/);
      assert.deepEqual([h.state('net-utils@1.2.0'), h.state('net-utils@1.5.0')], ['active', 'installed']);
      await h.manager.uninstall('net-utils@1.5.0', { actor: 'suite' });
    });
    await check('two installs of one plugin at once leave one version serving', async () => {
      await h.manager.uninstall('net-utils@1.2.0', { actor: 'suite' });
      await h.manager.activate(BUILTIN, { actor: 'suite' });
      const outcomes = await Promise.allSettled(
        ['1.3.0', '1.4.0'].map((version) =>
          h.manager.install(release(dir, version), { actor: 'suite', autoActivate: true }),
        ),
      );
      assert.deepEqual(outcomes.map((outcome) => outcome.status).sort(), ['fulfilled', 'rejected']);
      const refused = outcomes.find((outcome) => outcome.status === 'rejected');
      assert.match(refused.reason.message, /is active, and an install does not replace it/);
      const states = ['1.3.0', '1.4.0'].map((version) => h.state(`net-utils@${version}`));
      assert.deepEqual(states.sort(), ['active', undefined], 'the refused one leaves nothing behind');
    });
  });

  await withStore(async (dir) => {
    const h = await boot();
    await h.manager.install(release(dir, '1.1.0'), { actor: 'suite', autoActivate: true });
    await h.manager.setCapabilityEnabled(RELEASE, 'tool', SIBLING, false);
    await h.manager.deactivate(RELEASE);
    await h.manager.activate(BUILTIN);

    await check('activating a release again replaces the built-in, with its own switches', async () => {
      await h.manager.setCapabilityEnabled(BUILTIN, 'tool', TOOL, false);
      const result = await h.manager.activate(RELEASE);
      assert.equal(result.replacedVersion, BUILTIN);
      assert.deepEqual(h.db.getDisabledCapabilities(RELEASE).tools, [SIBLING]);
      assert.deepEqual([h.state(BUILTIN), h.state(RELEASE)], ['inactive', 'active']);
    });
    await check('activating a built-in beside a serving release is still refused', async () => {
      await assert.rejects(h.manager.activate(BUILTIN), /already registered/);
      assert.deepEqual([h.state(BUILTIN), h.state(RELEASE)], ['inactive', 'active']);
    });
    await check('a restart does not bring back a release in error over the built-in that serves', async () => {
      await h.manager.deactivate(RELEASE);
      await h.manager.activate(BUILTIN);
      h.db.setPluginLifecycleState(RELEASE, 'error', 'SUITE: failed earlier');
      const next = await boot();
      assert.deepEqual([next.state(BUILTIN), next.state(RELEASE)], ['active', 'error']);
    });
  });

  await withStore(async (dir) => {
    const h = await boot();
    const body = fs.readFileSync(takeover(dir, '4.0.0', '', { signed: false }));
    const web = http.createServer((_req, res) => res.writeHead(200, { 'content-type': 'application/zip' }).end(body));
    await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve));
    process.env.PLUGIN_ALLOW_UNSIGNED_NETWORK = 'true';
    try {
      await check('a release waiting for review replaces the built-in only when it is activated', async () => {
        const url = `http://127.0.0.1:${web.address().port}/release.zip`;
        const result = await h.manager.install(url, { actor: 'suite', autoActivate: true });
        assert.equal(result.replacedVersion, undefined);
        assert.deepEqual([h.state(BUILTIN), h.state('net-utils@4.0.0')], ['active', 'installed']);
        await h.manager.activate('net-utils@4.0.0');
        assert.deepEqual([h.state(BUILTIN), h.state('net-utils@4.0.0')], ['inactive', 'active']);
      });
    } finally {
      delete process.env.PLUGIN_ALLOW_UNSIGNED_NETWORK;
      web.close();
    }
  });
}

async function main() {
  // An update that never settles empties the event loop, which would otherwise end this with 0.
  process.exitCode = 1;
  for (const name of ['REQUIRE_SIGNATURES', 'PLUGIN_REQUIRE_SIGNED', 'PLUGIN_ALLOW_UNSIGNED_NETWORK']) {
    delete process.env[name];
  }
  delete process.env.PLUGIN_ALLOW_NETWORK_AUTOACTIVATE;
  await gateCases();
  await builtinCases();
  await installCases();
  if (failures) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\nPASS test_builtin_replaced_by_release');
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
