'use strict';

// A server that starts with plugins whose signing key was revoked since says which ones they are. It
// still runs them, unless PLUGIN_REVERIFY_AT_ACTIVATION is on.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');

const newServer = () =>
  new McpServer(
    { name: 'test', version: '0.0.0' },
    {
      capabilities: { tools: { listChanged: true }, resources: { listChanged: true }, prompts: { listChanged: true } },
    },
  );

/** One start of the host in a process of its own, as a restart is. */
async function boot() {
  require('../dist-ts/src/plugins/plugin-manager.js').setMcpServer(newServer());
  const registry = require('../dist-ts/src/plugins/plugin-registry.js');
  await registry.initialize(newServer());
  process.exit(0);
}

function restart(env = {}) {
  const result = spawnSync(process.execPath, [__filename], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      MCPOD_SANDBOX_TIER: 'off',
      REVOKED_SIGNER_BOOT: '1',
      ...env,
    },
  });
  assert.equal(result.status, 0, result.stderr.slice(-2000));
  return result.stdout + result.stderr;
}

async function main() {
  // Loaded here, because it makes a new store and a restart has to find this one.
  const store = require('./helpers/plugin_store.js');
  const { db, pluginFiles } = store;
  const { check, finish } = store.suite('test_revoked_signer_at_boot');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  db.insertTrustedKey({
    id: 'short-lived',
    key_type: 'enterprise',
    algorithm: 'Ed25519',
    public_key_pem: publicKey.export({ type: 'spki', format: 'pem' }),
    owner: 'test fixtures',
    enterprise_id: null,
    added_at: new Date().toISOString(),
    added_by: 'test',
  });
  const { hash } = JSON.parse(pluginFiles({ name: 'signed-once' })['mcp-plugin.json']).dist;
  const signature = crypto.sign(null, Buffer.from(hash), privateKey).toString('base64');
  const signatures = [{ alg: 'Ed25519', keyId: 'short-lived', signature }];
  store.manager.setMcpServer(newServer());
  const revoked = await store.manager.install(store.writeZip({ name: 'signed-once', manifest: { signatures } }), {
    autoActivate: true,
  });
  const trusted = await store.manager.install(store.writeZip({ name: 'still-trusted' }), { autoActivate: true });
  const state = (id) => db.getPlugin(id);
  const warnings = (log) => log.split('\n').filter((line) => line.includes('no longer trusts'));

  await check('a start with every signer trusted warns about none', () => {
    assert.deepEqual(warnings(restart()), []);
  });
  db.revokeTrustedKey('short-lived', 'test');
  await check('a start names the active plugin whose key was revoked, and runs it', () => {
    const lines = warnings(restart());
    assert.equal(lines.length, 1);
    assert.match(lines[0], /\[WARN\].*PLUGIN_REVERIFY_AT_ACTIVATION=true/);
    assert.match(lines[0], /"signed-once@1\.0\.0","signedBy":"short-lived","key":"revoked"/);
    assert.doesNotMatch(lines[0], /still-trusted/);
    assert.equal(state(revoked.pluginId).lifecycle_state, 'active');
  });
  await check('with PLUGIN_REVERIFY_AT_ACTIVATION that plugin is recorded as failed and is not run', () => {
    restart({ PLUGIN_REVERIFY_AT_ACTIVATION: 'true' });
    assert.equal(state(revoked.pluginId).lifecycle_state, 'error');
    assert.match(state(revoked.pluginId).last_error, /^PLUGIN_SIGNATURE_WITHDRAWN: /);
    assert.equal(state(trusted.pluginId).lifecycle_state, 'active', 'control: the other one still runs');
  });
  finish();
}

if (process.env.REVOKED_SIGNER_BOOT) boot();
else main();
