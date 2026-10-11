import { z } from 'zod';

import {
  ALIAS_KEYS,
  CLAIM_BOUNDS,
  CLAIM_BATCH_VERSION,
  DISCOVERY_CLAIM_TYPES,
  isRegisteredAliasKey,
  type DiscoveryClaim,
  type DiscoveryClaimBatch,
} from './claims';

/**
 * HOST-SIDE VALIDATION OF A CLAIM BATCH THAT ARRIVED ON A TOOL RESULT.
 *
 * Two different producers reach this function and only one of them is trustworthy:
 *
 *   - an IN-PROCESS plugin, whose batch is the live object the plugin built; and
 *   - a SANDBOXED plugin, whose batch crossed the supervisor IPC from a contained process.
 *
 * The second is untrusted input. There is no IPC size cap to appeal to, and a kilobyte-sized
 * child-supplied structure has already aborted this process once, so every traversal here is
 * bounded by depth and node count rather than trusting the shape.
 *
 * THIS FUNCTION IS A PURE PRODUCER. It parses and COPIES OUT; it never writes to the object it was
 * given. That is not stylistic. On the in-process path the host and the MCP client SHARE the result
 * object by reference — nothing clones a tool result between the plugin handler and the wire — and
 * the suite that guards the universal wrapper asserts reference identity of the RESULT, which is
 * provably blind to a nested write. So normalising in place (setting truncated, shortening claims)
 * would silently rewrite the bytes the caller receives while every existing test still passed.
 */

/** Depth bound for the free-form `value` on a claim. Exceeding it replaces the value, never aborts. */
const MAX_VALUE_DEPTH = 8;

/** Node budget for one claim's `value`, counted across the whole subtree. */
const MAX_VALUE_NODES = 512;

const AliasKeySchema = z
  .object({
    name: z.string().min(1).max(128),
    value: z.string().min(1).max(512),
    scope: z.string().min(1).max(256).optional(),
  })
  .strict();

const ClaimSchema = z
  .object({
    claim_id: z.string().min(1).max(128),
    type: z.enum(DISCOVERY_CLAIM_TYPES as unknown as [string, ...string[]]),
    subject: z.array(AliasKeySchema).min(1).max(CLAIM_BOUNDS.maxSubjectKeysPerClaim),
    predicate: z.string().min(1).max(CLAIM_BOUNDS.maxPredicateLength),
    value: z.unknown(),
    asserter: z.string().min(1).max(256),
    asserter_class: z.literal('scanned'),
    asserted_at: z.string().min(1).max(64),
    valid_from: z.string().min(1).max(64),
    confidence: z.number().min(0).max(1),
    evidence_ref: z.string().max(1024),
    status: z.literal('provisional'),
  })
  .strict();

const BatchSchema = z
  .object({
    v: z.number().int(),
    claims: z.array(z.unknown()).max(CLAIM_BOUNDS.maxClaimsPerBatch * 2),
    truncated: z.boolean().optional(),
    dropped: z.number().int().min(0).optional(),
  })
  .passthrough();

/**
 * The product name an asserter may carry as its prefix.
 *
 * Kept beside the check rather than threaded from configuration, because it is this server's
 * identity and not a deployment choice: a deployment that could rename it could also mint an
 * asserter that passes the check, which is the opposite of what the check is for.
 */
export const DEFAULT_PRODUCER = 'mcp-open-discovery';

export interface ClaimBatchRejection {
  /** Index of the offending claim in the incoming array, or -1 for an envelope-level problem. */
  index: number;
  reason: string;
}

export interface ValidatedClaimBatch {
  batch: DiscoveryClaimBatch;
  /**
   * Why individual claims were refused. ALWAYS reported, never silent: a producer whose claims are
   * being dropped has to be able to find out, and the alternative — a quietly shorter batch — is
   * the failure mode this repo has spent several changes removing elsewhere.
   */
  rejections: ClaimBatchRejection[];
}

/**
 * A `value` copied to a bounded depth and node count.
 *
 * Over-budget DEGRADES rather than throwing: the subtree is replaced by a marker string and the
 * claim survives. A claim is an observation, and losing its detail is strictly better than losing
 * the observation — or than aborting a tool call that already succeeded.
 */
function copyBounded(value: unknown, depth: number, budget: { nodes: number }): unknown {
  budget.nodes -= 1;
  if (budget.nodes <= 0) {
    return '[claim value exceeded the node budget]';
  }
  if (depth > MAX_VALUE_DEPTH) {
    return '[claim value exceeded the depth bound]';
  }
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string' && value.length > CLAIM_BOUNDS.maxAttributeValueLength) {
      return value.slice(0, CLAIM_BOUNDS.maxAttributeValueLength);
    }
    return value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const entry of value) {
      if (budget.nodes <= 0) {
        break;
      }
      out.push(copyBounded(entry, depth + 1, budget));
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  let fields = 0;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (budget.nodes <= 0 || fields >= CLAIM_BOUNDS.maxAttributesPerClaim) {
      break;
    }
    fields += 1;
    out[key] = copyBounded(entry, depth + 1, budget);
  }
  return out;
}

/**
 * The validated batch, or null when the payload is not a claim batch at all.
 *
 * Returning null rather than throwing is deliberate: this runs inside the universal tool-call
 * wrapper, and a throw there converts a SUCCESSFUL probe into a bare error response. The claims
 * lane is a side channel; it must never be able to fail a tool call.
 */
/**
 * Does this asserter name the tool that actually produced the batch?
 *
 * The asserter crosses the plugin boundary INSIDE the payload, so without this it is whatever the
 * producer chose to write — and for a sandboxed plugin that is code the host does not trust with
 * its own egress. A claim whose provenance string is a lie is worse than a dropped claim: the
 * asserter is what a downstream consumer weighs the observation BY, so one plugin could attribute
 * its findings to another tool, or to a different server entirely, and nothing downstream could
 * tell. The seam knows the real tool name, so the host checks rather than trusts.
 *
 * THE PRODUCER PREFIX IS PINNED, not merely required to end with the tool name. An endsWith check
 * was the first version of this and it was a validator differential: it accepted any prefix, so
 * `some-other-product/mcp_od_zabbix_host_discover` passed and a plugin could still attribute its
 * findings to a different SERVER while being unable to attribute them to a different tool. Half a
 * check reads like a whole one, which is worse than none. The host knows its own name, so both
 * halves of the asserter are now checked against values the host holds.
 *
 * The bare tool name is still accepted: an extractor that omits the product prefix is not lying
 * about anything, and requiring the prefix would be a wire break for no safety gain.
 */
function asserterNamesTool(asserter: string, assertingTool: string, producer: string): boolean {
  return asserter === assertingTool || asserter === `${producer}/${assertingTool}`;
}

export function validateClaimBatch(
  payload: unknown,
  assertingTool: string,
  producer: string = DEFAULT_PRODUCER,
): ValidatedClaimBatch | null {
  const envelope = BatchSchema.safeParse(payload);
  if (!envelope.success) {
    return null;
  }
  if (envelope.data.v !== CLAIM_BATCH_VERSION) {
    // A version this host cannot read is refused whole rather than partially interpreted. Reading
    // an unknown envelope on a best-effort basis is how a producer silently loses fields.
    return {
      batch: { v: CLAIM_BATCH_VERSION, claims: [], truncated: true, dropped: envelope.data.claims.length },
      rejections: [{ index: -1, reason: `unsupported claim batch version ${envelope.data.v}` }],
    };
  }

  const claims: DiscoveryClaim[] = [];
  const rejections: ClaimBatchRejection[] = [];
  let dropped = typeof envelope.data.dropped === 'number' ? envelope.data.dropped : 0;

  for (let index = 0; index < envelope.data.claims.length; index += 1) {
    if (claims.length >= CLAIM_BOUNDS.maxClaimsPerBatch) {
      dropped += 1;
      if (rejections.length === 0 || rejections[rejections.length - 1]?.reason !== 'batch claim cap reached') {
        rejections.push({ index, reason: 'batch claim cap reached' });
      }
      continue;
    }
    const parsed = ClaimSchema.safeParse(envelope.data.claims[index]);
    if (!parsed.success) {
      dropped += 1;
      rejections.push({ index, reason: parsed.error.issues[0]?.message ?? 'malformed claim' });
      continue;
    }
    const claim = parsed.data;

    // An unregistered alias-key name is refused rather than forwarded. The registry is the one
    // artifact downstream identity resolution depends on; a tool that invents a spelling would
    // create an identity nothing else can join on, and it would do so invisibly.
    const unregistered = claim.subject.find((key) => !isRegisteredAliasKey(key.name));
    if (unregistered) {
      dropped += 1;
      rejections.push({ index, reason: `alias key not in the registry: ${unregistered.name}` });
      continue;
    }

    // A claim may not attribute itself to a tool other than the one that produced it. The
    // asserter arrives inside the payload, so for a sandboxed plugin it is a string chosen by code
    // the host does not trust with its own egress, and it is the field a consumer weighs the
    // observation by. Refused rather than rewritten: rewriting would invalidate the claim id,
    // which is a content hash over the asserter among other things, and a producer that misstates
    // its own provenance should be told rather than quietly corrected.
    if (!asserterNamesTool(claim.asserter, assertingTool, producer)) {
      dropped += 1;
      rejections.push({
        index,
        reason: `asserter ${claim.asserter} is not ${assertingTool} or ${producer}/${assertingTool}`,
      });
      continue;
    }

    // Belt and braces against the one type that must never appear. The canonical union excludes
    // same_as, so a well-behaved producer cannot emit it — but this host also accepts batches from
    // a contained process whose vendored copy could be older, and letting an identity verb through
    // would make this server a participant in resolution it is specified never to perform.
    if (claim.type === 'same_as' || claim.type === 'not_same_as') {
      dropped += 1;
      rejections.push({ index, reason: 'identity claims are resolved downstream and are refused here' });
      continue;
    }

    claims.push({
      claim_id: claim.claim_id,
      type: claim.type as DiscoveryClaim['type'],
      subject: claim.subject.map((key) =>
        // The key is rebuilt rather than spread so an absent scope stays ABSENT: under
        // exactOptionalPropertyTypes a property set to undefined is present-with-undefined, which
        // serialises differently and would change the claim id a consumer recomputes.
        typeof key.scope === 'string'
          ? { name: key.name, value: key.value, scope: key.scope }
          : { name: key.name, value: key.value },
      ),
      predicate: claim.predicate,
      value: copyBounded(claim.value, 0, { nodes: MAX_VALUE_NODES }),
      asserter: claim.asserter,
      asserter_class: 'scanned',
      asserted_at: claim.asserted_at,
      valid_from: claim.valid_from,
      confidence: claim.confidence,
      evidence_ref: claim.evidence_ref,
      status: 'provisional',
    });
  }

  return {
    batch: { v: CLAIM_BATCH_VERSION, claims, truncated: dropped > 0, dropped },
    rejections,
  };
}

/** Exported for the suites, which assert the registry is the gate rather than re-deriving it. */
export const REGISTRY_SENTINEL = ALIAS_KEYS;
