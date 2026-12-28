import crypto from 'crypto';

import type { SignatureCoverage } from '../../types';

/**
 * THE SIGNING KEYS THIS SERVER TRUSTS WITHOUT BEING TOLD TO.
 *
 * They sign VibeForge's own plugins, the ones that used to be compiled into the server, and nothing
 * else. They are not the key the marketplace signs every approved release with: that one attests
 * other authors' work, and trusting it stays the operator's decision.
 *
 * THEY LIVE HERE AND NOT IN THE DATABASE. A row, once written, outlives the reason for it: a key
 * dropped from this list in a later release would stay trusted on every server that had started
 * once, and any script that opened the database without the server's environment could write one
 * back past PLUGIN_TRUST_SHIPPED_KEYS=false. Read from here at each use, the list is exactly what
 * this build says, and the setting is exactly what this process was given. The database records one
 * thing about a shipped key: that an operator revoked it (revokeTrustedKey in ../db/plugin-db.ts).
 *
 * TO REPLACE A KEY, add the new one under a NEW id and keep the old one until everything it signed
 * has been signed again. A revocation is stored by id, so reusing an id would leave the new key
 * revoked on every server that had revoked the old one.
 */
export interface ShippedSigningKey {
  readonly id: string;
  readonly owner: string;
  /** The public key as PEM (SPKI). Ed25519 only. */
  readonly public_key_pem: string;
  /** The day the key joined this list, as an ISO date. */
  readonly shipped_since: string;
}

export const SHIPPED_SIGNING_KEYS: readonly ShippedSigningKey[] = [
  // SHA-256 of the key's SPKI bytes: 822540d7ae6365475be2d68b424e15329e58d013ee837ad7b47b2c1fd159e51c
  {
    id: 'vibeforge-plugins-2026-12',
    owner: 'VibeForge Systems',
    public_key_pem:
      '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAAnXvDRXl/7SAkyt78sXUz2dkY6nHA7JNr8xyjYxtNuI=\n-----END PUBLIC KEY-----\n',
    shipped_since: '2026-12-27',
  },
];

/** The key's SPKI bytes, or null when the text is not a public key. */
function spki(publicKeyPem: string): Buffer | null {
  try {
    return crypto.createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  } catch {
    return null;
  }
}

export function findShippedSigningKey(keyId: string): ShippedSigningKey | undefined {
  return SHIPPED_SIGNING_KEYS.find((key) => key.id === keyId);
}

/** Whether two PEM texts hold one public key, however each is wrapped. False when either will not parse. */
export function isSamePublicKey(left: string, right: string): boolean {
  const [a, b] = [spki(left), spki(right)];
  return a !== null && b !== null && a.equals(b);
}

/**
 * What a signature by this key covers. A property of the key itself, so it holds under any id: an
 * operator who sets PLUGIN_TRUST_SHIPPED_KEYS=false and then adds the same key by hand gets the same
 * rule. Every other key signs the `dist.hash` string, as it always has.
 */
export function signatureCoverageOf(publicKeyPem: string): SignatureCoverage {
  return SHIPPED_SIGNING_KEYS.some((key) => isSamePublicKey(key.public_key_pem, publicKeyPem)) ? 'manifest' : 'dist';
}
