// Frozen cross-module contract for openapi-bridge Phase 1 (Mode 1 runtime proxy).
// Every module imports these types; modules must NOT redefine them. Module-internal
// types belong in the module's own file.

/** Per-spec upstream authentication. Secrets are read from env vars, never inlined. */
export type UpstreamAuth =
  | { type: 'none' }
  | { type: 'bearer'; tokenEnvVar: string }
  | { type: 'apikey'; headerName: string; keyEnvVar: string }
  | { type: 'basic'; usernameEnvVar: string; passwordEnvVar: string };

/** One OpenAPI spec the bridge should load and expose as MCP tools. */
export interface SpecConfig {
  /** Unique slug; default tool-name prefix. */
  apiId: string;
  /** Fetch the spec from this URL (JSON only in Phase 1). */
  url?: string;
  /** ...or read it from this local file path (JSON only in Phase 1). */
  file?: string;
  /**
   * The upstream base URL. Required with upstreamAuth; else derived from servers[0].url or the spec URL
   * origin.
   */
  baseUrl?: string;
  /** Overrides apiId for tool-name prefixing. */
  toolPrefix?: string;
  /** Upstream request timeout in ms, the answer's body included (default 30000, at most 600000). */
  requestTimeout?: number;
  /** Per-spec upstream auth injected on every dispatched call. */
  upstreamAuth?: UpstreamAuth;
  /** Authentication for fetching the spec itself from `url`. */
  specAuth?: UpstreamAuth;
  /** Allow http, other than to this host itself, although the spec has a credential. */
  allowHttp?: boolean;
  /** The SHA-256 the document must have, in hexadecimal. */
  sha256?: string;
  /** Allow a slash in a path parameter, sent as %2F, for an API whose ids contain one. */
  allowSlashInPathParams?: boolean;
  /** Only expose these operationIds. */
  include?: string[];
  /** Skip these operationIds. */
  exclude?: string[];
  /** Only expose operations carrying at least one of these tags. */
  tags?: string[];
  /** Tool-name length cap (compatibility target, not an SDK limit). 16 to 128, default 64. */
  nameCap?: number;
}

export interface BridgeConfig {
  specs: SpecConfig[];
}

export type ParameterLocation = 'path' | 'query' | 'header';

export interface OpenApiParameter {
  name: string;
  location: ParameterLocation;
  required: boolean;
  schema: JsonSchema;
  description?: string;
}

/** A single {method, path} operation, normalized and with all local $refs resolved. */
export interface ParsedOperation {
  apiId: string;
  operationId?: string;
  /** Upper-case HTTP verb, e.g. GET. */
  method: string;
  /** Template path, e.g. /pet/{petId}. */
  path: string;
  summary?: string;
  description?: string;
  parameters: OpenApiParameter[];
  /** Path templates of the operations with this method that include, exclude and tags leave out. */
  hiddenPaths?: string[];
  /** application/json request body schema (Phase 1 only supports application/json). */
  requestBodySchema?: JsonSchema;
  requestBodyRequired?: boolean;
}

export interface LoadedSpec {
  apiId: string;
  baseUrl: string;
  operations: ParsedOperation[];
  /** Operations that get no tool, and why. */
  skipped: SkippedOperation[];
}

export interface SkippedOperation {
  /** The method and path, such as GET /pets. */
  operation: string;
  reason: string;
}

/** Minimal JSON Schema subset the translator understands (OpenAPI 3.0/3.1). */
export interface JsonSchema {
  type?: string | string[];
  format?: string;
  enum?: unknown[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
  $ref?: string;
  description?: string;
  [k: string]: unknown;
}

/** Snapshot of one loaded spec, surfaced by the management tools. */
export interface SpecState {
  apiId: string;
  toolCount: number;
  /** The registered tool names for this spec (post sanitize/dedupe), used for capability reconciliation. */
  toolNames: string[];
  loadedAt: string;
  /** The file, or the URL without its query. */
  source: string;
  /** Where the tools send their requests. */
  baseUrl: string;
  skippedOperations: SkippedOperation[];
}

/** A configured spec that has no tools, and why. */
export interface FailedSpec {
  apiId: string;
  source: string;
  reason: string;
}

export interface BridgeState {
  specs: SpecState[];
  failedSpecs: FailedSpec[];
}
