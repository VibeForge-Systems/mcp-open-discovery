'use strict';

// A TOOL FAILURE THE OPERATOR NEVER SEES IS A TOOL FAILURE NOBODY CAN FIX.
//
// Every failing tool call used to leave the server with the CALLER as its only witness, and the
// caller is not who operates the server. Two paths, both silent:
//
//   RETURNED - the handler catches its own error and returns buildErrorResponse(...), i.e.
//              {isError: true}. All eleven shipped plugins do this, so in practice it is the only
//              path there is. It logged NOTHING.
//   THROWN   - the handler lets an error escape. classifyRuntimeRefusals rethrew it untouched and
//              unlogged; the console.warn added by the refusal work fires only for a runtime
//              REFUSAL, which its own docblock said out loud.
//
// So an operator watching stderr saw permission refusals and nothing else: not a Proxmox
// authentication failure, not an unreachable SNMP host, not a plugin handler crashing.
//
// WHERE THE FIX HAD TO GO. Inside the loader's handler wrapper, which is the single point every
// tool handler passes through on every session. The alternative — a log line in each plugin's catch
// block — is eleven edits plus an obligation every future plugin author has to remember, which is
// the defect class this repository keeps rediscovering.
//
// WHAT THESE TESTS ASSERT: that a line reached STDERR naming the tool. Not its wording, not its
// punctuation. Formatting assertions rot; the operator-can-see-it property is the requirement.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// DATA_DIR must be set BEFORE the credentials plugin is required: its store paths are module-level
// constants computed at load time. A synthetic empty directory keeps the real store untouched.
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-tool-error-log-'));
process.env.DATA_DIR = tempDataDir;
process.env.MCP_CREDS_KEY = Buffer.alloc(32, 3).toString('base64');

const { applyCapturedRegistrations } = require(
  path.resolve(__dirname, '..', 'dist-ts', 'src', 'plugins', 'plugin-loader.js'),
);
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.stack ?? error.message}`);
  }
}

/**
 * Run `fn` with stderr captured, returning what it wrote.
 *
 * stderr rather than a stub of console.warn/console.error: the requirement is that the bytes reach
 * the operator's stream. A test that stubs the console method asserts only that a particular
 * function was called, and would keep passing if the log were routed somewhere nobody reads —
 * including stdout, which is the MCP stdio transport's framing channel and must stay clean.
 */
async function captureStderr(fn) {
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = function capture(chunk, ...rest) {
    written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return original.apply(this, [chunk, ...rest]);
  };
  try {
    const value = await fn();
    return { value, stderr: written.join('') };
  } finally {
    process.stderr.write = original;
  }
}

/** Register a handler through the REAL loader boundary and hand back what it wrapped. */
async function wrapThroughLoader(handler, toolName) {
  const registered = [];
  const server = {
    registerTool(name, config, wrapped) {
      registered.push({ name, wrapped });
      return { remove() {} };
    },
  };
  await applyCapturedRegistrations(server, {
    tools: [{ name: toolName, config: { description: 'probe' }, handler }],
    resources: [],
    prompts: [],
  });
  assert.equal(registered.length, 1, 'the tool must have been registered');
  return registered[0].wrapped;
}

function accessDenied(resource) {
  const error = new Error(`Access to this API has been restricted. resource: ${resource}`);
  error.code = 'ERR_ACCESS_DENIED';
  error.permission = 'FileSystemRead';
  error.resource = resource;
  return error;
}

async function main() {
  // -----------------------------------------------------------------------------------------------
  // THE RETURNED PATH, through a REAL shipped handler.
  //
  // Not a stub that returns a hand-written {isError:true}: a stub proves the wrapper can read a
  // shape this test invented. The credentials plugin's own get handler, over an empty store, catches
  // its own error and returns buildErrorResponse — the exact production shape, produced by
  // production code.
  // -----------------------------------------------------------------------------------------------

  const credentials = await captureTypedPlugin('credentials');
  const getTool = credentials.findTool('mcp_od_credentials_get');
  assert.ok(getTool, 'the credentials get tool must exist');

  await check('a REAL handler returning isError:true is logged, naming the tool', async () => {
    const wrapped = await wrapThroughLoader(getTool.handler, getTool.name);
    const { value, stderr } = await captureStderr(() =>
      wrapped({ id: 'no-such-credential-synthetic', reveal: false, response_format: 'markdown' }),
    );

    assert.equal(value.isError, true, 'the shipped handler must have reported failure');
    assert.match(
      value.content[0].text,
      /not found/i,
      'precondition: the store must be empty, so this is the not-found path',
    );

    assert.notEqual(stderr, '', 'a failing tool call must write something to stderr');
    assert.ok(
      stderr.includes(getTool.name),
      `the log line must name the tool so an operator can attribute it; stderr was ${JSON.stringify(stderr)}`,
    );
    assert.match(stderr, /not found/i, 'the log must carry the reason, not merely that something failed');
  });

  await check('the response is passed through unchanged — logging is not a rewrite', async () => {
    // The wire contract belongs to the plugin. If observing the result also altered it, every
    // client-visible error shape would now depend on the loader.
    const original = {
      resultType: 'complete',
      isError: true,
      content: [{ type: 'text', text: 'host unreachable' }],
      structuredContent: { error: 'host unreachable' },
    };
    const wrapped = await wrapThroughLoader(async () => original, 'mcpod_passthrough');
    const { value } = await captureStderr(() => wrapped({}));
    assert.equal(value, original, 'the identical object must come back');
    assert.deepEqual(value.structuredContent, { error: 'host unreachable' });
  });

  await check('a caught refusal keeps its structured denial AND is now reported', async () => {
    // The plugin caught the refusal itself, so the throw-site log never fires — this path was
    // invisible even after refusal logging shipped. `denied` must stay a structured object on the
    // response; the log gets a rendering of it, not the response's copy.
    const refused = accessDenied('/data/mcp_creds_store.json');
    const wrapped = await wrapThroughLoader(async () => {
      const { buildErrorResponse } = require(
        path.resolve(__dirname, '..', 'dist-ts', 'plugins', 'src', 'credentials', 'src', 'shared.js'),
      );
      return buildErrorResponse(refused);
    }, 'mcpod_caught_refusal');

    const { value, stderr } = await captureStderr(() => wrapped({}));
    assert.equal(typeof value.structuredContent.denied, 'object', 'denied must remain structured');
    assert.equal(value.structuredContent.denied.code, 'ERR_ACCESS_DENIED');
    assert.ok(stderr.includes('mcpod_caught_refusal'), 'the log must name the tool');
    assert.ok(stderr.includes('ERR_ACCESS_DENIED'), 'a caught refusal must be identifiable in the log');
  });

  // -----------------------------------------------------------------------------------------------
  // THE THROWN PATH.
  // -----------------------------------------------------------------------------------------------

  await check('an ordinary thrown error is logged AND still rethrown unchanged', async () => {
    const thrown = new Error('upstream timeout');
    const wrapped = await wrapThroughLoader(async () => {
      throw thrown;
    }, 'mcpod_thrower');

    let caught = null;
    const { stderr } = await captureStderr(async () => {
      try {
        await wrapped({});
      } catch (error) {
        caught = error;
      }
    });

    assert.equal(caught, thrown, 'the SAME error object must still propagate — logging must not swallow it');
    assert.ok(stderr.includes('mcpod_thrower'), 'the log line must name the tool');
    assert.match(stderr, /upstream timeout/, 'the log must carry the failure reason');
  });

  await check('a synchronous throw is logged too, not only a rejected promise', async () => {
    const wrapped = await wrapThroughLoader(() => {
      throw new Error('sync boom');
    }, 'mcpod_sync_thrower');
    const { stderr } = await captureStderr(async () => {
      await assert.rejects(() => wrapped({}), /sync boom/);
    });
    assert.ok(stderr.includes('mcpod_sync_thrower'), 'a synchronous throw must be logged as well');
  });

  // -----------------------------------------------------------------------------------------------
  // NOT CHATTY. A log an operator learns to ignore is the same as no log.
  // -----------------------------------------------------------------------------------------------

  await check('a successful call logs NOTHING', async () => {
    const wrapped = await wrapThroughLoader(
      async () => ({ resultType: 'complete', content: [{ type: 'text', text: 'ok' }] }),
      'mcpod_happy',
    );
    const { value, stderr } = await captureStderr(() => wrapped({}));
    assert.equal(value.content[0].text, 'ok');
    assert.equal(stderr, '', `the success path must stay silent; stderr was ${JSON.stringify(stderr)}`);
  });

  await check('one failure is one line, and a huge error message cannot flood the log', async () => {
    // An upstream can return a whole HTML error page. Unbounded, one bad call buries every other
    // line in the log; multi-line, no line-oriented tool can count failures correctly.
    const wrapped = await wrapThroughLoader(
      async () => ({
        resultType: 'complete',
        isError: true,
        content: [{ type: 'text', text: `head\n${'x'.repeat(20000)}\ntail` }],
        structuredContent: { error: `head\n${'x'.repeat(20000)}\ntail` },
      }),
      'mcpod_verbose',
    );
    const { stderr } = await captureStderr(() => wrapped({}));
    const lines = stderr.split('\n').filter((line) => line !== '');
    assert.equal(lines.length, 1, `one failure must be one line, got ${lines.length}`);
    assert.ok(lines[0].length < 600, `the line must be bounded, was ${lines[0].length} characters`);
  });

  await check('a THROWN refusal is still logged exactly once, not twice', async () => {
    // The refusal branch returns a response with isError:true. If it fell through to the result
    // inspection, every refusal would be counted twice by anything reading the log.
    const wrapped = await wrapThroughLoader(async () => {
      throw accessDenied('/proc/1/environ');
    }, 'mcpod_thrown_refusal');
    const { value, stderr } = await captureStderr(() => wrapped({}));
    assert.equal(value.structuredContent.denied.resource, '/proc/1/environ');
    const lines = stderr.split('\n').filter((line) => line.includes('mcpod_thrown_refusal'));
    assert.equal(lines.length, 1, `a refusal must be reported once, was reported ${lines.length} times`);
  });

  // -----------------------------------------------------------------------------------------------
  // WHAT MUST NEVER REACH THE LOG.
  // -----------------------------------------------------------------------------------------------

  await check('handler ARGUMENTS are never logged, even when the call fails', async () => {
    // mcp_od_credentials_add takes a plaintext secret as an argument. The response the client
    // already received is fair game to echo; the arguments are not, and this is the one place where
    // logging could expose something returning the response does not.
    const secret = 'synthetic-not-a-real-secret-6f2b';
    const wrapped = await wrapThroughLoader(
      async () => ({
        resultType: 'complete',
        isError: true,
        content: [{ type: 'text', text: "Credential 'probe' already exists." }],
        structuredContent: { error: "Credential 'probe' already exists." },
      }),
      'mcpod_secret_args',
    );
    const { stderr } = await captureStderr(() =>
      wrapped({ id: 'probe', type: 'password', username: 'u', password: secret }),
    );
    assert.ok(stderr.includes('mcpod_secret_args'), 'precondition: the failure must have been logged at all');
    assert.equal(stderr.includes(secret), false, 'an argument value must NEVER appear in the log');
  });

  if (failures > 0) {
    console.error(`FAIL test_tool_error_logging (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_tool_error_logging (every failed tool call reaches the operator, once, bounded)');
}

main()
  .catch((error) => {
    console.error(
      'FAIL test_tool_error_logging (suite error)',
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
    process.exitCode = 1;
  })
  .finally(() => {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  });
