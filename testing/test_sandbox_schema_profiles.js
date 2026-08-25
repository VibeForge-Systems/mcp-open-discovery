'use strict';

// WHAT THE HOST IS WILLING TO RUN ON BEHALF OF A SCHEMA IT DID NOT WRITE.
//
// `src/sandbox/schema-bridge.ts` reconstitutes a zod shape from the JSON Schema a sandboxed child
// advertised, and part of that reconstitution used to be `new RegExp(node.pattern)` — a regex
// CHOSEN BY THE CHILD, compiled by the host, and run on the host's only thread during argument
// validation. The comment that justified it was not careless; it was a correct argument with an
// expiring precondition ("the plugin has always chosen the regex the host validates with"), true
// while every routed plugin is a first-party builtin and false for the untrusted tier
// docs/PLUGIN_SANDBOX_TIER3_DESIGN.md §4.6 designs.
//
// THE THING BEING PREVENTED, MEASURED BEFORE THE FIX:
//   z.object({q: z.string().regex(/^(a+)+$/)}).parse({q: 'a'.repeat(40) + '!'})
// did not return in 25 seconds and was killed at the timeout. Node's loop is single-threaded, so
// that is every session, every transport, /health and the shutdown handler — from a plugin needing
// no filesystem, no environment, no network and no write. Containment cannot prevent it, because
// nothing containment withholds is involved.
//
// NOTHING SELECTS `untrusted` TODAY. Every routed plugin is a first-party builtin, so this suite
// pins a MECHANISM WITH NO CALLER. That is deliberate — it lands before the tier it protects — and
// it is why half of the checks below exist to prove the DEFAULT profile did not move.
//
// THE HOSTILE HALF RUNS IN A CHILD PROCESS, ON PURPOSE. A wall-clock assertion made in-process
// against catastrophic backtracking does not FAIL when it regresses, it HANGS, and a suite that
// hangs reports nothing at all. Spawning the parse with a hard timeout turns the regression into an
// assertion failure with a message, which is the only form of evidence worth having.
//
// BINDS NOTHING. No port, no database. One short-lived child per hostile check.

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');

const { z } = require(path.join(REPO_ROOT, 'node_modules', 'zod'));
const { normalizeObjectSchema } = require(
  path.join(REPO_ROOT, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'cjs', 'server', 'zod-compat.js'),
);
const { toJsonSchemaCompat } = require(
  path.join(
    REPO_ROOT,
    'node_modules',
    '@modelcontextprotocol',
    'sdk',
    'dist',
    'cjs',
    'server',
    'zod-json-schema-compat.js',
  ),
);
const BRIDGE_PATH = path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'schema-bridge.js');
const { jsonSchemaToZodShape } = require(BRIDGE_PATH);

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

/** Exactly what the SDK does for tools/list. Anything else would be testing a different function. */
function render(shape) {
  return toJsonSchemaCompat(normalizeObjectSchema(shape), { strictUnions: true, pipeStrategy: 'input' });
}

/** The catastrophic case, as the child would advertise it. 41 characters is what was measured. */
const EVIL_PATTERN = '^(a+)+$';
const EVIL_ARGUMENT = `${'a'.repeat(40)}!`;
const EVIL_ADVERTISEMENT = {
  type: 'object',
  properties: { q: { type: 'string', pattern: EVIL_PATTERN } },
  required: ['q'],
};

/**
 * A schema whose deepest node sits at exactly `levels` of `convertNode` recursion.
 *
 * The counting matters and is easy to get off by one: the top-level SHAPE is depth 0, so `#/root`
 * is depth 1 and each `/child` below it is one more. `nestedTo(33)` therefore has one node past a
 * bound of 32, and `nestedTo(32)` has none.
 */
function nestedTo(levels) {
  let node = { type: 'string' };
  for (let i = 1; i < levels; i += 1) {
    node = { type: 'object', properties: { child: node }, required: ['child'] };
  }
  return { type: 'object', properties: { root: node }, required: ['root'] };
}

/** An argument shaped for `nestedTo(levels)`, carrying `leaf` at that same depth. */
function valueNestedTo(levels, leaf) {
  let value = leaf;
  for (let i = 1; i < levels; i += 1) {
    value = { child: value };
  }
  return { root: value };
}

/**
 * Convert under `profile` and parse `value` IN A CHILD, with a hard deadline.
 *
 * The child reports its own elapsed milliseconds so the measurement excludes ~50 ms of node
 * start-up, and the parent separately observes whether the child had to be killed. Both are needed:
 * elapsed time alone cannot be read from a process that never printed it.
 */
function parseInChild({ advertised, profile, value, deadlineMs }) {
  const script = `
    const { jsonSchemaToZodShape } = require(${JSON.stringify(BRIDGE_PATH)});
    const { z } = require(${JSON.stringify(path.join(REPO_ROOT, 'node_modules', 'zod'))});
    const shape = jsonSchemaToZodShape(${JSON.stringify(advertised)}, { profile: ${JSON.stringify(profile)} });
    const started = process.hrtime.bigint();
    const outcome = z.object(shape).safeParse(${JSON.stringify(value)});
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    process.stdout.write(JSON.stringify({ elapsedMs, success: outcome.success }));
  `;
  const result = spawnSync(process.execPath, ['-e', script], { timeout: deadlineMs, encoding: 'utf8' });
  if (result.signal || result.status !== 0) {
    return {
      completed: false,
      why: `child did not finish within ${deadlineMs} ms (signal=${result.signal}, status=${result.status})${
        result.stderr ? `: ${result.stderr.trim().split('\n').slice(-1)[0]}` : ''
      }`,
    };
  }
  return { completed: true, ...JSON.parse(result.stdout) };
}

function main() {
  check('a child-chosen catastrophic pattern cannot block the host under the untrusted profile', () => {
    // THE REGRESSION TEST. On the code this replaces, this child never prints and is killed at the
    // deadline; the assertion below then reports that rather than hanging the suite.
    const outcome = parseInChild({
      advertised: EVIL_ADVERTISEMENT,
      profile: 'untrusted',
      value: { q: EVIL_ARGUMENT },
      deadlineMs: 10_000,
    });
    assert.equal(
      outcome.completed,
      true,
      `a plugin-chosen regex is still running on the host event loop — ${outcome.why ?? ''}`,
    );
    assert.ok(
      outcome.elapsedMs < 50,
      `host-side validation of one 41-character argument took ${outcome.elapsedMs} ms; ` +
        'the pattern is still being compiled and run',
    );
    assert.equal(
      outcome.success,
      true,
      'the dropped constraint must degrade PERMISSIVELY — a host copy stricter than the plugin ' +
        'refuses valid calls at the wrong place, and the child is where the real schema lives',
    );
  });

  check('the trusted profile still compiles the pattern, so the control is not a vacuous pass', () => {
    // THE CONTROL ROW. Without it the check above passes just as well against a bridge that dropped
    // `pattern` for EVERYONE, or against one that stopped converting anything at all. Asserted
    // STRUCTURALLY, by rendering: actually running `^(a+)+$` under the trusted profile is the
    // 25-second hang this suite exists to prevent, and it must not appear inside the suite either.
    const trusted = render(jsonSchemaToZodShape(EVIL_ADVERTISEMENT, { profile: 'trusted' }));
    assert.equal(trusted.properties.q.pattern, EVIL_PATTERN, 'the trusted profile stopped carrying the pattern');
    const byDefault = render(jsonSchemaToZodShape(EVIL_ADVERTISEMENT));
    assert.equal(
      JSON.stringify(byDefault),
      JSON.stringify(trusted),
      'omitting the profile no longer means trusted — every existing caller just changed behaviour',
    );
  });

  check('the untrusted profile drops the pattern and NOTHING ELSE about the string', () => {
    // What the drop costs, asserted rather than claimed: one key out of the advertisement.
    // minLength, maxLength, format and description all still describe the tool.
    const advertised = render({
      q: z
        .string()
        .min(2)
        .max(8)
        .regex(/^[a-z]+$/)
        .describe('a word'),
      where: z.string().email(),
    });
    assert.equal(advertised.properties.q.pattern, '^[a-z]+$', 'the fixture no longer carries a pattern to drop');

    const notes = [];
    const untrusted = render(jsonSchemaToZodShape(advertised, { profile: 'untrusted', report: (n) => notes.push(n) }));

    const expected = JSON.parse(JSON.stringify(advertised));
    delete expected.properties.q.pattern;
    assert.equal(
      JSON.stringify(untrusted),
      JSON.stringify(expected),
      'the untrusted profile changed something other than the pattern it was asked to drop',
    );
    assert.equal(notes.length, 1, `exactly one degradation must be reported, saw ${JSON.stringify(notes)}`);
    assert.match(notes[0], /#\/q\b/, 'the note must name the property whose constraint the host stopped enforcing');
  });

  check('nesting that overflows the stack degrades under the untrusted profile instead', () => {
    // 5000 is comfortably past the depth at which the unbounded converter dies. The exact threshold
    // is ~1593 on Node 22.22.1 and it MOVES with whatever stack the call is made from, which is
    // itself the argument against a bound chosen near it.
    const notes = [];
    const shape = jsonSchemaToZodShape(nestedTo(5000), { profile: 'untrusted', report: (n) => notes.push(n) });
    assert.notEqual(shape, null, 'a deep schema must still register, not vanish');
    assert.equal(notes.length, 1, `exactly one truncation must be reported, saw ${notes.length}`);
    assert.match(notes[0], /nested deeper than 32/, 'the note must say what bound was hit');
    assert.match(notes[0], /^#\/root(\/child){32}:/, 'the note must name the node where conversion stopped');
    // Permissive at the cut, like every other degradation here: the subtree is accepted whole and
    // forwarded, and the child validates it against the plugin's real schema. The 33rd level is
    // where conversion stopped, so that is where an arbitrary value has to be accepted.
    const parsed = z.object(shape).safeParse(valueNestedTo(33, { anything: [1, 2] }));
    assert.equal(parsed.success, true, 'the truncated subtree must be accepted, not refused before the child sees it');
  });

  check('the trusted profile keeps its unbounded recursion, RangeError and all', () => {
    // NOT AN ENDORSEMENT — a pin. The trusted profile's contract is "byte-for-byte what it did
    // before", and what it did before at absurd depth was overflow the stack. That is bounded by
    // activatePluginCapabilities' catch (a failed activation, not a dead process) and it is a
    // first-party bundle's own bug when it happens. If this ever starts passing, the trusted
    // profile has quietly acquired the untrusted one's behaviour and this suite should say so.
    assert.throws(
      () => jsonSchemaToZodShape(nestedTo(5000), { profile: 'trusted' }),
      RangeError,
      'the trusted profile is no longer the unchanged pre-profile converter',
    );
    assert.equal(
      typeof jsonSchemaToZodShape(nestedTo(32), { profile: 'trusted' }),
      'object',
      'a schema at the untrusted bound must convert fine under either profile',
    );
  });

  check('the depth bound is nowhere near any schema this repository actually ships', () => {
    // THE CONTROL FOR THE BOUND. Measured across all 82 rendered input/output/prompt schemas of the
    // eleven builtin plugins, the deepest is 2 (`memory-cmdb/mcp_od_memory_set`). A fixture at that
    // depth, and one an order of magnitude past it, must convert with nothing reported at all — a
    // bound that reddened a real tool would be a worse bug than the one it fixes.
    for (const depth of [2, 4, 20, 32]) {
      const notes = [];
      const shape = jsonSchemaToZodShape(nestedTo(depth), { profile: 'untrusted', report: (n) => notes.push(n) });
      assert.notEqual(shape, null, `a schema nested ${depth} deep must convert`);
      assert.deepEqual(notes, [], `nothing at depth ${depth} may degrade, but: ${notes.join('; ')}`);
      assert.equal(
        z.object(shape).safeParse(valueNestedTo(depth, 'leaf')).success,
        true,
        `a valid argument at depth ${depth} must still parse`,
      );
    }
  });

  check('the untrusted profile is otherwise byte-identical to the trusted one', () => {
    // The whole measured zod surface of the shared-tier plugins, minus the one regex, must convert
    // the same under both profiles. This is what stops the untrusted profile from becoming a second
    // converter that drifts: it is allowed to differ in exactly the two ways above.
    const advertised = render({
      target: z.string().describe('what to read'),
      retries: z.number().int().min(1).max(5).optional(),
      mode: z.enum(['a', 'b']).default('a'),
      flags: z.array(z.string()).optional(),
      nested: z.object({ deep: z.boolean() }).optional(),
      either: z.union([z.string(), z.number()]).optional(),
      maybeMissing: z.string().nullable().optional(),
      anything: z.any().optional(),
      exact: z.literal('only').optional(),
      loose: z.object({ a: z.string() }).passthrough().optional(),
      bag: z.record(z.string()),
    });
    const notes = [];
    const untrusted = jsonSchemaToZodShape(advertised, { profile: 'untrusted', report: (n) => notes.push(n) });
    assert.deepEqual(
      notes,
      [],
      `nothing in the measured surface may degrade under untrusted, but: ${notes.join('; ')}`,
    );
    assert.equal(
      JSON.stringify(render(untrusted)),
      JSON.stringify(advertised),
      'an untrusted plugin would describe its tool differently from the way it declared it',
    );

    const sent = { target: 't', bag: { k: 'v' }, loose: { a: 'x', extra: 1 }, nested: { deep: true } };
    assert.deepEqual(
      z.object(untrusted).parse(sent),
      z.object(jsonSchemaToZodShape(advertised, { profile: 'trusted' })).parse(sent),
      'the two profiles forward different arguments to the child for a schema neither of them changes',
    );
  });

  if (failures > 0) {
    console.error(`FAIL test_sandbox_schema_profiles (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_sandbox_schema_profiles (a schema the host did not write cannot spend the host event loop)');
}

main();
