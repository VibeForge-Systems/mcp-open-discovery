'use strict';

// THE HOST DECIDES WHICH CAPABILITIES A SANDBOXED PLUGIN HAS, NOT THE CHILD.
//
// A routed plugin's capabilities arrive as the child's answer to an activation. What is registered from
// that answer is limited to what the plugin's verified manifest declares, plus, for openapi-bridge, the
// tool names the operator's configuration can produce. This suite drives an answer outside that through
// the real plugin manager, database and sandbox, and holds the host's rule for openapi-bridge to the
// plugin's own name generator.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { expectCompletion } = require('./helpers/suite-completion.js');
const { createScriptedSandbox, REPO_ROOT } = require('./helpers/scripted_sandbox_child.js');
const {
  createRoutedDeployment,
  ROUTED,
  HOSTED,
  ROUTED_NAME,
  HOST_NAME,
} = require('./helpers/routed_builtin_fixture.js');
const distHashV2 = require('./helpers/dist_hash_v2.js');

const done = expectCompletion('test_sandbox_advertisement_policy');
const built = (...parts) => require(path.join(REPO_ROOT, 'dist-ts', 'src', ...parts));
const { assertAdvertisementAllowed, capabilityPolicyFor } = built('sandbox', 'advertisement-policy.js');
const { SandboxSupervisor } = built('sandbox', 'supervisor.js');
const { computeSharedTierGrants } = built('sandbox', 'grants.js');
const { registerSpecTools } = require(
  path.join(REPO_ROOT, 'plugins', 'src', 'openapi-bridge', 'dist', 'tool-factory.js'),
);

let failures = 0;
async function check(name, body) {
  try {
    await body();
    console.log(`  ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL - ${name}\n    ${error.stack}`);
  }
}

const REFUSED = { code: 'ERR_SANDBOX_ADVERTISEMENT_REFUSED' };
const manifest = (name, capabilities) => ({ manifestVersion: '2', name, version: '1.0.0', capabilities });
const answer = (part) => ({ tools: [], resources: [], prompts: [], ...part });

function withBridgeConfig(config, body) {
  const previous = process.env.OPENAPI_BRIDGE_CONFIG;
  process.env.OPENAPI_BRIDGE_CONFIG = JSON.stringify(config);
  try {
    return body();
  } finally {
    if (previous === undefined) delete process.env.OPENAPI_BRIDGE_CONFIG;
    else process.env.OPENAPI_BRIDGE_CONFIG = previous;
  }
}

/** Make the routed fixture register one tool more than its manifest declares. */
function advertiseExtraTool(deployment, name) {
  const dist = path.join(deployment.routedRoot, 'dist');
  const entry = path.join(dist, 'index.js');
  const original = fs.readFileSync(entry, 'utf8');
  const extra = `server.registerTool(${JSON.stringify(name)}, {}, async () => ({ content: [] }));`;
  fs.writeFileSync(entry, original.replace('async (server) => {', `async (server) => {\n  ${extra}`));
  const manifestPath = path.join(deployment.routedRoot, 'mcp-plugin.json');
  const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  parsed.dist.hash = distHashV2.distHashOf(dist);
  fs.writeFileSync(manifestPath, JSON.stringify(parsed));
}

async function throughTheManager() {
  const deployment = createRoutedDeployment({ label: 'policy' });
  const { manager } = deployment;
  try {
    manager.setMcpServer(deployment.buildServer('policy-template'));
    const { getDb } = deployment.requireFromDeployment('plugins', 'db', 'plugin-db.js');
    const holders = (tool) =>
      getDb()
        .prepare('SELECT plugin_id FROM plugin_tools WHERE tool_name = ?')
        .all(tool)
        .map((row) => row.plugin_id);
    const install = (root) => manager.install(root, { actor: 'suite', isBuiltin: true, autoActivate: true });

    // The other plugin's name first, before that plugin is there: the order a boot has.
    advertiseExtraTool(deployment, HOSTED.where);
    await check('a routed plugin that advertises an undeclared tool is not activated', async () => {
      await assert.rejects(install(deployment.routedRoot), REFUSED);
      assert.equal(manager.getActiveRegistrations().has(deployment.routedId), false);
      assert.deepEqual(holders(HOSTED.where), [], 'the refused name was written to the database');
    });

    await check('the plugin that owns the name activates and serves it', async () => {
      const installed = await install(deployment.hostRoot);
      assert.deepEqual(holders(HOSTED.where), [installed.pluginId]);
      const session = await deployment.openSession('policy-session');
      const result = await session.client.callTool({ name: HOSTED.where, arguments: { echo: 'x' } });
      assert.equal(JSON.parse(result.content[0].text).pid, process.pid, 'the call went to the sandbox child');
      assert.equal((await session.toolNames()).includes(ROUTED.where), false);
    });

    await check('the manager tells the policy which names the other plugins declare', async () => {
      await assert.rejects(manager.activate(deployment.routedId, { actor: 'suite' }), (error) => {
        assert.equal(error.code, REFUSED.code);
        assert.match(error.message, /is declared by another plugin/);
        return true;
      });
      assert.notEqual(ROUTED_NAME, HOST_NAME);
    });
  } finally {
    await deployment.cleanup();
  }
}

async function throughTheSupervisor() {
  await check('an answer for another plugin id is refused', async () => {
    const sandbox = createScriptedSandbox(
      `handlers['sandbox/activate'] = (_, reply) => reply({ pluginId: 'other@1.0.0', capabilities: EMPTY });`,
    );
    try {
      await sandbox.supervisor.start();
      await assert.rejects(sandbox.supervisor.activate('asked@1.0.0', '/p'), REFUSED);
      assert.deepEqual(sandbox.supervisor.activePluginIds, []);
    } finally {
      await sandbox.close();
    }
  });

  await check('a restarted child is held to the same policy', async () => {
    const sandbox = createScriptedSandbox(
      `const second = require('node:fs').existsSync(require('node:path').join(__dirname, 'second'));
       handlers['sandbox/activate'] = ({ pluginId }, reply) =>
         reply({ pluginId, capabilities: { ...EMPTY, tools: [{ name: second ? 'undeclared' : 'declared' }] } });`,
    );
    try {
      await sandbox.supervisor.start();
      await sandbox.supervisor.activate('p', '/p', capabilityPolicyFor(manifest('p', { tools: ['declared'] }), []));
      fs.writeFileSync(path.join(sandbox.root, 'second'), '');
      const result = await sandbox.supervisor.restart();
      assert.deepEqual(result.reactivated, []);
      assert.match(result.failed[0].reason, /not in the plugin's manifest/);
    } finally {
      await sandbox.close();
    }
  });

  await check('the shipped openapi-bridge registers the tools of a specification from inside the sandbox', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-bridge-policy-'));
    const file = path.join(dir, 'spec.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        openapi: '3.0.0',
        info: { title: 'Pets', version: '1' },
        servers: [{ url: 'https://api.example.com' }],
        paths: { '/pets': { get: { operationId: 'listPets', responses: { 200: { description: 'ok' } } } } },
      }),
    );
    const root = path.join(REPO_ROOT, 'plugins', 'src', 'openapi-bridge');
    const shipped = JSON.parse(fs.readFileSync(path.join(root, 'mcp-plugin.json'), 'utf8'));
    const config = { specs: [{ apiId: 'Pet Store', file }] };
    const policy = withBridgeConfig(config, () => capabilityPolicyFor(shipped, []));
    const supervisor = new SandboxSupervisor({
      repoRoot: REPO_ROOT,
      envSource: { ...process.env, OPENAPI_BRIDGE_CONFIG: JSON.stringify(config) },
      computeGrants: () =>
        withBridgeConfig(config, () => computeSharedTierGrants({ repoRoot: REPO_ROOT, plugins: ['openapi-bridge'] })),
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    try {
      await supervisor.start();
      const captured = await supervisor.activate('openapi-bridge', root, policy);
      assert.deepEqual(captured.tools.map((tool) => tool.name).sort(), [
        'openapi_bridge_list_specs',
        'openapi_bridge_status',
        'pet_store_listpets',
      ]);
      await supervisor.deactivate('openapi-bridge');
      const unconfigured = withBridgeConfig({ specs: [] }, () => capabilityPolicyFor(shipped, []));
      await assert.rejects(supervisor.activate('openapi-bridge', root, unconfigured), REFUSED);
    } finally {
      await supervisor.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

async function rules() {
  const allow = (part, policy) => assertAdvertisementAllowed('p', answer(part), policy);

  await check('each kind is held to its own list in the manifest', () => {
    const policy = capabilityPolicyFor(
      manifest('p', { tools: ['a', { name: 'b' }], resources: ['Some resource'], prompts: ['c'] }),
      [],
    );
    allow(
      { tools: [{ name: 'a' }, { name: 'b' }], resources: [{ name: 'Some resource' }], prompts: [{ name: 'c' }] },
      policy,
    );
    assert.throws(() => allow({ tools: [{ name: 'c' }] }, policy), REFUSED);
    assert.throws(() => allow({ prompts: [{ name: 'a' }] }, policy), REFUSED);
    assert.throws(() => allow({ resources: [{ name: 'a' }] }, policy), REFUSED);
    assert.throws(() => allow({ tools: [{ name: 'a' }] }, capabilityPolicyFor(manifest('p'), [])), REFUSED);
  });

  await check('reserved and malformed names are refused even when a manifest declares them', () => {
    for (const name of ['__proto__', 'constructor', 'prototype', 'toString', '', 'a b', 'a\nb', 'x'.repeat(129)]) {
      const policy = capabilityPolicyFor(manifest('p', { tools: [name], prompts: [name] }), []);
      assert.throws(
        () => allow({ tools: [{ name }] }, policy),
        REFUSED,
        `accepted the tool name ${JSON.stringify(name)}`,
      );
      if (name !== 'a b') assert.throws(() => allow({ prompts: [{ name }] }, policy), REFUSED);
    }
  });

  await check('only a resource template that is cheap to match is accepted', () => {
    const template = (uriTemplate) => allow({ resources: [{ name: 'r', uriTemplate }] });
    for (const good of [
      'x://a/{id}',
      'x://{a}/{b}/{c}',
      'x://{a}:{b}/{c}',
      'x://a/{+path}',
      'x://a{?q,r}',
      'x://{a}{/b}',
    ]) {
      template(good);
    }
    for (const bad of ['x://{a}{b}{c}', 'x://{a}-{b}-{c}', 'x://{+a}/{+b}', `x://${'{a}/'.repeat(9)}`]) {
      assert.throws(() => template(bad), REFUSED, `accepted ${bad}`);
    }
  });

  await check('a resource cannot be listed under another name or address than was checked', async () => {
    const sandbox = createScriptedSandbox(
      `handlers['sandbox/activate'] = ({ pluginId }, reply) => reply({ pluginId, capabilities: { ...EMPTY,
         resources: [{ name: 'r', uri: 'x://r', metadata: { name: 'n', uri: 'x://n', mimeType: 'text/plain' } }] } });`,
    );
    try {
      await sandbox.supervisor.start();
      const { resources } = await sandbox.supervisor.activate('p', '/p');
      assert.deepEqual(resources[0].metadata, { mimeType: 'text/plain' });
    } finally {
      await sandbox.close();
    }
  });

  await check('the rule for openapi-bridge accepts every name the plugin generates', () => {
    const operationIds = ['listPets', 'get/pet', '--x', 'É', 'a'.repeat(200), 'list pets', undefined, 'listPets'];
    const prefixes = ['petstore', 'Pet Store!', 'pet_', 'v1.2', '--', 'p'.repeat(70), 'x'.repeat(14)];
    let names = 0;
    for (const prefix of prefixes) {
      for (const nameCap of [undefined, 16, 20, 128]) {
        const spec = { apiId: 'fallback', toolPrefix: prefix, url: 'https://api.example.com/spec', nameCap };
        const { allowsDynamicTool } = withBridgeConfig({ specs: [spec] }, () =>
          capabilityPolicyFor(manifest('openapi-bridge', {}), []),
        );
        const operation = (operationId, index) => ({
          operationId,
          method: 'GET',
          path: `/p/{id}/${index}`,
          parameters: [],
        });
        // Many of one name, so the numbers it gets reach three digits.
        const operations = [...operationIds, ...new Array(150).fill('same')].map(operation);
        const registered = registerSpecTools({ registerTool() {} }, { operations, skipped: [] }, spec, new Set());
        for (const name of registered) {
          names += 1;
          assert.ok(allowsDynamicTool(name), `refused ${name} for ${prefix}, cap ${nameCap}`);
        }
      }
    }
    assert.ok(names > 4000, `only ${names} names were generated`);
  });

  await check('and refuses names outside the configured prefixes, the server prefixes and other plugins', () => {
    const others = [manifest('other', { tools: ['petstore_taken'] })];
    const policyWith = (toolPrefix) =>
      withBridgeConfig({ specs: [{ apiId: 'petstore', toolPrefix, url: 'https://api.example.com' }] }, () =>
        capabilityPolicyFor(manifest('openapi-bridge', { tools: ['openapi_bridge_status'] }), others),
      );
    const policy = policyWith(undefined);
    allow({ tools: [{ name: 'petstore_list' }, { name: 'openapi_bridge_status' }] }, policy);
    for (const name of [
      'petstorelist',
      'other_list',
      'Petstore_list',
      'petstore_taken',
      `petstore_${'x'.repeat(64)}`,
    ]) {
      assert.throws(() => allow({ tools: [{ name }] }, policy), REFUSED, `accepted ${name}`);
    }
    assert.throws(() => allow({ tools: [{ name: 'mcp_od_net_ping' }] }, policyWith('mcp_od')), REFUSED);
    assert.throws(() => allow({ prompts: [{ name: 'petstore_list' }] }, policy), REFUSED);
    const notTheBridge = withBridgeConfig({ specs: [{ apiId: 'petstore', url: 'https://api.example.com' }] }, () =>
      capabilityPolicyFor(manifest('prompts', {}), []),
    );
    assert.throws(() => allow({ tools: [{ name: 'petstore_list' }] }, notTheBridge), REFUSED);
  });
}

async function main() {
  console.log('test_sandbox_advertisement_policy: what a sandboxed plugin may register');
  await throughTheManager();
  await throughTheSupervisor();
  await rules();
  if (failures > 0) {
    console.error(`${failures} check(s) failed`);
    process.exitCode = 1;
  }
  done();
}

void main();
