'use strict';

/** Public keys a server can verify with, and the signatures they make. */

const crypto = require('node:crypto');
const { refuse } = require('./refusal.cjs');

const MIN_RSA_BITS = 3072;
/** The exponent practically every RSA key has. Others can make signatures easy to forge. */
const RSA_EXPONENT = 65537n;
/**
 * How a P-256 key starts in its usual form: the curve by name, then an uncompressed point. The same key can be
 * written in other ways, and would then have another fingerprint. Compared as bytes because Node 22 aborts the
 * process, which nothing can catch, when it is asked for the details of a malformed elliptic-curve key.
 */
const P256_SPKI_START = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d03010703420004', 'hex');

/** Read a public key and name it: { key, pem, algorithm, sha256 }. Refuses a type no server accepts. */
function describePublicKey(input) {
  let key;
  let der;
  try {
    key = input instanceof crypto.KeyObject ? input : parsePublicKey(input);
    der = key.export({ type: 'spki', format: 'der' });
  } catch (error) {
    refuse(`The public key could not be read (${error.message}).`);
  }
  const type = key.asymmetricKeyType;
  let algorithm;
  if (type === 'ed25519') algorithm = 'Ed25519';
  if (type === 'ec' && der.length === 91 && der.subarray(0, 27).equals(P256_SPKI_START)) {
    algorithm = 'ECDSA-P256-SHA256';
  }
  if (type === 'rsa') {
    const { modulusLength, publicExponent } = key.asymmetricKeyDetails;
    if (modulusLength < MIN_RSA_BITS) {
      refuse(`This RSA key has ${modulusLength} bits. Use ${MIN_RSA_BITS} bits or more.`);
    }
    if (publicExponent !== RSA_EXPONENT) {
      refuse(`This RSA key has the public exponent ${publicExponent}. Use one with ${RSA_EXPONENT}.`);
    }
    algorithm = 'RSA-SHA256';
  }
  if (!algorithm) {
    const kind = type === 'ec' ? 'an elliptic-curve key that is not P-256 with an uncompressed point' : type;
    refuse(
      `A server cannot verify this key type (${kind}). ` +
        `Use Ed25519, ECDSA P-256, or RSA of ${MIN_RSA_BITS} bits or more with PKCS#1 v1.5 signatures.`,
    );
  }
  return {
    key,
    algorithm,
    pem: key.export({ type: 'spki', format: 'pem' }).toString(),
    sha256: crypto.createHash('sha256').update(der).digest('hex'),
  };
}

function parsePublicKey(input) {
  if (!Buffer.isBuffer(input)) return crypto.createPublicKey(input);
  const text = input.toString('latin1');
  // createPublicKey would also accept a private key and derive the public half. A private key passed
  // here is a mistake worth stopping on, not one to accept quietly.
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text))
    throw new Error('this file holds a private key; give the public key');
  return crypto.createPublicKey(text.includes('-----BEGIN') ? input : { key: input, format: 'der', type: 'spki' });
}

/** The server's check: src/plugins/integrity/signature-verifier.ts. */
function verifies(publicKey, payload, signature) {
  try {
    return crypto.verify(publicKey.algorithm === 'Ed25519' ? null : 'sha256', payload, publicKey.key, signature);
  } catch {
    return false;
  }
}

/** ECDSA r||s, 64 bytes, as the DER the server reads. Some services return one form, some the other. */
function ecdsaToDer(raw) {
  const integer = (bytes) => {
    let value = bytes;
    while (value.length > 1 && value[0] === 0) value = value.subarray(1);
    if (value[0] & 0x80) value = Buffer.concat([Buffer.from([0]), value]);
    return Buffer.concat([Buffer.from([2, value.length]), value]);
  };
  const body = Buffer.concat([integer(raw.subarray(0, 32)), integer(raw.subarray(32))]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

/**
 * The signature in the one form the server reads, or a refusal that says what is wrong.
 *
 * Services answer in raw bytes, base64 or base64url, and with ECDSA in either of two layouts. Each
 * reading is tried and the one that VERIFIES is taken, so no provider's documentation has to be right.
 */
function normaliseSignature(publicKey, payload, answer) {
  const readings = [answer];
  // Without the line breaks: `base64` and `openssl base64` wrap what they print.
  const text = answer.toString('latin1').replace(/\s+/g, '');
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) readings.push(Buffer.from(text, 'base64'));
  if (publicKey.algorithm === 'ECDSA-P256-SHA256') {
    readings.push(...readings.filter((reading) => reading.length === 64).map(ecdsaToDer));
  }
  const good = readings.find((reading) => verifies(publicKey, payload, reading));
  if (good) return good;

  const pss = { key: publicKey.key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING };
  if (
    publicKey.algorithm === 'RSA-SHA256' &&
    readings.some((reading) => crypto.verify('sha256', payload, pss, reading))
  ) {
    refuse('This is an RSA-PSS signature, which servers refuse. Sign with RSA PKCS#1 v1.5 and SHA-256 instead.');
  }
  for (const ending of ['\n', '\r\n']) {
    const longer = Buffer.concat([payload, Buffer.from(ending)]);
    if (readings.some((reading) => verifies(publicKey, longer, reading))) {
      refuse('This signature covers the text plus a line break. Sign the exact bytes of the file, with nothing added.');
    }
  }
  return refuse(
    'The signature does not match this text and this public key. Either another key made it, or something ' +
      'else was signed.',
  );
}

/** What proves you hold a key, to someone who asked. It can never pass for a package's hash. */
function proofPayload(audience, publicKey) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(audience ?? '')) {
    refuse('Give --for the exact name you were asked to prove the key to (letters, digits and . _ / -).');
  }
  return Buffer.from(`mcpod-key-proof-v1:${audience}:${publicKey.sha256}`, 'utf8');
}

module.exports = { describePublicKey, normaliseSignature, proofPayload, verifies };
