'use strict';

// A TRUST ANCHOR YOU CANNOT WITHDRAW IS NOT A TRUST DECISION, IT IS A ONE-WAY DOOR.
//
// `trusted_signing_keys` has carried is_active, revoked_at and revoke_reason since the table was
// created, and verifySignatures has always honoured the first — signature-verifier.ts skips a key
// where `!key.is_active`, so an install signed only by that key stops verifying. The ENFORCEMENT
// half was built and tested. The ADMINISTRATIVE half was not: insertTrustedKey hardcodes
// is_active = 1, and before revokeTrustedKey nothing in the tree wrote any of those three columns.
// A key an operator added stayed trusted until somebody opened the SQLite file by hand.
//
// That became load-bearing when the marketplace became a trust root. Rotation means publishing a
// new key and retiring the old one, and "retire" had no implementation — so a leaked key could not
// be withdrawn from any deployment that had added it.
//
// WHAT MAKES THIS SUITE NOT DECORATIVE: it does not assert that a column changed. It signs a real
// payload with a real Ed25519 key, proves verification SUCCEEDS, revokes, and proves the same
// signature over the same bytes now FAILS. A test that only read back revoked_at would pass on a
// build where verifySignatures had stopped consulting is_active — which is the half that actually
// protects anyone.
//
// The second key is the control. Without it, "revocation works" is indistinguishable from
// "verification is broken", and those look identical from inside a single-key test.
//
// Binds nothing, touches no network, runs against a throwaway database under the system temp dir.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// An opaque signed payload: no tree is walked against it. It must still be an mcpod-dist-v2
// value, because verifySignatures refuses a retired sha256:<hex> one before any key is consulted.
const DIST_HASH = 'mcpod-dist-v2:' + 'a'.repeat(64);

// A 1024-bit RSA public key, which is too short to be trusted. Its modulus is all ones: it is nobody's key.
const RSA_1024_PUBLIC_KEY = crypto
  .createPublicKey({ key: { kty: 'RSA', n: Buffer.alloc(128, 255).toString('base64url'), e: 'AQAB' }, format: 'jwk' })
  .export({ type: 'spki', format: 'pem' });

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${name}\n       ${error.message}`);
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'revoke-keys-'));
process.env.DATA_DIR = dataDir;
process.env.PLUGIN_DB_PATH = path.join(dataDir, 'plugin_store.db');
delete process.env.REQUIRE_SIGNATURES;
delete process.env.PLUGIN_REQUIRE_SIGNED;

const pluginDb = require('../dist-ts/src/plugins/db/plugin-db');
const { verifySignatures } = require('../dist-ts/src/plugins/integrity/signature-verifier');

/** Mint an Ed25519 key, trust it, and return a manifest-signature entry over DIST_HASH. */
function trustAndSign(keyId) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  pluginDb.insertTrustedKey({
    id: keyId,
    key_type: 'enterprise',
    algorithm: 'Ed25519',
    public_key_pem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    owner: 'fixture',
    enterprise_id: null,
    added_at: new Date().toISOString(),
    added_by: 'fixture',
  });
  // The payload OD signs is the dist hash STRING as utf8 bytes — not the bundle, not a re-hash.
  const signature = crypto.sign(null, Buffer.from(DIST_HASH, 'utf8'), privateKey);
  return { alg: 'Ed25519', signature: signature.toString('base64'), keyId };
}

const manifestSignedBy = (entry) => ({
  name: 'fixture',
  version: '1.0.0',
  dist: { hash: DIST_HASH },
  signatures: [entry],
});

console.log('a revoked trust anchor stops verifying signatures');

const keyA = trustAndSign('fixture-key-a');
const keyB = trustAndSign('fixture-key-b');

check('a signature from a trusted key verifies before revocation', () => {
  const result = verifySignatures(manifestSignedBy(keyA));
  assert.equal(result.verified, true, `expected verified, got ${JSON.stringify(result)}`);
  assert.equal(result.keyId, 'fixture-key-a');
});

check('revokeTrustedKey reports that it changed something', () => {
  assert.equal(pluginDb.revokeTrustedKey('fixture-key-a', 'leaked in fixture'), true);
});

check('THE POINT: the same signature over the same bytes no longer verifies', () => {
  const result = verifySignatures(manifestSignedBy(keyA));
  assert.equal(result.verified, false, 'a revoked key still verified — revocation does not reach the verifier');
});

check('CONTROL: the other key still verifies, so revocation is targeted and verification is not simply broken', () => {
  const result = verifySignatures(manifestSignedBy(keyB));
  assert.equal(result.verified, true, `revoking one key broke verification for another: ${JSON.stringify(result)}`);
  assert.equal(result.keyId, 'fixture-key-b');
});

check('the verification path cannot see a revoked key at all', () => {
  assert.equal(pluginDb.getTrustedSigningKey('fixture-key-a'), undefined);
  assert.ok(pluginDb.getTrustedSigningKey('fixture-key-b'), 'the active key must still be reachable');
});

check('the audit path CAN see it, with when and why', () => {
  const record = pluginDb.getTrustedKeyRecord('fixture-key-a');
  assert.ok(record, 'a revoked key must remain inspectable — otherwise the audit trail is the deletion');
  assert.equal(record.is_active, 0);
  assert.equal(record.revoke_reason, 'leaked in fixture');
  assert.doesNotThrow(() => new Date(record.revoked_at).toISOString());
});

check('revoking twice reports no change rather than pretending', () => {
  assert.equal(pluginDb.revokeTrustedKey('fixture-key-a', 'again'), false);
});

check('revoking a key that was never trusted reports no change', () => {
  assert.equal(pluginDb.revokeTrustedKey('no-such-key', 'typo'), false);
});

check('a second revoke does not overwrite the original reason', () => {
  // The first revocation is the one that matters; a later call must not rewrite history.
  assert.equal(pluginDb.getTrustedKeyRecord('fixture-key-a').revoke_reason, 'leaked in fixture');
});

check('a key that cannot be used, or was revoked, is refused before anything is stored', () => {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const revokedPem = pluginDb.getTrustedKeyRecord('fixture-key-a').public_key_pem;
  const pem = (key) => key.export({ type: 'spki', format: 'pem' }).toString();
  const add = (public_key_pem, algorithm = 'Ed25519') =>
    pluginDb.insertTrustedKey({
      id: 'refused-key',
      key_type: 'enterprise',
      algorithm,
      public_key_pem,
      owner: 'fixture',
      enterprise_id: null,
      added_at: new Date().toISOString(),
      added_by: 'fixture',
    });
  assert.throws(() => add(RSA_1024_PUBLIC_KEY, 'RSA-SHA256'), /1024/);
  assert.throws(() => add('not a key'), /public key/i);
  assert.throws(() => add(revokedPem), /revoked on this server, under the id "fixture-key-a"\. Nothing was added/);
  // The same key in another encoding of the text.
  assert.throws(() => add(`\n${revokedPem.replace(/\n/g, '\r\n')}`), /fixture-key-a/);
  assert.equal(pluginDb.getTrustedKeyRecord('refused-key'), undefined);
  assert.doesNotThrow(() => add(pem(publicKey)), 'CONTROL: another key goes in');
});

try {
  fs.rmSync(dataDir, { recursive: true, force: true });
} catch {}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall checks passed');
