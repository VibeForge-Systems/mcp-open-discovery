import { z } from 'zod';

export const ResponseFormatSchema = z
  .enum(['json', 'markdown'])
  .default('markdown')
  .describe("Output format: 'markdown' for human-readable (default), 'json' for machine-readable/programmatic use");

export const PaginationSchema = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(20)
    .describe('Maximum results to return per page (default: 20, max: 200)'),
  offset: z.number().int().min(0).default(0).describe('Number of results to skip for pagination (default: 0)'),
});

export const ToolAnnotationsSchema = z
  .object({
    title: z.string().optional(),
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
    openWorldHint: z.boolean().optional(),
  })
  .passthrough();

export const ToolSpecSchema = z.object({
  name: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  annotations: ToolAnnotationsSchema.optional(),
});

export const ResourceSpecSchema = z.object({
  name: z.string().min(1),
  title: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  uriTemplate: z.string().min(1),
});

export const PromptSpecSchema = z.object({
  name: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  argsSchema: z.record(z.string(), z.unknown()).optional(),
});

export type ResponseFormat = z.infer<typeof ResponseFormatSchema>;
export type PaginationParams = z.infer<typeof PaginationSchema>;
export type ToolAnnotations = z.infer<typeof ToolAnnotationsSchema>;
export type ToolSpec = z.infer<typeof ToolSpecSchema>;
export type ResourceSpec = z.infer<typeof ResourceSpecSchema>;
export type PromptSpec = z.infer<typeof PromptSpecSchema>;

export interface TextContent {
  type: 'text';
  text: string;
}

/**
 * MCP 2026-07-28 requires a resultType on every result: 'complete' for an ordinary one, and
 * 'input_required' for a Multi Round-Trip Request that needs more from the client before it can
 * finish.
 *
 * Only 'complete' is ever emitted, and that is not an oversight. MRTR is what produces the other
 * value, this server implements none of it, and inventing an 'input_required' path with nothing
 * behind it would be a lie told in a type. Mirrors plugins/scripts/shared-canonical.ts.
 */
export type ResultType = 'complete' | 'input_required';

export const RESULT_TYPE_COMPLETE: ResultType = 'complete';

/**
 * What a tool's `data` becomes on the wire as `structuredContent`: MCP types it as a JSON OBJECT,
 * and the SDK's client rejects an array, `null` or a primitive with -32602. An array travels as
 * `{ items: [...] }`, any other non-object as `{ value: ... }`, an object unchanged. Mirrors
 * plugins/scripts/shared-canonical.ts, which carries the full reasoning;
 * testing/test_structured_content_is_object.js measures both copies through a real Client.
 */
export type StructuredContent<T> = unknown extends T
  ? Record<string, unknown>
  : T extends readonly unknown[]
    ? { items: T }
    : T extends object
      ? T
      : { value: T };

export function toStructuredContent<T>(data: T): StructuredContent<T> {
  if (Array.isArray(data)) {
    return { items: data } as StructuredContent<T>;
  }
  if (data !== null && typeof data === 'object') {
    return data as StructuredContent<T>;
  }
  return { value: data } as StructuredContent<T>;
}

export interface ToolResponse<T = unknown> {
  content: TextContent[];
  structuredContent?: T;
  isError?: boolean;
  resultType?: ResultType;
}

export interface PaginatedResponse<T> {
  total_count: number;
  count: number;
  offset: number;
  limit: number;
  has_more: boolean;
  next_offset: number | null;
  items: T[];
}

export function paginateResults<T>(allResults: T[], limit = 20, offset = 0): PaginatedResponse<T> {
  const total = allResults.length;
  const page = allResults.slice(offset, offset + limit);
  const hasMore = offset + limit < total;

  return {
    total_count: total,
    count: page.length,
    offset,
    limit,
    has_more: hasMore,
    next_offset: hasMore ? offset + limit : null,
    items: page,
  };
}

// =================================================================================================
// HOST-SIDE TWIN of plugins/scripts/shared-canonical.ts.
//
// Duplicated rather than imported: plugins are packaged as isolated dist bundles with their own
// rootDir, so the host cannot import their vendored copy and they cannot import the host's — the
// same constraint that made that module vendored in the first place.
//
// NOTHING INSIDE THIS REPOSITORY CALLS THESE BUILDERS. Every plugin uses its own vendored
// `./shared`. They exist because this file is re-exported from the types barrel into the package
// entry point (src/types/index.ts -> src/index.ts -> package.json `main`), so they are what an
// external plugin author gets by importing from the published package — a surface with no local
// caller to notice when it rots. It rotted — missing resultType, missing structuredContent,
// missing permission classification, and a `string` parameter that made the canonical file's
// documented call style produce an invalid MCP result — and no test looked, because
// testing/test_response_format_rendering.js only ever exercised buildTextResponse and
// buildDualResponse. testing/test_host_helper_parity.js now asserts every builder here returns a
// response DEEP-EQUAL to the canonical one for the same inputs, which is the only form of the
// check that a stale copy cannot pass.
//
// Keep these byte-for-byte semantically identical to the canonical file. Change one, change both.
// =================================================================================================

// `structuredContent` is attached ONLY for the json format: MCP clients that support structured
// output render it in preference to content[0].text, which otherwise makes the markdown branch
// unreachable and returns a JSON object to a caller who asked for markdown.
export function buildTextResponse<T>(
  data: T,
  markdownText: string,
  format: ResponseFormat,
): ToolResponse<StructuredContent<T>> {
  if (format === 'json') {
    return {
      resultType: RESULT_TYPE_COMPLETE,
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: toStructuredContent(data),
    };
  }
  return {
    resultType: RESULT_TYPE_COMPLETE,
    content: [{ type: 'text', text: markdownText }],
  };
}

/**
 * Always emits BOTH a caller-supplied text rendering and structuredContent, with no
 * response_format branch. For passthrough/proxy tools whose text is an upstream response body
 * rather than a markdown rendering of `data`, and whose structured envelope is load-bearing.
 */
export function buildDualResponse<T>(data: T, text: string): ToolResponse<StructuredContent<T>> {
  return {
    resultType: RESULT_TYPE_COMPLETE,
    content: [{ type: 'text', text }],
    structuredContent: toStructuredContent(data),
  };
}

export function buildJsonResponse<T>(data: T): ToolResponse<StructuredContent<T>> {
  return {
    resultType: RESULT_TYPE_COMPLETE,
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: toStructuredContent(data),
  };
}

/**
 * A refusal that came from the RUNTIME rather than from a tool's own logic.
 *
 * Deliberately duplicated from plugins/scripts/shared-canonical.ts rather than imported. Plugins
 * are packaged as isolated dist bundles with their own rootDir, so the host cannot import their
 * vendored copy and they cannot import the host's — the same constraint that made that module
 * vendored in the first place. Keep the two definitions in step; testing/test_permission_denial_
 * classification.js asserts the host and plugin classifiers agree on the same inputs.
 */
export interface PermissionDenial {
  code: string;
  permission?: string;
  resource?: string;
}

const RUNTIME_REFUSAL_CODES = new Set(['ERR_ACCESS_DENIED', 'ERR_DLOPEN_DISABLED']);

/**
 * Matched on `code` ALONE, never on message text — a tool is free to throw an error whose message
 * contains "access denied", and manufacturing violations that never happened would be a worse
 * failure than the silence this exists to fix.
 */
export function describePermissionDenial(error: unknown): PermissionDenial | null {
  if (!error || typeof error !== 'object') {
    return null;
  }
  const candidate = error as { code?: unknown; permission?: unknown; resource?: unknown };
  if (typeof candidate.code !== 'string' || !RUNTIME_REFUSAL_CODES.has(candidate.code)) {
    return null;
  }
  // Keys are OMITTED rather than set to undefined: under exactOptionalPropertyTypes an explicit
  // undefined is not the same as an absent property, and it would also serialise a null-ish field
  // into the response for a denial that simply carries no resource.
  const denial: PermissionDenial = { code: candidate.code };
  if (typeof candidate.permission === 'string') {
    denial.permission = candidate.permission;
  }
  if (typeof candidate.resource === 'string') {
    denial.resource = candidate.resource;
  }
  return denial;
}

/**
 * Accepts either a message or the ORIGINAL error.
 *
 * Passing the error is strongly preferred: a string has already thrown away the classification,
 * and no amount of work further down the call chain can recover it. String callers behave exactly
 * as before, so literal and template-literal messages need no change.
 *
 * `fallbackMessage` covers the `error instanceof Error ? error.message : '...'` shape, letting the
 * error be passed whole while keeping the caller's wording for the non-Error case.
 *
 * THE SIGNATURE IS WHY THIS IS `unknown` AND NOT `string`. The previous host version took a
 * `string`, so a caller who followed the plugin examples and passed the error itself got the error
 * OBJECT assigned to `content[0].text` — a field the MCP schema requires to be a string. That is
 * not a degraded response, it is an invalid one: the SDK rejects the whole call with -32602 and the
 * tool fails outright. Widening the parameter is what makes the preferred call style work at all.
 *
 * Deliberately NOT accompanied by the canonical file's `getErrorMessage`. That helper only exists
 * over there to serve pre-existing call sites, and pairing the two is precisely the anti-pattern
 * testing/test_permission_denial_classification.js scans for — `buildErrorResponse(getErrorMessage(e))`
 * flattens the error at the call site, where nothing downstream can recover the denial. There are
 * no such legacy callers on this side, so the footgun is not imported with the helper.
 */
export function buildErrorResponse(
  messageOrError: unknown,
  fallbackMessage?: string,
): ToolResponse<{ error: string; denied?: PermissionDenial }> {
  const message =
    typeof messageOrError === 'string'
      ? messageOrError
      : messageOrError instanceof Error
        ? messageOrError.message
        : (fallbackMessage ?? 'Unknown error');

  const denied = describePermissionDenial(messageOrError);
  if (!denied) {
    return {
      resultType: RESULT_TYPE_COMPLETE,
      isError: true,
      content: [{ type: 'text', text: message }],
      structuredContent: { error: message },
    };
  }

  // A refusal that does not name what was refused is not actionable. Node usually includes the
  // resource in its message, so append only when it is genuinely absent rather than duplicating it.
  const text =
    denied.resource && !message.includes(denied.resource) ? `${message} (refused: ${denied.resource})` : message;

  return {
    resultType: RESULT_TYPE_COMPLETE,
    isError: true,
    content: [{ type: 'text', text }],
    structuredContent: { error: text, denied },
  };
}
