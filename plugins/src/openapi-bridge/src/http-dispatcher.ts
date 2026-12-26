// http-dispatcher — Phase 1 Mode 1 runtime proxy: turn a ParsedOperation + args
// into a live upstream HTTP call and map the response back to a ToolResponse.
// Handlers RETURN ToolResponse; this module never throws across the boundary.

import { boundedFetch, trimTrailingSlashes } from './bounded-fetch';
import { buildDualResponse, buildErrorResponse, type ToolResponse } from './shared';
import { authHeader, isReservedHeader, oneLine, publicAddress } from './spec-config';
import type { ParsedOperation, SpecConfig } from './types';

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_TEXT = 10_000;

/** Percent-decoding that leaves what is not an escape alone, as a lenient server would. */
function decodeOnce(text: string): string {
  return text.replace(/%([0-9a-f]{2})/gi, (_whole, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/**
 * One path parameter, encoded. The operation's template decides which path is called, so a value that
 * a server or a proxy in front of it could read as more or fewer path segments is refused, also when
 * it was encoded beforehand.
 */
function encodePathValue(name: string, value: unknown, allowSlash: boolean): string {
  const text = value === undefined || value === null ? '' : String(value);
  if (text === '') {
    throw new Error(`the path parameter ${name} is empty`);
  }
  let current = text;
  for (let round = 0; ; round += 1) {
    const segments = current.split(/[/\\]/);
    if (segments.some((segment) => /^\.\.?(;|$)/.test(segment))) {
      throw new Error(`the path parameter ${name} must not be or contain the path segment . or ..`);
    }
    if (segments.length > 1 && !allowSlash) {
      throw new Error(
        `the path parameter ${name} must not contain a slash; for an API that needs one, set allowSlashInPathParams`,
      );
    }
    const decoded = decodeOnce(current);
    if (decoded === current) {
      return encodeURIComponent(text);
    }
    if (round === 5) {
      throw new Error(`the path parameter ${name} is percent-encoded too many times`);
    }
    current = decoded;
  }
}

/** All percent-decoding that encodePathValue allows for, for comparing and not for sending. */
function decodeFully(text: string): string {
  let current = text;
  for (let round = 0; round <= 5; round += 1) {
    current = decodeOnce(current);
  }
  return current;
}

const PLACEHOLDER = /\{[^{}]*\}/g;

function comparableSegments(path: string): string[] {
  return path.toLowerCase().split(/[/\\]/).filter(Boolean);
}

/** Whether `segment` fits a template's segment, in which each placeholder stands for any text. */
function segmentFits(segment: string, template: string): boolean {
  const literals = template.split(PLACEHOLDER);
  const first = literals.shift()!;
  const last = literals.pop();
  if (last === undefined) {
    return segment === first;
  }
  if (!segment.startsWith(first) || !segment.endsWith(last) || segment.length < first.length + last.length) {
    return false;
  }
  const end = segment.length - last.length;
  let at = first.length;
  for (const literal of literals) {
    const found = segment.indexOf(literal, at);
    if (found === -1 || found + literal.length > end) {
      return false;
    }
    at = found + literal.length;
  }
  return true;
}

/**
 * Whether a path belongs to an operation the operator left out: /users/admin does when that path was
 * excluded and only /users/{id} is a tool. A template with less fixed text than the operation's own
 * does not count, because the operation's own is then the better match.
 */
function isHiddenPath(path: string, op: ParsedOperation): boolean {
  const fixedText = (template: string): string => template.toLowerCase().replace(PLACEHOLDER, '{}');
  const own = fixedText(op.path);
  const fixedLength = own.replaceAll('{}', '').length;
  const segments = comparableSegments(path);
  return (op.hiddenPaths ?? []).some((template) => {
    const fixed = fixedText(template);
    if (fixed === own || fixed.replaceAll('{}', '').length < fixedLength) {
      return false;
    }
    const wanted = comparableSegments(decodeFully(template));
    return wanted.length === segments.length && wanted.every((part, index) => segmentFits(segments[index]!, part));
  });
}

function own(args: Record<string, unknown>, name: string): unknown {
  return Object.hasOwn(args, name) ? args[name] : undefined;
}

/** The request address: always the base URL, then the operation's own path. */
function buildUrl(op: ParsedOperation, args: Record<string, unknown>, spec: SpecConfig, baseUrl: string): string {
  const names = new Set(op.parameters.filter((param) => param.location === 'path').map((param) => param.name));
  const path = op.path.replace(/\{([^{}]+)\}/g, (placeholder, name: string) =>
    names.has(name) ? encodePathValue(name, own(args, name), spec.allowSlashInPathParams === true) : placeholder,
  );
  if (op.hiddenPaths?.length && isHiddenPath(decodeFully(path), op)) {
    throw new Error('these path parameters address another operation, which the configuration of this API leaves out');
  }
  const base = new URL(baseUrl);
  const wanted = trimTrailingSlashes(base.pathname) + path;
  const url = new URL(base.origin + wanted);
  if (
    !path.startsWith('/') ||
    url.origin !== base.origin ||
    url.pathname.split('/').length !== wanted.split('/').length
  ) {
    throw new Error("the request would leave the operation's own path");
  }
  for (const param of op.parameters) {
    const value = own(args, param.name);
    if (param.location === 'query' && value !== undefined) {
      url.searchParams.set(param.name, String(value));
    }
  }
  return url.href;
}

/**
 * Dispatch a single operation against the upstream API.
 *
 * - Path params ({name}) are checked, encoded and interpolated into op.path.
 * - Undefined query and header args are skipped.
 * - Header params are set on the request; then per-spec upstreamAuth is injected.
 * - args['_body'], when present, is sent as a JSON request body.
 * - A redirect is returned to the caller, never followed.
 * - Any failure is returned as an error ToolResponse, never thrown.
 */
export async function dispatchOperation(
  op: ParsedOperation,
  args: Record<string, unknown>,
  spec: SpecConfig,
  baseUrl: string,
  signal?: AbortSignal,
): Promise<ToolResponse> {
  try {
    const url = buildUrl(op, args, spec, baseUrl);
    const headers: Record<string, string> = {};
    for (const param of op.parameters) {
      const value = own(args, param.name);
      if (param.location === 'header' && value !== undefined && !isReservedHeader(param.name, spec)) {
        headers[param.name] = String(value);
      }
    }
    const auth = authHeader(spec.upstreamAuth);
    if (auth) {
      headers[auth.name] = auth.value;
    }
    const init: RequestInit = { method: op.method, headers };
    const body = own(args, '_body');
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
    }

    const reply = await boundedFetch(url, init, {
      deadlineMs: spec.requestTimeout ?? DEFAULT_TIMEOUT_MS,
      maxBytes: MAX_RESPONSE_BYTES,
      signal,
    });

    const raw = reply.text();
    let responseBody: unknown = raw;
    try {
      responseBody = JSON.parse(raw);
    } catch {
      responseBody = raw;
    }

    const { status } = reply;
    const responseHeaders: Record<string, string> = {};
    reply.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });
    const payload = { status, headers: responseHeaders, body: responseBody };

    if (reply.ok) {
      const text = typeof responseBody === 'string' ? responseBody : JSON.stringify(responseBody, null, 2);
      // buildDualResponse, not buildTextResponse: `text` here is the upstream response body, not a
      // markdown rendering of `payload`, and the structured envelope (status/headers/body) is
      // load-bearing for callers. Dynamic tools are generated from the OpenAPI spec and have no
      // response_format input to branch on.
      return buildDualResponse(payload, text);
    }

    const location = reply.headers.get('location');
    if (status >= 300 && status < 400 && location) {
      // Not an error: a POST that worked can answer with one.
      const target = URL.canParse(location, url) ? publicAddress(new URL(location, url).href) : '(not a valid URL)';
      return buildDualResponse(
        payload,
        `The API answered HTTP ${status} with a redirect to ${oneLine(target)}, which is not followed.`,
      );
    }

    const errText = typeof responseBody === 'string' ? responseBody : JSON.stringify(responseBody);
    const shown = errText.length > MAX_ERROR_TEXT ? `${errText.slice(0, MAX_ERROR_TEXT)}…` : errText;
    return buildErrorResponse('API error ' + status + ': ' + shown);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return buildErrorResponse('Request failed: ' + message);
  }
}
