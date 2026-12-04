'use strict';

// THE HOST'S COPY OF THE RESPONSE BUILDERS MUST BEHAVE LIKE THE PLUGINS' COPY.
//
// src/types/tool.types.ts carries a hand-maintained twin of plugins/scripts/shared-canonical.ts.
// The duplication is forced — plugins are isolated dist bundles with their own rootDir, so neither
// side can import the other — but the twin has a property that makes it uniquely rot-prone:
//
//   NOTHING IN THIS REPOSITORY CALLS IT. Every plugin uses its own vendored `./shared`. The host
//   copy exists only because src/types/index.ts re-exports it into src/index.ts, which is
//   package.json `main` — so it is what an external plugin author gets from the published package,
//   and the only person positioned to notice it has rotted is the one person outside the repo who
//   trusted it.
//
// It had rotted, in four ways, and the last one is not a degradation but a break:
//
//   1. no `resultType` on ANY builder, while the canonical stamps 'complete' on every response and
//      testing/test_result_type.js enforces that for the plugin surface;
//   2. no `structuredContent: { error }` on buildErrorResponse, so a caller reading structured
//      output got nothing at all from a failure;
//   3. no permission-denial classification, though describePermissionDenial sat UNUSED in the very
//      same file — a refusal by the runtime was indistinguishable from "credential not found",
//      which is the exact silence testing/test_permission_denial_classification.js exists to end;
//   4. the signature was `(message: string)`. The canonical documents passing the ERROR itself as
//      strongly preferred, and every plugin does. Follow that here and the error OBJECT landed in
//      `content[0].text`, a field the MCP schema requires to be a string — so the SDK rejected the
//      whole tool call with -32602. Measured, not inferred; the e2e check below is that measurement.
//
// WHY THE CENTRAL ASSERTION IS DEEP-EQUALITY rather than a list of fields. A field list only ever
// catches the drift somebody already thought of; it would have caught (1) and missed (2) and (4).
// Comparing whole responses for the same inputs means any future edit to the canonical file that
// is not mirrored here fails, including ones nobody has imagined yet. The discovered-set check
// below extends that to builders that do not exist yet.
//
// WHICH ARTIFACTS: the host side is dist-ts/src/types/tool.types.js — the file package `main`
// actually resolves to, not the .ts source. The canonical side is the VENDORED built copy that
// really runs in a plugin; testing/test_shared_ts_sync.js separately proves the vendored sources
// are byte-identical to plugins/scripts/shared-canonical.ts, so comparing against a vendored copy
// compares against the canonical one.

const assert = require('node:assert/strict');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const host = require(path.join(REPO, 'dist-ts', 'src', 'types', 'tool.types.js'));
const canonical = require(path.join(REPO, 'dist-ts', 'plugins', 'src', 'credentials', 'src', 'shared.js'));

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

/** The shape Node's permission model sets when it refuses a filesystem read. Synthetic path. */
function accessDenied(resource = '/data/synthetic-store.json') {
  const error = new Error(`Access to this API has been restricted. resource: ${resource}`);
  error.code = 'ERR_ACCESS_DENIED';
  error.permission = 'FileSystemRead';
  error.resource = resource;
  return error;
}

/** A refusal whose message does NOT name the resource, so the "append it" branch is exercised. */
function bareAccessDenied(resource = '/data/synthetic-secret') {
  const error = new Error('Access to this API has been restricted.');
  error.code = 'ERR_ACCESS_DENIED';
  error.resource = resource;
  return error;
}

const DATA = { alpha: 1, nested: { beta: ['two', 'three'] } };
const MARKDOWN = '## Rendered\n\n- a line';

// Every input either side must agree on. Keyed by builder so a failure names the call, not an index.
const PARITY_CASES = [
  ['buildTextResponse (markdown)', 'buildTextResponse', [DATA, MARKDOWN, 'markdown']],
  ['buildTextResponse (json)', 'buildTextResponse', [DATA, MARKDOWN, 'json']],
  ['buildDualResponse', 'buildDualResponse', [DATA, 'upstream body']],
  ['buildJsonResponse', 'buildJsonResponse', [DATA]],
  // Non-object data, which the builders wrap so structuredContent stays an MCP object
  // (testing/test_structured_content_is_object.js). Both copies must wrap identically.
  ['buildTextResponse (json, array)', 'buildTextResponse', [[{ node: 'a' }], MARKDOWN, 'json']],
  ['buildTextResponse (json, null)', 'buildTextResponse', [null, MARKDOWN, 'json']],
  ['buildJsonResponse (number)', 'buildJsonResponse', [3]],
  ['buildDualResponse (array)', 'buildDualResponse', [[1, 2], 'upstream body']],
  ['buildErrorResponse (string)', 'buildErrorResponse', ['Plugin not found']],
  ['buildErrorResponse (Error)', 'buildErrorResponse', [new Error('credential not found')]],
  ['buildErrorResponse (refusal)', 'buildErrorResponse', [accessDenied()]],
  ['buildErrorResponse (refusal, unnamed resource)', 'buildErrorResponse', [bareAccessDenied()]],
  [
    'buildErrorResponse (addon refusal)',
    'buildErrorResponse',
    [Object.assign(new Error('addons disabled'), { code: 'ERR_DLOPEN_DISABLED' })],
  ],
  ['buildErrorResponse (non-Error + fallback)', 'buildErrorResponse', [{ not: 'an error' }, 'Failed to list nodes']],
  ['buildErrorResponse (string + unused fallback)', 'buildErrorResponse', ['literal', 'unused']],
];

async function main() {
  // -----------------------------------------------------------------------------------------
  // The surface itself. A builder the canonical grows later must reach the host twin too —
  // discovering the set from the module means adding one to the canonical file fails HERE rather
  // than being noticed by an external author two releases on.
  // -----------------------------------------------------------------------------------------

  await check('the host twin exports every response builder the canonical does', () => {
    const canonicalBuilders = Object.keys(canonical)
      .filter((name) => name.startsWith('build') && typeof canonical[name] === 'function')
      .sort();
    assert.ok(canonicalBuilders.length >= 4, `expected the canonical builders, found ${canonicalBuilders.join(', ')}`);
    const missing = canonicalBuilders.filter((name) => typeof host[name] !== 'function');
    assert.deepEqual(
      missing,
      [],
      `src/types/tool.types.ts is missing builders the canonical file exports: ${missing.join(', ')}`,
    );
  });

  await check('both sides agree on what a completed result is called', () => {
    // RESULT_TYPE_COMPLETE is the value every builder stamps. If the two files ever disagree on
    // the literal, the deep-equality below would still pass while the wire format diverged.
    assert.equal(host.RESULT_TYPE_COMPLETE, canonical.RESULT_TYPE_COMPLETE);
    assert.equal(host.RESULT_TYPE_COMPLETE, 'complete');
  });

  // -----------------------------------------------------------------------------------------
  // The central assertion.
  // -----------------------------------------------------------------------------------------

  for (const [label, builder, args] of PARITY_CASES) {
    await check(`host and canonical ${label} return identical responses`, () => {
      assert.equal(typeof host[builder], 'function', `host twin does not export ${builder}`);
      assert.deepEqual(
        host[builder](...args),
        canonical[builder](...args),
        `${builder} has drifted between src/types/tool.types.ts and plugins/scripts/shared-canonical.ts`,
      );
    });
  }

  // -----------------------------------------------------------------------------------------
  // The specific defects, named. Deep-equality above already covers these, but a diff of two
  // whole objects is a poor failure message; these say which property is gone.
  // -----------------------------------------------------------------------------------------

  await check('every host builder stamps resultType: complete', () => {
    const cases = {
      'buildTextResponse (markdown)': host.buildTextResponse(DATA, MARKDOWN, 'markdown'),
      'buildTextResponse (json)': host.buildTextResponse(DATA, MARKDOWN, 'json'),
      buildDualResponse: host.buildDualResponse(DATA, 'body'),
      buildJsonResponse: host.buildJsonResponse(DATA),
      buildErrorResponse: host.buildErrorResponse('boom'),
    };
    for (const [name, response] of Object.entries(cases)) {
      assert.equal(response.resultType, 'complete', `host ${name} emits no resultType`);
    }
  });

  await check('a host error response carries the message in structuredContent', () => {
    const response = host.buildErrorResponse('Plugin not found');
    assert.equal(response.isError, true);
    assert.equal(
      response.structuredContent && response.structuredContent.error,
      'Plugin not found',
      'host buildErrorResponse emits no structuredContent, so a structured-output client sees nothing',
    );
  });

  await check('a host error response CLASSIFIES a runtime permission refusal', () => {
    // describePermissionDenial has been exported from this same file all along and its neighbour
    // never called it. Unclassified, a refusal by the runtime is indistinguishable on the wire from
    // an ordinary failure, and permission telemetry reads zero violations forever.
    const response = host.buildErrorResponse(accessDenied('/data/synthetic-store.json'));
    assert.ok(
      response.structuredContent && response.structuredContent.denied,
      'host buildErrorResponse does not attach a `denied` classification',
    );
    assert.equal(response.structuredContent.denied.code, 'ERR_ACCESS_DENIED');
    assert.equal(response.structuredContent.denied.permission, 'FileSystemRead');
    assert.equal(response.structuredContent.denied.resource, '/data/synthetic-store.json');
  });

  await check('an ordinary host error gets no phantom denial', () => {
    // The other direction matters as much: classification keys on `code` alone, never on message
    // text, so manufacturing a violation that never happened stays impossible.
    const liar = new Error('access denied, ERR_ACCESS_DENIED');
    const response = host.buildErrorResponse(liar);
    assert.equal(response.structuredContent.denied, undefined, 'message text must not classify');
  });

  await check('content[0].text is a string for every builder and every input', () => {
    // The `(message: string)` signature let an Error be assigned straight into a field the MCP
    // schema requires to be a string. TypeScript did not stop a JavaScript caller, and nothing
    // downstream checked — the failure surfaced only as a rejected tool call.
    for (const [label, builder, args] of PARITY_CASES) {
      const response = host[builder](...args);
      assert.equal(
        typeof response.content[0].text,
        'string',
        `${label}: content[0].text is ${typeof response.content[0].text}, which is not a valid MCP text block`,
      );
    }
  });

  // -----------------------------------------------------------------------------------------
  // The measurement: a real Client, over a real transport. This is the check that separates
  // "lossy" from "broken" — the pre-fix host helper made this call fail outright.
  // -----------------------------------------------------------------------------------------

  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

  const server = new McpServer({ name: 'host-parity-probe', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.registerTool('probe_refusal', { description: 'Fails with a runtime refusal.' }, async () =>
    host.buildErrorResponse(accessDenied('/data/synthetic-store.json')),
  );
  server.registerTool('probe_ok', { description: 'Succeeds.' }, async () => host.buildJsonResponse({ ok: true }));

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'host-parity-client', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    await check('the SDK ACCEPTS a host error response built from an Error', async () => {
      // Pre-fix this threw `MCP error -32602: Invalid tools/call result`, because content[0].text
      // held the Error object. An external plugin author who copied the documented plugin call
      // style into the host helper got a tool that could not return a failure at all.
      const result = await client.callTool({ name: 'probe_refusal', arguments: {} });
      assert.equal(result.isError, true, 'the refusal must arrive as an error result');
      assert.equal(typeof result.content[0].text, 'string');
    });

    await check('the denial survives the round trip to the client', async () => {
      const result = await client.callTool({ name: 'probe_refusal', arguments: {} });
      assert.equal(result.structuredContent.denied.code, 'ERR_ACCESS_DENIED');
      assert.equal(result.structuredContent.denied.resource, '/data/synthetic-store.json');
    });

    await check('a host error result is isError yet still a COMPLETE exchange', async () => {
      // isError says the tool failed; resultType says the exchange finished. Conflating them tells
      // a 2026-07-28 client it is still owed a response — the one value that changes behaviour.
      const result = await client.callTool({ name: 'probe_refusal', arguments: {} });
      assert.equal(result.resultType, 'complete');
      assert.notEqual(result.resultType, 'input_required');
    });

    await check('a host success result reaches the client intact', async () => {
      const result = await client.callTool({ name: 'probe_ok', arguments: {} });
      assert.deepEqual(result.structuredContent, { ok: true });
      assert.equal(result.resultType, 'complete');
    });
  } finally {
    await client.close();
    await server.close();
  }

  if (failures > 0) {
    console.error(`FAIL test_host_helper_parity (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_host_helper_parity (the published host twin matches the canonical plugin helper)');
}

main().catch((error) => {
  console.error(
    'FAIL test_host_helper_parity (suite error)',
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exit(1);
});
