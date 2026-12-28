import crypto from 'crypto';

import { parseDistHash } from './dist-hash-v2';

/**
 * THE MANIFEST HASH: what a key that covers the whole manifest signs.
 *
 * A signature over `dist.hash` attests the code and nothing beside it, so on a signed bundle the
 * manifest can still be edited: its version, its entry, its permissions. A key in
 * shipped-signing-keys.ts signs this value instead. It covers every field of the manifest except
 * `signatures`, and `dist.hash` is one of those fields, so one signature covers the code as well.
 *
 * The value is `mcpod-manifest-v1:` and the SHA-256 of the manifest written as canonical JSON:
 * object keys sorted by UTF-16 code unit at every level, no white space, strings and numbers as
 * JSON.stringify writes them. That is RFC 8785 for anything JSON.parse returns. The tag is inside
 * the signed bytes, so no signature over a `dist.hash` string can stand in for one over a manifest,
 * or the other way round.
 *
 * The publisher computes the same text with code of its own. testing/fixtures/manifest-hash-vectors.json
 * is what holds the two together: its texts are written by hand, not printed by either implementation.
 */
const MANIFEST_HASH_TAG = 'mcpod-manifest-v1';

/** Text, not a rebuilt object: an object would list the keys "9" and "10" in number order whatever was asked. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${members.join(',')}}`;
  }
  // 1e999 in a manifest parses to Infinity, which JSON.stringify prints as null. Two manifests that
  // differ would share a hash.
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('the manifest holds a number JSON cannot represent');
  }
  const text = JSON.stringify(value) as string | undefined;
  if (text === undefined) {
    throw new Error(`the manifest holds a ${typeof value}, which JSON cannot represent`);
  }
  return text;
}

/** Throws when there is no such value: not an object, no current dist.hash, or a number JSON cannot write. */
export function manifestHash(manifest: unknown): string {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('the manifest is not an object');
  }
  parseDistHash((manifest as { dist?: { hash?: unknown } }).dist?.hash);
  const covered = Object.fromEntries(Object.entries(manifest).filter(([key]) => key !== 'signatures'));
  return `${MANIFEST_HASH_TAG}:${crypto.createHash('sha256').update(canonicalJson(covered), 'utf8').digest('hex')}`;
}
