'use strict';

// Locks the response_format contract that plugins/scripts/shared-canonical.ts implements.
//
// The bug this guards: buildTextResponse used to attach `structuredContent` on EVERY response,
// including markdown. MCP clients that support structured output render structuredContent in
// preference to content[0].text, so a caller asking for markdown was handed a JSON object and the
// entire markdown branch was unreachable in practice. Nothing caught it — the only existing
// coverage (test_plugin_tool_handlers.js) asserts the INPUT enum rejects bad values and never
// looks at what comes back out.
//
// Asserted here, for every plugin's BUILT shared.js plus the host twin in src/types/tool.types.ts:
//   markdown -> content[0].text is the markdown, and NO structuredContent key at all
//   json     -> content[0].text is the pretty-printed data, and structuredContent deep-equals it
//               (DATA is an object; arrays and primitives are wrapped, which
//               test_structured_content_is_object.js asserts)
//   buildDualResponse -> always both, regardless of format (proxy/passthrough tools)
// Plus one end-to-end pass through a real net-utils executor, so a plugin that stops threading
// input.response_format into buildTextResponse fails here too.

const assert = require('assert');
const net = require('node:net');
const path = require('node:path');

const { discoverPlugins } = require('../plugins/scripts/sync-shared.js');

const REPO = path.resolve(__dirname, '..');
const DATA = { alpha: 1, nested: { beta: ['two', 'three'] } };
const MARKDOWN = '## Rendered\n\n- a line';

let failures = 0;

function check(label, fn) {
  try {
    fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

// Every helper module must implement identical semantics — that is the whole point of the
// canonical file. Sharing one assertion body means a divergent copy cannot pass.
function assertContract(label, mod) {
  check(`${label}: markdown returns markdown text`, () => {
    const res = mod.buildTextResponse(DATA, MARKDOWN, 'markdown');
    assert.strictEqual(res.content[0].text, MARKDOWN);
  });

  check(`${label}: markdown omits structuredContent entirely`, () => {
    const res = mod.buildTextResponse(DATA, MARKDOWN, 'markdown');
    assert.ok(
      !('structuredContent' in res),
      'markdown responses must not carry structuredContent — clients render it in preference ' +
        'to content[0].text, which is what made the markdown branch unreachable',
    );
  });

  check(`${label}: json returns pretty-printed data`, () => {
    const res = mod.buildTextResponse(DATA, MARKDOWN, 'json');
    assert.strictEqual(res.content[0].text, JSON.stringify(DATA, null, 2));
    assert.notStrictEqual(res.content[0].text, MARKDOWN);
  });

  check(`${label}: json carries structuredContent`, () => {
    const res = mod.buildTextResponse(DATA, MARKDOWN, 'json');
    assert.deepStrictEqual(res.structuredContent, DATA);
  });

  check(`${label}: the two formats actually differ`, () => {
    const md = mod.buildTextResponse(DATA, MARKDOWN, 'markdown');
    const js = mod.buildTextResponse(DATA, MARKDOWN, 'json');
    assert.notStrictEqual(md.content[0].text, js.content[0].text);
  });

  check(`${label}: buildDualResponse always carries both`, () => {
    const res = mod.buildDualResponse(DATA, 'upstream body');
    assert.strictEqual(res.content[0].text, 'upstream body');
    assert.deepStrictEqual(res.structuredContent, DATA);
  });
}

async function main() {
  const plugins = discoverPlugins();
  assert.ok(plugins.length > 0, 'no plugins discovered — discovery is broken');

  for (const plugin of plugins) {
    const distShared = path.join(REPO, 'plugins', 'src', plugin, 'dist', 'shared.js');
    let mod;
    try {
      mod = require(distShared);
    } catch (error) {
      failures += 1;
      console.error(`  FAIL ${plugin}: cannot load built shared.js (${error.message}). Run: npm run build:plugins`);
      continue;
    }
    assertContract(plugin, mod);
  }

  // The host twin is re-exported from the public types barrel and is what external plugin
  // authors build against, so it must not drift from the canonical plugin helper.
  assertContract('host:src/types/tool.types', require(path.join(REPO, 'dist-ts', 'src', 'types', 'tool.types.js')));

  // --- End-to-end: a real executor must THREAD response_format through to the helper ---
  // tcp_connect is the only net-utils executor with no external dependency (pure net.Socket),
  // so this runs hermetically against an in-process listener.
  const { toolExecutors } = require(path.join(REPO, 'plugins', 'src', 'net-utils', 'dist', 'tools.js'));
  const { TcpConnectInputSchema } = require(path.join(REPO, 'plugins', 'src', 'net-utils', 'dist', 'types.js'));

  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const call = (format) =>
      toolExecutors.tcp_connect(
        TcpConnectInputSchema.parse({ host: '127.0.0.1', port, timeout: 5, response_format: format }),
      );

    const md = await call('markdown');
    check('e2e net-utils tcp_connect: markdown renders markdown, no structuredContent', () => {
      assert.ok(md.content[0].text.startsWith('## TCP Test:'), `got: ${md.content[0].text.slice(0, 40)}`);
      assert.ok(!('structuredContent' in md), 'markdown executor response leaked structuredContent');
    });

    const js = await call('json');
    check('e2e net-utils tcp_connect: json renders JSON with structuredContent', () => {
      const parsed = JSON.parse(js.content[0].text);
      assert.strictEqual(parsed.reachable, true);
      assert.strictEqual(js.structuredContent.port, port);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  if (failures > 0) {
    console.error(`FAIL test_response_format_rendering (${failures} assertion(s) failed)`);
    process.exit(1);
  }
  console.log(`PASS test_response_format_rendering (${plugins.length} plugins + host twin + e2e)`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
