'use strict';

// THE HOST SIDE, DRIVEN END TO END: a real child under --permission, a real session server, and a
// real client that never learns any of it happened.
//
// docs/PLUGIN_SANDBOX_DESIGN.md §5 makes one claim it calls load-bearing: capture/replay survives a
// process boundary UNTOUCHED, because the host keeps `{name, config}` as plain data and synthesizes
// the handler, so `applyCapturedRegistrations` does not change. This suite is where that claim is
// either true or the design's blast radius is larger than it says. It therefore calls the HOST'S OWN
// `applyCapturedRegistrations` — not a copy, not a sandbox-aware variant — on what the supervisor
// returns, and then talks to the resulting server as a client.
//
// SIX PROPERTIES, in the order they can break:
//
//   1. THE PROXY IS A ROUND TRIP, NOT A DESCRIPTION. Arguments reach the plugin in another process
//      and its result comes back, through a session server the plugin never sees.
//   2. CONTAINMENT IS DEMONSTRATED, NOT DESIGNED. The child runs under a real `--permission` grant
//      computed by the real grant module, and a tool that reads outside it is refused BY NODE. The
//      resulting ERR_ACCESS_DENIED is classified in the child and arrives at the client as
//      structured `denied`. Nothing in this file fabricates that refusal.
//   3. CAPTURE ONCE, REPLAY MANY. The same captured set is applied to a second session server, which
//      is the property the SDK's one-server-one-transport rule forces and the reason §5 exists.
//   4. A CONFIG CHANGE IS A RESTART, NOT A WIDER GRANT (§4.2). The new child is granted the new spec
//      file and NOT the old one, and sessions replayed against the old child keep working — because
//      a proxy closure reads the connection at call time.
//   5. VALIDATION IS TWO LAYERS, AND THE CHILD'S IS THE ENFORCEMENT. The host registers a
//      RECONSTRUCTED schema — a zod object cannot be serialised, so JSON Schema crossed and
//      `schema-bridge.ts` built a zod shape back out of it — and that copy is permissive where the
//      conversion loses information. A `.refine()` is the extreme case: it renders to NOTHING in
//      JSON Schema, so the host cannot see it even in principle. The suite forwards a value only
//      the plugin's real schema can refuse and watches the refusal come from the child.
//   6. THE CRASH CONTRACT (§3.5). The child is SIGKILLed with a call in flight. The call reports the
//      ratified UNKNOWN code, which is not a refusal code; the tool body ran EXACTLY ONCE; and
//      nothing respawned underneath it.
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
const { expectCompletion } = require('./helpers/suite-completion.js');
const { collectStream } = require('./helpers/stream-wait.js');

// This suite is the reason the guard exists — it silently stopped after its tenth check when the
// child was unreffed, and the group reported it as a pass. See testing/helpers/suite-completion.js.
const suiteDone = expectCompletion('test_sandbox_supervisor');
const { computeSharedTierGrants } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'grants.js'));
const { SANDBOX_OUTCOME_UNKNOWN_CODE } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'protocol.js'));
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

const REQUEST_TIMEOUT_MS = 20000;

// Printed by the tool that is killed mid-call, so the suite can be sure the handler was ENTERED
// before the kill. A kill that landed before the tool started would prove nothing.
const INVOCATION_MARKER = 'fixture: sleeper invoked';

// A path the fixture tries to read that no computed grant covers. Inside the OS temp root rather
// than /etc so the refusal is about the grant set and not about file permissions.
const UNGRANTED_FILE = path.join(os.tmpdir(), 'mcpod-sandbox-never-granted.txt');

const FIXTURE_ENTRY = (zodPath, counterFile) => `'use strict';
const { z } = require(${JSON.stringify(zodPath)});
const fs = require('fs');

async function createPlugin(server) {
  server.registerTool(
    'fixture_echo',
    {
      description: 'Echoes its arguments back from inside the sandbox.',
      inputSchema: {
        message: z.string().describe('what to say'),
        count: z.number().int().min(1).optional(),
        mode: z.enum(['loud', 'quiet']).default('quiet'),
      },
    },
    async (args) => ({
      content: [{ type: 'text', text: 'echo' }],
      structuredContent: { seen: args, pid: typeof process.pid },
    }),
  );

  server.registerTool('fixture_no_args', { description: 'Takes nothing at all.' }, async () => ({
    content: [{ type: 'text', text: 'no arguments needed' }],
  }));

  server.registerTool(
    'fixture_refined',
    {
      description: 'Its constraint is invisible in JSON Schema, so only the CHILD can enforce it.',
      // A refinement renders to nothing at all: what crosses the boundary is {"type":"string"}, so
      // the host's reconstructed copy accepts anything a string. Not a gap in the converter — the
      // information is absent from the wire format, which is why the child re-validates.
      inputSchema: { code: z.string().refine((value) => value.startsWith('ok-'), 'code must start with ok-') },
    },
    async (args) => ({
      content: [{ type: 'text', text: 'accepted by the plugin: ' + args.code }],
    }),
  );

  server.registerTool(
    'fixture_reads_outside_grant',
    { description: 'Reads a path no grant covers. Node refuses this; the fixture does not.' },
    async () => {
      const contents = fs.readFileSync(${JSON.stringify(UNGRANTED_FILE)}, 'utf8');
      return { content: [{ type: 'text', text: 'THE SANDBOX DID NOT REFUSE: ' + contents }] };
    },
  );

  server.registerTool(
    'fixture_sleeps',
    { description: 'Never returns. Used to have a call in flight when the child is killed.' },
    async () => {
      // THE SIDE EFFECT, recorded somewhere that outlives this process. §3.5's whole argument is
      // about a tool that had already executed one before the crash; counting it in a file is the
      // only way to tell "not retried" from "retried onto a child whose output nobody kept".
      // Synchronous, so it is on disk before a SIGKILL can arrive.
      fs.appendFileSync(${JSON.stringify(counterFile)}, 'invoked\\n');
      console.log(${JSON.stringify(INVOCATION_MARKER)});
      await new Promise(() => {});
      return { content: [] };
    },
  );

  server.registerPrompt(
    'fixture_prompt',
    { description: 'A prompt served from inside the sandbox.', argsSchema: { topic: z.string() } },
    async (args) => ({ messages: [{ role: 'user', content: { type: 'text', text: 'topic=' + args.topic } }] }),
  );

  server.registerResource(
    'fixture_resource',
    'sandbox-fixture://status',
    { description: 'A static resource whose reader stayed in the child.' },
    async (uri) => ({ contents: [{ uri: uri.href, text: 'read from inside the sandbox' }] }),
  );
}

module.exports = { createPlugin };
`;

function writeFixture(counterFile) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-supervisor-fixture-'));
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(
    path.join(root, 'dist', 'index.js'),
    FIXTURE_ENTRY(path.join(REPO_ROOT, 'node_modules', 'zod'), counterFile),
  );
  fs.writeFileSync(
    path.join(root, 'mcp-plugin.json'),
    JSON.stringify({
      manifestVersion: '2',
      name: 'supervisor-fixture',
      version: '0.0.0',
      entry: 'dist/index.js',
      dist: { hash: 'sha256:synthetic-fixture-not-verified-by-the-child' },
    }),
  );
  return root;
}

/**
 * A session server carrying the sandboxed plugin, built the way the host builds one.
 *
 * Registrations are applied BEFORE connect, which is what every transport in this project does and
 * the reason the child needs its own priming step. `applyCapturedRegistrations` is the HOST'S, and
 * that is the point of the whole suite: nothing sandbox-shaped is passed to it.
 */
async function openSession(captured) {
  const server = new McpServer({ name: 'session-under-test', version: '0.0.0' }, { capabilities: {} });
  await applyCapturedRegistrations(server, captured);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'session-client', version: '0.0.0' }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const childEntry = path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'child-host.js');
  if (!fs.existsSync(childEntry)) {
    console.error(`FAIL: ${childEntry} is missing. Run npm run build:ts.`);
    suiteDone();
    process.exit(1);
  }
  fs.rmSync(UNGRANTED_FILE, { force: true });
  fs.writeFileSync(UNGRANTED_FILE, 'a file the sandbox must never be able to read\n');

  // The one thing the sandbox is allowed to WRITE, and only in this suite. Kept in its own
  // directory, outside the bundle, so the grant cannot also let the fixture rewrite its own code.
  const sideEffectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-supervisor-side-effect-'));
  const sideEffectFile = path.join(sideEffectDir, 'invocations.log');
  const fixtureRoot = writeFixture(sideEffectFile);
  const specA = path.join(fixtureRoot, 'spec-a.json');
  const specB = path.join(fixtureRoot, 'spec-b.json');
  fs.writeFileSync(specA, '{}');
  fs.writeFileSync(specB, '{}');
  const previousBridgeConfig = process.env.OPENAPI_BRIDGE_CONFIG;

  // The REAL grant computation, over a synthetic one-plugin tier. Nothing here relaxes it: the
  // fixture gets its own bundle root and the child gets the runtime component, which is exactly the
  // composition production uses.
  const computeGrants = () =>
    computeSharedTierGrants({
      repoRoot: REPO_ROOT,
      plugins: ['supervisor-fixture'],
      resolvePluginRoot: () => fixtureRoot,
    });

  process.env.OPENAPI_BRIDGE_CONFIG = JSON.stringify({ specs: [{ apiId: 'a', file: specA }] });
  const supervisor = new SandboxSupervisor({
    name: 'suite',
    repoRoot: REPO_ROOT,
    computeGrants,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    // NOT part of the computed grant set, and named separately so it can never be mistaken for one:
    // the sleeper needs somewhere to record that it ran, and production grants no writes at all.
    extraNodeArgs: [`--allow-fs-write=${path.join(sideEffectDir, '*')}`],
    // Silence: the supervisor relabels the child's stderr onto the host log, and this suite makes
    // the child print on purpose. The forwarding itself is not what is under test here.
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });

  let session = null;
  let secondSession = null;

  try {
    await supervisor.start();
    const captured = await supervisor.activate('fixture-1', fixtureRoot);

    await check('the captured set has the shape the in-process loader produces', () => {
      // §5's claim in one assertion: what comes back from a process boundary is the same structure
      // the host has always replayed, with a synthesized function where the plugin's own used to be.
      assert.deepEqual(Object.keys(captured).sort(), ['prompts', 'resources', 'tools']);
      assert.equal(captured.tools.length, 5);
      assert.equal(typeof captured.tools[0].handler, 'function');
      assert.equal(typeof captured.tools[0].config, 'object');
      assert.equal(captured.resources.length, 1);
      assert.equal(captured.prompts.length, 1);
    });

    session = await openSession(captured);

    await check('a client sees the sandboxed tool schema exactly as the plugin declared it', async () => {
      const listed = await session.client.listTools();
      const echo = listed.tools.find((tool) => tool.name === 'fixture_echo');
      assert.ok(echo, 'the proxied tool is not listed at all');
      assert.equal(echo.description, 'Echoes its arguments back from inside the sandbox.');
      assert.equal(echo.inputSchema.properties.message.type, 'string');
      assert.equal(echo.inputSchema.properties.message.description, 'what to say');
      assert.equal(echo.inputSchema.properties.count.type, 'integer');
      assert.equal(echo.inputSchema.properties.count.minimum, 1);
      assert.deepEqual(echo.inputSchema.properties.mode.enum, ['loud', 'quiet']);
      assert.equal(echo.inputSchema.properties.mode.default, 'quiet');
      assert.deepEqual(echo.inputSchema.required, ['message']);
    });

    await check('arguments reach the plugin in another process, and its result comes back', async () => {
      const result = await session.client.callTool({
        name: 'fixture_echo',
        arguments: { message: 'hello sandbox', count: 3 },
      });
      assert.equal(result.isError, undefined, `expected success, got ${JSON.stringify(result).slice(0, 200)}`);
      assert.deepEqual(result.structuredContent.seen, {
        message: 'hello sandbox',
        count: 3,
        // The DEFAULT, applied host-side and forwarded. A host copy that dropped the key would send
        // different arguments than an in-process call does.
        mode: 'quiet',
      });
      assert.equal(result.content[0].text, 'echo');
    });

    await check(
      'a tool registered without an input schema is called with no arguments, not with the context',
      async () => {
        // The SDK calls handler(args, extra) only when an input schema is registered and handler(extra)
        // otherwise. A proxy closure that always read its first argument as arguments would forward
        // the request context to the child as the tool's arguments.
        const result = await session.client.callTool({ name: 'fixture_no_args' });
        assert.equal(result.isError, undefined, `expected success, got ${JSON.stringify(result).slice(0, 200)}`);
        assert.equal(result.content[0].text, 'no arguments needed');
      },
    );

    await check('the host forwards what its converted copy cannot check, and the CHILD refuses it', async () => {
      // THE TWO-LAYER PROPERTY, end to end. It is the reason the child re-validates, and the reason
      // nobody may delete that as a duplicate of the host's check.
      const listed = await session.client.listTools();
      const refined = listed.tools.find((tool) => tool.name === 'fixture_refined');
      assert.deepEqual(
        refined.inputSchema.properties.code,
        { type: 'string' },
        'the refinement survived into the host copy; then this test is measuring the wrong thing',
      );

      // The host's copy accepts it — a bare string is all it has — so the call is FORWARDED.
      const refused = await session.client.callTool({ name: 'fixture_refined', arguments: { code: 'nope' } });
      assert.equal(refused.isError, true, 'the plugin was called with arguments its own schema rejects');
      assert.match(
        refused.content[0].text,
        /code must start with ok-/,
        `the refusal must come from the plugin's real schema: ${JSON.stringify(refused).slice(0, 200)}`,
      );
      assert.equal(
        refused.structuredContent && refused.structuredContent.denied,
        undefined,
        'a validation failure is not a permission refusal',
      );

      // And a value the plugin's own schema accepts still reaches it.
      const accepted = await session.client.callTool({ name: 'fixture_refined', arguments: { code: 'ok-1' } });
      assert.equal(accepted.isError, undefined, `expected success, got ${JSON.stringify(accepted).slice(0, 200)}`);
      assert.equal(accepted.content[0].text, 'accepted by the plugin: ok-1');
    });

    await check('a read outside the grant is refused BY NODE and arrives as structured denied', async () => {
      // CONTAINMENT DEMONSTRATED, NOT DESIGNED. Nothing in this suite fabricates this refusal: the
      // child is running under the computed --permission grant, the fixture really calls readFileSync
      // on a path outside it, and the error object below was produced by the runtime.
      const result = await session.client.callTool({ name: 'fixture_reads_outside_grant' });
      assert.equal(result.isError, true, 'the sandbox did not refuse a read outside its grant');
      assert.ok(result.structuredContent, 'the refusal must arrive as structured content, not prose');
      assert.equal(result.structuredContent.denied.code, 'ERR_ACCESS_DENIED');
      assert.equal(result.structuredContent.denied.permission, 'FileSystemRead');
      assert.equal(result.structuredContent.denied.resource, UNGRANTED_FILE);
      assert.doesNotMatch(result.content[0].text, /THE SANDBOX DID NOT REFUSE/);
    });

    await check('a resource is read back through the proxy, with its reader still in the child', async () => {
      const read = await session.client.readResource({ uri: 'sandbox-fixture://status' });
      assert.equal(read.contents[0].text, 'read from inside the sandbox');
    });

    await check('a prompt is served through the proxy with its arguments', async () => {
      const listed = await session.client.listPrompts();
      assert.deepEqual(
        listed.prompts.map((prompt) => prompt.name),
        ['fixture_prompt'],
      );
      const got = await session.client.getPrompt({ name: 'fixture_prompt', arguments: { topic: 'sandboxing' } });
      assert.equal(got.messages[0].content.text, 'topic=sandboxing');
    });

    await check('the SAME captured set replays onto a second session, with no second activation', async () => {
      // The property the SDK's one-server-one-transport rule forces, and the whole reason §5 has to
      // be argued at all. The child is not consulted again: a new session costs no IPC.
      secondSession = await openSession(captured);
      const result = await secondSession.client.callTool({
        name: 'fixture_echo',
        arguments: { message: 'second session' },
      });
      assert.equal(result.structuredContent.seen.message, 'second session');
      assert.deepEqual(supervisor.activePluginIds, ['fixture-1'], 'a second session must not re-activate the plugin');
    });

    // --- §4.2: a config change is a restart, not a wider grant ----------------------------------
    await check('an unchanged config does not restart the sandbox', async () => {
      const pidBefore = supervisor.pid;
      const outcome = await supervisor.ensureGrantsCurrent();
      assert.equal(outcome.restarted, false);
      assert.equal(supervisor.pid, pidBefore, 'the child must not be replaced when nothing changed');
    });

    await check('pointing OPENAPI_BRIDGE_CONFIG at a new spec restarts the child on the NEW grant only', async () => {
      // Node cannot widen a running process's permissions, and the alternative — granting a
      // directory wide enough to cover any future spec — is the over-granting deriveRequiredFsReads
      // exists to prevent. So the child is replaced.
      assert.ok(supervisor.grants.readPaths.includes(specA), 'the first child should hold the first spec grant');
      const pidBefore = supervisor.pid;
      process.env.OPENAPI_BRIDGE_CONFIG = JSON.stringify({ specs: [{ apiId: 'a', file: specB }] });

      const outcome = await supervisor.ensureGrantsCurrent();
      assert.equal(outcome.restarted, true);
      assert.deepEqual(outcome.reactivated, ['fixture-1'], 'a restart must re-issue sandbox/activate (§4.3)');
      assert.deepEqual(outcome.failed, []);
      assert.notEqual(supervisor.pid, pidBefore, 'a new grant set means a new process');
      assert.ok(supervisor.grants.readPaths.includes(specB), 'the new spec must be granted');
      assert.ok(
        !supervisor.grants.readPaths.includes(specA),
        'the OLD grant must be dropped, not accumulated — a restart that only ever adds is a widening',
      );
    });

    await check('a session replayed before the restart still works after it', async () => {
      // Only true because a proxy closure reads the connection from the supervisor at CALL time. A
      // closure that captured the client would leave every live session pointed at a dead pipe, and
      // the host would have to re-register the whole tier on every restart.
      const result = await session.client.callTool({
        name: 'fixture_echo',
        arguments: { message: 'after the restart' },
      });
      assert.equal(result.isError, undefined, `expected success, got ${JSON.stringify(result).slice(0, 200)}`);
      assert.equal(result.structuredContent.seen.message, 'after the restart');
    });

    // --- §3.5: the crash contract ---------------------------------------------------------------
    await check(
      'a call in flight when the child is KILLED reports an UNKNOWN outcome, and is not retried',
      async () => {
        // A FRESH COLLECTOR, because `supervisor.stderr` is a getter over the CURRENT transport and
        // the config-change check above restarted the child — the stream this listens to is not the
        // one the collector at the top of the suite is attached to.
        const killStderr = collectStream(supervisor.stderr, { label: "the restarted child's stderr" });
        const pid = supervisor.pid;
        assert.ok(pid, 'no child to kill');

        const inFlight = session.client.callTool({ name: 'fixture_sleeps' });
        // WAIT FOR THE MARKER, DO NOT SLEEP TOWARDS IT. The precondition is "the child has entered
        // the handler", and only the marker says that; a fixed delay says only that time passed, so
        // a late chunk turns "the tool never started" — a claim about the product — into a report
        // about the parent's scheduler.
        //
        // Waiting costs this check nothing, because there is no upper bound to respect: the fixture
        // parks on `await new Promise(() => {})` and NEVER returns, so the call is still in flight
        // however long the marker takes. The old `sleep(400)` was therefore a lower bound guessed
        // at, with no upper bound it was protecting. The deadline here is only a stuck-child
        // detector, and it sits well inside the SDK's own request timeout.
        await killStderr.waitFor(INVOCATION_MARKER, {
          timeoutMs: 10000,
          what: "the sleeper's invocation marker (the tool never started; the kill would prove nothing)",
        });
        process.kill(pid, 'SIGKILL');

        const result = await inFlight;
        assert.equal(result.isError, true);
        assert.ok(
          result.structuredContent,
          `an interrupted call must arrive as a structured result, not as prose: ${JSON.stringify(result).slice(0, 200)}`,
        );
        assert.equal(
          result.structuredContent.sandbox.code,
          SANDBOX_OUTCOME_UNKNOWN_CODE,
          'an interrupted call must carry the ratified crash code',
        );
        assert.equal(result.structuredContent.sandbox.outcome, 'unknown');
        assert.match(result.content[0].text, /NOT been retried/);

        // NOT A REFUSAL. Reusing a denial code here would make a crash indistinguishable from a
        // permission problem, and an operator would grant a permission to fix a process that died.
        assert.equal(
          describePermissionDenial(result.structuredContent.sandbox),
          null,
          'the crash code must not classify as a runtime permission refusal',
        );
        assert.equal(result.structuredContent.denied, undefined);

        // AND THE TOOL BODY RAN EXACTLY ONCE. Read from the file the tool wrote, not from the dead
        // child's stderr: a host that respawned and retried would run the body on a NEW process, whose
        // output this suite would never see. The file outlives every child.
        await sleep(300);
        const invocations = fs.readFileSync(sideEffectFile, 'utf8').trim().split('\n').filter(Boolean).length;
        assert.equal(invocations, 1, `the sleeper's side effect ran ${invocations} times; a retry would run it twice`);
      },
    );

    await check('nothing respawned underneath the caller', async () => {
      assert.equal(supervisor.running, false, 'the supervisor must report the sandbox as down');
      assert.equal(supervisor.pid, null, 'a dead child must not be silently replaced');
      // And a call made while it is down reports the same uncertainty rather than quietly starting a
      // new process and running the tool on it.
      const afterwards = await session.client.callTool({ name: 'fixture_echo', arguments: { message: 'hi' } });
      assert.equal(afterwards.isError, true);
      assert.equal(afterwards.structuredContent.sandbox.code, SANDBOX_OUTCOME_UNKNOWN_CODE);
      assert.equal(supervisor.pid, null, 'a proxied call must not spawn a sandbox on its own');
    });

    // ---------------------------------------------------------------------------------------------
    // 7. A CHILD THAT CANNOT START SAYS WHY. Now that the shipped default routes, this is the
    //    difference between a diagnosable server and an unbootable one.
    // ---------------------------------------------------------------------------------------------
    await check('a child that dies during the handshake reports its OWN stderr, not the SDK stack', async () => {
      // THE DEFECT THIS PINS, REPRODUCED TWICE AGAINST THE REAL BINARY BEFORE IT WAS FIXED:
      // `forwardChildStderr` was attached only AFTER `client.connect()` resolved, so a child that
      // died during the handshake had its only diagnostic piped into a stream nobody read. What an
      // operator got was `McpError: MCP error -32000: Connection closed` and an SDK-internal stack,
      // naming neither the sandbox, nor MCPOD_SANDBOX_TIER, nor the file that was missing. The two
      // triggers measured were a partial build (dist-ts/src/sandbox/child-host.js absent) and a
      // node_modules reached through a symlink chain; a missing entry is the one a suite can stage
      // honestly, and it is the realistic one.
      const missing = new SandboxSupervisor({
        name: 'suite-failed-spawn',
        repoRoot: REPO_ROOT,
        computeGrants,
        requestTimeoutMs: REQUEST_TIMEOUT_MS,
        childEntry: path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'no-such-child-host.js'),
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      });
      let thrown = null;
      try {
        await missing.start();
      } catch (error) {
        thrown = error;
      } finally {
        await missing.stop().catch(() => {});
      }
      assert.ok(thrown, 'a supervisor whose child cannot start resolved as though it had');
      assert.equal(thrown.name, 'SandboxStartupError', `threw ${thrown.name}: ${thrown.message}`);
      assert.equal(thrown.code, 'ERR_SANDBOX_STARTUP_FAILED');

      // The child's own words. Without them the operator is left with the SDK's.
      assert.match(
        thrown.message,
        /Cannot find module/,
        `the child's stderr was discarded again; the message was: ${thrown.message}`,
      );
      assert.ok(
        thrown.childStderr.length > 0,
        'the error carries no captured stderr, so nothing survived the failed spawn',
      );
      // And the three things an operator needs in order to act: which sandbox, which file, and the
      // one variable that gets them booted again.
      assert.match(thrown.message, /sandbox child could not start/i);
      assert.match(thrown.message, /no-such-child-host\.js/);
      assert.match(thrown.message, /MCPOD_SANDBOX_TIER=off/);
    });
  } finally {
    await supervisor.stop().catch(() => {});
    for (const open of [session, secondSession]) {
      if (open) {
        await open.client.close().catch(() => {});
        await open.server.close().catch(() => {});
      }
    }
    if (previousBridgeConfig === undefined) {
      delete process.env.OPENAPI_BRIDGE_CONFIG;
    } else {
      process.env.OPENAPI_BRIDGE_CONFIG = previousBridgeConfig;
    }
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
    fs.rmSync(sideEffectDir, { recursive: true, force: true });
    fs.rmSync(UNGRANTED_FILE, { force: true });
  }

  if (failures > 0) {
    console.error(`\nFAIL test_sandbox_supervisor (${failures} check(s) failed)`);
    suiteDone();
    process.exit(1);
  }
  console.log('\nPASS test_sandbox_supervisor (proxied capture/replay, a real refusal, a restart, and a crash)');
  suiteDone();
}

main().catch((error) => {
  console.error(error);
  suiteDone();
  process.exit(1);
});
