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

/**
 * Register every operation of `loaded` as an MCP tool on `server`.
 * Returns the list of tool names actually registered (post-dedupe).
 */
export function registerSpecTools(
  server: McpServer,
  loaded: LoadedSpec,
  spec: SpecConfig,
): string[] {
  const cap = spec.nameCap ?? 64;
  const prefix = spec.toolPrefix ?? spec.apiId;
  const used = new Set<string>();
  const registered: string[] = [];

  for (const op of loaded.operations) {
    const opPart = op.operationId ?? `${op.method.toLowerCase()}_${slug(op.path)}`;
    let name = sanitize(`${prefix}_${opPart}`, cap);

    // Dedupe collisions by appending '_' + index (still respecting the cap).
    if (used.has(name)) {
      let index = 1;
      let candidate = sanitize(`${name}_${index}`, cap);
      while (used.has(candidate)) {
        index += 1;
        candidate = sanitize(`${name}_${index}`, cap);
      }
      name = candidate;
    }
    used.add(name);

    const inputSchema = buildInputShape(op);
    const description = buildDescription(op);
    const annotations = {
      readOnlyHint: op.method === 'GET',
      destructiveHint: op.method === 'DELETE',
      idempotentHint: ['GET', 'PUT', 'DELETE'].includes(op.method),
      openWorldHint: true,
    };

    const handler = async (args: Record<string, unknown>) =>
      dispatchOperation(op, args ?? {}, spec, loaded.baseUrl);

    server.registerTool(name, { description, inputSchema, annotations }, handler as never);
    registered.push(name);
  }

  return registered;
}

/** Compose a human-facing description: "summary — description", falling back to "METHOD /path". */
function buildDescription(op: ParsedOperation): string {
  const joined = [op.summary, op.description].filter(Boolean).join(' — ');
  return joined || `${op.method} ${op.path}`;
}
