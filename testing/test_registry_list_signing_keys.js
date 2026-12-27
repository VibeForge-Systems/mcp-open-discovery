'use strict';

// THE TRUST STORE CAN BE READ OVER MCP: WHICH KEYS VERIFY, AND WHAT HAPPENED TO THE ONES THAT DON'T.
//
// Before mcp_od_registry_list_signing_keys, an MCP client could add a trust anchor and revoke one
// (both behind MCP_ALLOW_RUNTIME_TRUST_ANCHOR) but had no way to see what the store held. The only
// readout was the SQLite file on the host.
//
// This suite drives the BUILT registry-tools plugin through createPlugin(server, services) with the
// real plugin database injected, as the loader does. Rows are written the way they arrive in the
// field: through the db sink (the seed and the host scripts use it), and one through raw SQL, to stand
// for a row written before any bound existed.
//
// WHAT MAKES IT NOT DECORATIVE:
// - "active" is checked against verifySignatures, the thing that decides installs, not against the
//   column the tool itself reads. A tool that reported the column inverted or ignored it fails here.
// - The fingerprint is checked against the PEM body decoded by hand (an SPKI PEM is the DER in base64),
//   not against the createPublicKey path the tool uses.
// - The listing's key ids are compared with a raw SELECT, so a row the tool drops is caught.
//
// Throwaway database under the system temp dir; no network.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// An opaque signed payload: no tree is walked against it. It must still be an mcpod-dist-v2
// value, because verifySignatures refuses a retired sha256:<hex> one before any key is consulted.
const DIST_HASH = 'mcpod-dist-v2:' + 'd'.repeat(64);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-list-keys-'));
process.env.DATA_DIR = dataDir;
process.env.PLUGIN_DB_PATH = path.join(dataDir, 'plugin_store.db');
// The rows an operator wrote are the subject here; the keys the server ships with get a check of their own.
process.env.PLUGIN_TRUST_SHIPPED_KEYS = 'false';
delete process.env.MCP_ALLOW_RUNTIME_TRUST_ANCHOR;
delete process.env.VIBEFORGE_PUBLIC_KEY_PEM;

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
const fakeServer = {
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
const LIST = 'mcp_od_registry_list_signing_keys';

async function listJson(includeRevoked) {
  const res = await call(LIST, { include_revoked: includeRevoked, response_format: 'json' });
  assert.ok(!isError(res), textOf(res));
  return res.structuredContent;
}
async function listMarkdown(includeRevoked) {
  const res = await call(LIST, { include_revoked: includeRevoked });
  assert.ok(!isError(res), textOf(res));
  return textOf(res);
}

function ed25519() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, pem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), alg: 'Ed25519' };
}
function rsa() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { privateKey, pem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), alg: 'RSA-SHA256' };
}
function signedBy(pair, keyId) {
  const payload = Buffer.from(DIST_HASH, 'utf8');
  const signature = crypto.sign(pair.alg === 'Ed25519' ? null : 'sha256', payload, pair.privateKey).toString('base64');
  return {
    name: 'fixture',
    version: '1.0.0',
    dist: { hash: DIST_HASH },
    signatures: [{ alg: pair.alg, keyId, signature }],
  };
}
/** An SPKI PEM's body IS the DER, base64-encoded: the fingerprint computed without createPublicKey. */
function fingerprintByHand(pem) {
  const body = pem.replace(/-----(BEGIN|END) PUBLIC KEY-----/g, '').replace(/\s+/g, '');
  return 'sha256:' + crypto.createHash('sha256').update(Buffer.from(body, 'base64')).digest('hex');
}
function insert(id, pair, extra = {}) {
  pluginDb.insertTrustedKey({
    id,
    key_type: 'enterprise',
    algorithm: pair.alg,
    public_key_pem: pair.pem,
    owner: 'fixture-owner',
    enterprise_id: null,
    added_at: new Date().toISOString(),
    added_by: 'host-script:ops',
    ...extra,
  });
}

(async () => {
  await createPlugin(fakeServer, { pluginDb, pluginManager: {} });
  console.log('registry-tools lists the trust store, revoked keys and who revoked them included');

  const live = ed25519();
  const old = ed25519();
  const wide = rsa();
  const hostile = ed25519();
  const keys = { 'key-live': live, 'key-old': old, 'key-rsa': wide, 'key-hostile': hostile };

  insert('key-live', live);
  insert('key-old', old, { owner: 'previous-team' });
  insert('key-rsa', wide, { key_type: 'vibeforge', enterprise_id: 'ent-7' });
  // Written as an out-of-band row could be: nothing on the insert path bounds owner or added_by.
  insert('key-hostile', hostile, { owner: 'evil\u001b[2J\u001b]0;pwned\u0007', added_by: 'seed\r\noperator' });
  // Only a row stored before insertTrustedKey checked the key can look like this, so it is written the way
  // such a row exists: straight into the table.
  insert('key-broken', live);
  pluginDb
    .getDb()
    .prepare('UPDATE trusted_signing_keys SET public_key_pem = ? WHERE id = ?')
    .run('not a pem at all', 'key-broken');
  pluginDb.revokeTrustedKey('key-old', 'rotated to key-live', 'oauth:alice');
  // A reason from before reasons were bounded: normalizeRevokeReason would refuse this one today.
  pluginDb
    .getDb()
    .prepare(
      'UPDATE trusted_signing_keys SET is_active = 0, revoked_at = ?, revoke_reason = ?, revoked_by = NULL WHERE id = ?',
    )
    .run('2026-01-01T00:00:00.000Z', 'clear\u001b[2Jscreen', 'key-hostile');

  const rowIds = pluginDb
    .getDb()
    .prepare('SELECT id FROM trusted_signing_keys')
    .all()
    .map((row) => row.id)
    .sort();

  await check('the tool is registered and annotated read-only and closed-world', () => {
    const entry = tools.get(LIST);
    assert.ok(entry, `${LIST} is not registered`);
    assert.equal(entry.config.annotations.readOnlyHint, true);
    assert.equal(entry.config.annotations.destructiveHint, false);
    assert.equal(entry.config.annotations.openWorldHint, false);
  });

  await check('the registry-tools manifest declares it, beside the tools that change the store', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', 'plugins', 'src', 'registry-tools', 'mcp-plugin.json'), 'utf8'),
    );
    assert.ok(manifest.capabilities.tools.includes(LIST));
  });

  await check('it answers with MCP_ALLOW_RUNTIME_TRUST_ANCHOR unset: reading changes nothing', async () => {
    assert.equal(process.env.MCP_ALLOW_RUNTIME_TRUST_ANCHOR, undefined);
    const res = await call(LIST, {});
    assert.ok(!isError(res), textOf(res));
    assert.doesNotMatch(textOf(res), /disabled/);
  });

  let listed;
  await check('every row in the store is listed, revoked ones included, and nothing else', async () => {
    listed = await listJson(true);
    assert.deepEqual(listed.keys.map((key) => key.key_id).sort(), rowIds);
    assert.equal(listed.count, rowIds.length);
    assert.equal(listed.active_count + listed.revoked_count, rowIds.length);
  });
  const byId = new Map((listed?.keys ?? []).map((key) => [key.key_id, key]));

  await check('a revoked key carries when, by whom and why, as the revoke wrote them', () => {
    const key = byId.get('key-old');
    const row = pluginDb.getTrustedKeyRecord('key-old');
    assert.equal(key.state, 'revoked');
    assert.equal(key.revoked_by, 'oauth:alice');
    assert.equal(key.revoke_reason, 'rotated to key-live');
    assert.equal(key.revoked_at, row.revoked_at);
    assert.equal(key.owner, 'previous-team');
    assert.equal(key.added_by, 'host-script:ops');
    assert.equal(key.added_at, row.added_at);
  });

  await check('every other column is reported as stored', () => {
    const key = byId.get('key-rsa');
    assert.deepEqual(
      [key.key_type, key.algorithm, key.owner, key.enterprise_id, key.revoked_at, key.revoked_by, key.revoke_reason],
      ['vibeforge', 'RSA-SHA256', 'fixture-owner', 'ent-7', null, null, null],
    );
  });

  await check(
    'THE POINT: "active" is exactly what the signature verifier accepts, for every key we can sign with',
    () => {
      let seen = { active: 0, revoked: 0 };
      for (const [keyId, pair] of Object.entries(keys)) {
        const verified = verifySignatures(signedBy(pair, keyId)).verified;
        const state = byId.get(keyId).state;
        assert.equal(
          state === 'active',
          verified,
          `${keyId} is listed ${state} but the verifier says verified=${verified}`,
        );
        seen[state] += 1;
      }
      // Both sides have to occur, or the equality above proved only half of itself.
      assert.ok(seen.active >= 2 && seen.revoked >= 2, JSON.stringify(seen));
    },
  );

  await check('the fingerprint is sha256 over the SPKI DER, for Ed25519 and RSA alike', () => {
    for (const keyId of ['key-live', 'key-old', 'key-rsa']) {
      assert.equal(byId.get(keyId).fingerprint, fingerprintByHand(keys[keyId].pem), keyId);
    }
    assert.notEqual(byId.get('key-live').fingerprint, byId.get('key-old').fingerprint);
  });

  await check('a stored PEM that does not parse gives fingerprint null and does not sink the listing', async () => {
    assert.equal(byId.get('key-broken').fingerprint, null);
    assert.equal(byId.get('key-broken').state, 'active');
    assert.match(
      await listMarkdown(true),
      /"key-broken".*\n {2}- fingerprint: none: the stored public key does not parse/,
    );
  });

  await check('include_revoked:false lists only the active keys, and still counts the hidden ones', async () => {
    const active = await listJson(false);
    assert.deepEqual(
      active.keys.map((key) => key.key_id).sort(),
      listed.keys
        .filter((key) => key.state === 'active')
        .map((key) => key.key_id)
        .sort(),
    );
    assert.ok(active.keys.every((key) => key.state === 'active'));
    assert.equal(active.revoked_count, 2);
    assert.match(await listMarkdown(false), /2 revoked \(2 revoked not shown\)/);
  });

  await check('the markdown names who revoked a key and why', async () => {
    assert.match(await listMarkdown(true), /revoked "[^"]+" by "oauth:alice": "rotated to key-live"/);
  });

  await check('no control character stored in the trust store reaches the output raw', async () => {
    const markdown = await listMarkdown(true);
    const json = JSON.stringify(await listJson(true));
    // Line breaks are the markdown's own; every other control character must arrive escaped.
    assert.doesNotMatch(markdown, /[\u0000-\u0009\u000b-\u001f\u007f]/u);
    assert.match(markdown, /owner "evil\\u001b\[2J\\u001b\]0;pwned\\u0007"/);
    assert.match(markdown, /by "seed\\r\\noperator"/);
    assert.match(markdown, /"clear\\u001b\[2Jscreen"/);
    // The structured half is JSON, which escapes them by construction; this pins that it stays JSON.
    assert.doesNotMatch(json, /[\u0000-\u001f]/u);
  });

  await check('the public key itself is not in the output: the fingerprint stands in for it', async () => {
    for (const output of [await listMarkdown(true), JSON.stringify(await listJson(true))]) {
      assert.doesNotMatch(output, /BEGIN PUBLIC KEY/);
      assert.ok(!output.includes(live.pem.split('\n')[1]), 'a line of the PEM body is in the output');
    }
  });

  await check('a key the server ships with is listed first, and each key says what its signature covers', async () => {
    const shippedModule = require('../dist-ts/src/plugins/integrity/shipped-signing-keys');
    const saved = shippedModule.SHIPPED_SIGNING_KEYS;
    const pair = ed25519();
    shippedModule.SHIPPED_SIGNING_KEYS = [
      { id: 'key-shipped', owner: 'suite', public_key_pem: pair.pem, shipped_since: '2026-01-02' },
    ];
    delete process.env.PLUGIN_TRUST_SHIPPED_KEYS;
    try {
      const { keys: withShipped } = await listJson(true);
      assert.deepEqual(
        [withShipped[0].key_id, withShipped[0].signature_covers, withShipped[0].fingerprint],
        ['key-shipped', 'manifest', fingerprintByHand(pair.pem)],
      );
      assert.ok(withShipped.slice(1).every((key) => key.signature_covers === 'dist'));
      const markdown = await listMarkdown(true);
      assert.match(markdown, /"key-shipped".*\n.*\n {2}- its signature covers the whole manifest and the code/);
      assert.match(markdown, /"key-live".*\n.*\n {2}- its signature covers the plugin's code only/);
    } finally {
      shippedModule.SHIPPED_SIGNING_KEYS = saved;
      process.env.PLUGIN_TRUST_SHIPPED_KEYS = 'false';
    }
    assert.deepEqual((await listJson(true)).keys.map((key) => key.key_id).sort(), rowIds, 'the opt-out still lists it');
  });

  await check('with no active key left, the listing warns that every non-builtin install will be refused', async () => {
    assert.doesNotMatch(await listMarkdown(true), /No active key/, 'precondition: active keys exist');
    for (const key of listed.keys.filter((entry) => entry.state === 'active')) {
      pluginDb.revokeTrustedKey(key.key_id, 'emptying the store', 'test');
    }
    const markdown = await listMarkdown(false);
    assert.match(markdown, /0 active/);
    assert.match(markdown, /No active key: every install that is not a builtin will be refused/);
  });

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
