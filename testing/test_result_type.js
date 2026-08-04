'use strict';

// MCP 2026-07-28 requires a `resultType` on every result: 'complete' for an ordinary one,
// 'input_required' for a Multi Round-Trip Request awaiting more from the client.
//
// This server negotiates 2025-11-25, so emitting the field is FORWARD PREPARATION, not a
// conformance fix — the spec is explicit that "Clients MUST treat results from earlier-protocol
// servers that omit the field as 'complete'". Omitting it would have been legal too.
//
// WHICH MAKES THE RISK THE POINT OF THIS SUITE. Adding an undefined field to every tool result on
// a live server is only safe if the SDK tolerates it. @modelcontextprotocol/sdk 1.26.0 declares
// ResultSchema as z.looseObject(...), so unknown keys pass validation — but reading a schema is
// not the same as proving it, and getting this wrong breaks EVERY tool call rather than one
// feature. So the central test here drives a real Client over InMemoryTransport and calls a tool
// whose result carries the field.
//
// Also guarded: adding a property to the builders must not reintroduce the bug from PR #31, where
// structuredContent on a markdown response made the markdown branch unreachable.

const assert = require('node:assert/strict');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const SHARED = path.join(REPO, 'dist-ts', 'plugins', 'src', 'credentials', 'src', 'shared.js');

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

async function main() {
  // Loaded from a VENDORED copy, not the canonical source: the vendored copies are what actually
  // run. test_shared_ts_sync.js proves they are byte-identical to the canonical file.
  const shared = require(SHARED);

  await check('every builder stamps resultType: complete', () => {
    const cases = {
      'buildTextResponse (json)': shared.buildTextResponse({ a: 1 }, '# md', 'json'),
      'buildTextResponse (markdown)': shared.buildTextResponse({ a: 1 }, '# md', 'markdown'),
      buildJsonResponse: shared.buildJsonResponse({ a: 1 }),
      buildDualResponse: shared.buildDualResponse({ a: 1 }, 'text'),
      buildErrorResponse: shared.buildErrorResponse('boom'),
    };
    for (const [name, response] of Object.entries(cases)) {
      assert.equal(response.resultType, 'complete', `${name} must carry resultType`);
    }
  });

  await check('an error result is still COMPLETE', () => {
    // isError says the tool failed. resultType says the exchange finished. Conflating them would
    // tell a 2026-07-28 client the request is still owed a response — the one value that changes
    // client behaviour rather than merely describing it.
    const response = shared.buildErrorResponse('boom');
    assert.equal(response.isError, true);
    assert.equal(response.resultType, 'complete', 'a failed tool call is a completed exchange');
    assert.notEqual(response.resultType, 'input_required');
  });

  await check('markdown responses still carry no structuredContent', () => {
    // Regression guard for PR #31: clients render structuredContent in preference to
    // content[0].text, so attaching it to a markdown response makes the markdown unreachable.
    // Adding a property to these builders is exactly when that could creep back.
    const response = shared.buildTextResponse({ a: 1 }, '# md', 'markdown');
    assert.ok(!('structuredContent' in response), 'markdown must not carry structuredContent');
    assert.equal(response.content[0].text, '# md');
  });

  // ---- the one that matters: a real client, over a real transport ---------------------------
  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

  const server = new McpServer({ name: 'result-type-probe', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.registerTool('probe_ok', { description: 'Returns a canonical success result.' }, async () =>
    shared.buildJsonResponse({ ok: true }),
  );
  server.registerTool('probe_markdown', { description: 'Returns a canonical markdown result.' }, async () =>
    shared.buildTextResponse({ ok: true }, '# rendered', 'markdown'),
  );
  server.registerTool('probe_error', { description: 'Returns a canonical error result.' }, async () =>
    shared.buildErrorResponse('deliberate failure'),
  );

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'result-type-client', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  await check('the SDK does not reject a result carrying an unknown-to-it field', () => {
    // If ResultSchema were strict, this would throw and every tool on the server would be broken.
    // This is the assertion that makes shipping the field safe on protocol 2025-11-25.
    return client.callTool({ name: 'probe_ok', arguments: {} }).then((result) => {
      assert.deepEqual(result.structuredContent, { ok: true }, 'the call must succeed end to end');
    });
  });

  await check('resultType survives the round trip to the client', async () => {
    const result = await client.callTool({ name: 'probe_ok', arguments: {} });
    assert.equal(result.resultType, 'complete', 'a loose schema must PASS the field through, not drop it');
  });

  await check('a markdown result reaches the client intact, with the field', async () => {
    const result = await client.callTool({ name: 'probe_markdown', arguments: {} });
    assert.equal(result.content[0].text, '# rendered');
    assert.equal(result.resultType, 'complete');
    assert.ok(!('structuredContent' in result), 'markdown must stay markdown over the wire');
  });

  await check('an error result reaches the client as isError, still complete', async () => {
    const result = await client.callTool({ name: 'probe_error', arguments: {} });
    assert.equal(result.isError, true);
    assert.equal(result.resultType, 'complete');
  });

  await check('the protocol in force is still the one the SDK negotiates', () => {
    // Guard against over-claiming. Emitting a 2026-07-28 field does NOT make this a 2026-07-28
    // server, and nothing here should start reporting that it is.
    const types = require('@modelcontextprotocol/sdk/types.js');
    assert.equal(
      types.LATEST_PROTOCOL_VERSION,
      '2025-11-25',
      'if this changed, the SDK migration happened and resultType handling should be revisited',
    );
  });

  await client.close();
  await server.close();

  if (failures > 0) {
    console.error(`FAIL test_result_type (${failures} assertion(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_result_type');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
