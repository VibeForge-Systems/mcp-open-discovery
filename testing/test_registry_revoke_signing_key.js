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
// The opt-in gate gets checks of its own. Revoking sounds like the safe direction, but a caller who
// can withdraw the key the marketplace signs with can make every marketplace install fail — so it
// sits behind MCP_ALLOW_RUNTIME_TRUST_ANCHOR exactly as adding does, and "exactly" is pinned from
// both sides. The gate follows the repository's one boolean rule (env-flag.ts): both tools accept
// 1/true/yes/on in any case and with surrounding whitespace. Revoke is refused under a table of
// values that must read as off, and add is refused under 'false' — the value the env template
// ships, which a gate that only asked whether the variable was set would read as on. A value that
// is neither on nor off is refused too, by BOTH tools, as unreadable rather than as off.
//
// The accepted set WIDENED on purpose. 'yes', 'on', ' true' and 'true\n' used to be refused here,
// while the template told operators "Booleans accept 1/true/yes/on" and the plugin loader agreed.
// An operator who wrote `yes` meant on. What the old strictness actually bought — that a typo never
// opened the gate — is kept by refusing every unrecognised value instead of reading it as off.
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

// An opaque signed payload: no tree is walked against it. It must still be an mcpod-dist-v2
// value, because verifySignatures refuses a retired sha256:<hex> one before any key is consulted.
const DIST_HASH = 'mcpod-dist-v2:' + 'c'.repeat(64);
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

function cleanup() {
  delete process.env.MCP_ALLOW_RUNTIME_TRUST_ANCHOR;
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {}
}

const tools = new Map();
const fakeServer = {
  // The real McpServer throws on a second registration under one name. A bare Map.set would keep the
  // last one silently, so a definition duplicated under another tool's name would pass here and fail
  // on the first real boot.
  registerTool: (name, config, handler) => {
    if (tools.has(name)) throw new Error(`Tool ${name} is already registered`);
    tools.set(name, { config, handler });
  },
};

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

/** Set the opt-in to a value, or remove it entirely when the value is undefined. */
function setOptIn(value) {
  if (value === undefined) delete process.env.MCP_ALLOW_RUNTIME_TRUST_ANCHOR;
  else process.env.MCP_ALLOW_RUNTIME_TRUST_ANCHOR = value;
}
const shown = (value) => (value === undefined ? 'unset' : JSON.stringify(value));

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
  const d = keypair();
  const e = keypair();
  const f = keypair();
  const g = keypair();
  const h = keypair();
  const i = keypair();

  await check('the revoke tool is registered, and annotated as destructive', () => {
    const entry = tools.get('mcp_od_registry_revoke_signing_key');
    assert.ok(entry, 'mcp_od_registry_revoke_signing_key is not registered');
    assert.equal(entry.config.annotations.destructiveHint, true);
    assert.equal(entry.config.annotations.readOnlyHint, false);
  });

  // Every key the later checks lean on, added in ONE asserted step. An add that failed quietly would
  // leave a later control checking a key that was never there, so any failure here stops the run.
  // key-d through key-i are added under the other on spellings, which is where add's accepted values
  // are pinned.
  const added = new Map();
  await check('setup: add_signing_key accepts every on spelling of the opt-in, and stores nine keys', async () => {
    for (const [keyId, pair, optIn, keyType] of [
      ['key-a', a, 'true', 'vibeforge'],
      ['key-b', b, 'true', undefined],
      ['key-c', c, 'true', undefined],
      ['key-d', d, '1', undefined],
      ['key-e', e, 'TRUE', undefined],
      ['key-f', f, 'yes', undefined],
      ['key-g', g, 'on', undefined],
      ['key-h', h, ' true', undefined],
      ['key-i', i, 'true\n', undefined],
    ]) {
      setOptIn(optIn);
      const args = { key_id: keyId, public_key_pem: pair.pem, algorithm: 'Ed25519', owner: 'fixture' };
      if (keyType) args.key_type = keyType;
      const res = await call('mcp_od_registry_add_signing_key', args);
      assert.ok(!isError(res), `adding ${keyId} with the opt-in ${shown(optIn)} failed: ${textOf(res)}`);
      assert.ok(pluginDb.getTrustedKeyRecord(keyId), `${keyId} was reported added but is not in the trust store`);
      added.set(keyId, res);
    }
  });
  if (failures > 0) {
    console.error('\nsetup failed; every later check depends on those keys, so stopping here');
    cleanup();
    process.exit(1);
  }

  await check('add_signing_key records the key_type it is given, and reports it back', () => {
    assert.equal(pluginDb.getTrustedKeyRecord('key-a').key_type, 'vibeforge');
    assert.equal(added.get('key-a').structuredContent.key_type, 'vibeforge');
  });

  await check('CONTROL: an omitted key_type still defaults to enterprise, in the store and in the reply', () => {
    assert.equal(pluginDb.getTrustedKeyRecord('key-b').key_type, 'enterprise');
    assert.equal(added.get('key-b').structuredContent.key_type, 'enterprise');
  });

  // The control for this refusal is the setup above: the same call succeeded nine times with the
  // opt-in on, so a refusal here is the gate and not a broken add.
  await check('a key that does not fit its algorithm is refused, and its id stays free', async () => {
    setOptIn('true');
    const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const args = {
      key_id: 'key-p256',
      public_key_pem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      owner: 'fixture',
    };
    const wrong = await call('mcp_od_registry_add_signing_key', { ...args, algorithm: 'Ed25519' });
    assert.ok(isError(wrong), 'a P-256 key was stored as Ed25519');
    assert.match(textOf(wrong), /does not go with Ed25519/);
    assert.equal(pluginDb.getTrustedKeyRecord('key-p256'), undefined);
    const right = await call('mcp_od_registry_add_signing_key', { ...args, algorithm: 'ECDSA-P256-SHA256' });
    assert.ok(!isError(right), textOf(right));
    assert.equal(pluginDb.getTrustedKeyRecord('key-p256').algorithm, 'ECDSA-P256-SHA256');
  });

  await check("with the opt-in at 'false', add_signing_key is refused and stores nothing", async () => {
    setOptIn('false');
    const x = keypair();
    const res = await call('mcp_od_registry_add_signing_key', {
      key_id: 'key-x',
      public_key_pem: x.pem,
      algorithm: 'Ed25519',
      owner: 'fixture',
    });
    assert.ok(isError(res), "add ran with MCP_ALLOW_RUNTIME_TRUST_ANCHOR='false'");
    assert.match(textOf(res), /disabled/);
    assert.equal(pluginDb.getTrustedKeyRecord('key-x'), undefined);
  });

  // Values that must read as OFF. Unset and '' would be refused by almost any gate, so they only pin
  // the default path. The rest are the discriminating ones: 'false', '0', 'no' and 'off' are all
  // non-empty, so a gate that only asked whether the variable was set lets them through; 'OFF' and
  // ' false' catch one that forgot case or whitespace on the off side.
  await check('revoke is refused, and key-a keeps verifying, under every value that reads as off', async () => {
    for (const value of [undefined, '', 'false', '0', 'no', 'off', 'OFF', ' false']) {
      setOptIn(value);
      const res = await call('mcp_od_registry_revoke_signing_key', { key_id: 'key-a', reason: 'must not happen' });
      assert.ok(isError(res), `revoke ran with MCP_ALLOW_RUNTIME_TRUST_ANCHOR ${shown(value)}`);
      assert.match(textOf(res), /disabled/, `refused under ${shown(value)}, but not by the gate: ${textOf(res)}`);
      assert.equal(pluginDb.getTrustedKeyRecord('key-a').is_active, 1, `key-a was revoked under ${shown(value)}`);
    }
    assert.equal(verifySignatures(signedBy(a.privateKey, 'key-a')).verified, true);
  });

  // Values that are neither on nor off. Each must be refused by BOTH tools, and refused as
  // unreadable — the reply names the variable and the value — not quietly read as off. 'false\ntrue'
  // is the one a per-line or "contains true" gate would open; 'yes ' and 'true\n' are on, not here.
  await check('both tools refuse an unreadable opt-in, naming it, and change nothing', async () => {
    for (const value of ['maybe', 'ture', 'enabled', 'false\ntrue', '{{MCP_ALLOW_RUNTIME_TRUST_ANCHOR}}']) {
      setOptIn(value);
      const revoke = await call('mcp_od_registry_revoke_signing_key', { key_id: 'key-a', reason: 'must not happen' });
      assert.ok(isError(revoke), `revoke ran with MCP_ALLOW_RUNTIME_TRUST_ANCHOR ${shown(value)}`);
      assert.match(textOf(revoke), /MCP_ALLOW_RUNTIME_TRUST_ANCHOR=".*" is not a boolean/s, textOf(revoke));
      assert.doesNotMatch(textOf(revoke), /disabled/, `${shown(value)} was read as off rather than refused`);
      assert.equal(pluginDb.getTrustedKeyRecord('key-a').is_active, 1, `key-a was revoked under ${shown(value)}`);

      const x = keypair();
      const add = await call('mcp_od_registry_add_signing_key', {
        key_id: 'key-unreadable',
        public_key_pem: x.pem,
        algorithm: 'Ed25519',
        owner: 'fixture',
      });
      assert.ok(isError(add), `add ran with MCP_ALLOW_RUNTIME_TRUST_ANCHOR ${shown(value)}`);
      assert.match(textOf(add), /MCP_ALLOW_RUNTIME_TRUST_ANCHOR=".*" is not a boolean/s, textOf(add));
      assert.equal(pluginDb.getTrustedKeyRecord('key-unreadable'), undefined, `add stored a key under ${shown(value)}`);
    }
    assert.equal(verifySignatures(signedBy(a.privateKey, 'key-a')).verified, true);
  });

  // And the values that MUST count, on the revoke side: every on spelling add accepted in setup
  // ('true' is THE POINT below). Each value gets a key of its own, so each is shown to take effect
  // rather than riding on an earlier revocation.
  await check('revoke accepts every on spelling of the opt-in, exactly as add did', async () => {
    for (const [value, keyId, pair] of [
      ['1', 'key-d', d],
      ['TRUE', 'key-e', e],
      ['yes', 'key-f', f],
      ['on', 'key-g', g],
      [' true', 'key-h', h],
      ['true\n', 'key-i', i],
    ]) {
      setOptIn(value);
      assert.equal(
        verifySignatures(signedBy(pair.privateKey, keyId)).verified,
        true,
        `precondition: ${keyId} verifies`,
      );
      const res = await call('mcp_od_registry_revoke_signing_key', { key_id: keyId, reason: `opt-in ${value}` });
      assert.ok(!isError(res), `revoke refused with the opt-in ${shown(value)}: ${textOf(res)}`);
      assert.equal(verifySignatures(signedBy(pair.privateKey, keyId)).verified, false, `${keyId} still verifies`);
    }
  });

  await check('THE POINT: revoking through MCP makes the same signature stop verifying', async () => {
    setOptIn('true');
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

  // The message is asserted, not just the error flag: a handler that skipped the lookup would still
  // come back isError, from the TypeError of reading a field off a missing record.
  await check('revoking an unknown key is refused, says which, and changes nothing', async () => {
    const res = await call('mcp_od_registry_revoke_signing_key', { key_id: 'no-such-key', reason: 'typo' });
    assert.ok(isError(res));
    assert.match(textOf(res), /No trusted key with id "no-such-key"/);
    assert.equal(pluginDb.getTrustedKeyRecord('no-such-key'), undefined);
    assert.equal(verifySignatures(signedBy(c.privateKey, 'key-c')).verified, true);
  });

  // The opt-in is on and key-b is still trusted, so if the schema let whitespace through, the handler
  // would revoke key-b with an empty reason — the input the host script refuses.
  await check('a whitespace-only reason is rejected by the input schema, and key-b stays trusted', async () => {
    setOptIn('true');
    await assert.rejects(
      call('mcp_od_registry_revoke_signing_key', { key_id: 'key-b', reason: '   ' }),
      (error) => error.name === 'ZodError',
    );
    assert.equal(pluginDb.getTrustedKeyRecord('key-b').is_active, 1);
  });

  await check('an empty reason is rejected by the input schema', () => {
    const reason = tools.get('mcp_od_registry_revoke_signing_key')?.config.inputSchema.reason;
    assert.ok(reason, 'the revoke tool has no reason schema to test');
    assert.equal(reason.safeParse('leaked').success, true, 'control: a real reason must parse');
    assert.equal(reason.safeParse('').success, false);
  });

  cleanup();
  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\nall checks passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
