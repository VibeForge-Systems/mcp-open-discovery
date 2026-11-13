'use strict';

// Regression tests for the plugin-integrity signature verifier (launch-readiness audit):
//   verifySignature(distHash, signature, publicKeyPem, algorithm) must
//     - return true for a genuine signature over the exact dist hash, and
//     - return false for a tampered hash, a tampered signature, or a wrong public key,
//   for BOTH supported algorithms: 'Ed25519' and 'RSA-SHA256'.
//
// The payload is the UTF-8 bytes of the dist.hash string, unchanged by the mcpod-dist-v2 cutover.
// What the cutover adds is the tag INSIDE those bytes, so a signature made over a retired v1 string
// can never verify a v2 one, even over the same 64 hex digits. Pinned below for both algorithms.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { verifySignature } = require('../dist-ts/src/plugins/integrity/signature-verifier.js');

const DIST_HASH = 'mcpod-dist-v2:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TAMPERED_HASH = 'mcpod-dist-v2:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';
// The retired v1 spelling of the SAME 64 hex digits as DIST_HASH.
const V1_SAME_HEX = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

// Ed25519: verifier uses crypto.verify(null, payload, publicKeyPem, sig).
function signEd25519(distHash, privateKey) {
  return crypto.sign(null, Buffer.from(distHash, 'utf8'), privateKey).toString('base64');
}

// RSA-SHA256: verifier uses crypto.createVerify('RSA-SHA256').
function signRsa(distHash, privateKey) {
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(Buffer.from(distHash, 'utf8'));
  signer.end();
  return signer.sign(privateKey).toString('base64');
}

function pubPem(publicKey) {
  return publicKey.export({ type: 'spki', format: 'pem' });
}

function testEd25519() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const wrong = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = pubPem(publicKey);
  const signature = signEd25519(DIST_HASH, privateKey);

  // Genuine signature over the exact hash -> true.
  assert.equal(
    verifySignature(DIST_HASH, signature, publicKeyPem, 'Ed25519'),
    true,
    'Ed25519: valid signature over the correct hash must verify',
  );

  // Same signature, but verified against a DIFFERENT (tampered) hash -> false.
  assert.equal(
    verifySignature(TAMPERED_HASH, signature, publicKeyPem, 'Ed25519'),
    false,
    'Ed25519: signature must not verify against a tampered hash',
  );

  // Correct hash + correct signature, but the WRONG public key -> false.
  assert.equal(
    verifySignature(DIST_HASH, signature, pubPem(wrong.publicKey), 'Ed25519'),
    false,
    'Ed25519: signature must not verify against a wrong public key',
  );

  // Tampered signature bytes -> false.
  const badSigBuf = Buffer.from(signature, 'base64');
  badSigBuf[0] ^= 0xff;
  assert.equal(
    verifySignature(DIST_HASH, badSigBuf.toString('base64'), publicKeyPem, 'Ed25519'),
    false,
    'Ed25519: a tampered signature must not verify',
  );

  // A signature over the v1 string of the same digits does not verify the v2 value.
  assert.equal(
    verifySignature(DIST_HASH, signEd25519(V1_SAME_HEX, privateKey), publicKeyPem, 'Ed25519'),
    false,
    'Ed25519: a signature over the retired v1 string must not verify the v2 value',
  );

  console.log('  ok Ed25519: valid=true; tampered-hash/wrong-key/tampered-sig/v1-signature=false');
}

function testRsaSha256() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const wrong = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicKeyPem = pubPem(publicKey);
  const signature = signRsa(DIST_HASH, privateKey);

  // Genuine signature over the exact hash -> true.
  assert.equal(
    verifySignature(DIST_HASH, signature, publicKeyPem, 'RSA-SHA256'),
    true,
    'RSA-SHA256: valid signature over the correct hash must verify',
  );

  // Tampered hash -> false.
  assert.equal(
    verifySignature(TAMPERED_HASH, signature, publicKeyPem, 'RSA-SHA256'),
    false,
    'RSA-SHA256: signature must not verify against a tampered hash',
  );

  // Wrong public key -> false.
  assert.equal(
    verifySignature(DIST_HASH, signature, pubPem(wrong.publicKey), 'RSA-SHA256'),
    false,
    'RSA-SHA256: signature must not verify against a wrong public key',
  );

  // Tampered signature bytes -> false.
  const badSigBuf = Buffer.from(signature, 'base64');
  badSigBuf[0] ^= 0xff;
  assert.equal(
    verifySignature(DIST_HASH, badSigBuf.toString('base64'), publicKeyPem, 'RSA-SHA256'),
    false,
    'RSA-SHA256: a tampered signature must not verify',
  );

  assert.equal(
    verifySignature(DIST_HASH, signRsa(V1_SAME_HEX, privateKey), publicKeyPem, 'RSA-SHA256'),
    false,
    'RSA-SHA256: a signature over the retired v1 string must not verify the v2 value',
  );

  console.log('  ok RSA-SHA256: valid=true; tampered-hash/wrong-key/tampered-sig/v1-signature=false');
}

function main() {
  testEd25519();
  testRsaSha256();
  console.log('PASS test_signature_verifier');
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
