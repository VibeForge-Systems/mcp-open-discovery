// spec-loader — openapi-bridge Phase 1 (Mode 1 runtime proxy).
//
// Loads a JSON OpenAPI 3.0/3.1 document (from a URL or local file), resolves
// all *local* ($ref '#/...') references with a dependency-free resolver, and
// normalizes every {method, path} into a ParsedOperation. YAML is out of scope
// for Phase 1. External/remote $refs are rejected.

import { readFile } from 'node:fs/promises';
import { z } from 'zod';

import type {
  SpecConfig,
  LoadedSpec,
  ParsedOperation,
  OpenApiParameter,
  JsonSchema,
  ParameterLocation,
} from './types';

// The zod import is required at module top level per the module contract. We
// use it to validate the shallow shape of the parsed root document so that a
// malformed (non-object) JSON payload fails with a clear message rather than a
// downstream TypeError.
const RootDocSchema = z.object({}).passthrough();

/** HTTP methods we surface, in a stable order. */
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'] as const;

/** Any JSON-ish record. */
type AnyRecord = Record<string, unknown>;

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolve a single JSON Pointer of the form '#/a/b/c' against the root doc.
 * Only local pointers are supported; anything else is rejected by the caller.
 */
function resolvePointer(root: AnyRecord, pointer: string): unknown {
  // Strip the leading '#', then split on '/'. The first segment after the '#'
  // is empty (pointer starts with '#/'), so drop it.
  const rawSegments = pointer.slice(1).split('/');
  const segments = rawSegments.slice(1).map(decodePointerSegment);

  let current: unknown = root;
  for (const segment of segments) {
    if (isRecord(current)) {
      current = current[segment];
    } else if (Array.isArray(current)) {
      current = current[Number(segment)];
    } else {
      current = undefined;
    }
    if (current === undefined) {
      throw new Error(`openapi-bridge: unresolved local $ref '${pointer}'`);
    }
  }
  return current;
}

/** JSON Pointer escaping: '~1' -> '/', '~0' -> '~'. */
function decodePointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

/**
 * Recursively resolve local $refs within `value`, following the frozen
 * JsonSchema/parameter shapes. Cycles are detected by tracking the set of
 * pointers currently being resolved along the active branch.
 */
function resolveRefs(root: AnyRecord, value: unknown, inFlight: Set<string>): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => resolveRefs(root, item, inFlight));
  }
  if (!isRecord(value)) {
    return value;
  }

  const ref = value.$ref;
  if (typeof ref === 'string') {
    if (!ref.startsWith('#/')) {
      throw new Error(
        `openapi-bridge: only local '#/...' $refs are supported; got external/remote $ref '${ref}'`,
      );
    }
    if (inFlight.has(ref)) {
      throw new Error(`openapi-bridge: circular $ref detected at '${ref}'`);
    }
    inFlight.add(ref);
    const target = resolvePointer(root, ref);
    const resolved = resolveRefs(root, target, inFlight);
    inFlight.delete(ref);
    return resolved;
  }

  // Resolve every property (skip nothing — schemas can nest refs anywhere).
  const out: AnyRecord = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = resolveRefs(root, child, inFlight);
  }
  return out;
}

/** Fully resolve a value and assert it is an object (for params/bodies/schemas). */
function resolveToRecord(root: AnyRecord, value: unknown): AnyRecord {
  const resolved = resolveRefs(root, value, new Set<string>());
  return isRecord(resolved) ? resolved : {};
}

/**
 * Derive the upstream base URL. Precedence: explicit override, then the first
 * server url, then the origin of the spec URL. A relative server url is
 * resolved against the spec URL when available.
 */
function deriveBaseUrl(spec: SpecConfig, doc: AnyRecord): string {
  if (spec.baseUrl) {
    return spec.baseUrl;
  }

  const servers = doc.servers;
  let serverUrl: string | undefined;
  if (Array.isArray(servers) && isRecord(servers[0]) && typeof servers[0].url === 'string') {
    serverUrl = servers[0].url;
  }

  if (serverUrl) {
    if (/^https?:\/\//i.test(serverUrl)) {
      return serverUrl;
    }
    // Relative server url: resolve against the spec URL when we have one.
    if (spec.url) {
      return new URL(serverUrl, spec.url).toString();
    }
    return serverUrl;
  }

  if (spec.url) {
    return new URL(spec.url).origin;
  }
  return '';
}

/** Map a resolved OpenAPI parameter object into an OpenApiParameter. Returns
 * undefined for 'cookie' params (unsupported in Phase 1) or malformed entries. */
function mapParameter(root: AnyRecord, raw: unknown): OpenApiParameter | undefined {
  const param = resolveToRecord(root, raw);
  const name = param.name;
  const location = param.in;
  if (typeof name !== 'string' || typeof location !== 'string') {
    return undefined;
  }
  if (location === 'cookie') {
    return undefined;
  }
  if (location !== 'path' && location !== 'query' && location !== 'header') {
    return undefined;
  }

  const schema: JsonSchema = isRecord(param.schema)
    ? (param.schema as JsonSchema)
    : {};

  const out: OpenApiParameter = {
    name,
    location: location as ParameterLocation,
    required: param.required === true || location === 'path',
    schema,
  };
  if (typeof param.description === 'string') {
    out.description = param.description;
  }
  return out;
}

/**
 * Merge path-level and operation-level parameters. Operation-level entries
 * override path-level ones that share the same (name, location) key, matching
 * the OpenAPI merge rule.
 */
function mergeParameters(
  root: AnyRecord,
  pathLevel: unknown,
  opLevel: unknown,
): OpenApiParameter[] {
  const byKey = new Map<string, OpenApiParameter>();
  const order: string[] = [];

  const ingest = (list: unknown): void => {
    if (!Array.isArray(list)) {
      return;
    }
    for (const entry of list) {
      const mapped = mapParameter(root, entry);
      if (!mapped) {
        continue;
      }
      const key = `${mapped.location}:${mapped.name}`;
      if (!byKey.has(key)) {
        order.push(key);
      }
      byKey.set(key, mapped);
    }
  };

  ingest(pathLevel);
  ingest(opLevel);

  return order.map((key) => byKey.get(key)!);
}

/** Extract the application/json request body schema, if present. */
function extractRequestBody(
  root: AnyRecord,
  raw: unknown,
): { schema?: JsonSchema; required: boolean } {
  if (raw === undefined) {
    return { required: false };
  }
  const body = resolveToRecord(root, raw);
  const required = body.required === true;

  const content = body.content;
  if (isRecord(content) && isRecord(content['application/json'])) {
    const jsonMedia = content['application/json'] as AnyRecord;
    if (isRecord(jsonMedia.schema)) {
      return { schema: jsonMedia.schema as JsonSchema, required };
    }
  }
  return { required };
}

/** Collect the tag list for an operation (string array or nothing). */
function operationTags(op: AnyRecord): string[] {
  return Array.isArray(op.tags) ? op.tags.filter((t): t is string => typeof t === 'string') : [];
}

/**
 * Load, parse, resolve, normalize, and filter an OpenAPI JSON document into a
 * LoadedSpec. Throws (never returns a ToolResponse) — the caller is the bridge
 * bootstrap, not an MCP handler boundary.
 */
export async function loadSpec(spec: SpecConfig): Promise<LoadedSpec> {
  // 1. Load raw text.
  let text: string;
  if (spec.url) {
    const res = await fetch(spec.url);
    text = await res.text();
  } else if (spec.file) {
    text = await readFile(spec.file, 'utf8');
  } else {
    throw new Error('spec requires url or file');
  }

  // 2. Parse JSON (Phase 1 does not support YAML).
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      'openapi-bridge Phase 1 supports JSON OpenAPI documents only (YAML not yet supported)',
    );
  }

  const rootResult = RootDocSchema.safeParse(parsed);
  if (!rootResult.success) {
    throw new Error(
      'openapi-bridge Phase 1 supports JSON OpenAPI documents only (YAML not yet supported)',
    );
  }
  const doc = rootResult.data as AnyRecord;

  // 3. Base URL.
  const baseUrl = deriveBaseUrl(spec, doc);

  // 4. Walk paths -> operations.
  const operations: ParsedOperation[] = [];
  const paths = doc.paths;
  if (isRecord(paths)) {
    for (const [pathTemplate, pathItemRaw] of Object.entries(paths)) {
      if (!isRecord(pathItemRaw)) {
        continue;
      }
      const pathItem = pathItemRaw as AnyRecord;
      const pathLevelParams = pathItem.parameters;

      for (const method of HTTP_METHODS) {
        const opRaw = pathItem[method];
        if (!isRecord(opRaw)) {
          continue;
        }
        const op = opRaw as AnyRecord;

        const parameters = mergeParameters(doc, pathLevelParams, op.parameters);
        const { schema: requestBodySchema, required: requestBodyRequired } = extractRequestBody(
          doc,
          op.requestBody,
        );

        const parsedOp: ParsedOperation = {
          apiId: spec.apiId,
          method: method.toUpperCase(),
          path: pathTemplate,
          parameters,
        };
        if (typeof op.operationId === 'string') {
          parsedOp.operationId = op.operationId;
        }
        if (typeof op.summary === 'string') {
          parsedOp.summary = op.summary;
        }
        if (typeof op.description === 'string') {
          parsedOp.description = op.description;
        }
        if (requestBodySchema !== undefined) {
          parsedOp.requestBodySchema = requestBodySchema;
          parsedOp.requestBodyRequired = requestBodyRequired;
        }

        // Attach tags transiently for filtering (not part of ParsedOperation).
        (parsedOp as ParsedOperation & { __tags?: string[] }).__tags = operationTags(op);

        operations.push(parsedOp);
      }
    }
  }

  // 5. Filters.
  const includeSet = spec.include ? new Set(spec.include) : undefined;
  const excludeSet = spec.exclude ? new Set(spec.exclude) : undefined;
  const tagSet = spec.tags ? new Set(spec.tags) : undefined;

  const filtered = operations.filter((op) => {
    const opTags = (op as ParsedOperation & { __tags?: string[] }).__tags ?? [];

    if (includeSet) {
      if (op.operationId === undefined || !includeSet.has(op.operationId)) {
        return false;
      }
    }
    if (excludeSet && op.operationId !== undefined && excludeSet.has(op.operationId)) {
      return false;
    }
    if (tagSet) {
      if (!opTags.some((t) => tagSet.has(t))) {
        return false;
      }
    }
    return true;
  });

  // Strip the transient tag marker before returning.
  for (const op of filtered) {
    delete (op as ParsedOperation & { __tags?: string[] }).__tags;
  }

  return {
    apiId: spec.apiId,
    baseUrl,
    operations: filtered,
  };
}
