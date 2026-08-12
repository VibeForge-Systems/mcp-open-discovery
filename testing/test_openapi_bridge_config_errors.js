'use strict';

// A THROWN ERROR IS A DIAGNOSTIC, AND loadBridgeConfig() USED TO THROW HALF OF ONE.
//
// OPENAPI_BRIDGE_CONFIG is a JSON blob an operator pastes into a deploy pipeline. When it is
// malformed, the only thing that turns "it doesn't start" into a five-second fix is the location
// V8 puts in the SyntaxError JSON.parse throws. The original code caught that error, interpolated
// `err.message` into a friendlier sentence, and threw a brand-new Error — so the SyntaxError, its
// stack, and any structured detail on it were gone by the time anything could log them. Same shape
// on the validation side: zod's ZodError carries `issues[].path` naming WHICH spec is wrong, and
// only its rendered `.message` was surviving.
//
// The fix is `{ cause }` on both throws: prose on top for the operator, the original error
// underneath for whoever has to fix it. This suite pins that, and it is written so it CANNOT pass
// against the old code — every cause assertion dereferences `err.cause`, which was `undefined`.
//
// It also pins the other half of the bargain: the human-readable message must still be there.
// "Just rethrow the parse error" would satisfy the lint rule and make this file's cause checks
// pass while making the failure unreadable, so the message is asserted too.

const assert = require('node:assert/strict');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const { loadBridgeConfig } = require(
  path.join(REPO_ROOT, 'dist-ts', 'plugins', 'src', 'openapi-bridge', 'src', 'config.js'),
);

const ENV_KEY = 'OPENAPI_BRIDGE_CONFIG';

// Synthetic throughout: no real host, URL or path appears in this file.
const MALFORMED_JSON = '{"specs": [{"apiId": "petstore", "url": "https://example.invalid/o.json"},]}';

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

/** Run fn with OPENAPI_BRIDGE_CONFIG set to `value` (or unset when undefined), then restore. */
function withConfigEnv(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, ENV_KEY);
  const previous = process.env[ENV_KEY];
  if (value === undefined) {
    delete process.env[ENV_KEY];
  } else {
    process.env[ENV_KEY] = value;
  }
  try {
    return fn();
  } finally {
    if (had) {
      process.env[ENV_KEY] = previous;
    } else {
      delete process.env[ENV_KEY];
    }
  }
}

/** Call loadBridgeConfig() and return the error it threw. Fails loudly if it did not throw. */
function captureThrow(rawConfig) {
  return withConfigEnv(rawConfig, () => {
    let thrown;
    let returned;
    let didThrow = false;
    try {
      returned = loadBridgeConfig();
    } catch (error) {
      didThrow = true;
      thrown = error;
    }
    // Asserted OUTSIDE the catch on purpose: a bare try/catch that only asserts on the error path
    // silently passes when nothing throws, which is the failure mode this repo has shipped before.
    assert.ok(didThrow, `loadBridgeConfig() must reject this config, but it returned ${JSON.stringify(returned)}`);
    return thrown;
  });
}

function main() {
  check('malformed JSON throws an Error whose cause is the original parse error', () => {
    const error = captureThrow(MALFORMED_JSON);
    assert.ok(error instanceof Error, 'loadBridgeConfig must throw an Error');
    assert.ok(
      error.cause !== undefined,
      'the thrown error must carry the original parse error as `cause` — without it the position ' +
        'of the bad character, the only thing that makes a malformed OPENAPI_BRIDGE_CONFIG ' +
        'debuggable, is destroyed at the throw site',
    );
    assert.ok(
      error.cause instanceof SyntaxError,
      `cause must be the SyntaxError JSON.parse threw, got ${Object.prototype.toString.call(error.cause)}`,
    );
  });

  check('the attached cause is the parse error verbatim, not a reconstruction', () => {
    // Proves the ORIGINAL object is what got attached: its message must match, character for
    // character, what JSON.parse throws for these exact bytes. A re-wrapped or re-worded stand-in
    // would drift from this and would not carry the original stack either.
    let expectedParseMessage;
    try {
      JSON.parse(MALFORMED_JSON);
      assert.fail('fixture is no longer malformed — this suite would be testing nothing');
    } catch (parseError) {
      expectedParseMessage = parseError.message;
    }

    const error = captureThrow(MALFORMED_JSON);
    assert.equal(
      error.cause.message,
      expectedParseMessage,
      'cause must be the parse error itself, carrying its own message and stack',
    );
    assert.equal(typeof error.cause.stack, 'string', 'the preserved cause must retain a stack');
  });

  check('the human-readable message survives alongside the cause', () => {
    // The other half of the bargain. Satisfying the lint rule by rethrowing the raw SyntaxError
    // would attach a cause and destroy the sentence that tells an operator WHICH env var is wrong.
    const error = captureThrow(MALFORMED_JSON);
    assert.match(
      error.message,
      /openapi-bridge: OPENAPI_BRIDGE_CONFIG is not valid JSON/,
      'the operator-facing message must still name the plugin and the env var',
    );
  });

  check('a schema violation carries the ZodError, with the path to the offending spec', () => {
    // Structured detail the rendered message cannot be relied on to expose: which entry of
    // `specs` failed. A spec with neither `url` nor `file` fails the refinement.
    const error = captureThrow(JSON.stringify({ specs: [{ apiId: 'petstore' }] }));
    assert.ok(
      error.cause !== undefined,
      'the validation failure must carry the ZodError as `cause`; without it, issues[].path — ' +
        'the only thing naming WHICH spec is wrong — is unreachable',
    );
    assert.ok(Array.isArray(error.cause.issues), 'cause must be a ZodError carrying `issues`');
    assert.deepEqual(
      error.cause.issues[0].path,
      ['specs', 0],
      'the preserved issue must point at the failing spec by index',
    );
    assert.match(
      error.message,
      /openapi-bridge: OPENAPI_BRIDGE_CONFIG failed validation/,
      'the operator-facing message must still name the plugin and the env var',
    );
  });

  check('a config with a bad spec type also preserves the ZodError path', () => {
    // A different violation (apiId missing entirely) to show the path is derived from the data
    // rather than hard-coded by the first case.
    const error = captureThrow(JSON.stringify({ specs: [{ url: 'https://example.invalid/o.json' }] }));
    assert.ok(Array.isArray(error.cause && error.cause.issues), 'cause must be the ZodError');
    assert.deepEqual(error.cause.issues[0].path, ['specs', 0, 'apiId']);
  });

  check('a well-formed config still loads, and an absent env var still means no specs', () => {
    // Guards against "fixing" the error path by making loadBridgeConfig throw more often.
    const loaded = withConfigEnv(
      JSON.stringify({ specs: [{ apiId: 'petstore', url: 'https://example.invalid/o.json' }] }),
      () => loadBridgeConfig(),
    );
    assert.equal(loaded.specs.length, 1);
    assert.equal(loaded.specs[0].apiId, 'petstore');

    assert.deepEqual(
      withConfigEnv(undefined, () => loadBridgeConfig()),
      { specs: [] },
    );
    assert.deepEqual(
      withConfigEnv('   ', () => loadBridgeConfig()),
      { specs: [] },
    );
  });

  if (failures > 0) {
    console.error(`FAIL test_openapi_bridge_config_errors (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log(
    'PASS test_openapi_bridge_config_errors (config failures keep the operator message AND the original error)',
  );
}

main();
