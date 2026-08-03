// http-dispatcher — Phase 1 Mode 1 runtime proxy: turn a ParsedOperation + args
// into a live upstream HTTP call and map the response back to a ToolResponse.
// Handlers RETURN ToolResponse; this module never throws across the boundary.

import type { ParsedOperation, SpecConfig } from './types';
import { buildDualResponse, buildErrorResponse, type ToolResponse } from './shared';

const DEFAULT_TIMEOUT_MS = 30000;

/**
 * Dispatch a single operation against the upstream API.
 *
 * - Path params ({name}) are URL-encoded and interpolated into op.path.
 * - Query params are collected into a URLSearchParams (undefined args skipped).
 * - Header params are set on the request; then per-spec upstreamAuth is injected.
 * - args['_body'], when present, is sent as a JSON request body.
 * - Any fetch/timeout failure is returned as an error ToolResponse, never thrown.
 */
export async function dispatchOperation(
  op: ParsedOperation,
  args: Record<string, unknown>,
  spec: SpecConfig,
  baseUrl: string,
): Promise<ToolResponse> {
  try {
    // --- Build the path with interpolated path params ---
    let path = op.path;
    const query = new URLSearchParams();
    const headers: Record<string, string> = {};

    for (const param of op.parameters) {
      const value = args[param.name];
      if (param.location === 'path') {
        path = path.replace(
          `{${param.name}}`,
          encodeURIComponent(String(value)),
        );
      } else if (param.location === 'query') {
        if (value !== undefined) {
          query.set(param.name, String(value));
        }
      } else if (param.location === 'header') {
        if (value !== undefined) {
          headers[param.name] = String(value);
        }
      }
    }

    // --- Inject per-spec upstream auth from env vars ---
    const auth = spec.upstreamAuth;
    if (auth) {
      switch (auth.type) {
        case 'bearer':
          headers['Authorization'] = 'Bearer ' + (process.env[auth.tokenEnvVar] ?? '');
          break;
        case 'apikey':
          headers[auth.headerName] = process.env[auth.keyEnvVar] ?? '';
          break;
        case 'basic': {
          const user = process.env[auth.usernameEnvVar] ?? '';
          const pass = process.env[auth.passwordEnvVar] ?? '';
          headers['Authorization'] =
            'Basic ' + Buffer.from(user + ':' + pass).toString('base64');
          break;
        }
        case 'none':
        default:
          break;
      }
    }

    // --- Assemble the request URL ---
    const qs = query.toString();
    const url = baseUrl + path + (qs ? '?' + qs : '');

    // --- Request body ---
    let body: string | undefined;
    if (args['_body'] !== undefined) {
      body = JSON.stringify(args['_body']);
      headers['Content-Type'] = 'application/json';
    }

    // --- Fetch with an AbortController timeout ---
    const timeoutMs = spec.requestTimeout ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const init: RequestInit = {
      method: op.method,
      headers,
      signal: controller.signal,
    };
    if (body !== undefined) {
      init.body = body;
    }

    let res: Response;
    try {
      res = await fetch(url, init);
    } finally {
      clearTimeout(timer);
    }

    // --- Read + parse the response ---
    const raw = await res.text();
    let responseBody: unknown = raw;
    try {
      responseBody = JSON.parse(raw);
    } catch {
      responseBody = raw;
    }

    const status = res.status;
    const responseHeaders: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });
    const payload = { status, headers: responseHeaders, body: responseBody };

    if (res.ok) {
      const text =
        typeof responseBody === 'string'
          ? responseBody
          : JSON.stringify(responseBody, null, 2);
      // buildDualResponse, not buildTextResponse: `text` here is the upstream response body, not a
      // markdown rendering of `payload`, and the structured envelope (status/headers/body) is
      // load-bearing for callers. Dynamic tools are generated from the OpenAPI spec and have no
      // response_format input to branch on.
      return buildDualResponse(payload, text);
    }

    const errText =
      typeof responseBody === 'string'
        ? responseBody
        : JSON.stringify(responseBody);
    return buildErrorResponse('API error ' + status + ': ' + errText);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return buildErrorResponse('Request failed: ' + message);
  }
}
