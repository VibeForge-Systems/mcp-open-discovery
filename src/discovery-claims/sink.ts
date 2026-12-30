import { z } from 'zod';
import { z as z3 } from 'zod/v3';

import { actorFrom, type CallerExtra } from '../runtime/caller';
import { CLAIM_BATCH_META_KEY, CLAIM_BOUNDS } from './claims';
import {
  RejectionLog,
  validateClaimBatch,
  type ClaimBatchRejection,
  type ClaimCallContext,
  type StagedClaim,
} from './validate';

/**
 * THE HOST SIDE OF THE CLAIMS SEAM: what a tool call's claims are staged into, and the flags the
 * seam advertises on every captured tool.
 *
 * WHY STAGING IS KEYED BY A CALLER-HELD BATCH ID RATHER THAN BY A SESSION.
 *
 * The obvious design — accumulate per session, read it back from the same session — cannot work in
 * this server, and the way it fails is silent. A plugin's tool-handler closures are created ONCE
 * against the template server and replayed onto every session server, so a handler cannot know
 * which session called it. And no usable caller identity exists on any transport: extra.sessionId
 * is undefined on stdio, undefined on the stateless HTTP path, and ONE SHARED CONSTANT for all
 * concurrent AMQP clients, while extra.authInfo exists only on authenticated HTTP — it names a
 * principal, not a session, and is absent on stdio, on AMQP and wherever OAuth is off.
 *
 * Worse, the two transports a container enables by default are exactly the two that break it. On
 * stateless HTTP a fresh McpServer is created per request and closed in a finally, so ten probe
 * calls would write ten buffers that die with their servers and an eleventh call asking to assert
 * would find nothing — reporting success having sent nothing. On AMQP one server serves every
 * client, so the failure inverts: one caller would read, and export, another caller's findings.
 *
 * A caller-held batch id removes the problem rather than mitigating it. A batch is addressed by a
 * value the caller was handed, so there is nothing to infer, it behaves identically on every
 * transport, and one caller cannot name another's batch by accident.
 */

/** How many batches are retained at once. Oldest-first eviction, reported, never silent. */
const MAX_OPEN_BATCHES = 64;

/** Hard cap on retained claims across all batches, so an unattended server cannot grow forever. */
const MAX_STAGED_CLAIMS = CLAIM_BOUNDS.maxClaimsPerBatch * 4;

/** The same limit in bytes, for claims that are few and large. */
export const MAX_STAGED_BYTES = 16 * 1024 * 1024;

export interface StagedBatch {
  batchId: string;
  claims: StagedClaim[];
  /** Claims refused or dropped while staging, so a caller can see it is not seeing everything. */
  dropped: number;
  /** The latest refusals. `rejectionsDropped` counts the earlier ones that made room for them. */
  rejections: ClaimBatchRejection[];
  rejectionsDropped: number;
  /** Tool names that contributed, in first-contribution order. */
  contributors: string[];
}

export interface DiscoveryClaimStore {
  stage(batchId: string, toolName: string, payload: unknown, context?: ClaimCallContext): StagedBatch | null;
  /** A copy: what is staged later does not appear in it. Its claims are the stored objects. */
  get(batchId: string): StagedBatch | null;
  list(): Array<{ batchId: string; claimCount: number; dropped: number; contributors: string[] }>;
  discard(batchId: string): boolean;
  /**
   * Take an exported snapshot out of its batch and nothing else, and return how many claims remain.
   * An export is awaited, and probes keep staging into the same batch while it runs.
   */
  settle(exported: StagedBatch): number;
  /** Total retained claims, for the health surface. */
  size(): number;
  /** Whole batches removed to stay inside the limits, since the server started. */
  evicted(): { batches: number; claims: number };
}

interface HeldBatch {
  claims: Map<StagedClaim, number>;
  bytes: number;
  dropped: number;
  rejections: RejectionLog;
  contributors: string[];
}

/**
 * The staging store.
 *
 * Deliberately NOT the memory-cmdb scratchpad for increment 1. That store rewrites every row and
 * appends one audit row per row on every mutation, and repeats the whole rewrite on a timer, so
 * routing a claim stream through it would be pathological before any of it is useful. Staging here
 * is in-process and bounded; persisting a batch into the scratchpad is a separate, explicit step
 * that belongs with the scratchpad work rather than ahead of it.
 */
export function createDiscoveryClaimStore(): DiscoveryClaimStore {
  const batches = new Map<string, HeldBatch>();
  let retained = 0;
  let retainedBytes = 0;
  const evicted = { batches: 0, claims: 0 };

  function remove(batchId: string): HeldBatch | null {
    const batch = batches.get(batchId);
    if (!batch) {
      return null;
    }
    retained -= batch.claims.size;
    retainedBytes -= batch.bytes;
    batches.delete(batchId);
    return batch;
  }

  /** Oldest first. The batch just written is the newest and fits on its own, so it always stays. */
  function evictIfNeeded(): void {
    while (batches.size > MAX_OPEN_BATCHES || retained > MAX_STAGED_CLAIMS || retainedBytes > MAX_STAGED_BYTES) {
      const oldest = batches.keys().next();
      if (oldest.done) {
        return;
      }
      evicted.claims += remove(oldest.value)?.claims.size ?? 0;
      evicted.batches += 1;
    }
  }

  function snapshot(batchId: string, batch: HeldBatch): StagedBatch {
    return {
      batchId,
      claims: [...batch.claims.keys()],
      dropped: batch.dropped,
      rejections: [...batch.rejections.entries],
      rejectionsDropped: batch.rejections.dropped,
      contributors: [...batch.contributors],
    };
  }

  return {
    stage(batchId, toolName, payload, context) {
      const validated = validateClaimBatch(payload, toolName, context);
      if (!validated) {
        return null;
      }
      const batch: HeldBatch = batches.get(batchId) ?? {
        claims: new Map(),
        bytes: 0,
        dropped: 0,
        rejections: new RejectionLog(),
        contributors: [],
      };
      batch.dropped += validated.batch.dropped;
      batch.rejections.dropped += validated.rejectionsDropped;
      batch.rejections.add(...validated.rejections);
      // Append-only: ten tools reporting on one host produce ten claims, each with its own
      // asserter and confidence. Nothing is overwritten and nothing is collapsed, because
      // collapsing them is the identity resolution this server is specified never to perform.
      let full = 0;
      validated.batch.claims.forEach((claim, index) => {
        const bytes = validated.claimBytes[index] ?? 0;
        if (batch.claims.size >= MAX_STAGED_CLAIMS || batch.bytes + bytes > MAX_STAGED_BYTES) {
          full += 1;
          return;
        }
        batch.claims.set(claim, bytes);
        batch.bytes += bytes;
        retained += 1;
        retainedBytes += bytes;
      });
      if (full > 0) {
        batch.dropped += full;
        batch.rejections.add({ index: -1, reason: `the batch is full, so ${full} claims were not staged` });
      }
      if (!batch.contributors.includes(toolName)) {
        batch.contributors.push(toolName);
      }
      // Re-inserted so insertion order tracks last use, which is what makes eviction oldest-first.
      batches.delete(batchId);
      batches.set(batchId, batch);
      evictIfNeeded();
      return snapshot(batchId, batch);
    },
    get(batchId) {
      const batch = batches.get(batchId);
      return batch ? snapshot(batchId, batch) : null;
    },
    list() {
      return [...batches].map(([batchId, batch]) => ({
        batchId,
        claimCount: batch.claims.size,
        dropped: batch.dropped,
        contributors: [...batch.contributors],
      }));
    },
    discard(batchId) {
      return remove(batchId) !== null;
    },
    settle(exported) {
      const batch = batches.get(exported.batchId);
      if (!batch) {
        return 0;
      }
      for (const claim of exported.claims) {
        const bytes = batch.claims.get(claim);
        // Absent when another export of the batch settled first, or when the batch was evicted and
        // begun again under the same name. Either way it is not this export's to remove.
        if (bytes !== undefined) {
          batch.claims.delete(claim);
          batch.bytes -= bytes;
          retained -= 1;
          retainedBytes -= bytes;
        }
      }
      // A refusal recorded during the export was not in the report, so the batch stays to show it.
      if (batch.claims.size === 0 && batch.dropped <= exported.dropped) {
        remove(exported.batchId);
        return 0;
      }
      return batch.claims.size;
    },
    size() {
      return retained;
    },
    evicted() {
      return { ...evicted };
    },
  };
}

/**
 * The flags the seam advertises on every captured tool that declares an input schema.
 *
 * ONE EDIT AT ONE CHOKEPOINT. applyCapturedRegistrations holds every registered tool's schema, so
 * merging this fragment reaches all of them uniformly and NO PLUGIN CAN DECLINE IT. The earlier
 * reading — that this would need an edit per tool shape — rested on two mistakes: that an
 * undeclared key would be rejected inside the sandbox child (zod object schemas STRIP unknown keys
 * rather than refusing them, and no shipped schema is strict), and that the flags had to live on
 * each plugin's own shape.
 *
 * `assert` IS ABSENT, AND THAT IS A KNOWN GAP RATHER THAN A SETTLED DESIGN. The requirement asks
 * for it as a uniform seam flag beside `dry_run`, and on inspection it can be one: this hook is
 * void only because the sink interface declares it void, and its caller in applyCapturedRegistrations
 * is already async and already awaits. So the reasons first recorded here — that the hook cannot
 * await, that it must not block — described this file's own type signature, not a constraint.
 *
 * ONE reason does survive, and it bounds the eventual shape rather than forbidding the flag: an
 * export OUTCOME cannot ride back on the result. The result object returns to the caller BY
 * REFERENCE, the wrapper suite asserts that identity, and for a routed plugin a malformed write
 * into a reserved _meta key fails the result parse on the tool call's critical path. So whatever
 * reports the outcome, it is not the result — which is why the staged batch, readable through
 * mcp_od_claims_pending, is the channel and a caller-correlated notification is not. On this
 * repository's AMQP transport a server notification carries no request id and is published to
 * every bound consumer, so reporting one caller's batch and collector endpoint that way would leak
 * it to the others.
 *
 * Until that lands, assertion is a tool verb that awaits and reports, and `dry_run` is the only
 * uniform flag. Treat this paragraph as the open item, not as the justification it started as.
 */
export const CLAIM_FLAG_SHAPE = {
  dry_run: z
    .boolean()
    .optional()
    .describe('Extract discovery claims and return the preview, but stage nothing for assertion.'),
  batch_id: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe(
      'Stage this call claims into a named batch, so several probes accumulate into one set. Batches are process-wide and shared by every client of this server; a batch id is not a privacy boundary.',
    ),
  action_id: z
    .string()
    .min(1)
    .max(128)
    .optional()
    // ACCEPTED AND NOT YET CARRIED, said plainly, because the alternative is a promise on every
    // captured tool that nothing keeps. The encoder can already stamp an action id onto a record,
    // but nothing reads this flag and passes it there, and wiring it is not a one-liner: a batch
    // accumulates claims from many calls, so the id has to be stored per staged claim and read per
    // record rather than per export. Retire the claim first, add the capability after — the same
    // order this project used for the memory key it was not rotating.
    .describe(
      'Reserved: a caller-supplied correlation id. Accepted for forward compatibility and not yet recorded on claims.',
    ),
} as const;

/**
 * The same fields built with zod 3, for a tool whose own input shape is zod 3.
 *
 * Every marketplace-built plugin vendors its own zod 3, and the SDK refuses a raw shape that mixes
 * zod 3 and zod 4 ("Mixed Zod versions detected in object shape"). Merging the zod 4 fields above
 * into such a shape therefore failed that plugin's registration on every session server, so its
 * tools reached no client at all. The descriptions are read from the zod 4 fields, so there is one
 * source for the text; test_discovery_claims_seam asserts that both render to the same JSON.
 */
export const CLAIM_FLAG_SHAPE_ZOD3 = {
  dry_run: z3
    .boolean()
    .optional()
    .describe(CLAIM_FLAG_SHAPE.dry_run.description ?? ''),
  batch_id: z3
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe(CLAIM_FLAG_SHAPE.batch_id.description ?? ''),
  action_id: z3
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe(CLAIM_FLAG_SHAPE.action_id.description ?? ''),
} as const;

export const CLAIM_FLAG_NAMES: readonly string[] = Object.freeze(Object.keys(CLAIM_FLAG_SHAPE));

/** The default batch a call stages into when the caller named none. */
export const DEFAULT_BATCH_ID = 'default';

export interface DiscoveryClaimSinkDeps {
  store: DiscoveryClaimStore;
  /** Stage claims whose data came from a source the caller of the tool chose. */
  allowCallerSources?: boolean;
  /** Called only on a staging failure. Never called on the success path, which is asserted silent. */
  onProblem?: (message: string) => void;
}

/**
 * The sink the host passes into applyCapturedRegistrations.
 *
 * Reads the batch off the result _meta and never touches the result itself: on the in-process path
 * the host and the MCP client share that object by reference, and the suite guarding the universal
 * wrapper asserts identity of the RESULT, which is blind to a nested write. Normalising in place
 * would silently rewrite the bytes the caller receives while every existing test still passed.
 */
export function createDiscoveryClaimSink(deps: DiscoveryClaimSinkDeps) {
  return {
    flagShape: CLAIM_FLAG_SHAPE as unknown as Readonly<Record<string, unknown>>,
    flagShapeZod3: CLAIM_FLAG_SHAPE_ZOD3 as unknown as Readonly<Record<string, unknown>>,
    flagNames: CLAIM_FLAG_NAMES,
    observe(event: {
      toolName: string;
      result: unknown;
      flags: Readonly<Record<string, unknown>>;
      extra?: unknown;
      startedAt?: number;
      producer?: string;
    }): void {
      const meta =
        event.result && typeof event.result === 'object'
          ? (event.result as { _meta?: Record<string, unknown> })._meta
          : undefined;
      const payload = meta ? meta[CLAIM_BATCH_META_KEY] : undefined;
      if (payload === undefined) {
        // The overwhelmingly common case: a tool that extracts nothing. Not a problem, not logged.
        return;
      }
      if (event.flags.dry_run === true) {
        // The preview already travelled to the caller on the result. Staging is what dry_run turns
        // off, so there is nothing further to do.
        return;
      }
      const batchId = typeof event.flags.batch_id === 'string' ? event.flags.batch_id : DEFAULT_BATCH_ID;
      const staged = deps.store.stage(batchId, event.toolName, payload, {
        producer: event.producer,
        caller: actorFrom(event.extra as CallerExtra | undefined),
        startedAt: event.startedAt,
        allowCallerSources: deps.allowCallerSources,
      });
      if (!staged && deps.onProblem) {
        deps.onProblem(`${event.toolName} produced a claim payload that is not a readable batch`);
      }
    },
  };
}
