'use strict';

// A TRUST ANCHOR CAN BE WITHDRAWN THROUGH MCP, AND ADDING ONE RECORDS THE TYPE IT WAS GIVEN.
//
// PR #117 made revocation possible — revokeTrustedKey, and scripts/revoke-signing-key.js on the host.
// An operator who reaches this server only through MCP still could not use it. This suite drives the
// BUILT registry-tools plugin, through the same createPlugin(server, services) entry the loader calls,
// with the real plugin database injected — so it exercises the tool an MCP client actually reaches,
// not a copy of its logic.
//
// WHAT MAKES IT NOT DECORATIVE: the central check does not read back a column. It signs a real
// Ed25519 payload, proves verification succeeds, revokes through the MCP tool, and proves the SAME
// signature over the SAME bytes now fails. An untouched second key is the control: without it,
// "revocation works" and "verification is broken" look identical.
//
// The opt-in gate gets its own check. Revoking sounds like the safe direction, but a caller who can
// withdraw the key the marketplace signs with can make every marketplace install fail — so it sits
// behind MCP_ALLOW_RUNTIME_TRUST_ANCHOR exactly as adding does.
//
// It also pins the key_type fix: add_signing_key used to record 'enterprise' whatever it was told, so
// a marketplace key added from its own GET /api/keys (key_type 'vibeforge') landed as the wrong type.
//
// Arguments are validated with each field's own schema before the handler runs, as the SDK does, so
// the input contract is exercised too. Throwaway database under the system temp dir; no network.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DIST_HASH = 'sha256:' + 'c'.repeat(64);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-revoke-'));
process.env.DATA_DIR = dataDir;
process.env.PLUGIN_DB_PATH = path.join(dataDir, 'plugin_store.db');
delete process.env.MCP_ALLOW_RUNTIME_TRUST_ANCHOR;

const pluginDb = require('../dist-ts/src/plugins/db/plugin-db');
const { verifySignatures } = require('../dist-ts/src/plugins/integrity/signature-verifier');
const { createPlugin } = require('../plugins/src/registry-tools/dist/index.js');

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

const tools = new Map();
const fakeServer = { registerTool: (name, config, handler) => tools.set(name, { config, handler }) };

/** Validate args with each field's own schema, as the SDK would, then call the handler. */
async function call(name, args) {
  const entry = tools.get(name);
  if (!entry) throw new Error(`tool ${name} was not registered`);
  const parsed = {};
  for (const [key, schema] of Object.entries(entry.config.inputSchema)) {
    const value = schema.parse(args[key]);
    if (value !== undefined) parsed[key] = value;
  }
  return entry.handler(parsed, {});
}
const isError = (res) => res.isError === true || typeof res.structuredContent?.error === 'string';
const textOf = (res) => (res.content || []).map((part) => part.text).join('\n');

function keypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, pem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
}
function signedBy(privateKey, keyId) {
  const signature = crypto.sign(null, Buffer.from(DIST_HASH, 'utf8'), privateKey).toString('base64');
  return {
    name: 'fixture',
    version: '1.0.0',
    dist: { hash: DIST_HASH },
    signatures: [{ alg: 'Ed25519', keyId, signature }],
  };
}

(async () => {
  await createPlugin(fakeServer, { pluginDb, pluginManager: {} });
  console.log('registry-tools can withdraw a trust anchor, and records the key type it was given');

  const a = keypair();
  const b = keypair();
  const c = keypair();

  await check('the revoke tool is registered, and annotated as destructive', () => {
    const entry = tools.get('mcp_od_registry_revoke_signing_key');
    assert.ok(entry, 'mcp_od_registry_revoke_signing_key is not registered');
    assert.equal(entry.config.annotations.destructiveHint, true);
    assert.equal(entry.config.annotations.readOnlyHint, false);
  });

  process.env.MCP_ALLOW_RUNTIME_TRUST_ANCHOR = 'true';
  await check('add_signing_key records the key_type it is given', async () => {
    const res = await call('mcp_od_registry_add_signing_key', {
      key_id: 'key-a',
      public_key_pem: a.pem,
      algorithm: 'Ed25519',
      owner: 'fixture',
      key_type: 'vibeforge',
    });
    assert.ok(!isError(res), textOf(res));
    assert.equal(pluginDb.getTrustedKeyRecord('key-a').key_type, 'vibeforge');
  });

  await check('CONTROL: an omitted key_type still defaults to enterprise', async () => {
    const res = await call('mcp_od_registry_add_signing_key', {
      key_id: 'key-b',
      public_key_pem: b.pem,
      algorithm: 'Ed25519',
      owner: 'fixture',
    });
    assert.ok(!isError(res), textOf(res));
    assert.equal(pluginDb.getTrustedKeyRecord('key-b').key_type, 'enterprise');
    await call('mcp_od_registry_add_signing_key', {
      key_id: 'key-c',
      public_key_pem: c.pem,
      algorithm: 'Ed25519',
      owner: 'fixture',
    });
  });

  await check('with the opt-in unset, revoke is refused and the key keeps verifying', async () => {
    delete process.env.MCP_ALLOW_RUNTIME_TRUST_ANCHOR;
    const res = await call('mcp_od_registry_revoke_signing_key', { key_id: 'key-a', reason: 'must not happen' });
    assert.ok(isError(res), 'revoke ran without MCP_ALLOW_RUNTIME_TRUST_ANCHOR');
    assert.equal(pluginDb.getTrustedKeyRecord('key-a').is_active, 1);
    assert.equal(verifySignatures(signedBy(a.privateKey, 'key-a')).verified, true);
  });

  await check('THE POINT: revoking through MCP makes the same signature stop verifying', async () => {
    process.env.MCP_ALLOW_RUNTIME_TRUST_ANCHOR = 'true';
    assert.equal(verifySignatures(signedBy(a.privateKey, 'key-a')).verified, true, 'precondition: key-a verifies');
    const res = await call('mcp_od_registry_revoke_signing_key', { key_id: 'key-a', reason: 'leaked in fixture' });
    assert.ok(!isError(res), textOf(res));
    assert.equal(verifySignatures(signedBy(a.privateKey, 'key-a')).verified, false, 'a revoked key still verified');
  });

  await check('CONTROL: an untouched key still verifies, so revocation was targeted', () => {
    assert.equal(verifySignatures(signedBy(b.privateKey, 'key-b')).verified, true);
  });

  await check('revoking again is refused, says so, and keeps the original reason', async () => {
    const res = await call('mcp_od_registry_revoke_signing_key', { key_id: 'key-a', reason: 'second attempt' });
    assert.ok(isError(res));
    assert.match(textOf(res), /already revoked/);
    assert.equal(pluginDb.getTrustedKeyRecord('key-a').revoke_reason, 'leaked in fixture');
  });

  await check('revoking an unknown key is refused and changes nothing', async () => {
    const res = await call('mcp_od_registry_revoke_signing_key', { key_id: 'no-such-key', reason: 'typo' });
    assert.ok(isError(res));
    assert.equal(verifySignatures(signedBy(c.privateKey, 'key-c')).verified, true);
  });

  await check('an empty reason is rejected by the input schema', () => {
    assert.throws(() => tools.get('mcp_od_registry_revoke_signing_key').config.inputSchema.reason.parse(''));
  });

  delete process.env.MCP_ALLOW_RUNTIME_TRUST_ANCHOR;
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {}
  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\nall checks passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
