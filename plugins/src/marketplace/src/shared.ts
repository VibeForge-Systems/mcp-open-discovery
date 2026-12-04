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

/**
 * What a tool's `data` becomes on the wire as `structuredContent`.
 *
 * MCP types structuredContent as a JSON OBJECT, and the SDK's client rejects anything else: an
 * array, `null` or a primitive fails the whole tools/call with -32602 "Invalid tools/call result".
 * Every list tool (Proxmox nodes, VMs, storage, ...) passed its array straight through, so asking
 * for response_format 'json' broke the call outright. Measured, not inferred:
 * testing/test_structured_content_is_object.js drives a real Client over a real transport.
 *
 * So an array travels as `{ items: [...] }`, any other non-object as `{ value: ... }`, and an
 * object unchanged. `unknown extends T` keeps untyped data an open object rather than resolving it
 * to the `{ value }` branch.
 *
 * The builders RETURN ToolResponse<StructuredContent<T>>; ToolResponse itself keeps a plain
 * `structuredContent?: T`. Putting this conditional inside the interface instead makes TypeScript
 * measure T as non-covariant, and then ToolResponse<X> no longer assigns to ToolResponse<unknown>.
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

// `structuredContent` is attached ONLY for the json format. MCP clients that support structured
// output render structuredContent in preference to content[0].text, so attaching it
// unconditionally made the markdown branch unreachable in practice: a caller asking for markdown
// still saw a JSON object. Emitting it only for json is what makes response_format actually
// control what the caller sees. Tools that must always carry both renderings regardless of
// format (HTTP passthrough/proxy) use buildDualResponse instead.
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
 * response_format branch. For passthrough/proxy tools (e.g. openapi-bridge's HTTP dispatcher)
 * whose text is an upstream response body rather than a markdown rendering of `data`, and whose
 * structured envelope (status/headers/body) is load-bearing for callers.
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
 * A refusal that came from the RUNTIME rather than from the tool's own logic.
 *
 * Node's permission model throws at the syscall boundary with a machine-readable `code` and, for
 * filesystem denials, the `permission` that was missing and the `resource` that was refused. None
 * of that survived `buildErrorResponse(getErrorMessage(error))`, which kept only `.message`.
 *
 * That mattered more than it looks. On the wire a refusal became a plain `{isError:true}` text
 * response indistinguishable from "credential not found", so any telemetry reading tool responses
 * would have reported ZERO permission violations no matter how many actually occurred — and the
 * enforcement work this exists to support would have shipped unmeasurable.
 */
export interface PermissionDenial {
  code: string;
  permission?: string;
  resource?: string;
}

/**
 * Codes Node sets when IT refuses, as opposed to when a tool fails.
 *
 * ERR_DLOPEN_DISABLED is included because a native addon load refused for want of --allow-addons
 * is the same class of event as a refused file read, and a plugin that silently degrades when its
 * addon will not load is exactly as opaque.
 */
const RUNTIME_REFUSAL_CODES = new Set(['ERR_ACCESS_DENIED', 'ERR_DLOPEN_DISABLED']);

/**
 * Matched on `code` ALONE, never on message text. A plugin is free to throw an error whose message
 * happens to contain "access denied"; treating that as a runtime refusal would manufacture
 * violations that never happened, which is a worse failure than the silence being fixed here.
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

export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error';
}
