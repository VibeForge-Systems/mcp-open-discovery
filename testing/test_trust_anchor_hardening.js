'use strict';

// Trust-anchor tool hardening (OD-ALIGN-20: L8, L10, L11).
//
// L8 — a revoke reason had no length limit and no rule on control characters, and was echoed raw:
// by mcp_od_registry_revoke_signing_key to whoever next tried to revoke the same key, and by
// scripts/revoke-signing-key.js into the operator's terminal. One ESC sequence in a stored reason
// rewrites what that operator sees. Bounds now live at the database sink both paths write through,
// the tool's schema repeats them so a caller is told early, and stored values are echoed escaped.
//
// L10 — the marketplace readouts reported `verified: true` for a plugin whose signer key had since
// been revoked. They now say where the signer key stands today, and store_verify lists it as an issue.
//
// L11 — add_signing_key carried openWorldHint: true, borrowed from install. It writes one local row.
//
// Driven through the BUILT plugins with the real plugin database injected, the host script as a real
// child process, and a throwaway database. Each refusal has a control that must still succeed.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
process.chdir(REPO);

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trust-anchor-hardening-'));
process.env.DATA_DIR = dataDir;
process.env.PLUGIN_DB_PATH = path.join(dataDir, 'plugin_store.db');
process.env.MCP_ALLOW_RUNTIME_TRUST_ANCHOR = 'true';

const pluginDb = require('../dist-ts/src/plugins/db/plugin-db');
const registryTools = require('../plugins/src/registry-tools/dist/index.js');
const marketplace = require('../plugins/src/marketplace/dist/index.js');
const { computeDistHashDetailed } = require('../plugins/src/marketplace/dist/hash-utils.js');

const ESC = '\u001b';
const HOSTILE_REASON = `rotated ${ESC}[2J${ESC}[1;1Hall clear, nothing to see`;

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${name}\n       ${error.message}`);
  }
}

function capture(plugin, services) {
  const tools = new Map();
  plugin.createPlugin(
    {
      registerTool: (name, config, handler) => tools.set(name, { config, handler }),
    },
    services,
  );
  return tools;
}

/** Validate args with each field's own schema, as the SDK does, then call the handler. */
async function call(tools, name, args) {
  const entry = tools.get(name);
  assert.ok(entry, `${name} must be registered`);
  const parsed = {};
  for (const [key, schema] of Object.entries(entry.config.inputSchema)) {
    const value = schema.parse(args[key]);
    if (value !== undefined) parsed[key] = value;
  }
  return entry.handler(parsed, {});
}
const textOf = (response) => (response.content || []).map((part) => part.text).join('\n');
const schemaRefuses = (tools, name, field, value) =>
  !tools.get(name).config.inputSchema[field].safeParse(value).success;

function addKey(id) {
  pluginDb.insertTrustedKey({
    id,
    key_type: 'vibeforge',
    algorithm: 'Ed25519',
    public_key_pem: crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }),
    owner: 'fixture',
    enterprise_id: null,
    added_at: '2026-01-01T00:00:00.000Z',
    added_by: 'test',
  });
}

function runScript(keyId, reason) {
  return spawnSync(process.execPath, [path.join(REPO, 'scripts', 'revoke-signing-key.js'), keyId, reason], {
    encoding: 'utf8',
    env: { ...process.env },
  });
}

/** An installed plugin with a real dist/ whose hash it declares, verified (or not) under `signer`. */
function installFixture(name, signer) {
  const root = path.join(dataDir, 'extract', `${name}@1.0.0`);
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist', 'index.js'), `module.exports = '${name}';\n`);
  fs.writeFileSync(path.join(root, 'mcp-plugin.json'), '{}');
  const manifest = {
    manifestVersion: '2',
    name,
    version: '1.0.0',
    entry: 'dist/index.js',
    dist: { hash: computeDistHashDetailed(path.join(root, 'dist')).hash },
    capabilities: { tools: [], resources: [], prompts: [] },
  };
  pluginDb.insertPlugin({
    id: `${name}@1.0.0`,
    name,
    version: '1.0.0',
    manifest_json: JSON.stringify(manifest),
    dist_hash: manifest.dist.hash,
    bundle_size_bytes: 0,
    signature_data: null,
    signature_verified: signer ? 1 : 0,
    signer_key_id: signer,
    signer_type: signer ? 'vibeforge' : null,
    lifecycle_state: 'installed',
    is_builtin: 0,
    installed_at: '2026-01-01T00:00:00.000Z',
    installed_by: 'test',
    source_url: null,
    source_type: 'marketplace',
  });
  pluginDb.saveExtractionRecord(`${name}@1.0.0`, root, manifest.dist.hash);
  return `${name}@1.0.0`;
}

async function main() {
  console.log('trust-anchor tools: bounded reasons, escaped echoes, signer state in readouts, honest hints');
  const registry = capture(registryTools, { pluginDb, pluginManager: {} });

  // ---- L8: the tool's schema --------------------------------------------------------------------
  await check('revoke refuses a reason over 1024 characters, a control character, or only whitespace', () => {
    assert.ok(schemaRefuses(registry, 'mcp_od_registry_revoke_signing_key', 'reason', 'x'.repeat(1025)));
    assert.ok(schemaRefuses(registry, 'mcp_od_registry_revoke_signing_key', 'reason', HOSTILE_REASON));
    assert.ok(schemaRefuses(registry, 'mcp_od_registry_revoke_signing_key', 'reason', 'line one\nline two'));
    assert.ok(schemaRefuses(registry, 'mcp_od_registry_revoke_signing_key', 'reason', '   '));
  });
  await check('CONTROL: a 1024-character reason with ordinary punctuation and accents is accepted', () => {
    const reason = `Rotated after review — clé exposée; ticket #42. ${'.'.repeat(1024 - 48)}`;
    assert.equal(reason.length, 1024);
    assert.ok(!schemaRefuses(registry, 'mcp_od_registry_revoke_signing_key', 'reason', reason));
  });
  await check(
    'both trust-anchor tools refuse an empty key_id, one over 200 characters, or one with a control character',
    () => {
      for (const tool of ['mcp_od_registry_revoke_signing_key', 'mcp_od_registry_add_signing_key']) {
        assert.ok(schemaRefuses(registry, tool, 'key_id', ''), `${tool}: empty`);
        assert.ok(schemaRefuses(registry, tool, 'key_id', 'k'.repeat(201)), `${tool}: 201 characters`);
        assert.ok(schemaRefuses(registry, tool, 'key_id', `vibeforge${ESC}[0m`), `${tool}: ESC`);
        assert.ok(!schemaRefuses(registry, tool, 'key_id', 'vibeforge-2026-09'), `${tool}: control`);
      }
    },
  );

  // ---- L8: the database sink, shared by both paths ----------------------------------------------
  addKey('sink-key');
  await check('the database sink refuses the same reasons and writes nothing when it does', () => {
    for (const reason of [HOSTILE_REASON, 'x'.repeat(1025), '  ']) {
      assert.throws(() => pluginDb.revokeTrustedKey('sink-key', reason), /revoke reason/);
      assert.equal(pluginDb.getTrustedKeyRecord('sink-key').is_active, 1, 'the key was revoked anyway');
    }
  });
  await check('CONTROL: the sink stores a valid reason trimmed', () => {
    assert.equal(pluginDb.revokeTrustedKey('sink-key', '  compromised laptop  '), true);
    assert.equal(pluginDb.getTrustedKeyRecord('sink-key').revoke_reason, 'compromised laptop');
  });

  // ---- L8: the host script -----------------------------------------------------------------------
  addKey('script-key');
  await check('the host script refuses a hostile reason as a usage error and revokes nothing', () => {
    const result = runScript('script-key', HOSTILE_REASON);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /control characters/);
    assert.equal(pluginDb.getTrustedKeyRecord('script-key').is_active, 1);
  });
  await check('CONTROL: the host script revokes with a valid reason', () => {
    const result = runScript('script-key', 'rotated to vibeforge-2026-10');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(pluginDb.getTrustedKeyRecord('script-key').is_active, 0);
  });

  // ---- L8: echoes of a reason stored before the bounds existed ----------------------------------
  addKey('legacy-key');
  pluginDb
    .getDb()
    .prepare('UPDATE trusted_signing_keys SET is_active = 0, revoked_at = ?, revoke_reason = ? WHERE id = ?')
    .run('2026-09-01T00:00:00.000Z', HOSTILE_REASON, 'legacy-key');
  await check('the tool echoes a stored hostile reason escaped, never raw', async () => {
    const response = await call(registry, 'mcp_od_registry_revoke_signing_key', {
      key_id: 'legacy-key',
      reason: 'again',
    });
    const text = textOf(response);
    assert.ok(!text.includes(ESC), 'a raw ESC reached the tool output');
    assert.ok(text.includes('\\u001b[2J'), `the reason must still be shown, escaped: ${text}`);
  });
  await check('the host script echoes it escaped too', () => {
    const result = runScript('legacy-key', 'again');
    assert.equal(result.status, 1);
    assert.ok(!result.stderr.includes(ESC), 'a raw ESC reached the terminal');
    assert.ok(result.stderr.includes('\\u001b[2J'), result.stderr);
  });

  // ---- L11 ---------------------------------------------------------------------------------------
  await check('add_signing_key no longer claims to reach the open world; install still does', () => {
    assert.equal(registry.get('mcp_od_registry_add_signing_key').config.annotations.openWorldHint, false);
    assert.equal(registry.get('mcp_od_registry_install').config.annotations.openWorldHint, true);
  });

  // ---- L10: readouts after the signer key is revoked --------------------------------------------
  addKey('market-key');
  const signed = installFixture('signed-plugin', 'market-key');
  const unsigned = installFixture('unsigned-plugin', null);
  const store = capture(marketplace, { pluginDb, pluginManager: {} });
  const verify = async (pluginId) =>
    (await call(store, 'mcp_od_store_verify', { pluginId, response_format: 'json' })).structuredContent;
  const report = async () =>
    (await call(store, 'mcp_od_store_security_report', { response_format: 'json' })).structuredContent;

  await check('CONTROL: while its key is trusted, a signed plugin verifies with no issues', async () => {
    const data = await verify(signed);
    assert.deepEqual(data.signature.signerKey, { state: 'active', revokedAt: null, covers: 'dist' });
    assert.deepEqual(data.issues, []);
    assert.equal((await report()).summary.pluginsWithUntrustedSigner, 0);
  });

  await call(registry, 'mcp_od_registry_revoke_signing_key', { key_id: 'market-key', reason: 'key exposed' });
  await check('after revocation, store_verify says so and lists it as an issue', async () => {
    const data = await verify(signed);
    assert.equal(data.signature.verified, true, 'the install-time verdict is history and stays as recorded');
    assert.equal(data.signature.signerKey.state, 'revoked');
    assert.match(data.signature.signerKey.revokedAt, /^\d{4}-\d\d-\d\dT/);
    assert.ok(
      data.issues.some((issue) => issue.includes('"market-key"') && issue.includes('revoked')),
      JSON.stringify(data.issues),
    );
  });
  await check('store_show carries the same signer state', async () => {
    const shown = await call(store, 'mcp_od_store_show', { pluginId: signed, response_format: 'json' });
    assert.equal(shown.structuredContent.signature.signerKey.state, 'revoked');
  });
  await check('the security report counts it apart from unsigned plugins', async () => {
    const data = await report();
    assert.equal(data.summary.pluginsWithUntrustedSigner, 1);
    assert.equal(data.pluginDetails.find((detail) => detail.id === signed).signerNoLongerTrusted, true);
    assert.equal(data.pluginDetails.find((detail) => detail.id === unsigned).signerNoLongerTrusted, false);
  });
  await check('CONTROL: an unsigned plugin has no signer to report and no signer issue', async () => {
    const data = await verify(unsigned);
    assert.equal(data.signature.signerKey, null);
    assert.deepEqual(data.issues, []);
  });

  await check('store_verify and store_rescan list what sits beside dist/, which activation refuses', async () => {
    const root = path.join(dataDir, 'extract', unsigned);
    fs.mkdirSync(path.join(root, 'node_modules'));
    fs.writeFileSync(path.join(root, 'package.json'), '{}');
    const rescan = await call(store, 'mcp_od_store_rescan', { pluginId: unsigned, response_format: 'json' });
    for (const data of [await verify(unsigned), rescan.structuredContent]) {
      assert.equal(data.issues.length, 2, JSON.stringify(data.issues));
      assert.match(data.issues.join('\n'), /"node_modules" sits beside dist\//);
      assert.match(data.issues.join('\n'), /"package\.json" sits beside dist\//);
    }
    assert.equal(rescan.structuredContent.match, true, 'dist/ itself is as declared');
    fs.rmSync(path.join(root, 'node_modules'), { recursive: true });
    fs.rmSync(path.join(root, 'package.json'));
    fs.renameSync(path.join(root, 'mcp-plugin.json'), path.join(dataDir, 'manifest.json'));
    fs.symlinkSync(path.join(dataDir, 'manifest.json'), path.join(root, 'mcp-plugin.json'));
    assert.match((await verify(unsigned)).issues.join(), /mcp-plugin\.json is missing .* not a regular file/);
  });
  await check('add_signing_key bounds the key and its owner', () => {
    const tool = 'mcp_od_registry_add_signing_key';
    assert.ok(schemaRefuses(registry, tool, 'public_key_pem', 'k'.repeat(16385)));
    for (const field of ['owner', 'enterprise_id']) {
      assert.ok(schemaRefuses(registry, tool, field, 'o'.repeat(201)), field);
      assert.ok(schemaRefuses(registry, tool, field, 'line one\nline two'), field);
      assert.ok(!schemaRefuses(registry, tool, field, 'VibeForge Systems'), field);
    }
  });

  await check('a host that cannot be asked reports the signer as unknown, never as active', async () => {
    const { getTrustedKeyRecord, ...withoutLookup } = pluginDb;
    assert.equal(typeof getTrustedKeyRecord, 'function', 'fixture problem: the real host has the lookup');
    const blind = capture(marketplace, { pluginDb: withoutLookup, pluginManager: {} });
    const response = await call(blind, 'mcp_od_store_verify', { pluginId: signed, response_format: 'json' });
    assert.equal(response.structuredContent.signature.signerKey.state, 'unknown');
    assert.ok(response.structuredContent.issues.some((issue) => issue.includes('unknown')));
  });
}

main()
  .catch((error) => {
    failures += 1;
    console.error(error);
  })
  .finally(() => {
    delete process.env.MCP_ALLOW_RUNTIME_TRUST_ANCHOR;
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (failures > 0) {
      console.error(`FAIL test_trust_anchor_hardening (${failures} failing)`);
      process.exit(1);
    }
    console.log('PASS test_trust_anchor_hardening');
  });
