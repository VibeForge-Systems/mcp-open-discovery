import { createHash } from 'node:crypto';

import { z } from 'zod';

import {
  ALIAS_KEYS,
  CLAIM_BOUNDS,
  CLAIM_BATCH_VERSION,
  CLAIM_CONFIDENCE,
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

/**
 * The most bytes one claim may take as JSON. The largest value the bounds above let through is about
 * 1 MiB, and a real one is a few hundred bytes: a device's full interface list is a few thousand.
 */
export const MAX_CLAIM_BYTES = 64 * 1024;

/**
 * How far a producer's timestamps may lie outside the call that produced them.
 *
 * Every producer runs on this machine and reads the same clock, so the allowance is for a clock
 * step during the call, not for skew between hosts. A probe is point-in-time (see valid_to in
 * ./claims), so a time from before its own call is not one it can have observed.
 */
export const MAX_CLAIM_TIME_SKEW_MS = 60_000;

/** The most confidence a scanned claim may carry: the highest the shared registry defines. */
const MAX_CONFIDENCE = Math.max(...Object.values(CLAIM_CONFIDENCE));

/** How many refused claims are described. The rest are counted. */
export const MAX_REJECTIONS = 50;

/** A reason can quote what the producer wrote, so its length is bounded too. */
const MAX_REASON_LENGTH = 300;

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
    source: z
      .object({
        origin: z
          .string()
          .min(1)
          .max(512)
          .regex(/^https?:\/\/[^/\s@?#]+$/),
        configured: z.literal(false),
      })
      .strict()
      .optional(),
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

/**
 * The latest refusals, and how many earlier ones were let go to make room.
 *
 * A producer can send thousands of refused claims in every call, so an unbounded list is memory the
 * producer controls. The newest are kept because they describe what the producer does now.
 */
export class RejectionLog {
  readonly entries: ClaimBatchRejection[] = [];
  dropped = 0;

  add(...rejections: ClaimBatchRejection[]): void {
    for (const { index, reason } of rejections) {
      // Rebuilt through JSON, so a short reason does not keep a long string it was cut from.
      const shown = reason.length > MAX_REASON_LENGTH ? `${reason.slice(0, MAX_REASON_LENGTH)}…` : reason;
      this.entries.push({ index, reason: JSON.parse(JSON.stringify(shown)) as string });
      if (this.entries.length > MAX_REJECTIONS) {
        this.entries.shift();
        this.dropped += 1;
      }
    }
  }
}

/**
 * A claim as the host keeps it: what the producer observed, plus what only the host can say.
 * Neither added field is exported; both are for whoever reviews the staged batch.
 */
export interface StagedClaim extends DiscoveryClaim {
  /** The plugin that produced it, as the host loaded it. Null when the host was not told. */
  producer: string | null;
  /** Who called the tool, in the form an audit record uses (src/runtime/caller.ts). */
  caller: string;
}

/** What the host knows about the call a batch arrived on. Nothing here comes from the producer. */
export interface ClaimCallContext {
  producer?: string | undefined;
  caller?: string | undefined;
  /** Epoch milliseconds. Both default to now. */
  startedAt?: number | undefined;
  receivedAt?: number | undefined;
  /** Keep claims whose data came from a source the caller chose. Off unless the operator says so. */
  allowCallerSources?: boolean | undefined;
}

export interface ValidatedClaimBatch {
  batch: Omit<DiscoveryClaimBatch, 'claims'> & { claims: StagedClaim[] };
  /**
   * Why individual claims were refused. ALWAYS reported, never silent: a producer whose claims are
   * being dropped has to be able to find out, and the alternative — a quietly shorter batch — is
   * the failure mode this repo has spent several changes removing elsewhere.
   */
  rejections: ClaimBatchRejection[];
  /** Refusals beyond the ones described. Counted in `batch.dropped` like every other. */
  rejectionsDropped: number;
  /** The size of each kept claim as JSON, in the order of `batch.claims`. */
  claimBytes: number[];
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
    if (typeof value === 'string') {
      return value.slice(0, CLAIM_BOUNDS.maxAttributeValueLength);
    }
    // JSON has no form for these. As text they still reach the reader; dropped, they would not.
    if (typeof value === 'bigint' || (typeof value === 'number' && !Number.isFinite(value))) {
      return String(value);
    }
    return typeof value === 'number' || typeof value === 'boolean' ? value : null;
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
    Object.defineProperty(out, key, { value: copyBounded(entry, depth + 1, budget), enumerable: true });
  }
  return out;
}

/** Epoch milliseconds for an ISO 8601 date and time with a zone, else NaN. */
function parseTimestamp(value: string): number {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    ? Date.parse(value)
    : Number.NaN;
}

/**
 * The id a claim is kept and exported under.
 *
 * COMPUTED HERE, NOT TAKEN FROM THE PRODUCER. A consumer discards a second claim with an id it has
 * seen, so a producer that could choose the id could make another producer's claim disappear. The
 * producer and the tool are part of what is hashed and both are the host's own knowledge, so two
 * producers cannot arrive at one id. It stays a hash of the content, which is what makes asserting
 * a batch twice harmless.
 *
 * SHA-256 over a JSON array rather than the producer's own fingerprint: that one is not built to
 * resist someone looking for a collision, and it joins its parts with characters a part may contain.
 */
function hostClaimId(claim: Omit<StagedClaim, 'claim_id'>, tool: string): string {
  const parts = [
    claim.producer,
    tool,
    claim.source?.origin ?? null,
    claim.type,
    claim.subject.map((key) => JSON.stringify([key.name, key.value, key.scope ?? null])).sort(),
    claim.predicate,
    claim.value,
    // To the second, so two reports of one fact within one probe agree.
    claim.asserted_at.slice(0, 19),
  ];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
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
  context: ClaimCallContext = {},
): ValidatedClaimBatch | null {
  const receivedAt = context.receivedAt ?? Date.now();
  const earliest = Math.min(context.startedAt ?? receivedAt, receivedAt) - MAX_CLAIM_TIME_SKEW_MS;
  const latest = receivedAt + MAX_CLAIM_TIME_SKEW_MS;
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
      rejectionsDropped: 0,
      claimBytes: [],
    };
  }

  const claims: StagedClaim[] = [];
  const rejections = new RejectionLog();
  const claimBytes: number[] = [];
  let dropped = typeof envelope.data.dropped === 'number' ? envelope.data.dropped : 0;

  for (let index = 0; index < envelope.data.claims.length; index += 1) {
    if (claims.length >= CLAIM_BOUNDS.maxClaimsPerBatch) {
      dropped += 1;
      if (rejections.entries.at(-1)?.reason !== 'batch claim cap reached') {
        rejections.add({ index, reason: 'batch claim cap reached' });
      }
      continue;
    }
    const parsed = ClaimSchema.safeParse(envelope.data.claims[index]);
    if (!parsed.success) {
      dropped += 1;
      rejections.add({ index, reason: parsed.error.issues[0]?.message ?? 'malformed claim' });
      continue;
    }
    const claim = parsed.data;

    // An unregistered alias-key name is refused rather than forwarded. The registry is the one
    // artifact downstream identity resolution depends on; a tool that invents a spelling would
    // create an identity nothing else can join on, and it would do so invisibly.
    const unregistered = claim.subject.find((key) => !isRegisteredAliasKey(key.name));
    if (unregistered) {
      dropped += 1;
      rejections.add({ index, reason: `alias key not in the registry: ${unregistered.name}` });
      continue;
    }

    // A claim may not attribute itself to a tool other than the one that produced it. The
    // asserter arrives inside the payload, so for a sandboxed plugin it is a string chosen by code
    // the host does not trust with its own egress, and it is the field a consumer weighs the
    // observation by. Refused rather than rewritten: a producer that misstates its own provenance
    // should be told rather than quietly corrected.
    if (!asserterNamesTool(claim.asserter, assertingTool, DEFAULT_PRODUCER)) {
      dropped += 1;
      rejections.add({
        index,
        reason: `asserter ${claim.asserter} is not ${assertingTool} or ${DEFAULT_PRODUCER}/${assertingTool}`,
      });
      continue;
    }

    // Belt and braces against the one type that must never appear. The canonical union excludes
    // same_as, so a well-behaved producer cannot emit it — but this host also accepts batches from
    // a contained process whose vendored copy could be older, and letting an identity verb through
    // would make this server a participant in resolution it is specified never to perform.
    if (claim.type === 'same_as' || claim.type === 'not_same_as') {
      dropped += 1;
      rejections.add({ index, reason: 'identity claims are resolved downstream and are refused here' });
      continue;
    }

    // An operator-configured source is the default a consumer assumes, so data from anywhere else is
    // kept only when the operator has said they want it.
    if (claim.source && context.allowCallerSources !== true) {
      dropped += 1;
      rejections.add({
        index,
        reason: 'the source was chosen by the caller of the tool, and CLAIMS_ALLOW_CALLER_SOURCES is off',
      });
      continue;
    }

    // Refused rather than replaced: a producer that sends another time may be reporting something it
    // did not observe in this call, and stamping it as new would hide exactly that.
    const assertedAt = parseTimestamp(claim.asserted_at);
    const validFrom = parseTimestamp(claim.valid_from);
    if (!(assertedAt >= earliest && assertedAt <= latest && validFrom >= earliest && validFrom <= latest)) {
      dropped += 1;
      rejections.add({
        index,
        reason: `asserted_at and valid_from must be ISO 8601 times within ${MAX_CLAIM_TIME_SKEW_MS / 1000} seconds of the call that produced the claim`,
      });
      continue;
    }

    const kept: Omit<StagedClaim, 'claim_id'> = {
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
      asserted_at: new Date(assertedAt).toISOString(),
      valid_from: new Date(validFrom).toISOString(),
      confidence: Math.min(claim.confidence, MAX_CONFIDENCE),
      evidence_ref: claim.evidence_ref,
      status: 'provisional',
      ...(claim.source ? { source: { origin: claim.source.origin, configured: false as const } } : {}),
      producer: context.producer ?? null,
      caller: context.caller ?? 'unknown',
    };
    const serialised = JSON.stringify({ claim_id: hostClaimId(kept, assertingTool), ...kept });
    const bytes = Buffer.byteLength(serialised);
    if (bytes > MAX_CLAIM_BYTES) {
      dropped += 1;
      rejections.add({ index, reason: `claim too large: ${bytes} bytes, and the limit is ${MAX_CLAIM_BYTES}` });
      continue;
    }
    // Read back from the text that was measured, so what is kept shares no memory with the payload:
    // a string cut short still holds all of the string it was cut from.
    claims.push(JSON.parse(serialised) as StagedClaim);
    claimBytes.push(bytes);
  }

  return {
    batch: { v: CLAIM_BATCH_VERSION, claims, truncated: dropped > 0, dropped },
    rejections: rejections.entries,
    rejectionsDropped: rejections.dropped,
    claimBytes,
  };
}

/** Exported for the suites, which assert the registry is the gate rather than re-deriving it. */
export const REGISTRY_SENTINEL = ALIAS_KEYS;
