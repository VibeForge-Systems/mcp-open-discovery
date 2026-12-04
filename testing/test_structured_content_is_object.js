'use strict';

// structuredContent MUST BE A JSON OBJECT, WHATEVER THE TOOL'S DATA IS.
//
// MCP types structuredContent as an object, and the SDK's client enforces it: a tools/call result
// whose structuredContent is an array, `null` or a primitive is rejected whole, with
// `MCP error -32602: Invalid tools/call result`. The builders passed a tool's data straight
// through, so every list tool (mcp_od_proxmox_list_nodes and its siblings, which return arrays)
// failed outright the moment a caller asked for response_format 'json'. Markdown worked, which is
// why it went unnoticed: test_response_format_rendering.js only ever fed the builders an object.
//
// Measured before the fix with the same real-Client exchange as the end-to-end checks below: an
// array, `null` and a number were each rejected with -32602, from the canonical copy and from the
// host twin alike; an object passed.
//
// THE CONTRACT, asserted for every plugin's built shared.js and for the host twin:
//   array          -> structuredContent { items: [...] }
//   object         -> structuredContent is the object itself, unchanged
//   null/primitive -> structuredContent { value: ... }
//   content[0].text is unchanged: still the pretty-printed data, so a client that reads only the
//   text block sees exactly what it saw before. Only the field that was being rejected changed.

const assert = require('node:assert/strict');
const path = require('node:path');

const { discoverPlugins } = require('../plugins/scripts/sync-shared.js');

const REPO = path.resolve(__dirname, '..');
const MARKDOWN = '## Rendered';

const CASES = [
  ['an array', [{ node: 'pve-1' }, { node: 'pve-2' }], { items: [{ node: 'pve-1' }, { node: 'pve-2' }] }],
  ['an empty array', [], { items: [] }],
  ['null', null, { value: null }],
  ['a number', 3, { value: 3 }],
  ['a string', 'ok', { value: 'ok' }],
  ['a boolean', false, { value: false }],
  ['an object', { alpha: 1, nested: { beta: ['two'] } }, { alpha: 1, nested: { beta: ['two'] } }],
];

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

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function assertContract(label, mod) {
  await check(`${label}: exports toStructuredContent`, () => {
    assert.equal(typeof mod.toStructuredContent, 'function');
  });

  for (const [name, data, expected] of CASES) {
    await check(`${label}: json with ${name} carries an object`, () => {
      const res = mod.buildTextResponse(data, MARKDOWN, 'json');
      assert.ok(isPlainObject(res.structuredContent), `structuredContent is ${JSON.stringify(res.structuredContent)}`);
      assert.deepEqual(res.structuredContent, expected);
    });

    await check(`${label}: json with ${name} leaves the text block unchanged`, () => {
      const res = mod.buildTextResponse(data, MARKDOWN, 'json');
      assert.equal(res.content[0].text, JSON.stringify(data, null, 2));
    });

    await check(`${label}: buildJsonResponse and buildDualResponse with ${name} carry an object`, () => {
      assert.deepEqual(mod.buildJsonResponse(data).structuredContent, expected);
      assert.deepEqual(mod.buildDualResponse(data, 'upstream body').structuredContent, expected);
    });
  }

  await check(`${label}: an object passes through by identity, not as a copy`, () => {
    const data = { ok: true };
    assert.equal(mod.buildTextResponse(data, MARKDOWN, 'json').structuredContent, data);
  });

  await check(`${label}: markdown still carries no structuredContent`, () => {
    assert.ok(!('structuredContent' in mod.buildTextResponse([1, 2], MARKDOWN, 'markdown')));
  });
}

async function main() {
  const plugins = discoverPlugins();
  assert.ok(plugins.length > 0, 'no plugins discovered — discovery is broken');

  for (const plugin of plugins) {
    let mod;
    try {
      mod = require(path.join(REPO, 'plugins', 'src', plugin, 'dist', 'shared.js'));
    } catch (error) {
      failures += 1;
      console.error(`  FAIL ${plugin}: cannot load built shared.js (${error.message}). Run: npm run build:plugins`);
      continue;
    }
    await assertContract(plugin, mod);
  }

  const host = require(path.join(REPO, 'dist-ts', 'src', 'types', 'tool.types.js'));
  await assertContract('host:src/types/tool.types', host);

  // -------------------------------------------------------------------------------------------
  // The measurement: a real Client over a real transport. The SDK's result validation is the
  // judge, not this file's idea of what it accepts.
  // -------------------------------------------------------------------------------------------

  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

  const canonical = require(path.join(REPO, 'plugins', 'src', 'proxmox', 'dist', 'shared.js'));
  const sides = [
    ['proxmox (vendored canonical)', canonical],
    ['host twin', host],
  ];

  const server = new McpServer({ name: 'structured-probe', version: '1.0.0' }, { capabilities: { tools: {} } });
  sides.forEach(([, mod], s) => {
    CASES.forEach(([, data], c) => {
      server.registerTool(`probe_${s}_${c}`, { description: 'Returns one case as json.' }, async () =>
        mod.buildTextResponse(data, MARKDOWN, 'json'),
      );
    });
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'structured-client', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    for (const [s, [sideLabel]] of sides.entries()) {
      for (const [c, [name, , expected]] of CASES.entries()) {
        await check(`the SDK accepts a ${sideLabel} json result built from ${name}`, async () => {
          const result = await client.callTool({ name: `probe_${s}_${c}`, arguments: {} });
          assert.notEqual(result.isError, true);
          assert.deepEqual(result.structuredContent, expected);
        });
      }
    }
  } finally {
    await client.close();
    await server.close();
  }

  if (failures > 0) {
    console.error(`FAIL test_structured_content_is_object (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_structured_content_is_object (structuredContent is an object for every data shape)');
}

main().catch((error) => {
  console.error(
    'FAIL test_structured_content_is_object (suite error)',
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exit(1);
});
