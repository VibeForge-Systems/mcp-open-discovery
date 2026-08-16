'use strict';

// PORTED from the un-versioned openapi-bridge Phase 1 snapshot (test/http-dispatcher.test.ts,
// 9 vitest tests). The snapshot's test evidence lived outside version control; this suite brings
// the assertions — not the vitest files — into the host tree, on plain node assert with a stubbed
// global fetch (vi.stubGlobal replaced by a save/replace/restore of globalThis.fetch).
//
// The snapshot's live-dispatch.test.ts (3 network-guarded tests against a real public API) is
// deliberately NOT ported: a test that skips itself when offline passes both ways, which is the
// exact shape this repo hunts, and the policy suites are hermetic. The behaviour those tests
// exercised — 2xx mapping, POST body, non-2xx as isError — is pinned here against the stub.
//
// What it pins: dispatchOperation is the single seam between a generated tool and the upstream
// API. Request side: path params URL-encoded and interpolated (an unencoded '/' in a value
// silently changes WHICH RESOURCE is addressed), undefined query args omitted, per-spec auth
// injected from env vars (never from config values), _body serialized as JSON with the right
// Content-Type. Response side: the {status, headers, body} envelope survives as
// structuredContent, non-2xx surfaces as isError:true carrying the upstream status and body, and
// a rejected fetch comes back as an error RESPONSE — the handler must never throw across the MCP
// boundary. SYNTHETIC throughout: hosts are .invalid, env var values are obviously fake.

const assert = require('node:assert/strict');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const { dispatchOperation } = require(
  path.join(REPO_ROOT, 'dist-ts', 'plugins', 'src', 'openapi-bridge', 'src', 'http-dispatcher.js'),
);

const BASE_URL = 'https://api.example.invalid/v2';
const baseSpec = { apiId: 'petstore' };

/** Minimal ParsedOperation factory, mirroring the snapshot's makeOp(). */
function makeOp(overrides = {}) {
  return {
    apiId: 'petstore',
    operationId: 'getPetById',
    method: 'GET',
    path: '/pet/{petId}',
    parameters: [],
    ...overrides,
  };
}

/**
 * Install a fetch stub that records its calls and answers with a canned response.
 * Returns { calls } where each call is [url, init]. The response object implements
 * exactly what the dispatcher touches: ok, status, headers.forEach, text().
 */
function stubFetch(body, init = {}) {
  const status = init.status ?? 200;
  const ok = init.ok ?? (status >= 200 && status < 300);
  const headerEntries = init.headers ?? { 'content-type': 'application/json' };
  const calls = [];
  globalThis.fetch = async (url, requestInit) => {
    calls.push([url, requestInit]);
    if (init.reject) {
      throw init.reject;
    }
    return {
      ok,
      status,
      headers: {
        forEach(cb) {
          for (const [key, value] of Object.entries(headerEntries)) {
            cb(value, key);
          }
        },
      },
      text: async () => body,
    };
  };
  return { calls };
}

let failures = 0;
const realFetch = globalThis.fetch;

function check(label, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log(`  ok ${label}`);
    })
    .catch((error) => {
      failures += 1;
      console.error(`  FAIL ${label}: ${error.message}`);
    })
    .finally(() => {
      globalThis.fetch = realFetch;
    });
}

async function main() {
  await check('interpolates path params and builds the query string, omitting undefined args', async () => {
    const { calls } = stubFetch(JSON.stringify({ id: 7 }));
    const op = makeOp({
      parameters: [
        { name: 'petId', location: 'path', required: true, schema: { type: 'integer' } },
        { name: 'verbose', location: 'query', required: false, schema: { type: 'boolean' } },
        { name: 'skip', location: 'query', required: false, schema: { type: 'string' } },
      ],
    });

    await dispatchOperation(op, { petId: 7, verbose: true }, baseSpec, BASE_URL);

    assert.equal(calls.length, 1, 'exactly one upstream request');
    const calledUrl = calls[0][0];
    assert.equal(calledUrl, 'https://api.example.invalid/v2/pet/7?verbose=true');
    // The undefined query arg (skip) must be omitted, not serialized as 'skip=undefined'.
    assert.equal(calledUrl.includes('skip'), false, 'an undefined query arg must be omitted from the URL');
  });

  await check('URL-encodes path param values', async () => {
    const { calls } = stubFetch('{}');
    const op = makeOp({
      path: '/pet/{name}',
      parameters: [{ name: 'name', location: 'path', required: true, schema: { type: 'string' } }],
    });

    await dispatchOperation(op, { name: 'a b/c' }, baseSpec, BASE_URL);

    // An unencoded '/' in a path value would address a DIFFERENT resource.
    assert.equal(calls[0][0], 'https://api.example.invalid/v2/pet/a%20b%2Fc');
  });

  await check('injects a bearer token from the configured env var', async () => {
    const envKey = 'OPENAPI_BRIDGE_TEST_BEARER';
    const previous = process.env[envKey];
    process.env[envKey] = 'synthetic-test-token';
    try {
      const { calls } = stubFetch('{}');
      const spec = { apiId: 'petstore', upstreamAuth: { type: 'bearer', tokenEnvVar: envKey } };

      await dispatchOperation(makeOp(), {}, spec, BASE_URL);

      const headers = calls[0][1].headers;
      assert.equal(headers['Authorization'], 'Bearer synthetic-test-token');
    } finally {
      if (previous === undefined) delete process.env[envKey];
      else process.env[envKey] = previous;
    }
  });

  await check('injects an apikey header from the configured env var', async () => {
    const envKey = 'OPENAPI_BRIDGE_TEST_APIKEY';
    const previous = process.env[envKey];
    process.env[envKey] = 'synthetic-test-key';
    try {
      const { calls } = stubFetch('{}');
      const spec = {
        apiId: 'petstore',
        upstreamAuth: { type: 'apikey', headerName: 'X-API-Key', keyEnvVar: envKey },
      };

      await dispatchOperation(makeOp(), {}, spec, BASE_URL);

      assert.equal(calls[0][1].headers['X-API-Key'], 'synthetic-test-key');
    } finally {
      if (previous === undefined) delete process.env[envKey];
      else process.env[envKey] = previous;
    }
  });

  await check('sends a JSON body when _body is provided', async () => {
    const { calls } = stubFetch('{}');
    const op = makeOp({ method: 'POST', path: '/pet' });

    await dispatchOperation(op, { _body: { name: 'Rex' } }, baseSpec, BASE_URL);

    const init = calls[0][1];
    assert.equal(init.method, 'POST');
    assert.equal(init.body, JSON.stringify({ name: 'Rex' }));
    assert.equal(init.headers['Content-Type'], 'application/json');
  });

  await check('maps a 2xx JSON response to structuredContent { status, headers, body }', async () => {
    stubFetch(JSON.stringify({ id: 7, name: 'Rex' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

    const res = await dispatchOperation(makeOp(), { petId: 7 }, baseSpec, BASE_URL);

    assert.equal(res.isError, undefined, 'a 2xx must not be an error response');
    assert.deepEqual(res.structuredContent, {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: { id: 7, name: 'Rex' },
    });
    // Host addition since the snapshot: every result carries resultType (MCP 2026-07-28).
    assert.equal(res.resultType, 'complete');
  });

  await check('maps a 404 to an error response with isError true', async () => {
    stubFetch(JSON.stringify({ message: 'not found' }), { status: 404 });

    const res = await dispatchOperation(makeOp(), { petId: 999 }, baseSpec, BASE_URL);

    assert.equal(res.isError, true);
    assert.ok(res.content[0].text.includes('API error 404'), 'the upstream status must be surfaced');
    assert.ok(res.content[0].text.includes('not found'), 'the upstream body must be surfaced');
  });

  await check('keeps a non-JSON response body as raw text', async () => {
    stubFetch('plain text response', { status: 200, headers: { 'content-type': 'text/plain' } });

    const res = await dispatchOperation(makeOp(), {}, baseSpec, BASE_URL);

    assert.equal(res.structuredContent.body, 'plain text response');
    assert.equal(res.content[0].text, 'plain text response');
  });

  await check('returns a Request failed error response when fetch rejects — never throws', async () => {
    stubFetch('', { reject: new Error('network down') });

    const res = await dispatchOperation(makeOp(), {}, baseSpec, BASE_URL);

    assert.equal(res.isError, true);
    assert.equal(res.content[0].text, 'Request failed: network down');
  });

  if (failures > 0) {
    console.error(`FAIL test_openapi_bridge_dispatch (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_openapi_bridge_dispatch (request assembly, auth injection, and response mapping as pinned)');
}

main().catch((error) => {
  globalThis.fetch = realFetch;
  console.error(
    'FAIL test_openapi_bridge_dispatch (suite error)',
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exit(1);
});
