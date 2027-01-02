import { z } from 'zod';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { DiscoveryClaimsConfig } from '../config';
import { buildErrorResponse, buildTextResponse, ResponseFormatSchema, type ResponseFormat } from '../types/tool.types';
import { claimBatchSummary, type DiscoveryClaimBatch } from './claims';
import {
  encodeClaimBatch,
  endpointCarriesCredentials,
  exportClaimBatch,
  redactEndpointForDisplay,
  resolveLogsEndpoint,
} from './otlp';
import { DEFAULT_BATCH_ID, type DiscoveryClaimStore, type StagedBatch } from './sink';

/**
 * THE TWO CLAIMS VERBS, REGISTERED BY THE HOST ONTO EACH SESSION SERVER.
 *
 * WHY THE HOST REGISTERS THESE RATHER THAN A PLUGIN. Both verbs need two things a plugin cannot
 * have. They need the staging store, which lives in this process and which a plugin cannot reach:
 * plugin bundles are isolated dist trees that may not import server-root code, and the only
 * sanctioned injection channel hands its members BY REFERENCE to any builtin, which the loader's
 * own notes describe as a primitive by which a plugin that got in once could opt itself out of
 * containment. And they need outbound egress, which is the host's business and not a probe's.
 *
 * Registering on the SESSION server rather than the template is deliberate: the template is
 * never connected to a transport, so a tool registered only there is advertised to nobody. The
 * precedent for host-side registration on a session server is primeCapabilityHandlers, called in
 * the same place for the same reason.
 *
 * Neither verb produces claims, so neither is observed by the claims seam, and neither gains the
 * seam flags — there is nothing for a dry run to suppress on a tool that reads a buffer.
 */

/** This server's own identity, carried on every exported resource beside the subject's keys. */
export interface ClaimServiceIdentity {
  name: string;
  version: string;
  instanceId: string;
}

/**
 * The pinned semantic-convention version.
 *
 * IN CODE, NOT CONFIGURATION, and that is the design rather than an omission. A pin is what the
 * requirement asks for: if two deployments ran different conventions, one attribute rename would
 * split a single entity across them, and nothing downstream would report the split — it would
 * simply resolve to two. A per-deployment knob whose only reachable effect is to break identity
 * joins is not worth exposing, so changing this is a code change with a test and a changelog.
 */
export const CLAIM_SEMCONV_VERSION = '1.44.0';

export interface DiscoveryClaimToolDeps {
  store: DiscoveryClaimStore;
  config: DiscoveryClaimsConfig;
  identity: ClaimServiceIdentity;
}

const ReadOnlyClaimAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/**
 * Asserting is NOT read-only and NOT closed-world: it opens a connection to a collector off this
 * host. Saying otherwise in an annotation would be the kind of false reassurance this project has
 * already retired one capability flag for.
 */
const AssertAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

function previewOf(batch: StagedBatch): Record<string, unknown> {
  const entities = new Set(
    batch.claims.map((claim) =>
      claim.subject
        .map((key) => `${key.name}=${key.value}@${key.scope ?? ''}`)
        .sort()
        .join(','),
    ),
  );
  return {
    batch_id: batch.batchId,
    claim_count: batch.claims.length,
    entity_count: entities.size,
    contributors: batch.contributors,
    dropped: batch.dropped,
    rejections: batch.rejections,
    rejections_dropped: batch.rejectionsDropped,
    claims: batch.claims,
  };
}

function asBatch(batch: StagedBatch): DiscoveryClaimBatch {
  return { v: 1, claims: batch.claims, truncated: batch.dropped > 0, dropped: batch.dropped };
}

/**
 * THE SANCTIONED UNKNOWN-BRIDGE CAST, the same one applyCapturedRegistrations uses for plugin
 * tools.
 *
 * These definitions are structurally compatible with registerTool at runtime but do not line up
 * with its generic overloads, which infer the handler's result type from the config object.
 * Bridging through `unknown` is narrower and more honest than `as never`: a future SDK signature
 * change surfaces at this one function rather than being silently swallowed at each call site.
 */
type RegisterToolConfig = Parameters<McpServer['registerTool']>[1];
type RegisterToolHandler = Parameters<McpServer['registerTool']>[2];

function registerBridged(server: McpServer, name: string, config: unknown, handler: unknown): void {
  server.registerTool(name, config as unknown as RegisterToolConfig, handler as unknown as RegisterToolHandler);
}

export function registerDiscoveryClaimTools(server: McpServer, deps: DiscoveryClaimToolDeps): void {
  registerBridged(
    server,
    'mcp_od_claims_pending',
    {
      description:
        'Review the discovery claims staged by earlier probe calls. With no batch_id, lists every open batch; with one, returns that batch in full. Nothing is sent anywhere. The staging area is process-wide and shared by every client of this server, so a batch id selects a batch, it does not isolate one.',
      inputSchema: {
        batch_id: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe('The batch to return in full. Omit to list every open batch.'),
        response_format: ResponseFormatSchema,
      },
      annotations: ReadOnlyClaimAnnotations,
    },
    async ({ batch_id, response_format }: { batch_id?: string; response_format: ResponseFormat }) => {
      if (typeof batch_id !== 'string') {
        const open = deps.store.list();
        const evicted = deps.store.evicted();
        const lines = open.length
          ? open.map(
              (entry) =>
                `- ${entry.batchId}: ${entry.claimCount} claims from ${entry.contributors.join(', ')}` +
                (entry.dropped > 0 ? ` (${entry.dropped} refused or dropped)` : ''),
            )
          : [
              'No claims are staged. Run a probe tool first; it stages into the default batch unless you pass batch_id.',
            ];
        if (evicted.batches > 0) {
          lines.push(
            `Since the server started, ${evicted.batches} older batches with ${evicted.claims} claims were removed to make room.`,
          );
        }
        return buildTextResponse({ batches: open, evicted }, lines.join('\n'), response_format);
      }
      const batch = deps.store.get(batch_id);
      if (!batch) {
        // Reported as an error rather than an empty batch: a caller asking for a named batch that
        // does not exist has almost certainly mistyped it or had it evicted, and an empty success
        // would read as "this probe found nothing".
        return buildErrorResponse(
          `No staged batch named '${batch_id}'. Open batches: ${
            deps.store
              .list()
              .map((entry) => entry.batchId)
              .join(', ') || 'none'
          }.`,
        );
      }
      const preview = previewOf(batch);
      return buildTextResponse(
        preview,
        `${claimBatchSummary(asBatch(batch))} in batch '${batch.batchId}'.`,
        response_format,
      );
    },
  );

  registerBridged(
    server,
    'mcp_od_claims_assert',
    {
      description:
        'Export the discovery claims staged in a batch to the configured OpenTelemetry collector, as claim-asserted events. Awaits the collector and reports whether it accepted them. Requires CLAIMS_ENABLED. The staging area is process-wide and shared by every client of this server, so name a batch id deliberately: exporting a batch exports whatever has been staged into it, including claims another client staged.',
      inputSchema: {
        batch_id: z.string().min(1).max(128).optional().describe('The batch to export. Defaults to the default batch.'),
        keep: z
          .boolean()
          .optional()
          .describe('Keep the batch staged after a successful export instead of clearing it.'),
        response_format: ResponseFormatSchema,
      },
      annotations: AssertAnnotations,
    },
    async (
      { batch_id, keep, response_format }: { batch_id?: string; keep?: boolean; response_format: ResponseFormat },
      extra: unknown,
    ) => {
      if (!deps.config.enabled) {
        return buildErrorResponse(
          'Claim export is disabled. Set CLAIMS_ENABLED=true to allow this server to send discovery claims to a collector. Claims are still staged and can be reviewed with mcp_od_claims_pending.',
        );
      }
      const endpoint = resolveLogsEndpoint({
        endpoint: deps.config.endpoint,
        logsEndpoint: deps.config.logsEndpoint,
      });
      if (!endpoint) {
        return buildErrorResponse(
          'No collector endpoint is configured. Set CLAIMS_OTLP_ENDPOINT to the collector base URL (v1/logs is appended), or CLAIMS_OTLP_LOGS_ENDPOINT to the logs endpoint itself.',
        );
      }
      if (endpointCarriesCredentials(endpoint)) {
        // Refused without echoing the value. Node cannot build a request from a URL carrying
        // credentials, so this would fail anyway — the only question is whether it fails with a
        // clear message or with a TypeError that quotes the secret back.
        return buildErrorResponse(
          'The configured collector endpoint carries credentials in the URL, which cannot be used to build a request. Remove the user and password from CLAIMS_OTLP_ENDPOINT or CLAIMS_OTLP_LOGS_ENDPOINT and set the credential as a header in CLAIMS_OTLP_HEADERS instead.',
        );
      }
      const shownEndpoint = redactEndpointForDisplay(endpoint);
      const batchId = typeof batch_id === 'string' ? batch_id : DEFAULT_BATCH_ID;
      const staged = deps.store.get(batchId);
      if (!staged || staged.claims.length === 0) {
        return buildErrorResponse(
          `Nothing staged in batch '${batchId}', so there is nothing to assert. Run a probe tool first.`,
        );
      }

      const payload = encodeClaimBatch(asBatch(staged), {
        semconvVersion: CLAIM_SEMCONV_VERSION,
        serviceName: deps.identity.name,
        serviceVersion: deps.identity.version,
        serviceInstanceId: deps.identity.instanceId,
      });
      const outcome = await exportClaimBatch({
        endpoint,
        payload,
        recordCount: staged.claims.length,
        timeoutMs: deps.config.exportTimeoutMs,
        headers: deps.config.headers,
        // A client abandoning this call abandons the export with it, rather than leaving a request
        // in flight whose result nobody will ever read.
        ...(extra && typeof extra === 'object' && 'signal' in extra && extra.signal instanceof AbortSignal
          ? { signal: extra.signal }
          : {}),
      });

      // CLEARED ONLY ON A FULL ACCEPTANCE, and a partial is not one.
      //
      // A populated partial_success is explicitly not retryable — the rejected records were
      // refused for what they are, so sending them again produces the same answer. But the staged
      // batch is the only remaining record of WHAT was in it, so clearing it on a partial would
      // destroy the evidence of the half that did not land and leave the operator with a count and
      // nothing to inspect. An accepted-with-warning IS a full acceptance, so it clears. An answer
      // whose details were not read may be a partial, so it does not.
      const fullyAccepted = outcome.kind === 'success' || outcome.kind === 'accepted-with-warning';
      //
      // ONLY WHAT WAS SENT IS REMOVED. Probes go on staging into this batch while the collector is
      // awaited, and discarding the batch by name would take their claims with it.
      const cleared = fullyAccepted && keep !== true;
      const remaining = cleared ? deps.store.settle(staged) : (deps.store.get(batchId)?.claims.length ?? 0);
      const rejected = outcome.kind === 'partial' ? Math.min(outcome.rejected, staged.claims.length) : 0;
      const report = {
        batch_id: batchId,
        // REDACTED, not the value the request used: an operator-supplied collector URL may carry
        // basic-auth userinfo, and this field is returned to the caller.
        endpoint: shownEndpoint,
        outcome: outcome.kind,
        claim_count: staged.claims.length,
        // claim_count is what was sent. accepted + rejected is the same number.
        accepted: outcome.kind === 'failed' ? 0 : staged.claims.length - rejected,
        rejected,
        remaining,
        dropped: staged.dropped,
        ...(outcome.kind === 'partial' ? { message: outcome.message } : {}),
        ...(outcome.kind === 'accepted-with-warning' ? { message: outcome.message } : {}),
        ...(outcome.kind === 'accepted-details-unread' ? { message: outcome.message } : {}),
        ...(outcome.kind === 'failed' ? { message: outcome.message, status: outcome.status } : {}),
        cleared,
        // Re-asserting is harmless whatever happens here: a claim id is a hash of the claim's own
        // content, so a second export carries the identical ids and a consumer discards them as
        // duplicates rather than counting the observation twice.
        retry_is_safe: true,
      };

      if (outcome.kind === 'failed') {
        return buildErrorResponse(
          `Claim export to ${shownEndpoint} failed: ${outcome.message}. The batch is still staged; asserting again is safe.`,
        );
      }
      const summary =
        outcome.kind === 'partial'
          ? `Collector accepted ${staged.claims.length - rejected} of ${staged.claims.length} claims and rejected ${rejected}: ${outcome.message}`
          : outcome.kind === 'accepted-with-warning' || outcome.kind === 'accepted-details-unread'
            ? `Collector accepted ${staged.claims.length} claims with a warning: ${outcome.message}`
            : `Collector accepted ${staged.claims.length} claims from batch '${batchId}'.`;
      const waiting = remaining > 0 ? ` ${remaining} claims are staged in the batch now.` : '';
      const lost = staged.dropped > 0 ? ` ${staged.dropped} claims were refused or dropped before the export.` : '';
      return buildTextResponse(report, `${summary}${waiting}${lost}`, response_format);
    },
  );
}
