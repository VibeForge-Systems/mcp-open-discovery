'use strict';

// Regression tests for the plugin-integrity signature verifier (launch-readiness audit):
//   verifySignature(distHash, signature, publicKeyPem, algorithm) must
//     - return true for a genuine signature over the exact dist hash, and
//     - return false for a tampered hash, a tampered signature, or a wrong public key,
//   for every supported algorithm: 'Ed25519', 'RSA-SHA256' and 'ECDSA-P256-SHA256'.
//
// And for assertSigningKeyMatches, which every key passes on its way into the trust store: a key that
// could never verify a signature under the algorithm it is given is refused while its id is still free.
//
// The payload is the UTF-8 bytes of the dist.hash string, unchanged by the mcpod-dist-v2 cutover.
// What the cutover adds is the tag INSIDE those bytes, so a signature made over a retired v1 string
// can never verify a v2 one, even over the same 64 hex digits. Pinned below for each algorithm.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { verifySignature } = require('../dist-ts/src/plugins/integrity/signature-verifier.js');
const { assertSigningKeyMatches } = require('../dist-ts/src/plugins/integrity/signing-key.js');

const DIST_HASH = 'mcpod-dist-v2:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TAMPERED_HASH = 'mcpod-dist-v2:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';
// The retired v1 spelling of the SAME 64 hex digits as DIST_HASH.
const V1_SAME_HEX = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

// Ed25519: verifier uses crypto.verify(null, payload, publicKeyPem, sig).
function signEd25519(distHash, privateKey) {
  return crypto.sign(null, Buffer.from(distHash, 'utf8'), privateKey).toString('base64');
}

// RSA-SHA256: PKCS#1 v1.5 over SHA-256.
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

function testEcdsaP256() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const wrong = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const sign = (text) => crypto.sign('sha256', Buffer.from(text, 'utf8'), privateKey).toString('base64');
  const verify = (hash, signature, key = publicKey) =>
    verifySignature(hash, signature, pubPem(key), 'ECDSA-P256-SHA256');
  const signature = sign(DIST_HASH);

  assert.equal(verify(DIST_HASH, signature), true, 'ECDSA: valid signature over the correct hash must verify');
  assert.equal(verify(TAMPERED_HASH, signature), false, 'ECDSA: must not verify against a tampered hash');
  assert.equal(verify(DIST_HASH, signature, wrong.publicKey), false, 'ECDSA: must not verify with a wrong key');
  assert.equal(verify(DIST_HASH, sign(V1_SAME_HEX)), false, 'ECDSA: a v1 signature must not verify the v2 value');
  const tampered = Buffer.from(signature, 'base64');
  tampered[tampered.length - 1] ^= 0xff;
  assert.equal(verify(DIST_HASH, tampered.toString('base64')), false, 'ECDSA: a tampered signature must not verify');

  console.log('  ok ECDSA-P256-SHA256: valid=true; tampered-hash/wrong-key/tampered-sig/v1-signature=false');
}

function testRsaPssIsRefused() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const padding = { key: privateKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING };
  const signature = crypto.sign('sha256', Buffer.from(DIST_HASH, 'utf8'), padding).toString('base64');
  assert.equal(
    verifySignature(DIST_HASH, signature, pubPem(publicKey), 'RSA-SHA256'),
    false,
    'RSA-SHA256 is PKCS#1 v1.5: the same key signing with RSA-PSS must not verify',
  );
  console.log('  ok RSA-SHA256: an RSA-PSS signature by the same key does not verify');
}

function testKeyMatchesAlgorithm() {
  const pair = (type, options) => crypto.generateKeyPairSync(type, options);
  const keys = {
    Ed25519: pair('ed25519'),
    'RSA-SHA256': pair('rsa', { modulusLength: 2048 }),
    'ECDSA-P256-SHA256': pair('ec', { namedCurve: 'prime256v1' }),
  };
  for (const [kind, { publicKey }] of Object.entries(keys)) {
    for (const algorithm of Object.keys(keys)) {
      const add = () => assertSigningKeyMatches(pubPem(publicKey), algorithm);
      if (kind === algorithm) assert.doesNotThrow(add, `${kind} key added as ${algorithm}`);
      else assert.throws(add, /does not go with/, `${kind} key added as ${algorithm} must be refused`);
    }
  }
  const p384 = pubPem(pair('ec', { namedCurve: 'secp384r1' }).publicKey);
  assert.throws(() => assertSigningKeyMatches(p384, 'ECDSA-P256-SHA256'), /type ec, which does not go with/);
  const pss = pubPem(pair('rsa-pss', { modulusLength: 2048 }).publicKey);
  assert.throws(() => assertSigningKeyMatches(pss, 'RSA-SHA256'), /rsa-pss/);
  const short = pubPem(pair('rsa', { modulusLength: 1024 }).publicKey);
  assert.throws(() => assertSigningKeyMatches(short, 'RSA-SHA256'), /1024 bits/);
  const { n } = keys['RSA-SHA256'].publicKey.export({ format: 'jwk' });
  const withExponent = (e) => crypto.createPublicKey({ key: { kty: 'RSA', n, e }, format: 'jwk' });
  for (const e of ['AQ', 'Aw']) {
    assert.throws(() => assertSigningKeyMatches(pubPem(withExponent(e)), 'RSA-SHA256'), /usual public exponent/);
  }
  // Why: with an exponent of 1 a "signature" is only the padded hash, which needs no private key.
  const info = Buffer.from('3031300d060960864801650304020105000420', 'hex');
  const digest = crypto.createHash('sha256').update(DIST_HASH).digest();
  const padding = Buffer.alloc(256 - 3 - info.length - digest.length, 0xff);
  const forged = Buffer.concat([Buffer.from([0, 1]), padding, Buffer.from([0]), info, digest]).toString('base64');
  assert.equal(verifySignature(DIST_HASH, forged, pubPem(withExponent('AQ')), 'RSA-SHA256'), true);
  assert.throws(() => assertSigningKeyMatches('not a key', 'Ed25519'), /not a readable public key/);
  // Reading this one's details aborts Node 22, so a server that did would be stopped by one call.
  const noPoint = '-----BEGIN PUBLIC KEY-----\nMBkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDAgAA\n-----END PUBLIC KEY-----\n';
  for (const algorithm of Object.keys(keys)) {
    assert.throws(() => assertSigningKeyMatches(noPoint, algorithm), /type ec, which does not go with/);
  }
  assert.throws(() => assertSigningKeyMatches(pubPem(keys.Ed25519.publicKey), 'none'), /does not go with/);
  assert.throws(() => assertSigningKeyMatches(pubPem(keys.Ed25519.publicKey), 'toString'), /does not go with/);
  assertSigningKeyMatches(`Not the PRIVATE KEY, only its public half:\n${pubPem(keys.Ed25519.publicKey)}`, 'Ed25519');

  // Node derives a public key from a private one, so this would otherwise be stored, private half and all.
  const privatePem = keys.Ed25519.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  assert.throws(
    () => assertSigningKeyMatches(privatePem, 'Ed25519'),
    (error) => /private key/.test(error.message) && !error.message.includes(privatePem.split('\n')[1]),
    'a private key must be refused, without repeating any of it',
  );
  console.log('  ok a key that does not fit its algorithm, or is private, is refused');
}

function main() {
  testEd25519();
  testRsaSha256();
  testEcdsaP256();
  testRsaPssIsRefused();
  testKeyMatchesAlgorithm();
  console.log('PASS test_signature_verifier');
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
