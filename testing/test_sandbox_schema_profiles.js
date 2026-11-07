'use strict';

// WHAT THE HOST IS WILLING TO RUN ON BEHALF OF A SCHEMA IT DID NOT WRITE.
//
// `src/sandbox/schema-bridge.ts` reconstitutes a zod shape from the JSON Schema a sandboxed child
// advertised, and part of that reconstitution used to be `new RegExp(node.pattern)` — a regex
// CHOSEN BY THE CHILD, compiled by the host, and run on the host's only thread during argument
// validation. The comment that justified it was not careless; it was a correct argument with an
// expiring precondition ("the plugin has always chosen the regex the host validates with"), true
// while every routed plugin is a first-party builtin and false for the untrusted tier
// docs/archive/PLUGIN_SANDBOX_TIER3_DESIGN.md §4.6 designs.
//
// THE THING BEING PREVENTED, MEASURED BEFORE THE FIX:
//   z.object({q: z.string().regex(/^(a+)+$/)}).parse({q: 'a'.repeat(40) + '!'})
// did not return in 25 seconds and was killed at the timeout. Node's loop is single-threaded, so
// that is every session, every transport, /health and the shutdown handler — from a plugin needing
// no filesystem, no environment, no network and no write. Containment cannot prevent it, because
// nothing containment withholds is involved.
//
// THE PATTERN WAS NOT THE ONLY WAY, AND THE FIRST VERSION OF THIS SUITE SAID IT WAS. It printed
// "a schema the host did not write cannot spend the host event loop" while a 965-byte advertisement
// — `amplified(3, 12)` below, entirely inside the depth bound and reporting nothing — cost the host
// THIRTEEN SECONDS of synchronous CPU under `untrusted`, and one copy more exhausted the heap and
// aborted the process outright. A bound on how DEEP the recursion goes is not a bound on how MUCH of
// it there is, because `convertNode`'s type-array rewrite re-converts a whole node once per entry in
// `type`. So there are now three mechanisms, not two, and each is pinned separately: no `pattern`
// compiled, depth bounded on all five recursion routes, and a budget on total nodes converted.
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
 * THE MEASURED AMPLIFIER, as small as it was when it was measured.
 *
 * `convertNode`'s type-array rewrite converts `{...node, type: entry}` once per entry, i.e. the
 * WHOLE node again, so `copies` duplicate entries multiply the cost of everything below them at
 * every one of `levels` levels. Every node here sits inside a depth bound of 32, so the depth
 * mechanism reports nothing and believes it succeeded.
 *
 * Measured against the converter before this was fixed, on Node 22.22.1:
 *   copies 3, levels 10   ->    817 bytes advertised,     900 ms of host CPU, 0 notes
 *   copies 3, levels 12   ->    965 bytes advertised,  13 326 ms of host CPU, 0 notes
 *   copies 4, levels 12   ->   1073 bytes advertised,  heap exhausted, process aborted (exit 134)
 */
function amplified(copies, levels) {
  let node = { type: 'string' };
  for (let i = 0; i < levels; i += 1) {
    node = { type: new Array(copies).fill('object'), properties: { c: node }, required: ['c'] };
  }
  return { type: 'object', properties: { root: node }, required: ['root'] };
}

/** A flat schema of `count` string properties: `count` nodes of `convertNode`, all at depth 1. */
function wideTo(count) {
  const properties = {};
  for (let i = 0; i < count; i += 1) {
    properties[`p${i}`] = { type: 'string' };
  }
  return { type: 'object', properties, required: [] };
}

/**
 * Convert under `profile` IN A CHILD, with a hard deadline, reporting the child's own elapsed ms.
 *
 * Same reasoning as `parseInChild` and the same shape of answer: a conversion that costs 13 seconds
 * of synchronous CPU — or exhausts the heap and aborts — cannot be asserted about in-process,
 * because the assertion never runs. The parent observes the kill; the child reports the time.
 */
function convertInChild({ advertised, profile, deadlineMs }) {
  const script = `
    const { jsonSchemaToZodShape } = require(${JSON.stringify(BRIDGE_PATH)});
    const notes = [];
    const advertised = ${JSON.stringify(advertised)};
    const started = process.hrtime.bigint();
    const shape = jsonSchemaToZodShape(advertised, { profile: ${JSON.stringify(profile)}, report: (n) => notes.push(n) });
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    process.stdout.write(JSON.stringify({ elapsedMs, registered: shape !== null, notes }));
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

  check('a kilobyte of hostile schema cannot spend the host event loop under EITHER profile', () => {
    // THE SECOND REGRESSION TEST, and the one the first version of this profile did not have. The
    // pattern check above and the depth check below were BOTH green against a 965-byte
    // advertisement that cost the host thirteen seconds of synchronous CPU and reported nothing —
    // a bound on how DEEP the recursion goes is not a bound on how MUCH of it there is.
    //
    // BOTH PROFILES, because the amplifier is the type-array rewrite and the fix for it — dropping
    // duplicate entries, which JSON Schema forbids anyway — is not gated on a profile. Asserting it
    // under `trusted` is the sharper of the two: trusted has no node budget to fall back on, so if
    // the de-duplication is ever removed there is nothing there to mask it. And `trusted` is the
    // profile every routed plugin in this tree actually gets, so this half is not hypothetical.
    //
    // In a child with a deadline for the same reason as the pattern check: against the converter
    // this replaces, the parent kills this child rather than reading a number from it, and one
    // copy more (`amplified(4, 12)`, 1073 bytes) aborted the whole process on heap exhaustion.
    for (const profile of ['untrusted', 'trusted']) {
      const outcome = convertInChild({ advertised: amplified(3, 12), profile, deadlineMs: 10_000 });
      assert.equal(
        outcome.completed,
        true,
        `under ${profile} a 965-byte advertisement is still spending the host event loop — ${outcome.why ?? ''}`,
      );
      assert.ok(
        outcome.elapsedMs < 500,
        `under ${profile} converting a 965-byte advertisement took ${outcome.elapsedMs} ms; the work ` +
          'is still multiplying with the nesting rather than being bounded',
      );
      // NOT MERELY FAST — CONVERTED IN FULL. Twelve duplicated levels are twelve levels once the
      // duplicates are dropped, which is well inside both bounds, so nothing here has any business
      // degrading. This is what pins the de-duplication itself: without it the untrusted profile
      // spends its whole node budget on this schema and says so, and the trusted profile does not
      // finish at all.
      assert.deepEqual(
        outcome.notes,
        [],
        `under ${profile} a schema that is small once its duplicate types are dropped still degraded: ` +
          `${(outcome.notes ?? []).join('; ')}`,
      );
      // THE CONTROL. Without it this passes just as well against a bridge that refused the schema,
      // or returned null, or stopped converting anything at all: the tool must still register.
      assert.equal(
        outcome.registered,
        true,
        `under ${profile} the hostile schema must still convert to a shape, not vanish or refuse`,
      );
    }

    // THE OTHER CONTROL ROW. A type array of DISTINCT entries must still become a union — a
    // "de-duplicate" that collapsed everything would pass everything above and quietly break
    // `z.string().nullable()` and every union of primitives the SDK's renderer spells this way.
    const union = render(
      jsonSchemaToZodShape(
        { type: 'object', properties: { q: { type: ['string', 'number'] } }, required: ['q'] },
        { profile: 'untrusted' },
      ),
    );
    assert.deepEqual(
      union.properties.q,
      { type: ['string', 'number'] },
      'a type array of distinct entries must still convert to a union of all of them',
    );
  });

  check('the node budget bounds how MUCH is converted, not only how deep', () => {
    // The mechanism the check above exercises end to end, pinned on its own so that a mutation to
    // the budget reddens something whether or not the de-duplication happens to also catch the case.
    // 1000 is the bound; the largest schema this repository ships is 12 nodes
    // (`credentials/mcp_od_credentials_add`), so nothing real is anywhere near it.
    const notes = [];
    const shape = jsonSchemaToZodShape(wideTo(2000), { profile: 'untrusted', report: (n) => notes.push(n) });
    assert.notEqual(shape, null, 'a wide schema must still register');
    assert.equal(Object.keys(shape).length, 2000, 'every property must still be advertised, degraded or not');
    assert.equal(notes.length, 1, `a spent budget must be reported ONCE, not once per node, saw ${notes.length}`);
    assert.match(notes[0], /more than 1000 schema nodes/, 'the note must say what bound was hit');
    assert.match(notes[0], /^#\/p\d+:/, 'the note must name the node where conversion stopped');
    // Permissive at the cut, like every other degradation here.
    assert.equal(
      z.object(shape).safeParse({ p0: 'a', p1500: { anything: true } }).success,
      true,
      'the un-converted properties must be accepted, not refused before the child sees them',
    );

    // TWO CONTROLS. The trusted profile has no budget at all, and nothing the size of a real schema
    // may trip the one the untrusted profile has.
    const trustedNotes = [];
    jsonSchemaToZodShape(wideTo(2000), { profile: 'trusted', report: (n) => trustedNotes.push(n) });
    assert.deepEqual(trustedNotes, [], `the trusted profile acquired a node budget: ${trustedNotes.join('; ')}`);
    const realisticNotes = [];
    jsonSchemaToZodShape(wideTo(12), { profile: 'untrusted', report: (n) => realisticNotes.push(n) });
    assert.deepEqual(
      realisticNotes,
      [],
      `the largest schema this repository ships must not degrade: ${realisticNotes.join('; ')}`,
    );
  });

  check('the depth bound holds on every recursion route, not just object properties', () => {
    // FIVE CALL SITES PASS `depth + 1` AND ONLY ONE OF THEM WAS ASSERTED. A future edit that drops
    // the increment at any of the other four would have reddened nothing. Each wrapper below nests
    // through one route; the pointer in the note is what says WHICH route did the truncating, so a
    // route that silently stopped being exercised cannot hide behind another route's note.
    const routes = {
      // `depth` per wrap is 1 for four of these and 2 for the type-array rewrite, which spends one
      // level on the synthetic union member and one on the property below it.
      items: { wrap: (n) => ({ type: 'array', items: n }), pointer: /^#\/root(\/items){32}:/ },
      anyOf: { wrap: (n) => ({ anyOf: [n] }), pointer: /^#\/root(\/0){32}:/ },
      allOf: { wrap: (n) => ({ allOf: [n] }), pointer: /^#\/root(\/allOf\/0){32}:/ },
      additionalProperties: {
        wrap: (n) => ({ type: 'object', additionalProperties: n }),
        pointer: /^#\/root(\/additionalProperties){32}:/,
      },
      typeArray: {
        wrap: (n) => ({ type: ['object', 'null'], properties: { c: n }, required: ['c'] }),
        pointer: /^#\/root(\/0\/c){16}:/,
      },
    };
    // ASSERT THE POPULATION BY NAME AGAINST A LITERAL, not against `Object.keys(routes).length`,
    // which is equal by construction and cannot notice that a route was deleted.
    assert.deepEqual(
      Object.keys(routes).sort(),
      ['additionalProperties', 'allOf', 'anyOf', 'items', 'typeArray'],
      'a recursion route stopped being covered',
    );

    for (const [name, route] of Object.entries(routes)) {
      let deep = { type: 'string' };
      for (let i = 0; i < 200; i += 1) {
        deep = route.wrap(deep);
      }
      const notes = [];
      const shape = jsonSchemaToZodShape(
        { type: 'object', properties: { root: deep }, required: ['root'] },
        { profile: 'untrusted', report: (n) => notes.push(n) },
      );
      assert.notEqual(shape, null, `a schema nested 200 deep through ${name} must still register`);
      assert.equal(notes.length, 1, `${name}: exactly one truncation must be reported, saw ${notes.length}`);
      assert.match(notes[0], /nested deeper than 32/, `${name}: the note must say what bound was hit`);
      assert.match(notes[0], route.pointer, `${name}: truncated at the wrong node — ${notes[0]}`);

      // THE CONTROL ROW FOR EACH ROUTE. Four wraps is well inside the bound, so a route that
      // reported no matter what — or a pointer regex that matched anything — fails here.
      let shallow = { type: 'string' };
      for (let i = 0; i < 4; i += 1) {
        shallow = route.wrap(shallow);
      }
      const shallowNotes = [];
      jsonSchemaToZodShape(
        { type: 'object', properties: { root: shallow }, required: ['root'] },
        { profile: 'untrusted', report: (n) => shallowNotes.push(n) },
      );
      assert.deepEqual(shallowNotes, [], `${name}: four levels must not degrade, but: ${shallowNotes.join('; ')}`);
    }
  });

  check('an unrecognised profile resolves to the STRICTER profile rather than failing open', () => {
    // `SchemaProfile` is a compile-time union, but the value is designed to arrive as
    // `CellPlan.schemaProfile` — persisted plan data. Indexing the profile table blind used to yield
    // `undefined`, so `maxDepth` was `undefined`, `depth > undefined` was false at every node, and
    // the bound was simply OFF: the same input that truncates cleanly under `untrusted` threw
    // `RangeError` under a profile name this build does not know.
    const notes = [];
    const shape = jsonSchemaToZodShape(nestedTo(5000), { profile: 'nonsense', report: (n) => notes.push(n) });
    assert.notEqual(shape, null, 'an unrecognised profile must still convert, not throw');
    assert.equal(
      notes.filter((note) => /unrecognised schema profile/.test(note)).length,
      1,
      `the unknown profile must be named exactly once, saw ${JSON.stringify(notes)}`,
    );
    assert.equal(
      notes.filter((note) => /nested deeper than 32/.test(note)).length,
      1,
      `the fallback must be the BOUNDED profile, saw ${JSON.stringify(notes)}`,
    );
    // THE CONTROL. A profile this build DOES know must not be reported as unrecognised — otherwise
    // the assertion above passes against a bridge that complains about everything.
    for (const profile of ['trusted', 'untrusted', undefined]) {
      const known = [];
      try {
        jsonSchemaToZodShape(nestedTo(4), { profile, report: (n) => known.push(n) });
      } catch (error) {
        assert.fail(`profile ${String(profile)} must convert a shallow schema: ${error.message}`);
      }
      assert.deepEqual(known, [], `profile ${String(profile)} was reported as unrecognised: ${known.join('; ')}`);
    }
  });

  check('nesting that overflows the stack degrades under the untrusted profile instead', () => {
    // 5000 is far past the bound of 32 and that is all this check needs of it. The depth at which
    // the UNBOUNDED converter dies is a range rather than a number — see `UNTRUSTED_MAX_DEPTH` and
    // the check below — which is itself the argument against a bound chosen near it.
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
    //
    // 20000 RATHER THAN 5000, AND THE DIFFERENCE IS NOT PADDING. Binary-searching the threshold in
    // one process on Node 22.22.1 gives 1718 for the first, cold search and 5844 for the same
    // search repeated once V8 has optimised `convertNode` and its frames have shrunk. 5000 sits
    // INSIDE that spread, so a pin at 5000 asserts something that depends on how much converting
    // the checks above happened to do first — green today, red the day a check is added ahead of
    // it. 20000 is past the whole measured range.
    assert.throws(
      () => jsonSchemaToZodShape(nestedTo(20000), { profile: 'trusted' }),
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
  // WHAT THIS SUITE PROVES, AND NOT ONE WORD MORE. It used to print "a schema the host did not
  // write cannot spend the host event loop" — the headline property, stated as established, while a
  // 965-byte advertisement cost thirteen seconds under the very profile that line was about. The
  // mechanisms below are the ones that are pinned; the general property is not claimed, because a
  // converter is not proved safe by the hazards somebody thought to enumerate.
  console.log(
    'PASS test_sandbox_schema_profiles (under untrusted: no child-chosen pattern is compiled, ' +
      'nesting is bounded on every route, and total conversion work is budgeted)',
  );
}

main();
