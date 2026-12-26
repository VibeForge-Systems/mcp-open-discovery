// spec-loader — openapi-bridge Phase 1 (Mode 1 runtime proxy).
//
// Loads a JSON OpenAPI 3.0/3.1 document (from a URL or local file), resolves
// all *local* ($ref '#/...') references with a dependency-free resolver, and
// normalizes every {method, path} into a ParsedOperation. YAML is out of scope
// for Phase 1. External/remote $refs are rejected.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { z } from 'zod';

import { boundedFetch } from './bounded-fetch';
import { authHeader, checkSpecConfig, isReservedHeader, parseBaseUrl, publicAddress } from './spec-config';
import type {
  SpecConfig,
  LoadedSpec,
  ParsedOperation,
  OpenApiParameter,
  JsonSchema,
  ParameterLocation,
  SkippedOperation,
} from './types';

// The zod import is required at module top level per the module contract. We
// use it to validate the shallow shape of the parsed root document so that a
// malformed (non-object) JSON payload fails with a clear message rather than a
// downstream TypeError.
const RootDocSchema = z.object({}).passthrough();

/** HTTP methods we surface, in a stable order. */
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'] as const;

// A document is written by someone else, and loading it is part of starting the server.
const LOAD_DEADLINE_MS = 20_000;
const MAX_SPEC_BYTES = 16 * 1024 * 1024;
const MAX_OPERATIONS = 2000;
/** Values in all parameter and body schemas once their references are expanded. */
const MAX_EXPANDED_VALUES = 250_000;
/** One schema level takes two or three: the schema, its properties, the property. */
const MAX_DEPTH = 100;
/** A parameter's or schema's description is cut here. */
const MAX_DESCRIPTION = 4096;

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
      current = Object.hasOwn(current, segment) ? current[segment] : undefined;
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

function cutDescription(text: string): string {
  return text.length > MAX_DESCRIPTION ? `${text.slice(0, MAX_DESCRIPTION)}…` : text;
}

/** Counts what expanding one document's references produces, and stops it at the limits. */
class Expansion {
  private values = 0;

  /** Long text counts for more, because it is repeated with every reference to what holds it. */
  addText(text: string): void {
    this.values += Math.floor(text.length / 64);
  }

  add(value: unknown, depth: number): void {
    this.values += 1;
    if (typeof value === 'string') {
      this.addText(value);
    }
    if (this.values > MAX_EXPANDED_VALUES) {
      throw new Error(
        `its schemas expand to more than ${MAX_EXPANDED_VALUES} values; expose fewer operations with include or tags`,
      );
    }
    if (depth > MAX_DEPTH) {
      throw new Error(`its schemas are nested more than ${MAX_DEPTH} levels deep`);
    }
  }
}

function assertLocalRef(ref: string, inFlight: Set<string>): void {
  if (!ref.startsWith('#/')) {
    throw new Error(`openapi-bridge: only local '#/...' $refs are supported; got external/remote $ref '${ref}'`);
  }
  if (inFlight.has(ref)) {
    throw new Error(`openapi-bridge: circular $ref detected at '${ref}'`);
  }
}

/**
 * Recursively resolve local $refs within `value`, following the frozen
 * JsonSchema/parameter shapes. Cycles are detected by tracking the set of
 * pointers currently being resolved along the active branch.
 */
function resolveRefs(root: AnyRecord, value: unknown, budget: Expansion, inFlight: Set<string>, depth = 0): unknown {
  budget.add(value, depth);
  if (Array.isArray(value)) {
    return value.map((item) => resolveRefs(root, item, budget, inFlight, depth + 1));
  }
  if (!isRecord(value)) {
    return value;
  }

  const ref = value.$ref;
  if (typeof ref === 'string') {
    budget.addText(ref);
    assertLocalRef(ref, inFlight);
    inFlight.add(ref);
    const resolved = resolveRefs(root, resolvePointer(root, ref), budget, inFlight, depth + 1);
    inFlight.delete(ref);
    return resolved;
  }

  // Resolve every property (skip nothing — schemas can nest refs anywhere).
  const out: AnyRecord = {};
  for (const [key, child] of Object.entries(value)) {
    if (key !== '__proto__') {
      budget.addText(key);
      const content = key === 'description' && typeof child === 'string' ? cutDescription(child) : child;
      out[key] = resolveRefs(root, content, budget, inFlight, depth + 1);
    }
  }
  return out;
}

/** Fully resolve a schema, or undefined when it is not an object. */
function resolveSchema(root: AnyRecord, value: unknown, budget: Expansion): JsonSchema | undefined {
  const resolved = resolveRefs(root, value, budget, new Set<string>());
  return isRecord(resolved) ? (resolved as JsonSchema) : undefined;
}

/** The object that `value` is or refers to, with its own content left unresolved. */
function follow(root: AnyRecord, value: unknown, budget: Expansion): AnyRecord {
  const seen = new Set<string>();
  let current = value;
  budget.add(current, 0);
  while (isRecord(current) && typeof current.$ref === 'string') {
    assertLocalRef(current.$ref, seen);
    seen.add(current.$ref);
    budget.addText(current.$ref);
    current = resolvePointer(root, current.$ref);
    budget.add(current, seen.size);
  }
  return isRecord(current) ? current : {};
}

/**
 * Derive the upstream base URL. Precedence: explicit override, then the first
 * server url, then the origin of the spec URL. A relative server url is
 * resolved against the spec URL when available.
 */
function deriveBaseUrl(spec: SpecConfig, doc: AnyRecord): string {
  if (spec.baseUrl) {
    return parseBaseUrl(spec.baseUrl, 'baseUrl');
  }

  const servers = doc.servers;
  const server = Array.isArray(servers) && isRecord(servers[0]) ? servers[0].url : undefined;
  if (typeof server === 'string' && server) {
    const absolute = /^[a-z][a-z0-9+.-]*:/i.test(server) || !spec.url || !URL.canParse(server, spec.url);
    return parseBaseUrl(
      absolute || /[{}]/.test(server) ? server : new URL(server, spec.url).href,
      "the document's server address",
    );
  }

  if (spec.url) {
    return new URL(spec.url).origin;
  }
  throw new Error('the document names no server; set baseUrl');
}

/** Map an OpenAPI parameter object into an OpenApiParameter. Returns undefined for
 * 'cookie' params (unsupported in Phase 1) or malformed entries. */
function mapParameter(root: AnyRecord, raw: unknown, budget: Expansion): OpenApiParameter | undefined {
  const param = follow(root, raw, budget);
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

  budget.addText(name);
  const schema = resolveSchema(root, param.schema, budget) ?? {};

  const out: OpenApiParameter = {
    name,
    location: location as ParameterLocation,
    required: param.required === true || location === 'path',
    schema,
  };
  if (typeof param.description === 'string') {
    out.description = cutDescription(param.description);
    budget.addText(out.description);
  }
  return out;
}

/**
 * Merge path-level and operation-level parameters. Operation-level entries
 * override path-level ones that share the same (name, location) key, matching
 * the OpenAPI merge rule.
 */
function mergeParameters(root: AnyRecord, pathLevel: unknown, opLevel: unknown, budget: Expansion): OpenApiParameter[] {
  const byKey = new Map<string, OpenApiParameter>();
  const order: string[] = [];

  const ingest = (list: unknown): void => {
    if (!Array.isArray(list)) {
      return;
    }
    for (const entry of list) {
      const mapped = mapParameter(root, entry, budget);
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
  budget: Expansion,
): { schema?: JsonSchema; required: boolean } {
  const body = follow(root, raw, budget);
  const required = body.required === true;
  const media = isRecord(body.content) ? body.content['application/json'] : undefined;
  const schema = isRecord(media) ? resolveSchema(root, media.schema, budget) : undefined;
  return schema ? { schema, required } : { required };
}

/** Collect the tag list for an operation (string array or nothing). */
function operationTags(op: AnyRecord): string[] {
  return Array.isArray(op.tags) ? op.tags.filter((t): t is string => typeof t === 'string') : [];
}

/** Why a path key cannot be called, or undefined when it can. */
function pathProblem(path: string): string | undefined {
  if (!path.startsWith('/')) {
    return 'its path does not start with a slash';
  }
  if (/[?#\\\s]/.test(path)) {
    return 'its path holds a character that does not belong in one';
  }
  if (path.split('/').some((segment) => /^(\.|%2e){1,2}$/i.test(segment))) {
    return 'its path holds a . or .. segment';
  }
  return undefined;
}

function parameterProblem(parameters: OpenApiParameter[]): string | undefined {
  const reserved = parameters.find(({ name }) => name === '_body' || name === '__proto__');
  return reserved && `it has a parameter named ${reserved.name}`;
}

/** The document's bytes, from its URL or file. */
async function readDocument(spec: SpecConfig): Promise<Buffer> {
  if (spec.url) {
    const auth = authHeader(spec.specAuth);
    const reply = await boundedFetch(
      spec.url,
      { headers: auth ? { [auth.name]: auth.value } : {} },
      { deadlineMs: LOAD_DEADLINE_MS, maxBytes: MAX_SPEC_BYTES },
    );
    const location = reply.headers.get('location');
    if (reply.status >= 300 && reply.status < 400 && location) {
      const target = URL.canParse(location, spec.url) ? publicAddress(new URL(location, spec.url).href) : 'nowhere';
      throw new Error(
        `its address answered HTTP ${reply.status}, a redirect to ${target}; set url to the final address`,
      );
    }
    if (!reply.ok) {
      throw new Error(`its address answered HTTP ${reply.status}`);
    }
    return reply.body;
  } else if (spec.file) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of createReadStream(spec.file) as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_SPEC_BYTES) {
        throw new Error(`the file is larger than ${MAX_SPEC_BYTES / (1024 * 1024)} MiB`);
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  throw new Error('spec requires url or file');
}

/** Whether the operator's include, exclude and tags settings expose an operation. */
function operationFilter(spec: SpecConfig): (op: AnyRecord) => boolean {
  const include = spec.include && new Set(spec.include);
  const exclude = new Set(spec.exclude);
  const tags = spec.tags && new Set(spec.tags);
  return (op) => {
    const id = typeof op.operationId === 'string' ? op.operationId : undefined;
    if (include && (id === undefined || !include.has(id))) {
      return false;
    }
    if (id !== undefined && exclude.has(id)) {
      return false;
    }
    return !tags || operationTags(op).some((tag) => tags.has(tag));
  };
}

/**
 * Load, parse, filter, resolve and normalize an OpenAPI JSON document into a
 * LoadedSpec. Throws (never returns a ToolResponse) — the caller is the bridge
 * bootstrap, not an MCP handler boundary.
 */
export async function loadSpec(spec: SpecConfig): Promise<LoadedSpec> {
  checkSpecConfig(spec);

  // 1. Load.
  const bytes = await readDocument(spec);
  if (spec.sha256 && createHash('sha256').update(bytes).digest('hex') !== spec.sha256.toLowerCase()) {
    throw new Error('the document does not have the configured sha256');
  }

  // 2. Parse JSON (Phase 1 does not support YAML).
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('openapi-bridge Phase 1 supports JSON OpenAPI documents only (YAML not yet supported)');
  }

  const rootResult = RootDocSchema.safeParse(parsed);
  if (!rootResult.success) {
    throw new Error('openapi-bridge Phase 1 supports JSON OpenAPI documents only (YAML not yet supported)');
  }
  const doc = parsed as AnyRecord;

  // 3. Walk paths -> operations. An operation the settings leave out is not resolved either, so it
  // costs nothing and cannot fail the spec.
  const operations: ParsedOperation[] = [];
  const skipped: SkippedOperation[] = [];
  const isExposed = operationFilter(spec);
  const budget = new Expansion();
  const hiddenPaths = new Map<string, string[]>(HTTP_METHODS.map((method) => [method, []]));
  const paths = isRecord(doc.paths) ? doc.paths : {};
  for (const [pathTemplate, pathItem] of Object.entries(paths)) {
    if (!isRecord(pathItem) || pathTemplate.startsWith('x-')) {
      continue;
    }

    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      if (!isRecord(op)) {
        continue;
      }
      if (!isExposed(op)) {
        hiddenPaths.get(method)!.push(pathTemplate);
        continue;
      }
      if (operations.length + skipped.length >= MAX_OPERATIONS) {
        throw new Error(`it has more than ${MAX_OPERATIONS} operations; expose fewer with include or tags`);
      }

      const parameters = mergeParameters(doc, pathItem.parameters, op.parameters, budget).filter(
        ({ location, name }) => location !== 'header' || !isReservedHeader(name, spec),
      );
      const problem = pathProblem(pathTemplate) ?? parameterProblem(parameters);
      if (problem) {
        skipped.push({ operation: `${method.toUpperCase()} ${pathTemplate}`, reason: problem });
        continue;
      }
      const { schema: requestBodySchema, required: requestBodyRequired } = extractRequestBody(
        doc,
        op.requestBody,
        budget,
      );

      const parsedOp: ParsedOperation = {
        apiId: spec.apiId,
        method: method.toUpperCase(),
        path: pathTemplate,
        parameters,
        hiddenPaths: hiddenPaths.get(method)!,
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
      operations.push(parsedOp);
    }
  }

  return { apiId: spec.apiId, baseUrl: deriveBaseUrl(spec, doc), operations, skipped };
}
