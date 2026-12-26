// tool-factory — turn a LoadedSpec's operations into registered MCP tools.
// Each ParsedOperation becomes one tool: a sanitized, deduped name; a zod input
// shape from the schema-translator; a description; behavioral annotations; and a
// handler that proxies to the http-dispatcher.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { LoadedSpec, ParsedOperation, SpecConfig } from './types';
import { buildInputShape } from './schema-translator';
import { dispatchOperation } from './http-dispatcher';

/** Lowercase and replace every run-unfriendly (non-alphanumeric) char with '_', capped at `cap`. */
function sanitize(raw: string, cap: number): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9]+/g, '_');
  return cleaned.slice(0, cap);
}

/** Turn a URL path template into a name-safe slug, e.g. /pet/{petId} -> pet_petid. */
function slug(path: string): string {
  return path
    .toLowerCase()
    .replace(/[{}]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** Prefixes of the server's own tools, which a generated name must not look like. */
const RESERVED_NAME = /^_*(mcp_od|openapi_bridge)(_|$)/;

const MAX_DESCRIPTION = 4096;

/** `name`, or the first free `name_1`, `name_2` and so on, cut so that the number fits under the cap. */
function freeName(name: string, cap: number, used: Set<string>, nextIndex: Map<string, number>): string {
  let candidate = name;
  let index = nextIndex.get(name) ?? 1;
  while (used.has(candidate)) {
    const suffix = `_${index}`;
    candidate = sanitize(name.slice(0, cap - suffix.length) + suffix, cap);
    index += 1;
  }
  nextIndex.set(name, index);
  return candidate;
}

/**
 * Register every operation of `loaded` as an MCP tool on `server`.
 *
 * `used` holds the names taken so far, over all specs, and gets the new ones. An operation that cannot
 * become a tool is added to `loaded.skipped`. Returns the names actually registered.
 */
export function registerSpecTools(
  server: McpServer,
  loaded: LoadedSpec,
  spec: SpecConfig,
  used: Set<string>,
): string[] {
  const cap = spec.nameCap ?? 64;
  const prefix = spec.toolPrefix ?? spec.apiId;
  const nextIndex = new Map<string, number>();
  const registered: string[] = [];

  for (const op of loaded.operations) {
    const skip = (reason: string): void => {
      loaded.skipped.push({ operation: `${op.method} ${op.path}`, reason });
    };
    const opPart = op.operationId ?? `${op.method.toLowerCase()}_${slug(op.path)}`;
    const wanted = sanitize(`${prefix}_${opPart}`, cap);
    if (RESERVED_NAME.test(wanted)) {
      skip(`its tool name, ${wanted}, is reserved for the server; set toolPrefix`);
      continue;
    }
    const name = freeName(wanted, cap, used, nextIndex);

    let inputSchema: ReturnType<typeof buildInputShape>;
    try {
      inputSchema = buildInputShape(op);
    } catch (error) {
      skip(`its input cannot be described: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const description = buildDescription(op);
    const annotations = {
      readOnlyHint: op.method === 'GET',
      destructiveHint: op.method === 'DELETE',
      idempotentHint: ['GET', 'PUT', 'DELETE'].includes(op.method),
      openWorldHint: true,
    };

    const handler = async (args: Record<string, unknown>, extra?: { signal?: AbortSignal }) =>
      dispatchOperation(op, args ?? {}, spec, loaded.baseUrl, extra?.signal);

    server.registerTool(name, { description, inputSchema, annotations }, handler as never);
    used.add(name);
    registered.push(name);
  }

  return registered;
}

/** Compose a human-facing description: "summary — description", falling back to "METHOD /path". */
function buildDescription(op: ParsedOperation): string {
  const joined = [op.summary, op.description].filter(Boolean).join(' — ');
  const text = joined || `${op.method} ${op.path}`;
  return text.length > MAX_DESCRIPTION ? `${text.slice(0, MAX_DESCRIPTION)}…` : text;
}
