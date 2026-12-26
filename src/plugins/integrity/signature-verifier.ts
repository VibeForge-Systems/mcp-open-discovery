import crypto from 'crypto';

import type { PluginManifestV2, SignatureVerificationResult, SigningAlgorithm } from '../../types';
import { getTrustedSigningKey } from '../db/plugin-db';
import { isDistTreeError, parseDistHash } from './dist-hash-v2';

/**
 * The payload is the UTF-8 bytes of the dist.hash string, exactly as the manifest spells it, and
 * nothing else. The mcpod-dist-v2 tag is inside those bytes, so no signature made over a retired
 * v1 string can verify a v2 one. Widening the payload to cover more of the manifest is a separate
 * decision; it is deliberately not made here.
 */
export function verifySignature(
  distHash: string,
  signature: string,
  publicKeyPem: string,
  algorithm: SigningAlgorithm,
): boolean {
  const payload = Buffer.from(distHash, 'utf8');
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

  // Why each signature was passed over. Every one of these used to end in the same sentence, so a key
  // trusted under one id and a signature naming another looked exactly like a broken hash — which is
  // how a marketplace signing as vibeforge-2026-09 spent a debugging session on its own hashing while
  // OD held the right key under 'vibeforge-primary-v1'. The first thing to check is the id.
  const rejected: string[] = [];
  const signatures = manifest.signatures ?? [];
  for (const signature of signatures) {
    if (!signature.keyId) {
      rejected.push('a signature with no keyId');
      continue;
    }

    const key = getTrustedSigningKey(signature.keyId);
    if (!key || !key.is_active) {
      rejected.push(`${describeKeyId(signature.keyId)}: no active trusted key has this id`);
      continue;
    }

    try {
      if (verifySignature(distHash, signature.signature, key.public_key_pem, key.algorithm)) {
        return { verified: true, keyId: key.id, keyType: key.key_type };
      }
      rejected.push(`${describeKeyId(signature.keyId)}: trusted, but the signature does not match dist.hash`);
    } catch (error) {
      return {
        verified: false,
        keyId: key.id,
        keyType: key.key_type,
        error: error instanceof Error ? error.message : 'Signature verification failed',
      };
    }
  }

  // The schema caps signatures at 16, but this runs on whatever the manifest holds, so the message
  // names at most five rejections and counts the rest.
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
