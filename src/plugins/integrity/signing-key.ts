import crypto from 'crypto';

import type { SigningAlgorithm } from '../../types';

/** Shorter RSA keys are no longer safe to trust. */
const MIN_RSA_BITS = 2048;
/** The exponent practically every RSA key has. With an exponent of 1, anyone can make a signature. */
const RSA_EXPONENT = 65537n;

/** How a P-256 key starts in its usual form: the curve by name, then an uncompressed point. */
const P256_SPKI_START = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d03010703420004', 'hex');

/**
 * Compared as bytes, never through key.asymmetricKeyDetails: Node 22 aborts the whole process, which nothing can
 * catch, when it is asked for the details of a malformed elliptic-curve key.
 */
function isP256(key: crypto.KeyObject): boolean {
  if (key.asymmetricKeyType !== 'ec') return false;
  try {
    const der = key.export({ type: 'spki', format: 'der' });
    return der.length === 91 && der.subarray(0, P256_SPKI_START.length).equals(P256_SPKI_START);
  } catch {
    return false;
  }
}

/** Two rules any ordinary key meets. They catch a damaged or careless key, not one built to look sound. */
function assertRsaIsSound(key: crypto.KeyObject): void {
  const { modulusLength = 0, publicExponent = 0n } = key.asymmetricKeyDetails ?? {};
  if (modulusLength < MIN_RSA_BITS) {
    throw new Error(`This RSA key has ${modulusLength} bits. Add one with ${MIN_RSA_BITS} bits or more.`);
  }
  if (publicExponent !== RSA_EXPONENT) {
    throw new Error(`This RSA key does not have the usual public exponent, ${RSA_EXPONENT}. Add one that does.`);
  }
}

/**
 * The kind of key that goes with each algorithm.
 *
 * The verifier is looser: with an RSA or elliptic-curve key it checks a SHA-256 signature whatever name the key is
 * stored under. So a key added under another kind's name before this check existed goes on verifying.
 */
const KEY_FOR: Record<SigningAlgorithm, (key: crypto.KeyObject) => boolean> = {
  Ed25519: (key) => key.asymmetricKeyType === 'ed25519',
  // 'rsa' and not 'rsa-pss': RSA-SHA256 means PKCS#1 v1.5 here, which an RSA-PSS key does not make.
  'RSA-SHA256': (key) => key.asymmetricKeyType === 'rsa',
  'ECDSA-P256-SHA256': isP256,
};

/**
 * Refuse text that is not a public key, a key of another kind than its algorithm names, and a weak RSA key.
 *
 * Checked when the key is ADDED because nothing later can repair it: a stored id is never replaced, and
 * a revoked one cannot be added again. A damaged PEM would otherwise be stored without a word, fail every
 * install that names it, and use up the id its publisher signs under.
 */
export function assertSigningKeyMatches(publicKeyPem: string, algorithm: SigningAlgorithm): void {
  // createPublicKey also takes a private key and derives its public half, so without this a pasted
  // private key would work, and would stay in the database for as long as the row does.
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(publicKeyPem)) {
    throw new Error('This is a private key. Add the public key, and keep the private one off this server.');
  }
  let key: crypto.KeyObject;
  try {
    key = crypto.createPublicKey(publicKeyPem);
  } catch (error) {
    throw new Error(
      `public_key_pem is not a readable public key (${error instanceof Error ? error.message : String(error)})`,
      { cause: error },
    );
  }
  if (!Object.hasOwn(KEY_FOR, algorithm) || !KEY_FOR[algorithm](key)) {
    throw new Error(
      `This is a key of type ${key.asymmetricKeyType ?? 'unknown'}, which does not go with ${algorithm}. Ed25519 takes ` +
        'an Ed25519 key, RSA-SHA256 an RSA key, and ECDSA-P256-SHA256 a P-256 key with an uncompressed point.',
    );
  }
  if (key.asymmetricKeyType === 'rsa') assertRsaIsSound(key);
}
