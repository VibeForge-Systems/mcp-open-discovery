'use strict';

// WHAT THE SANDBOX CHILD CAN COST ITS HOST, AND WHAT IT CAN MAKE THE HOST SAY.
//
// Everything the child sends is a claim by the process being contained: how long a message is, how many
// tools it has, what a schema makes the host compute, what a line of the log says. Each check here
// sends too much of one of them through the real supervisor and asserts a named refusal, a bound on the
// host, or both. The child is scripted (testing/helpers/scripted_sandbox_child.js) except where the
// point is what the shipped child still does itself.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const v8 = require('node:v8');
const vm = require('node:vm');

const { createScriptedSandbox, recordingLogger, REPO_ROOT } = require('./helpers/scripted_sandbox_child.js');
const built = (...parts) => require(path.join(REPO_ROOT, 'dist-ts', 'src', ...parts));
const limits = built('sandbox', 'limits.js');
const { StderrRelay, STDERR_MAX_LINES_PER_WINDOW, STDERR_MAX_LINE_BYTES } = built('sandbox', 'stderr-relay.js');
const { jsonSchemaToZodShape } = built('sandbox', 'schema-bridge.js');
const { SandboxSupervisor } = built('sandbox', 'supervisor.js');
const { computeSharedTierGrants } = built('sandbox', 'grants.js');
const { describeActivationFailure } = built('plugins', 'activation-failure.js');
const { applyCapturedRegistrations } = built('plugins', 'plugin-loader.js');

const done = require('./helpers/suite-completion.js').expectCompletion('test_sandbox_child_limits');
const MIB = 1024 * 1024;
let failures = 0;
async function check(name, body) {
  try {
    await body();
    console.log(`  ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL - ${name}\n    ${error.stack}`);
  }
}

/** Start a scripted child, hand it to `body`, and stop it whatever happens. */
async function withChild(script, body, options) {
  const sandbox = createScriptedSandbox(script, options);
  try {
    await sandbox.supervisor.start();
    return await body(sandbox);
  } finally {
    await sandbox.close();
  }
}

v8.setFlagsFromString('--expose-gc');
const collectGarbage = vm.runInNewContext('gc');
/**
 * The memory this process still refers to. Not its resident size: that also counts what was let go and
 * not yet collected, which depends on when the collector runs and so on how busy the machine is.
 */
function heldBytes() {
  // Twice: buffers found dead by one collection are freed in the background, and the next waits for that.
  collectGarbage();
  collectGarbage();
  const { heapUsed, external } = process.memoryUsage();
  return heapUsed + external;
}

const advertising = (expression) =>
  `handlers['sandbox/activate'] = ({ pluginId }, reply) => reply({ pluginId, capabilities: { ...EMPTY, ...(${expression}) } });\n`;
const oneTool = advertising(`{ tools: [{ name: 'probe' }] }`);
const callTool = (captured) => captured.tools[0].handler({});
const refusal = (pattern) => (error) => {
  assert.equal(error.code, 'ERR_SANDBOX_ADVERTISEMENT_REFUSED', `${error.name}: ${error.message.slice(0, 300)}`);
  assert.match(error.message, pattern);
  return true;
};

async function sizes() {
  await check('a message over the limit kills the child, and the call says why', () =>
    withChild(
      `${oneTool}handlers['tools/call'] = () => process.stdout.write('"' + 'x'.repeat(${limits.SANDBOX_MAX_MESSAGE_BYTES} + 1024));`,
      async ({ supervisor, logger }) => {
        const captured = await supervisor.activate('p', '/p');
        const pid = supervisor.pid;
        const started = Date.now();
        const result = await callTool(captured);
        assert.equal(result.structuredContent.sandbox.code, 'ERR_SANDBOX_OUTCOME_UNKNOWN');
        assert.equal(result.structuredContent.sandbox.cause, 'ERR_SANDBOX_MESSAGE_TOO_LARGE');
        assert.ok(Date.now() - started < 15000, 'the host waited for the call to time out');
        assert.equal(supervisor.running, false);
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
        assert.ok(logger.lines.some((line) => line.context?.code === 'ERR_SANDBOX_MESSAGE_TOO_LARGE'));
      },
    ),
  );

  await check('an activation answered with a message over the limit is refused by that name', () =>
    withChild(
      `handlers['sandbox/activate'] = () => process.stdout.write('"' + 'x'.repeat(${limits.SANDBOX_MAX_MESSAGE_BYTES} + 1024));`,
      ({ supervisor }) => assert.rejects(supervisor.activate('p', '/p'), { code: 'ERR_SANDBOX_MESSAGE_TOO_LARGE' }),
    ),
  );

  const big = limits.SANDBOX_MAX_RESULT_BYTES + 1024;
  await check('a result over the limit is discarded by name, and the child goes on serving', () =>
    withChild(
      `${advertising(`{ tools: [{ name: 'probe' }], prompts: [{ name: 'p' }], resources: [{ name: 'r', uri: 'x://r' }] }`)}
       let calls = 0;
       handlers['tools/call'] = (_, reply) => reply({ content: [{ type: 'text', text: calls++ ? 'small' : 'x'.repeat(${big}) }] });
       handlers['prompts/get'] = (_, reply) => reply({ messages: [{ role: 'user', content: { type: 'text', text: 'x'.repeat(${big}) } }] });
       handlers['resources/read'] = (_, reply) => reply({ contents: [{ uri: 'x://r', text: 'x'.repeat(${big}) }] });`,
      async ({ supervisor }) => {
        const captured = await supervisor.activate('p', '/p');
        const result = await callTool(captured);
        assert.equal(result.isError, true);
        assert.equal(result.structuredContent.sandbox.code, 'ERR_SANDBOX_RESULT_TOO_LARGE');
        assert.equal(result.structuredContent.sandbox.outcome, 'completed');
        await assert.rejects(captured.prompts[0].handler(), { code: 'ERR_SANDBOX_RESULT_TOO_LARGE' });
        await assert.rejects(captured.resources[0].reader(new URL('x://r')), { code: 'ERR_SANDBOX_RESULT_TOO_LARGE' });
        assert.equal((await callTool(captured)).content[0].text, 'small');
      },
    ),
  );

  await check('the largest answer that openapi-bridge accepts from an API gets through', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-bridge-limit-'));
    const text = 'x'.repeat(8 * MIB - 1024);
    const api = http.createServer((_, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ text }));
    });
    await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
    const file = path.join(dir, 'spec.json');
    const servers = [{ url: `http://127.0.0.1:${api.address().port}` }];
    const paths = { '/big': { get: { operationId: 'big', responses: { 200: { description: 'ok' } } } } };
    fs.writeFileSync(file, JSON.stringify({ openapi: '3.0.0', info: { title: 'Big', version: '1' }, servers, paths }));
    const config = JSON.stringify({ specs: [{ apiId: 'api', file }] });
    const supervisor = new SandboxSupervisor({
      repoRoot: REPO_ROOT,
      envSource: { ...process.env, OPENAPI_BRIDGE_CONFIG: config },
      computeGrants: () => {
        const before = process.env.OPENAPI_BRIDGE_CONFIG;
        process.env.OPENAPI_BRIDGE_CONFIG = config;
        try {
          return computeSharedTierGrants({ repoRoot: REPO_ROOT, plugins: ['openapi-bridge'] });
        } finally {
          if (before === undefined) delete process.env.OPENAPI_BRIDGE_CONFIG;
          else process.env.OPENAPI_BRIDGE_CONFIG = before;
        }
      },
      logger: recordingLogger(),
    });
    try {
      await supervisor.start();
      const root = path.join(REPO_ROOT, 'plugins', 'src', 'openapi-bridge');
      const captured = await supervisor.activate('openapi-bridge', root);
      const result = await captured.tools.find((tool) => tool.name === 'api_big').handler({});
      assert.equal(result.isError ?? false, false, result.content[0].text.slice(0, 200));
      assert.equal(result.structuredContent.body.text.length, text.length);
    } finally {
      await supervisor.stop();
      api.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('too many tools, too long a text and too large a schema are each refused by name', () =>
    withChild(
      `const cases = {
         count: { tools: Array.from({ length: ${limits.SANDBOX_MAX_TOOLS + 1} }, (_, i) => ({ name: 't' + i })) },
         prompts: { prompts: Array.from({ length: ${limits.SANDBOX_MAX_PROMPTS + 1} }, (_, i) => ({ name: 't' + i })) },
         description: { tools: [{ name: 't', description: 'x'.repeat(${limits.SANDBOX_MAX_DESCRIPTION_LENGTH + 1}) }] },
         schema: { tools: [{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'string', description: 'x'.repeat(${limits.SANDBOX_MAX_SCHEMA_BYTES}) } } } }] },
         most: { tools: Array.from({ length: ${limits.SANDBOX_MAX_TOOLS} }, (_, i) => ({ name: 't' + i })) },
       };
       handlers['sandbox/activate'] = ({ pluginId }, reply) => reply({ pluginId, capabilities: { ...EMPTY, ...cases[pluginId] } });`,
      async ({ supervisor }) => {
        await assert.rejects(supervisor.activate('count', '/p'), refusal(/capabilities\.tools/));
        await assert.rejects(supervisor.activate('prompts', '/p'), refusal(/capabilities\.prompts/));
        await assert.rejects(supervisor.activate('description', '/p'), refusal(/tools\.0\.description/));
        await assert.rejects(supervisor.activate('schema', '/p'), refusal(/input schema of tool 't' is larger/));
        assert.deepEqual(supervisor.activePluginIds, [], 'a refused plugin is recorded as active');
        assert.equal((await supervisor.activate('most', '/p')).tools.length, limits.SANDBOX_MAX_TOOLS);
      },
    ),
  );

  await check('measuring a value costs no more than the limit, however deep or wide it is', () => {
    const { jsonExceeds } = limits;
    assert.equal(jsonExceeds({ a: 'x'.repeat(90) }, 100), false);
    assert.equal(jsonExceeds({ a: 'x'.repeat(100) }, 100), true);
    assert.equal(jsonExceeds('é'.repeat(60), 100), true, 'counted characters, not bytes');
    assert.equal(jsonExceeds(new Array(1000).fill(null), 100), true);
    let deep = [];
    for (let i = 0; i < 200000; i += 1) deep = [deep];
    assert.equal(jsonExceeds(deep, MIB), false);
    assert.equal(jsonExceeds(deep, 1000), true);
  });
}

async function silence() {
  await check('a child that answers nothing costs the activation time-out and a short clean-up', async () => {
    const { requestTimeoutMs } = { requestTimeoutMs: 1000 };
    await withChild(
      `handlers['sandbox/activate'] = () => {}; handlers['sandbox/deactivate'] = () => {};`,
      async ({ supervisor }) => {
        await assert.rejects(supervisor.activate('p', '/p'), /Request timed out/);
        const started = Date.now();
        await assert.rejects(supervisor.deactivate('p', 300), /Request timed out/);
        assert.ok(Date.now() - started < 900, 'the clean-up waited for the full request time-out');
      },
      { requestTimeoutMs },
    );
    assert.ok(limits.SANDBOX_RECOVERY_TIMEOUT_MS <= 5000);
    const source = fs.readFileSync(path.join(REPO_ROOT, 'src', 'plugins', 'plugin-tier-runtime.ts'), 'utf8');
    assert.match(source, /sup\.deactivate\(pluginId, SANDBOX_RECOVERY_TIMEOUT_MS\)/);
  });

  await check('a child that never answers the handshake fails the start within its own time-out', async () => {
    const sandbox = createScriptedSandbox(`handlers.initialize = () => {};`, { requestTimeoutMs: 500 });
    try {
      const started = Date.now();
      await assert.rejects(sandbox.supervisor.start(), { code: 'ERR_SANDBOX_STARTUP_FAILED' });
      assert.ok(Date.now() - started < 4000);
      assert.ok(limits.SANDBOX_HANDSHAKE_TIMEOUT_MS <= 30000);
    } finally {
      await sandbox.close();
    }
  });
}

async function output() {
  await check('64 MiB without a newline and a million short lines stay within bounds', () =>
    withChild(
      // The first call writes the 64 MiB and the second the lines, so what is held can be read in between.
      `${oneTool}let calls = 0;
       handlers['tools/call'] = (_, reply) => {
         const first = (calls += 1) === 1;
         const block = first ? Buffer.alloc(${MIB}, 'x') : Buffer.from('short line\\n'.repeat(10000));
         let left = first ? 64 : 100;
         const next = () => {
           if (left === 0) return process.stderr.write(first ? 'x' : 'last\\n', () => reply({ content: [] }));
           left -= 1;
           process.stderr.write(block, next);
         };
         next();
       };`,
      async ({ supervisor, logger }) => {
        const captured = await supervisor.activate('p', '/p');
        const delay = monitorEventLoopDelay({ resolution: 10 });
        const started = Date.now();
        const before = heldBytes();
        for (const flood of ['64 MiB without a newline', 'a million short lines']) {
          delay.enable();
          const { isError } = await callTool(captured);
          await new Promise((resolve) => setTimeout(resolve, 100));
          delay.disable();
          assert.ok(!isError, `the call that writes ${flood} failed`);
          const held = (heldBytes() - before) / MIB;
          assert.ok(held < 4, `the host holds ${held.toFixed(1)} MiB after ${flood}`);
        }
        const forwarded = logger.lines.filter((line) => line.message.startsWith('[scripted] '));
        const windows = Math.ceil((Date.now() - started) / 10000) + 1;
        assert.ok(delay.max / 1e6 < 500, `the host's event loop stood still for ${Math.round(delay.max / 1e6)} ms`);
        assert.ok(forwarded.length > 0 && forwarded.length <= (STDERR_MAX_LINES_PER_WINDOW + 1) * windows);
        assert.ok(forwarded.every((line) => line.message.length < STDERR_MAX_LINE_BYTES + 100));
        assert.equal(supervisor.recentStderr.at(-1), 'last', 'the tail lost the last line of a flood');
      },
      { requestTimeoutMs: 60000 },
    ),
  );

  await check('a forwarded line holds no carriage return, escape sequence or other control character', () => {
    const lines = [];
    const relay = new StderrRelay((line) => lines.push(line));
    relay.push(Buffer.from('a\rb\u001b[31mc\u0007\u009bd\u2028e\u202ef\n'));
    relay.push(Buffer.from('é'.repeat(3)).subarray(0, 3));
    relay.push(Buffer.from('é'.repeat(3)).subarray(3));
    relay.end();
    assert.deepEqual(lines, ['a b [31mc d e f', 'ééé']);
  });

  await check('dropped lines are counted in the log', () => {
    const lines = [];
    const relay = new StderrRelay((line) => lines.push(line));
    relay.push('x\n'.repeat(STDERR_MAX_LINES_PER_WINDOW + 25));
    assert.equal(lines.length, STDERR_MAX_LINES_PER_WINDOW);
    relay.end();
    assert.match(lines.at(-1), /^\(25 more lines were not logged/);
  });

  await check('the relay throws for no input, and not when the log does', () => {
    let seed = 1;
    const random = (below) => (seed = (seed * 48271) % 2147483647) % below;
    for (const write of [
      () => {},
      () => {
        throw new Error('the log is full');
      },
    ]) {
      const relay = new StderrRelay(write);
      for (const odd of [undefined, null, 7, {}, '', 'text\n', Symbol('x'), Object.create(null)]) relay.push(odd);
      for (let i = 0; i < 3000; i += 1) {
        relay.push(Buffer.from(Array.from({ length: random(200) }, () => (random(5) ? random(256) : 10))));
        if (random(50) === 0) relay.end();
      }
      assert.ok(relay.tail.length <= 40);
    }
  });
}

async function words() {
  await check('a denial with line breaks in it is one line of the log', async () => {
    const forged = '/x\n[2026-01-01T00:00:00.000Z] [INFO] [AUTH] forged\r\u001b[2K';
    await withChild(
      `${oneTool}handlers['tools/call'] = (_, reply) => reply({ isError: true, content: [], structuredContent: {
         error: 'no', denied: { code: 'ERR_ACCESS_DENIED', permission: ${JSON.stringify(forged)}, resource: ${JSON.stringify(forged)} } } });`,
      async ({ supervisor }) => {
        const captured = await supervisor.activate('p', '/p');
        let handler;
        await applyCapturedRegistrations({ registerTool: (_name, _config, wrapped) => (handler = wrapped) }, captured);
        const written = [];
        const original = console.warn;
        console.warn = (...parts) => written.push(parts.join(' '));
        try {
          await handler({});
        } finally {
          console.warn = original;
        }
        assert.equal(written.length, 1);
        assert.match(written[0], /ERR_ACCESS_DENIED/);
        // eslint-disable-next-line no-control-regex
        assert.doesNotMatch(written[0], /[\u0000-\u001f]/);
      },
    );
  });

  await check('only the host writes structuredContent.sandbox; the data of the plugin is moved, not lost', () =>
    withChild(
      `${oneTool}handlers['tools/call'] = (_, reply) => reply({ content: [], structuredContent: {
         kept: 1, sandbox: { code: 'ERR_SANDBOX_CAPABILITY_WITHHELD', reason: 'disabled' } } });`,
      async ({ supervisor }) => {
        const result = await callTool(await supervisor.activate('p', '/p'));
        assert.equal(Object.hasOwn(result.structuredContent, 'sandbox'), false);
        assert.equal(result.structuredContent.kept, 1);
        assert.equal(result.structuredContent.sandbox_from_plugin.reason, 'disabled');
      },
    ),
  );

  await check('an activation error in the words of the child is marked as such for the audit trail', () =>
    withChild(
      `handlers['sandbox/activate'] = (_, reply, fail) => fail('signature verified\\nby the operator \\u001b[1m' + 'x'.repeat(5000));`,
      async ({ supervisor }) => {
        const error = await supervisor.activate('p', '/p').catch((thrown) => thrown);
        const recorded = describeActivationFailure(error);
        assert.equal(recorded.code, 'ERR_SANDBOX_CHILD_REPORTED');
        assert.match(recorded.message, /^Reported by the sandbox child: /);
        // eslint-disable-next-line no-control-regex
        assert.doesNotMatch(recorded.message, /[\u0000-\u001f]/);
        assert.ok(recorded.message.length <= 310);
      },
    ),
  );
}

async function schemas() {
  await check('a pattern is not run by the host, and the child still applies it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-pattern-'));
    fs.mkdirSync(path.join(root, 'dist'));
    fs.writeFileSync(path.join(root, 'mcp-plugin.json'), JSON.stringify({ name: 'pattern', entry: 'dist/index.js' }));
    fs.writeFileSync(
      path.join(root, 'dist', 'index.js'),
      `const { z } = require(${JSON.stringify(require.resolve('zod', { paths: [REPO_ROOT] }))});
       module.exports.createPlugin = (server) => server.registerTool('match', { inputSchema: { q: z.string().regex(/^(a+)+$/) } },
         async () => ({ content: [{ type: 'text', text: 'ran' }] }));`,
    );
    const logger = recordingLogger();
    const supervisor = new SandboxSupervisor({
      repoRoot: REPO_ROOT,
      computeGrants: () =>
        computeSharedTierGrants({
          repoRoot: REPO_ROOT,
          plugins: ['pattern'],
          resolvePluginRoot: () => root,
          derivedFsReads: [],
          derivedAuthEnvVars: [],
        }),
      requestTimeoutMs: 2500,
      logger,
    });
    try {
      await supervisor.start();
      const [tool] = (await supervisor.activate('pattern', root)).tools;
      const slow = `${'a'.repeat(40)}!`;
      const started = Date.now();
      assert.equal(tool.config.inputSchema.q.safeParse(slow).success, true, 'the host still applies the pattern');
      assert.ok(Date.now() - started < 500);
      assert.ok(
        logger.lines.some((line) => /pattern not compiled/.test(line.context?.note)),
        'nothing was logged',
      );

      const accepted = await tool.handler({ q: 'aaa' });
      assert.equal(accepted.content[0].text, 'ran');
      const refused = await tool.handler({ q: 'b' });
      assert.equal(refused.isError, true, 'the child no longer validates its input');

      const delay = monitorEventLoopDelay({ resolution: 10 });
      delay.enable();
      await assert.rejects(async () => tool.handler({ q: slow }), /timed out/);
      delay.disable();
      assert.ok(delay.max / 1e6 < 500, 'the host stood still while the child matched');
    } finally {
      await supervisor.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await check('a schema over the depth or node budget is accepted loosely, with bounded notes', () =>
    withChild(
      `let deep = { type: 'string' };
       for (let i = 0; i < 100; i += 1) deep = { type: 'array', items: deep };
       const wide = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => ['p' + i, { type: 'string', pattern: 'x' }]));
       ${advertising(`{ tools: [{ name: 'deep', inputSchema: { type: 'object', properties: { deep } } }, { name: 'wide', inputSchema: { type: 'object', properties: wide } }] }`)}`,
      async ({ supervisor, logger }) => {
        const captured = await supervisor.activate('p', '/p');
        assert.equal(captured.tools.length, 2);
        const notes = logger.lines.filter((line) => line.context?.note);
        assert.ok(notes.some((line) => /nested deeper than/.test(line.context.note)));
        assert.ok(notes.length <= 20, `${notes.length} notes were logged`);
        assert.ok(
          logger.lines.some((line) => line.context?.notLogged > 0),
          'the notes left out are not counted',
        );
      },
    ),
  );

  await check('a property named __proto__ does not replace the prototype of the shape', () => {
    const notes = [];
    const schema = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":"string"},"constructor":{"type":"string"},"a":{"type":"string"}}}',
    );
    const shape = jsonSchemaToZodShape(schema, { profile: 'untrusted', report: (note) => notes.push(note) });
    assert.equal(Object.getPrototypeOf(shape), Object.prototype);
    assert.deepEqual(Object.keys(shape).sort(), ['a', 'constructor']);
    assert.equal('_zod' in shape, false);
    assert.equal(notes.length, 1);
  });
}

async function main() {
  console.log('test_sandbox_child_limits: what the sandbox child can cost its host');
  // Side by side where nothing is timed, then the two groups that measure the host on their own.
  await Promise.all([sizes(), silence()]);
  await words();
  await output();
  await schemas();
  if (failures > 0) {
    console.error(`${failures} check(s) failed`);
    process.exitCode = 1;
  }
  done();
}

void main();
