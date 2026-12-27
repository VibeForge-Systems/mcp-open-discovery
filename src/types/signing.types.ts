import type { SigningAlgorithm, TrustedKeyType } from './lifecycle.types';

/**
 * What a key's signature covers: the code alone (`dist`, the dist.hash string), or the whole manifest
 * with the code hash in it (`manifest`, src/plugins/integrity/manifest-hash.ts).
 */
export type SignatureCoverage = 'dist' | 'manifest';

/** A trust-store row as the database holds it. */
export interface TrustedSigningKeyRow {
  id: string;
  key_type: TrustedKeyType;
  algorithm: SigningAlgorithm;
  public_key_pem: string;
  owner: string | null;
  enterprise_id: string | null;
  added_at: string;
  added_by: string | null;
  is_active: 0 | 1;
  revoked_at: string | null;
  revoke_reason: string | null;
  revoked_by: string | null;
}

/** A trusted key as everything outside the database module sees it: a row, or a key the server ships with. */
export interface TrustedSigningKey extends TrustedSigningKeyRow {
  signature_covers: SignatureCoverage;
}

export interface TrustedKeySummary {
  id: string;
  key_type: TrustedKeyType;
  algorithm: SigningAlgorithm;
  owner: string | null;
  enterprise_id: string | null;
}

export interface SignatureVerificationResult {
  verified: boolean;
  keyId: string | null;
  keyType: TrustedKeyType | null;
  error?: string;
  /**
   * Set when the dist.hash string itself was refused before any signature was checked: the
   * refusal code from src/plugins/integrity/dist-hash-v2.ts (DIST_HASH_V1 or DIST_HASH_MALFORMED).
   */
  code?: string;
}

export interface AddTrustedKeyInput {
  id: string;
  key_type: TrustedKeyType;
  algorithm: SigningAlgorithm;
  public_key_pem: string;
  owner?: string;
  enterprise_id?: string | null;
  added_at: string;
  added_by: string;
}
