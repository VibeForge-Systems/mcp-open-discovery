import type { SigningAlgorithm, TrustedKeyType } from './lifecycle.types';

export interface TrustedSigningKey {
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
