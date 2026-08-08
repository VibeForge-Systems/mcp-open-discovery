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
  offset: z
    .number()
    .int()
    .min(0)
    .default(0)
    .describe('Number of results to skip for pagination (default: 0)'),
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
  inputSchema: z.record(z.unknown()).optional(),
  outputSchema: z.record(z.unknown()).optional(),
  annotations: ToolAnnotationsSchema.optional(),
});

export const ResourceSpecSchema = z.object({
  name: z.string().min(1),
  title: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
  uriTemplate: z.string().min(1),
});

export const PromptSpecSchema = z.object({
  name: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  argsSchema: z.record(z.unknown()).optional(),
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

export interface ToolResponse<T = unknown> {
  content: TextContent[];
  structuredContent?: T;
  isError?: boolean;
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

export function paginateResults<T>(
  allResults: T[],
  limit = 20,
  offset = 0,
): PaginatedResponse<T> {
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

// Host-side twin of plugins/scripts/shared-canonical.ts. Kept semantically identical to the
// canonical plugin helper — testing/test_response_format_rendering.js asserts the two agree —
// because this copy is re-exported from the public types barrel and is the version external
// plugin authors build against.
//
// `structuredContent` is attached ONLY for the json format: MCP clients that support structured
// output render it in preference to content[0].text, which otherwise makes the markdown branch
// unreachable and returns a JSON object to a caller who asked for markdown.
export function buildTextResponse<T>(
  data: T,
  markdownText: string,
  format: ResponseFormat,
): ToolResponse<T> {
  if (format === 'json') {
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
    };
  }
  return {
    content: [{ type: 'text', text: markdownText }],
  };
}

/**
 * Always emits BOTH a caller-supplied text rendering and structuredContent, with no
 * response_format branch. For passthrough/proxy tools whose text is an upstream response body
 * rather than a markdown rendering of `data`, and whose structured envelope is load-bearing.
 */
export function buildDualResponse<T>(data: T, text: string): ToolResponse<T> {
  return {
    content: [{ type: 'text', text }],
    structuredContent: data,
  };
}

export function buildErrorResponse(message: string): ToolResponse<null> {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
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