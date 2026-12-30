import crypto from 'crypto';

import type { PluginManifestV2, SignatureVerificationResult, SigningAlgorithm } from '../../types';
import { getTrustedSigningKey } from '../db/plugin-db';
import { isDistTreeError, parseDistHash } from './dist-hash-v2';
import { MAX_MANIFEST_SIGNATURES } from '../manifest-validation';
import { manifestHash } from './manifest-hash';

/**
 * The payload is the UTF-8 bytes of one tagged hash string and nothing else. WHICH string is decided
 * by the key, never by the bundle (verifySignatures below):
 *
 *   dist      the dist.hash string, exactly as the manifest spells it. Every key an operator adds.
 *   manifest  the manifest hash (manifest-hash.ts). The keys the server ships with.
 *
 * Each tag is inside the signed bytes, so a signature made over a retired v1 string cannot verify a
 * v2 one, and a signature of one kind cannot verify as the other.
 */
export function verifySignature(
  signedText: string,
  signature: string,
  publicKeyPem: string,
  algorithm: SigningAlgorithm,
): boolean {
  const payload = Buffer.from(signedText, 'utf8');
  const signatureBuffer = Buffer.from(signature, 'base64');

  if (algorithm === 'Ed25519') {
    return crypto.verify(null, payload, publicKeyPem, signatureBuffer);
  }

  // SHA-256 for both of the others. The key decides the rest: PKCS#1 v1.5 for RSA, and a DER-encoded
  // signature for ECDSA P-256.
  return crypto.verify('sha256', payload, publicKeyPem, signatureBuffer);
}

/**
 * A manifest's keyId, made safe to put in an error message. The keyId comes from the archive being
 * installed, before anything about it is trusted, and the schema bounds it only to 200 characters with
 * no pattern — so it is JSON-quoted (control characters and line breaks become escapes) and cut short.
 */
function describeKeyId(keyId: string): string {
  return JSON.stringify(keyId.length > 64 ? `${keyId.slice(0, 64)}…` : keyId);
}

export function verifySignatures(manifest: PluginManifestV2): SignatureVerificationResult {
  // Classify the string FIRST. Defence in depth: every install path has already refused a retired
  // v1 or malformed dist.hash before staging, but a signature check that ran on one would report
  // "does not match" when the truth is "this format is retired", and would spend a verify per
  // signature to say so. A v1 value is never handed to a key.
  let distHash: string;
  try {
    distHash = parseDistHash(manifest.dist?.hash).value;
  } catch (error) {
    if (!isDistTreeError(error)) {
      throw error;
    }
    return { verified: false, keyId: null, keyType: null, error: error.message, code: error.code };
  }

  // Refused before any key is looked up, so the number of checks one bundle can ask for is bounded. The
  // import refuses this too; a row written before it did is what still reaches here.
  if (
    manifest.signatures &&
    (!Array.isArray(manifest.signatures) || manifest.signatures.length > MAX_MANIFEST_SIGNATURES)
  ) {
    return {
      verified: false,
      keyId: null,
      keyType: null,
      error: `The manifest's signatures are not a list of at most ${MAX_MANIFEST_SIGNATURES}, so none was checked`,
    };
  }

  // Why each signature was passed over. Every one of these used to end in the same sentence, so a key
  // trusted under one id and a signature naming another looked exactly like a broken hash — which is
  // how a marketplace signing as vibeforge-2026-09 spent a debugging session on its own hashing while
  // OD held the right key under 'vibeforge-primary-v1'. The first thing to check is the id.
  const rejected: string[] = [];
  const signatures = manifest.signatures ?? [];
  // A signature over the code alone holds, and is reported only if none over the whole manifest does:
  // what is recorded as the signer should be the key that vouches for the most.
  let codeOnly: SignatureVerificationResult | null = null;
  let unusable: SignatureVerificationResult | null = null;
  const seenKeyIds = new Set<string>();
  for (const signature of signatures) {
    if (typeof signature?.keyId !== 'string' || !signature.keyId) {
      rejected.push('a signature with no keyId');
      continue;
    }

    // One check per key: a second signature under the same id can only repeat or contradict the first.
    if (seenKeyIds.has(signature.keyId)) {
      rejected.push(`${describeKeyId(signature.keyId)}: listed more than once, and only the first is checked`);
      continue;
    }
    seenKeyIds.add(signature.keyId);

    const key = getTrustedSigningKey(signature.keyId);
    if (!key || !key.is_active) {
      rejected.push(`${describeKeyId(signature.keyId)}: no active trusted key has this id`);
      continue;
    }

    if (key.signature_covers === 'manifest') {
      try {
        if (verifySignature(manifestHash(manifest), signature.signature, key.public_key_pem, key.algorithm)) {
          return { verified: true, keyId: key.id, keyType: key.key_type };
        }
        rejected.push(`${describeKeyId(signature.keyId)}: trusted, but the signature does not match this manifest`);
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'the check failed';
        rejected.push(`${describeKeyId(signature.keyId)}: trusted, but the manifest cannot be checked (${reason})`);
      }
      continue;
    }
    if (codeOnly) {
      continue;
    }

    try {
      if (verifySignature(distHash, signature.signature, key.public_key_pem, key.algorithm)) {
        codeOnly = { verified: true, keyId: key.id, keyType: key.key_type };
        continue;
      }
      rejected.push(`${describeKeyId(signature.keyId)}: trusted, but the signature does not match dist.hash`);
    } catch (error) {
      // Kept, not returned: a stored key that cannot be used must not stop another signature on the same
      // bundle from verifying.
      unusable ??= {
        verified: false,
        keyId: key.id,
        keyType: key.key_type,
        error: error instanceof Error ? error.message : 'Signature verification failed',
      };
    }
  }

  const settled = codeOnly ?? unusable;
  if (settled) {
    return settled;
  }

  // The message names at most five rejections and counts the rest.
  const shown = rejected.slice(0, 5);
  const more = rejected.length > shown.length ? `; and ${rejected.length - shown.length} more` : '';
  const detail = signatures.length === 0 ? 'the manifest carries no signatures' : `${shown.join('; ')}${more}`;
  return {
    verified: false,
    keyId: null,
    keyType: null,
    error: `No valid signature found against trusted keys (${detail})`,
  };
}
