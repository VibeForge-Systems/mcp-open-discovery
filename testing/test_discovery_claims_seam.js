'use strict';

// THE SEAM: ONE HOST-SIDE CHOKEPOINT THAT ADVERTISES THE FLAGS, STRIPS THEM, AND STAGES THE BATCH.
//
// applyCapturedRegistrations is the single place every plugin tool on every session server passes
// through, so a claims concern attached there reaches all of them with no per-plugin work. Three
// properties have to hold, and each is a defect this suite prevents:
//
//   1. THE CHILD CANNOT EMIT. The same function runs in BOTH processes for a sandboxed plugin —
//      once in the child around the plugin's real handler, once in the host around the
//      supervisor's proxy closure. The sink is a PARAMETER the child never passes, so a routed
//      tool call is observed exactly once. Passing no sink must therefore leave behaviour, and the
//      advertised schema, byte-for-byte as they were.
//
//   2. THE RESULT COMES BACK BY IDENTITY. The host and the MCP client share the result object by
//      reference — nothing clones a tool result between the handler and the wire — so observing a
//      call must not clone, wrap, annotate or mutate what the plugin returned.
//
//   3. THE PLUGIN NEVER SEES A FIELD IT DID NOT DECLARE. The flags are merged into the captured
//      input schema so the SDK will accept them, which means they arrive in the validated
//      arguments and have to be removed before the plugin's handler runs.
//
// And one arity trap, which is why flag reading is conditional: the SDK calls a handler as
// (args, extra) when a tool declared an input schema and as (extra) when it did not. For a
// schema-less tool the first argument is the request context, so destructuring it would lose its
// methods and never find a flag anyway.

const assert = require('node:assert/strict');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const { applyCapturedRegistrations } = require(path.join(REPO, 'dist-ts', 'src', 'plugins', 'plugin-loader.js'));
const claims = require(path.join(REPO, 'dist-ts', 'src', 'discovery-claims', 'claims.js'));
const sinkModule = require(path.join(REPO, 'dist-ts', 'src', 'discovery-claims', 'sink.js'));

const { ALIAS_KEYS, CLAIM_CONFIDENCE, aliasKey, buildClaimBatch, claimBatchMeta } = claims;
const { CLAIM_FLAG_NAMES, createDiscoveryClaimSink, createDiscoveryClaimStore, DEFAULT_BATCH_ID } = sinkModule;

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

/** A stub server that records what was registered. The real McpServer is not needed to test this. */
function stubServer() {
  const registered = [];
  return {
    registered,
    registerTool(name, config, handler) {
      registered.push({ name, config, handler });
      return { remove() {}, enable() {}, disable() {} };
    },
  };
}

function batchFor(hostId, toolName = 'mcp_od_probe') {
  return buildClaimBatch({
    // The asserter must name the tool this batch will be staged under: the host validator refuses
    // a claim that attributes itself to anything else, so a fixture cannot hardcode one spelling.
    asserter: `mcp-open-discovery/${toolName}`,
    asserted_at: '2026-10-10T12:00:00.000Z',
    drafts: [
      {
        type: 'observed',
        subject: [aliasKey(ALIAS_KEYS.zabbixHostId, hostId, 'zbx1')],
        predicate: 'present_in_monitoring',
        value: true,
        confidence: CLAIM_CONFIDENCE.zabbixApi,
        evidence_ref: 'zabbix:host.get',
      },
    ],
  });
}

/** A captured tool whose handler returns a fixed result and records what it was called with. */
function capturedTool(options = {}) {
  const seen = [];
  const name = options.name ?? 'mcp_od_probe';
  const result = options.result ?? {
    resultType: 'complete',
    content: [{ type: 'text', text: 'probe output' }],
    _meta: claimBatchMeta(batchFor('10084', name)),
  };
  const tool = {
    name,
    config: options.config ?? { description: 'a probe', inputSchema: { target: { parse: () => undefined } } },
    handler: async (...args) => {
      seen.push(args);
      return result;
    },
  };
  return { tool, seen, result };
}

async function main() {
  // -----------------------------------------------------------------------------------------------
  // 1. No sink: nothing changes. This is what makes double emission impossible for the child.
  // -----------------------------------------------------------------------------------------------

  await check('without a sink the advertised schema is untouched', async () => {
    const { tool } = capturedTool();
    const originalSchema = tool.config.inputSchema;
    const server = stubServer();
    await applyCapturedRegistrations(server, { tools: [tool], resources: [], prompts: [] });
    assert.equal(
      server.registered[0].config.inputSchema,
      originalSchema,
      'the child must advertise exactly what the plugin declared',
    );
    assert.deepEqual(Object.keys(server.registered[0].config.inputSchema), ['target']);
  });

  await check('without a sink no flag is advertised', async () => {
    const { tool } = capturedTool();
    const server = stubServer();
    await applyCapturedRegistrations(server, { tools: [tool], resources: [], prompts: [] });
    for (const flag of CLAIM_FLAG_NAMES) {
      assert.equal(
        flag in server.registered[0].config.inputSchema,
        false,
        `${flag} leaked into a sink-less registration`,
      );
    }
  });

  await check('without a sink the plugin sees its arguments unchanged', async () => {
    const { tool, seen } = capturedTool();
    const server = stubServer();
    await applyCapturedRegistrations(server, { tools: [tool], resources: [], prompts: [] });
    const args = { target: 'synthetic', dry_run: true };
    await server.registered[0].handler(args, { signal: null });
    assert.equal(seen[0][0], args, 'with no sink the arguments object is passed through by identity');
  });

  // -----------------------------------------------------------------------------------------------
  // 2. With a sink: flags advertised, stripped, batch staged.
  // -----------------------------------------------------------------------------------------------

  await check('the flags are merged into every captured tool schema', async () => {
    const { tool } = capturedTool();
    const store = createDiscoveryClaimStore();
    const server = stubServer();
    await applyCapturedRegistrations(
      server,
      { tools: [tool], resources: [], prompts: [] },
      undefined,
      createDiscoveryClaimSink({ store }),
    );
    const schema = server.registered[0].config.inputSchema;
    assert.deepEqual(Object.keys(schema).sort(), ['action_id', 'batch_id', 'dry_run', 'target']);
  });

  await check('merging the flags does not mutate the captured config', async () => {
    const { tool } = capturedTool();
    const store = createDiscoveryClaimStore();
    await applyCapturedRegistrations(
      stubServer(),
      { tools: [tool], resources: [], prompts: [] },
      undefined,
      createDiscoveryClaimSink({ store }),
    );
    // The captured set is replayed onto every session server, so a write here would compound.
    assert.deepEqual(Object.keys(tool.config.inputSchema), ['target']);
  });

  await check('the plugin never sees the injected flags', async () => {
    const { tool, seen } = capturedTool();
    const store = createDiscoveryClaimStore();
    const server = stubServer();
    await applyCapturedRegistrations(
      server,
      { tools: [tool], resources: [], prompts: [] },
      undefined,
      createDiscoveryClaimSink({ store }),
    );
    await server.registered[0].handler({ target: 'synthetic', dry_run: false, batch_id: 'b1', action_id: 'a1' }, {});
    assert.deepEqual(seen[0][0], { target: 'synthetic' }, 'a plugin must not receive a field it did not declare');
  });

  await check('the extra argument still reaches the plugin in position two', async () => {
    const { tool, seen } = capturedTool();
    const store = createDiscoveryClaimStore();
    const server = stubServer();
    await applyCapturedRegistrations(
      server,
      { tools: [tool], resources: [], prompts: [] },
      undefined,
      createDiscoveryClaimSink({ store }),
    );
    const extra = { signal: null, requestId: 7 };
    await server.registered[0].handler({ target: 'synthetic' }, extra);
    assert.equal(seen[0][1], extra, 'the request context must be forwarded by identity');
  });

  await check('a batch is staged under the caller-supplied batch id', async () => {
    const { tool } = capturedTool();
    const store = createDiscoveryClaimStore();
    const server = stubServer();
    await applyCapturedRegistrations(
      server,
      { tools: [tool], resources: [], prompts: [] },
      undefined,
      createDiscoveryClaimSink({ store }),
    );
    await server.registered[0].handler({ target: 'synthetic', batch_id: 'sweep-1' }, {});
    const staged = store.get('sweep-1');
    assert.equal(staged.claims.length, 1);
    assert.deepEqual(staged.contributors, ['mcp_od_probe']);
  });

  await check('a call with no batch id stages into the default batch', async () => {
    const { tool } = capturedTool();
    const store = createDiscoveryClaimStore();
    const server = stubServer();
    await applyCapturedRegistrations(
      server,
      { tools: [tool], resources: [], prompts: [] },
      undefined,
      createDiscoveryClaimSink({ store }),
    );
    await server.registered[0].handler({ target: 'synthetic' }, {});
    assert.equal(store.get(DEFAULT_BATCH_ID).claims.length, 1);
  });

  await check('dry_run stages nothing while the preview still reaches the caller', async () => {
    const { tool, result } = capturedTool();
    const store = createDiscoveryClaimStore();
    const server = stubServer();
    await applyCapturedRegistrations(
      server,
      { tools: [tool], resources: [], prompts: [] },
      undefined,
      createDiscoveryClaimSink({ store }),
    );
    const returned = await server.registered[0].handler({ target: 'synthetic', dry_run: true, batch_id: 'b2' }, {});
    assert.equal(store.get('b2'), null, 'dry_run is what turns staging off');
    assert.equal(store.size(), 0);
    // The batch still travelled to the caller: the preview is the tool result, not the staging.
    assert.equal(returned._meta[claims.CLAIM_BATCH_META_KEY].claims.length, 1);
  });

  await check('ten probes accumulate into one batch, append-only', async () => {
    const store = createDiscoveryClaimStore();
    const sink = createDiscoveryClaimSink({ store });
    const server = stubServer();
    const tools = [];
    for (let index = 0; index < 10; index += 1) {
      const { tool } = capturedTool({ name: `mcp_od_probe_${index}` });
      tool.handler = async () => ({
        resultType: 'complete',
        content: [{ type: 'text', text: 'out' }],
        _meta: claimBatchMeta(batchFor(`1000${index}`, tool.name)),
      });
      tools.push(tool);
    }
    await applyCapturedRegistrations(server, { tools, resources: [], prompts: [] }, undefined, sink);
    for (const registration of server.registered) {
      await registration.handler({ target: 'synthetic', batch_id: 'sweep' }, {});
    }
    const staged = store.get('sweep');
    // Ten tools reporting produce ten claims. Nothing is overwritten and nothing is collapsed —
    // collapsing them would be the identity resolution this server never performs.
    assert.equal(staged.claims.length, 10);
    assert.equal(staged.contributors.length, 10);
    assert.equal(new Set(staged.claims.map((claim) => claim.claim_id)).size, 10);
  });

  // -----------------------------------------------------------------------------------------------
  // 3. The result identity contract, which the existing guard cannot see.
  // -----------------------------------------------------------------------------------------------

  await check('the identical result object comes back', async () => {
    const { tool, result } = capturedTool();
    const store = createDiscoveryClaimStore();
    const server = stubServer();
    await applyCapturedRegistrations(
      server,
      { tools: [tool], resources: [], prompts: [] },
      undefined,
      createDiscoveryClaimSink({ store }),
    );
    const returned = await server.registered[0].handler({ target: 'synthetic' }, {});
    assert.equal(returned, result, 'the wire contract belongs to the plugin; observing must not rewrite it');
  });

  await check('the _meta payload is not mutated by staging', async () => {
    const { tool, result } = capturedTool();
    const before = JSON.stringify(result._meta);
    const store = createDiscoveryClaimStore();
    const server = stubServer();
    await applyCapturedRegistrations(
      server,
      { tools: [tool], resources: [], prompts: [] },
      undefined,
      createDiscoveryClaimSink({ store }),
    );
    await server.registered[0].handler({ target: 'synthetic', batch_id: 'b3' }, {});
    // A nested write would be invisible to a top-level identity assertion, and the client receives
    // these exact bytes.
    assert.equal(JSON.stringify(result._meta), before);
  });

  // -----------------------------------------------------------------------------------------------
  // 4. The arity trap, and failure containment.
  // -----------------------------------------------------------------------------------------------

  await check('a tool with no input schema is not given flags', async () => {
    const { tool } = capturedTool({ config: { description: 'schema-less' } });
    const store = createDiscoveryClaimStore();
    const server = stubServer();
    await applyCapturedRegistrations(
      server,
      { tools: [tool], resources: [], prompts: [] },
      undefined,
      createDiscoveryClaimSink({ store }),
    );
    assert.equal('inputSchema' in server.registered[0].config, false);
  });

  await check('a schema-less tool receives its request context untouched', async () => {
    const { tool, seen } = capturedTool({ config: { description: 'schema-less' } });
    const store = createDiscoveryClaimStore();
    const server = stubServer();
    await applyCapturedRegistrations(
      server,
      { tools: [tool], resources: [], prompts: [] },
      undefined,
      createDiscoveryClaimSink({ store }),
    );
    const extra = { signal: null, sendNotification() {} };
    await server.registered[0].handler(extra);
    // For a schema-less tool the FIRST argument is the request context. Destructuring it would
    // lose sendNotification and never find a flag anyway.
    assert.equal(seen[0][0], extra);
    assert.equal(typeof seen[0][0].sendNotification, 'function');
  });

  await check('a tool that produces no claims stages nothing and reports no problem', async () => {
    const problems = [];
    const { tool } = capturedTool({
      result: { resultType: 'complete', content: [{ type: 'text', text: 'no claims' }] },
    });
    const store = createDiscoveryClaimStore();
    const server = stubServer();
    await applyCapturedRegistrations(
      server,
      { tools: [tool], resources: [], prompts: [] },
      undefined,
      createDiscoveryClaimSink({ store, onProblem: (message) => problems.push(message) }),
    );
    await server.registered[0].handler({ target: 'synthetic' }, {});
    assert.equal(store.size(), 0);
    assert.deepEqual(problems, [], 'the overwhelmingly common case is not a problem and must not be logged');
  });

  await check('an unreadable claim payload is reported, not staged', async () => {
    const problems = [];
    const { tool } = capturedTool({
      result: {
        resultType: 'complete',
        content: [{ type: 'text', text: 'out' }],
        _meta: { [claims.CLAIM_BATCH_META_KEY]: { not: 'a batch' } },
      },
    });
    const store = createDiscoveryClaimStore();
    const server = stubServer();
    await applyCapturedRegistrations(
      server,
      { tools: [tool], resources: [], prompts: [] },
      undefined,
      createDiscoveryClaimSink({ store, onProblem: (message) => problems.push(message) }),
    );
    await server.registered[0].handler({ target: 'synthetic' }, {});
    assert.equal(store.size(), 0);
    assert.equal(problems.length, 1);
  });

  await check('a throwing sink cannot fail a probe that already succeeded', async () => {
    const { tool, result } = capturedTool();
    const server = stubServer();
    const exploding = {
      flagShape: {},
      flagShapeZod3: {},
      flagNames: [],
      observe() {
        throw new Error('synthetic sink failure');
      },
    };
    await applyCapturedRegistrations(server, { tools: [tool], resources: [], prompts: [] }, undefined, exploding);
    const returned = await server.registered[0].handler({ target: 'synthetic' }, {});
    assert.equal(returned, result, 'a side channel may never turn a successful call into an error');
  });

  await check('a handler that throws still throws, with the sink in place', async () => {
    const tool = {
      name: 'mcp_od_breaks',
      config: { description: 'breaks', inputSchema: { target: { parse: () => undefined } } },
      handler: async () => {
        throw new Error('synthetic handler failure');
      },
    };
    const store = createDiscoveryClaimStore();
    const server = stubServer();
    await applyCapturedRegistrations(
      server,
      { tools: [tool], resources: [], prompts: [] },
      undefined,
      createDiscoveryClaimSink({ store }),
    );
    await assert.rejects(() => server.registered[0].handler({ target: 'synthetic' }, {}), /synthetic handler failure/);
    assert.equal(store.size(), 0);
  });

  // -----------------------------------------------------------------------------------------------
  // 5. Store bounds, reported.
  // -----------------------------------------------------------------------------------------------

  await check('the store evicts oldest-first rather than growing without limit', async () => {
    const store = createDiscoveryClaimStore();
    for (let index = 0; index < 200; index += 1) {
      store.stage(`batch-${index}`, 'mcp_od_probe', batchFor(`${index}`, 'mcp_od_probe'));
    }
    assert.ok(store.list().length <= 64, `expected eviction, retained ${store.list().length} batches`);
    assert.equal(store.get('batch-0'), null, 'the oldest batch is the one evicted');
    assert.ok(store.get('batch-199') !== null, 'the newest batch survives');
  });

  await check('discarding a batch frees its claims', async () => {
    const store = createDiscoveryClaimStore();
    store.stage('b', 'mcp_od_probe', batchFor('1', 'mcp_od_probe'));
    assert.equal(store.size(), 1);
    assert.equal(store.discard('b'), true);
    assert.equal(store.size(), 0);
    assert.equal(store.discard('b'), false);
  });

  // -----------------------------------------------------------------------------------------------
  // 6. A plugin that bundles zod 3, on a REAL server.
  //
  // Every marketplace-built plugin vendors its own zod 3, while the host is on zod 4. The SDK
  // accepts a raw shape that is all zod 3 or all zod 4 and throws "Mixed Zod versions detected in
  // object shape" on anything else, so merging the host's zod 4 flag fields into a zod 3 shape made
  // every such plugin fail to register on every session server. The stub above cannot see that:
  // the refusal is the SDK's, so these cases use the real McpServer and a real client.
  //
  // zod/v3 stands in for the plugin's bundled copy. The SDK tells the two versions apart by the
  // presence of `_zod`, which zod/v3 schemas lack exactly as a separate zod 3 install's do.
  // -----------------------------------------------------------------------------------------------

  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  const { z: z3 } = require('zod/v3');
  const { z: z4 } = require('zod');

  /** A real server with one captured tool applied through the sink, and a client connected to it. */
  async function realServerWith(inputSchema) {
    const seen = [];
    const tool = {
      name: 'mcp_od_echo',
      config: { description: 'echo', inputSchema },
      handler: async (args) => {
        seen.push(args);
        return { content: [{ type: 'text', text: String(args.text) }] };
      },
    };
    const server = new McpServer({ name: 'claims-seam', version: '1.0.0' });
    await applyCapturedRegistrations(
      server,
      { tools: [tool], resources: [], prompts: [] },
      undefined,
      createDiscoveryClaimSink({ store: createDiscoveryClaimStore() }),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'claims-seam-client', version: '1.0.0' }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const [listed] = (await client.listTools()).tools;
    return { client, listed, seen, close: () => client.close() };
  }

  const zod3Shape = () => ({ text: z3.string().describe('The text to echo back.') });
  const zod4Shape = () => ({ text: z4.string().describe('The text to echo back.') });

  await check('CONTROL: zod/v3 schemas are what the SDK calls zod 3', async () => {
    assert.equal('_zod' in zod3Shape().text, false);
    assert.equal('_zod' in zod4Shape().text, true);
  });

  await check('a zod 3 plugin registers with the flags on a real server', async () => {
    const { listed, close } = await realServerWith(zod3Shape());
    try {
      assert.deepEqual(Object.keys(listed.inputSchema.properties).sort(), ['action_id', 'batch_id', 'dry_run', 'text']);
      assert.deepEqual(listed.inputSchema.required, ['text']);
    } finally {
      await close();
    }
  });

  await check('a zod 3 plugin is advertised the same flags as a zod 4 plugin', async () => {
    const three = await realServerWith(zod3Shape());
    const four = await realServerWith(zod4Shape());
    try {
      for (const flag of CLAIM_FLAG_NAMES) {
        assert.deepEqual(three.listed.inputSchema.properties[flag], four.listed.inputSchema.properties[flag], flag);
      }
    } finally {
      await three.close();
      await four.close();
    }
  });

  await check('a zod 3 plugin is called without the flags, and the flags are still validated', async () => {
    const { client, seen, close } = await realServerWith(zod3Shape());
    try {
      const ok = await client.callTool({
        name: 'mcp_od_echo',
        arguments: { text: 'hi', dry_run: true, batch_id: 'b1' },
      });
      assert.equal(ok.isError ?? false, false, JSON.stringify(ok));
      assert.deepEqual(seen, [{ text: 'hi' }], 'the plugin sees only the field it declared');
      const refused = await client.callTool({ name: 'mcp_od_echo', arguments: { text: 'hi', batch_id: '' } });
      assert.equal(refused.isError, true, 'an empty batch_id must fail the flag bounds');
      assert.equal(seen.length, 1, 'a refused call never reaches the plugin');
    } finally {
      await close();
    }
  });

  await check('CONTROL: a zod 4 plugin registers with the flags on a real server', async () => {
    const { listed, close } = await realServerWith(zod4Shape());
    try {
      assert.deepEqual(Object.keys(listed.inputSchema.properties).sort(), ['action_id', 'batch_id', 'dry_run', 'text']);
    } finally {
      await close();
    }
  });

  // -----------------------------------------------------------------------------------------------
  // 7. A tool whose inputSchema is a z.object, in either major.
  //
  // The SDK takes a schema as well as a raw shape. The flags used to be merged by spread, which
  // copies a schema's internals rather than its fields: a zod 4 object listed only the flags and
  // failed every call, a zod 3 object listed no fields at all, and once the flags matched the
  // schema's major the SDK refused the shape as mixed. The flags now go through the schema's own
  // .extend(), which keeps its strictness and refinements.
  // -----------------------------------------------------------------------------------------------

  const ALL_FIELDS = ['action_id', 'batch_id', 'dry_run', 'text'];
  const objectSchemas = [
    ['zod 4', () => z4.object({ text: z4.string().describe('The text to echo back.') })],
    ['zod 3', () => z3.object({ text: z3.string().describe('The text to echo back.') })],
  ];

  for (const [major, objectSchema] of objectSchemas) {
    await check(`a ${major} z.object lists its own fields and the flags on a real server`, async () => {
      const { listed, close } = await realServerWith(objectSchema());
      try {
        assert.deepEqual(Object.keys(listed.inputSchema.properties).sort(), ALL_FIELDS);
        assert.deepEqual(listed.inputSchema.required, ['text']);
      } finally {
        await close();
      }
    });

    await check(`a ${major} z.object is called without the flags, and the flags are validated`, async () => {
      const { client, seen, close } = await realServerWith(objectSchema());
      try {
        const ok = await client.callTool({ name: 'mcp_od_echo', arguments: { text: 'hi', dry_run: true } });
        assert.equal(ok.isError ?? false, false, JSON.stringify(ok));
        assert.deepEqual(seen, [{ text: 'hi' }], 'the plugin sees only the field it declared');
        const refused = await client.callTool({ name: 'mcp_od_echo', arguments: { text: 'hi', batch_id: '' } });
        assert.equal(refused.isError, true, 'an empty batch_id must fail the flag bounds');
        assert.equal(seen.length, 1, 'a refused call never reaches the plugin');
      } finally {
        await close();
      }
    });
  }

  await check('a strict zod 4 z.object still refuses a field it does not declare', async () => {
    const { client, seen, close } = await realServerWith(z4.object({ text: z4.string() }).strict());
    try {
      const refused = await client.callTool({ name: 'mcp_od_echo', arguments: { text: 'hi', other: 1 } });
      assert.equal(refused.isError, true, 'strictness must survive the extension');
      const ok = await client.callTool({ name: 'mcp_od_echo', arguments: { text: 'hi', dry_run: false } });
      assert.equal(ok.isError ?? false, false, 'the flags are declared fields of the extended schema');
      assert.deepEqual(seen, [{ text: 'hi' }]);
    } finally {
      await close();
    }
  });

  await check("a zod 4 z.object's refinement still runs", async () => {
    const refined = z4.object({ text: z4.string() }).refine((value) => value.text !== 'no', 'not that one');
    const { client, seen, close } = await realServerWith(refined);
    try {
      const refused = await client.callTool({ name: 'mcp_od_echo', arguments: { text: 'no' } });
      assert.equal(refused.isError, true, 'the refinement must survive the extension');
      assert.equal(seen.length, 0);
    } finally {
      await close();
    }
  });

  await check('a schema with no .extend() is registered as declared, without the flags, and said so once', async () => {
    // A zod 3 .refine() is a ZodEffects, which has no .extend().
    const effects = z3.object({ text: z3.string() }).refine(() => true);
    const written = [];
    const original = console.error;
    console.error = (...parts) => written.push(parts.join(' '));
    let first;
    let second;
    try {
      first = await realServerWith(effects);
      second = await realServerWith(effects);
    } finally {
      console.error = original;
    }
    try {
      // What the SDK itself lists for this schema, registered with no host in between.
      const direct = new McpServer({ name: 'claims-seam-direct', version: '1.0.0' });
      direct.registerTool('mcp_od_echo', { description: 'echo', inputSchema: effects }, async () => ({
        content: [],
      }));
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const directClient = new Client({ name: 'claims-seam-direct-client', version: '1.0.0' }, { capabilities: {} });
      await direct.connect(serverTransport);
      await directClient.connect(clientTransport);
      const [asDeclared] = (await directClient.listTools()).tools;
      await directClient.close();
      assert.deepEqual(first.listed.inputSchema, asDeclared.inputSchema);
      for (const flag of CLAIM_FLAG_NAMES) {
        assert.ok(!(flag in (first.listed.inputSchema.properties ?? {})), `${flag} must not be advertised`);
      }
      const ok = await first.client.callTool({ name: 'mcp_od_echo', arguments: { text: 'hi' } });
      assert.equal(ok.isError ?? false, false, JSON.stringify(ok));
      assert.deepEqual(first.seen, [{ text: 'hi' }]);
      const notes = written.filter((line) => line.includes('registered without the discovery-claim flags'));
      assert.equal(notes.length, 1, `expected one note across two registrations, got:\n${written.join('\n')}`);
      assert.match(notes[0], /mcp_od_echo/);
    } finally {
      await first.close();
      await second.close();
    }
  });

  if (failures > 0) {
    console.error(`FAIL test_discovery_claims_seam (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log(
    'PASS test_discovery_claims_seam (the child cannot emit, the result returns by identity, flags never reach a plugin)',
  );
}

main().catch((error) => {
  console.error(
    'FAIL test_discovery_claims_seam (suite error)',
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exit(1);
});
