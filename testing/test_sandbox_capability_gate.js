'use strict';

// THE HOST-SIDE CAPABILITY GATE, AND THE ASYMMETRY THAT IS ITS WHOLE POINT.
//
// docs/PLUGIN_SANDBOX_DESIGN.md §6 decides that per-capability disable and deactivate stay
// HOST-SIDE and that the child is never told. The reason is one sentence: a child-side gate would
// be enforced by the thing being contained, so a compromised plugin could serve a capability the
// operator switched off and the gate would be advisory.
//
// That decision only means anything if the two sides can be shown to DISAGREE. So this suite is
// built around a measurement rather than an assertion of intent: with a capability disabled, it
// asks the CHILD what it serves (`listChildTools`, a real tools/list over the real pipe) and the
// child still lists it, while the same call through a real MCP client is refused by the host and
// never reaches the child at all — proved by an in-child counter that does not move.
//
// SIX PROPERTIES, in the order they can break:
//
//   1. A DISABLED CAPABILITY IS REFUSED BY THE HOST, and the child is neither told nor asked.
//   2. THE REFUSAL IS ITS OWN THING. Not a permission denial (an operator who read it as one would
//      grant a permission that changes nothing), not the crash code, and nothing died.
//   3. THE GATE IS PER CAPABILITY. The plugin's other capabilities keep serving.
//   4. A RESTART DOES NOT RE-ENABLE IT. The child comes back serving everything it served before;
//      the gate is the host's own memory, so the sandbox cannot be the reason a disabled tool
//      returns. This is §6's half of the replay problem plugin-manager's applyCapabilityGates
//      solves for in-process plugins.
//   5. RESOURCES AND PROMPTS ARE GATED TOO, on the path that can only throw.
//   6. DEACTIVATE IS TRUE HOST-SIDE. Registrations are deliberately LEFT on the live session
//      server, and nothing is served anyway — which is exactly §6's claim that the host-side
//      withdrawal is what makes deactivate true and the `sandbox/deactivate` message is
//      housekeeping. It holds even when the sandbox is already dead and there is nobody to tell.
//
// SYNTHETIC FIXTURE ONLY. The plugin is written into a temp directory by this file. No builtin is
// loaded, so this suite cannot start passing or failing because a shipped plugin changed.
//
// BINDS NOTHING. One stdio pipe to one child process and an in-memory transport pair. No port, no
// broker, no network.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

const { Client } = require(
  path.join(REPO_ROOT, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'cjs', 'client', 'index.js'),
);
const { McpServer } = require(
  path.join(REPO_ROOT, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'cjs', 'server', 'mcp.js'),
);
const { InMemoryTransport } = require(
  path.join(REPO_ROOT, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'cjs', 'inMemory.js'),
);

const { SandboxSupervisor } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'supervisor.js'));
const { computeSharedTierGrants } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'grants.js'));
const { SANDBOX_CAPABILITY_WITHHELD_CODE, SANDBOX_OUTCOME_UNKNOWN_CODE } = require(
  path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'protocol.js'),
);
const { applyCapturedRegistrations } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'plugins', 'plugin-loader.js'));
const { describePermissionDenial } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'types', 'tool.types.js'));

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

const PLUGIN_ID = 'gate-fixture';
const RESOURCE_URI = 'sandbox-gate://status';
const REQUEST_TIMEOUT_MS = 20000;

// The child counts what it was actually ASKED to do, in its own memory. This is the measurement the
// whole suite turns on: a host that refuses to proxy leaves these numbers where they were, and a
// host that merely rewrites the response does not.
const FIXTURE_ENTRY = (zodPath) => `'use strict';
const { z } = require(${JSON.stringify(zodPath)});

const served = { tool: 0, resource: 0, prompt: 0 };

async function createPlugin(server) {
  server.registerTool(
    'fixture_gated',
    {
      description: 'The capability the operator switches off. The child never learns that happened.',
      inputSchema: { note: z.string().describe('anything at all') },
    },
    async (args) => {
      served.tool += 1;
      return {
        content: [{ type: 'text', text: 'served from inside the sandbox' }],
        structuredContent: { note: args.note, served: served.tool },
      };
    },
  );

  server.registerTool(
    'fixture_call_counts',
    { description: 'How many times the child has actually been asked for each capability.' },
    async () => ({
      content: [{ type: 'text', text: 'counts' }],
      structuredContent: { ...served },
    }),
  );

  server.registerResource(
    'fixture_gated_resource',
    ${JSON.stringify(RESOURCE_URI)},
    { description: 'A resource whose reader stayed in the child.' },
    async (uri) => {
      served.resource += 1;
      return { contents: [{ uri: uri.href, text: 'read from inside the sandbox' }] };
    },
  );

  server.registerPrompt(
    'fixture_gated_prompt',
    { description: 'A prompt served from inside the sandbox.', argsSchema: { topic: z.string() } },
    async (args) => {
      served.prompt += 1;
      return { messages: [{ role: 'user', content: { type: 'text', text: 'topic=' + args.topic } }] };
    },
  );
}

module.exports = { createPlugin };
`;

function writeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-gate-fixture-'));
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'dist', 'index.js'), FIXTURE_ENTRY(path.join(REPO_ROOT, 'node_modules', 'zod')));
  fs.writeFileSync(
    path.join(root, 'mcp-plugin.json'),
    JSON.stringify({
      manifestVersion: '2',
      name: 'gate-fixture',
      version: '0.0.0',
      entry: 'dist/index.js',
      dist: { hash: 'sha256:synthetic-fixture-not-verified-by-the-child' },
    }),
  );
  return root;
}

/** A session server carrying the sandboxed plugin, built with the HOST'S OWN apply function. */
async function openSession(captured) {
  const server = new McpServer({ name: 'gate-session', version: '0.0.0' }, { capabilities: {} });
  await applyCapturedRegistrations(server, captured);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'gate-session-client', version: '0.0.0' }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
}

async function counts(client) {
  const result = await client.callTool({ name: 'fixture_call_counts' });
  assert.equal(
    result.isError,
    undefined,
    `the counter tool must not be gated: ${JSON.stringify(result).slice(0, 200)}`,
  );
  return result.structuredContent;
}

function assertWithheld(result, expected) {
  assert.equal(result.isError, true, `expected a refusal, got ${JSON.stringify(result).slice(0, 200)}`);
  assert.ok(result.structuredContent, 'a refusal must arrive as structured content, not as prose');
  const withheld = result.structuredContent.sandbox;
  assert.equal(withheld.code, SANDBOX_CAPABILITY_WITHHELD_CODE);
  assert.equal(withheld.outcome, 'refused');
  assert.equal(withheld.pluginId, PLUGIN_ID);
  assert.equal(withheld.kind, expected.kind);
  assert.equal(withheld.name, expected.name);
  assert.equal(withheld.reason, expected.reason);
  assert.match(result.content[0].text, /NOT forwarded/);
  return withheld;
}

async function main() {
  const childEntry = path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'child-host.js');
  if (!fs.existsSync(childEntry)) {
    console.error(`FAIL: ${childEntry} is missing. Run npm run build:ts.`);
    process.exit(1);
  }

  const fixtureRoot = writeFixture();
  const computeGrants = () =>
    computeSharedTierGrants({ repoRoot: REPO_ROOT, plugins: [PLUGIN_ID], resolvePluginRoot: () => fixtureRoot });

  const supervisor = new SandboxSupervisor({
    name: 'gate',
    repoRoot: REPO_ROOT,
    computeGrants,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });

  let session = null;
  try {
    await supervisor.start();
    const captured = await supervisor.activate(PLUGIN_ID, fixtureRoot);
    session = await openSession(captured);
    const capturedResource = captured.resources.find((entry) => entry.name === 'fixture_gated_resource');
    const capturedPrompt = captured.prompts.find((entry) => entry.name === 'fixture_gated_prompt');

    await check('every capability serves before anything is gated', async () => {
      const called = await session.client.callTool({ name: 'fixture_gated', arguments: { note: 'first' } });
      assert.equal(called.isError, undefined, `expected success, got ${JSON.stringify(called).slice(0, 200)}`);
      assert.equal(called.structuredContent.served, 1);
      const read = await session.client.readResource({ uri: RESOURCE_URI });
      assert.equal(read.contents[0].text, 'read from inside the sandbox');
      const got = await session.client.getPrompt({ name: 'fixture_gated_prompt', arguments: { topic: 'gates' } });
      assert.equal(got.messages[0].content.text, 'topic=gates');
      assert.deepEqual(await counts(session.client), { tool: 1, resource: 1, prompt: 1 });
    });

    // --- TEETH -----------------------------------------------------------------------------------
    await check('a disabled tool is refused BY THE HOST while the child goes on serving it', async () => {
      supervisor.setCapabilityEnabled(PLUGIN_ID, 'tool', 'fixture_gated', false);

      const result = await session.client.callTool({ name: 'fixture_gated', arguments: { note: 'second' } });
      assertWithheld(result, { kind: 'tool', name: 'fixture_gated', reason: 'disabled' });

      // THE CHILD WAS NEVER ASKED. Not "asked and refused" — the counter it keeps in its own memory
      // has not moved, so the request stopped at the host.
      assert.deepEqual(
        await counts(session.client),
        { tool: 1, resource: 1, prompt: 1 },
        'the call reached the child; a host-side gate that forwards is not a gate',
      );

      // AND THE CHILD WOULD STILL SERVE IT. Asked directly, over the same pipe, it still advertises
      // the tool — because §6 says the child is never told a capability is disabled. That is the
      // asymmetry: the two sides disagree, and the host's answer is the one that reaches a client.
      assert.deepEqual(
        await supervisor.listChildTools(),
        ['fixture_call_counts', 'fixture_gated'],
        'the child was told about the gate; a gate the contained process knows about is one it can ignore',
      );
    });

    await check('the refusal is not a permission denial, not a crash, and nothing died', async () => {
      const result = await session.client.callTool({ name: 'fixture_gated', arguments: { note: 'third' } });
      const withheld = assertWithheld(result, { kind: 'tool', name: 'fixture_gated', reason: 'disabled' });
      assert.equal(
        describePermissionDenial(withheld),
        null,
        'a withheld capability must not classify as a runtime refusal — the operator would grant a permission that changes nothing',
      );
      assert.notEqual(withheld.code, SANDBOX_OUTCOME_UNKNOWN_CODE, 'a gate is not a crash');
      assert.equal(result.structuredContent.denied, undefined);
      assert.equal(supervisor.running, true, 'gating a capability must not take the sandbox down');
    });

    await check('the gate is per capability: the plugin keeps serving everything else', async () => {
      const read = await session.client.readResource({ uri: RESOURCE_URI });
      assert.equal(read.contents[0].text, 'read from inside the sandbox');
      const got = await session.client.getPrompt({ name: 'fixture_gated_prompt', arguments: { topic: 'still here' } });
      assert.equal(got.messages[0].content.text, 'topic=still here');
      assert.deepEqual(await counts(session.client), { tool: 1, resource: 2, prompt: 2 });
      assert.deepEqual(supervisor.disabledCapabilities, [{ pluginId: PLUGIN_ID, kind: 'tool', name: 'fixture_gated' }]);
    });

    await check('a restart does not silently re-enable a capability the operator disabled', async () => {
      // The same replay problem applyCapabilityGates solves host-side for in-process plugins: a
      // fresh child comes back serving everything it served before, so a gate rebuilt from what the
      // child advertises would quietly hand the tool back.
      const pidBefore = supervisor.pid;
      const outcome = await supervisor.restart();
      assert.equal(outcome.restarted, true);
      assert.deepEqual(outcome.reactivated, [PLUGIN_ID]);
      assert.notEqual(supervisor.pid, pidBefore, 'a restart must be a new process, or this proves nothing');

      // The NEW child serves the tool and has never been asked for it.
      assert.ok((await supervisor.listChildTools()).includes('fixture_gated'));
      assert.deepEqual(await counts(session.client), { tool: 0, resource: 0, prompt: 0 });

      const result = await session.client.callTool({ name: 'fixture_gated', arguments: { note: 'after restart' } });
      assertWithheld(result, { kind: 'tool', name: 'fixture_gated', reason: 'disabled' });
      assert.deepEqual(await counts(session.client), { tool: 0, resource: 0, prompt: 0 });
    });

    await check('re-enabling puts the capability back with no re-activation', async () => {
      const pidBefore = supervisor.pid;
      supervisor.setCapabilityEnabled(PLUGIN_ID, 'tool', 'fixture_gated', true);
      const result = await session.client.callTool({ name: 'fixture_gated', arguments: { note: 'back' } });
      assert.equal(result.isError, undefined, `expected success, got ${JSON.stringify(result).slice(0, 200)}`);
      assert.equal(result.structuredContent.note, 'back');
      assert.equal(result.structuredContent.served, 1, 'the child served it for the first time since the restart');
      assert.equal(supervisor.pid, pidBefore, 're-enabling must not restart anything');
      assert.deepEqual(supervisor.activePluginIds, [PLUGIN_ID]);
      assert.deepEqual(supervisor.disabledCapabilities, []);
    });

    await check('a disabled resource and prompt are refused on the path that can only throw', async () => {
      supervisor.setCapabilityEnabled(PLUGIN_ID, 'resource', 'fixture_gated_resource', false);
      supervisor.setCapabilityEnabled(PLUGIN_ID, 'prompt', 'fixture_gated_prompt', false);

      await assert.rejects(session.client.readResource({ uri: RESOURCE_URI }), /host refused to proxy/);
      await assert.rejects(
        session.client.getPrompt({ name: 'fixture_gated_prompt', arguments: { topic: 'nope' } }),
        /host refused to proxy/,
      );

      // The thrown form carries the same machine-readable facts the tool result does. Asserted on
      // the captured closure directly, because a JSON-RPC error keeps the message and drops the
      // properties — the same reason §3.4 classifies inside the child.
      const readerError = await capturedResource.reader(new URL(RESOURCE_URI)).then(
        () => null,
        (error) => error,
      );
      assert.ok(readerError, 'the reader resolved; a withheld resource must not be read');
      assert.equal(readerError.code, SANDBOX_CAPABILITY_WITHHELD_CODE);
      assert.equal(readerError.reason, 'disabled');
      assert.equal(readerError.kind, 'resource');
      assert.equal(readerError.name, 'SandboxCapabilityWithheldError');

      const promptError = await capturedPrompt.handler({ topic: 'nope' }).then(
        () => null,
        (error) => error,
      );
      assert.ok(promptError, 'the prompt handler resolved; a withheld prompt must not be served');
      assert.equal(promptError.code, SANDBOX_CAPABILITY_WITHHELD_CODE);
      assert.equal(promptError.kind, 'prompt');

      assert.deepEqual(
        await counts(session.client),
        { tool: 1, resource: 0, prompt: 0 },
        'a withheld resource or prompt must not reach the child either',
      );

      supervisor.setCapabilityEnabled(PLUGIN_ID, 'resource', 'fixture_gated_resource', true);
      supervisor.setCapabilityEnabled(PLUGIN_ID, 'prompt', 'fixture_gated_prompt', true);
    });

    // --- §6: deactivate is true because the HOST stops asking ------------------------------------
    await check('deactivate withdraws everything even with the registrations still live', async () => {
      // The session server keeps every registration on purpose. In production plugin-manager removes
      // them and that is the primary control; leaving them here isolates the claim §6 actually
      // makes — that the host-side withdrawal is what makes deactivate true, and the message to the
      // child is housekeeping.
      await supervisor.deactivate(PLUGIN_ID);
      assert.deepEqual(supervisor.activePluginIds, []);

      const result = await session.client.callTool({ name: 'fixture_gated', arguments: { note: 'gone' } });
      assertWithheld(result, { kind: 'tool', name: 'fixture_gated', reason: 'deactivated' });
      await assert.rejects(session.client.readResource({ uri: RESOURCE_URI }), /is deactivated/);
      await assert.rejects(
        session.client.getPrompt({ name: 'fixture_gated_prompt', arguments: { topic: 'gone' } }),
        /is deactivated/,
      );

      // Housekeeping did also happen — the child let the plugin go. That is a consequence, not the
      // mechanism: nothing above depended on it.
      assert.deepEqual(await supervisor.listChildTools(), []);
    });

    await check('deactivating a plugin whose sandbox has already died still withdraws it', async () => {
      await supervisor.activate(PLUGIN_ID, fixtureRoot);
      assert.deepEqual(supervisor.activePluginIds, [PLUGIN_ID]);

      await supervisor.stop();
      assert.equal(supervisor.running, false);

      const outcome = await supervisor.deactivate(PLUGIN_ID);
      assert.deepEqual(
        outcome.removed,
        { tools: 0, resources: 0, prompts: 0 },
        'there was nobody to tell, and that is not an error',
      );
      assert.deepEqual(supervisor.activePluginIds, []);

      // AND THE REASON IS THE HOST'S DECISION, not the dead pipe. A supervisor that recorded the
      // withdrawal only after the child acknowledged it would report an UNKNOWN outcome here, and an
      // operator would go and restart a sandbox to finish a deactivation that has already happened.
      const result = await session.client.callTool({ name: 'fixture_gated', arguments: { note: 'after death' } });
      assertWithheld(result, { kind: 'tool', name: 'fixture_gated', reason: 'deactivated' });
      assert.notEqual(result.structuredContent.sandbox.code, SANDBOX_OUTCOME_UNKNOWN_CODE);
    });
  } finally {
    await supervisor.stop().catch(() => {});
    if (session) {
      await session.client.close().catch(() => {});
      await session.server.close().catch(() => {});
    }
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`\nFAIL test_sandbox_capability_gate (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('\nPASS test_sandbox_capability_gate (the host refuses to proxy what the child would still serve)');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
