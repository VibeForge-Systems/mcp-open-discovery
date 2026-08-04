// CANONICAL plugin shared response helpers. This file is the single source of truth; the
// per-plugin plugins/src/<name>/src/shared.ts copies are generated from it by
// plugins/scripts/sync-shared.js. Do NOT edit the per-plugin copies directly — edit this file
// and run `node plugins/scripts/sync-shared.js`. The sync is enforced by
// testing/test_shared_ts_sync.js. (Plugins are packaged as isolated dist bundles with their own
// rootDir, so a runtime cross-plugin import is not viable; vendoring a byte-identical copy is.)
import { z } from 'zod';

export const ResponseFormatSchema = z
  .enum(['json', 'markdown'])
  .default('markdown')
  .describe("Output format: 'markdown' for human-readable (default), 'json' for machine-readable");

export type ResponseFormat = z.infer<typeof ResponseFormatSchema>;

export interface TextContent {
  [key: string]: unknown;
  type: 'text';
  text: string;
}

/**
 * MCP 2026-07-28 requires a resultType on every result: 'complete' for an ordinary one, and
 * 'input_required' for a Multi Round-Trip Request that needs more from the client before it can
 * finish.
 *
 * Only 'complete' is emitted here, and that is not an oversight. MRTR is what produces the other
 * value, this server implements none of it, and inventing an 'input_required' path with nothing
 * behind it would be a lie told in a type. When MRTR arrives, this union is where it starts.
 */
export type ResultType = 'complete' | 'input_required';

export const RESULT_TYPE_COMPLETE: ResultType = 'complete';

export interface ToolResponse<T = unknown> {
  content: TextContent[];
  structuredContent?: T;
  isError?: boolean;
  resultType?: ResultType;
}

// `structuredContent` is attached ONLY for the json format. MCP clients that support structured
// output render structuredContent in preference to content[0].text, so attaching it
// unconditionally made the markdown branch unreachable in practice: a caller asking for markdown
// still saw a JSON object. Emitting it only for json is what makes response_format actually
// control what the caller sees. Tools that must always carry both renderings regardless of
// format (HTTP passthrough/proxy) use buildDualResponse instead.
export function buildTextResponse<T>(data: T, markdownText: string, format: ResponseFormat): ToolResponse<T> {
  if (format === 'json') {
    return {
      resultType: RESULT_TYPE_COMPLETE,
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
    };
  }
  return {
    resultType: RESULT_TYPE_COMPLETE,
    content: [{ type: 'text', text: markdownText }],
  };
}

/**
 * Always emits BOTH a caller-supplied text rendering and structuredContent, with no
 * response_format branch. For passthrough/proxy tools (e.g. openapi-bridge's HTTP dispatcher)
 * whose text is an upstream response body rather than a markdown rendering of `data`, and whose
 * structured envelope (status/headers/body) is load-bearing for callers.
 */
export function buildDualResponse<T>(data: T, text: string): ToolResponse<T> {
  return {
    resultType: RESULT_TYPE_COMPLETE,
    content: [{ type: 'text', text }],
    structuredContent: data,
  };
}

export function buildJsonResponse<T>(data: T): ToolResponse<T> {
  return {
    resultType: RESULT_TYPE_COMPLETE,
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

export function buildErrorResponse(message: string): ToolResponse<{ error: string }> {
  return {
    resultType: RESULT_TYPE_COMPLETE,
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: { error: message },
  };
}

export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error';
}
