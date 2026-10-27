'use strict';

// THE HOST'S COPY OF A SANDBOXED PLUGIN'S INPUT SCHEMA.
//
// docs/PLUGIN_SANDBOX_DESIGN.md §10 question 1: a zod object is a live object graph, so what
// crosses the boundary is JSON Schema — and `McpServer` does not accept JSON Schema at
// registration. The host has to reconstitute a zod shape or it cannot register the proxied tool at
// all. This suite pins what that reconstitution is allowed to get wrong.
//
// THE CORRECTNESS DEFINITION IS THE SDK'S OWN RENDERER, NOT A HAND-WRITTEN EXPECTATION. A client
// sees a proxied tool through `tools/list`, which re-renders the host's zod schema back to JSON
// Schema with the same converter the child used. So "correct" means: render a zod shape, convert
// the result back, render again, and get the SAME BYTES. Anything else is the host describing a
// sandboxed tool differently from how the plugin declared it — and, worse, validating against that
// difference before the call ever reaches the child.
//
// THE SUBSET IS MEASURED. Across the five shared-tier plugins the zod surface in use is string,
// number, boolean, enum, array, object, union, literal, any and intersection, with .describe(),
// .optional(), .default(), .min(), .max(), .int(), .regex(), .nullable() and .passthrough(). The
// round-trip fixture below is that list; it is not a sample of what seemed likely.
//
// PERMISSIVE, NOT STRICT, WHERE IT DOES NOT UNDERSTAND. The child re-validates every call against
// the plugin's real zod schema (pinned in test_sandbox_child_ipc.js), so the host's copy is not the
// enforcement. A host copy STRICTER than the plugin's own schema is the dangerous direction: it
// refuses valid calls before they reach the child, and the refusal names the wrong culprit.
//
// BINDS NOTHING. Pure functions, no subprocess, no port.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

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
const { jsonSchemaToZodShape } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'schema-bridge.js'));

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

/** The measured zod surface of the five shared-tier plugins, in one shape. */
const MEASURED_SURFACE = {
  target: z.string().describe('what to read'),
  retries: z.number().int().min(1).max(5).optional(),
  mode: z.enum(['a', 'b']).default('a'),
  flags: z.array(z.string()).optional(),
  nested: z.object({ deep: z.boolean() }).optional(),
  either: z.union([z.string(), z.number()]).optional(),
  maybeMissing: z.string().nullable().optional(),
  anything: z.any().optional(),
  matches: z
    .string()
    .regex(/^[a-z]+$/)
    .optional(),
  exact: z.literal('only').optional(),
  loose: z.object({ a: z.string() }).passthrough().optional(),
};

function main() {
  check('the whole measured zod surface round-trips to identical JSON Schema', () => {
    const advertised = render(MEASURED_SURFACE);
    const notes = [];
    const rebuilt = jsonSchemaToZodShape(advertised, (note) => notes.push(note));
    assert.deepEqual(notes, [], `nothing in the measured surface should degrade, but: ${notes.join('; ')}`);
    assert.deepEqual(
      render(rebuilt),
      advertised,
      'a proxied tool would describe itself to a client differently from how the plugin declared it',
    );
  });

  check('the round trip is over the BYTES, not just the parsed shape', () => {
    // deepEqual on two objects can pass while key order differs, and a client diffing two servers'
    // tools/list output sees the bytes. Cheap to assert, and it is the artefact that actually ships.
    const advertised = render(MEASURED_SURFACE);
    assert.equal(JSON.stringify(render(jsonSchemaToZodShape(advertised))), JSON.stringify(advertised));
  });

  check("a format's own pattern is the format's: one pattern back, and nothing reported, under either profile", () => {
    // zod 4 renders .email(), .uuid() and .datetime() as `format` PLUS a `pattern` holding zod's own
    // regex for it; zod 3 rendered the format alone. Read as an author's regex as well, that pattern
    // came back under `trusted` as allOf:[{pattern},{pattern}] beside the format, and under
    // `untrusted` was reported as a dropped constraint the format still enforces.
    const advertised = render({
      mail: z.string().email(),
      id: z.string().uuid(),
      when: z.string().datetime(),
      link: z.string().url(),
    });
    assert.equal(typeof advertised.properties.mail.pattern, 'string', 'the fixture no longer renders a format pattern');
    for (const profile of ['trusted', 'untrusted']) {
      const notes = [];
      const rebuilt = render(jsonSchemaToZodShape(advertised, { profile, report: (note) => notes.push(note) }));
      assert.equal(
        JSON.stringify(rebuilt),
        JSON.stringify(advertised),
        `${profile}: the copy describes itself differently`,
      );
      assert.deepEqual(notes, [], `${profile}: nothing was dropped, but: ${notes.join('; ')}`);
    }
  });

  check('the host APPLIES a declared default before forwarding, rather than dropping the key', () => {
    // A property carrying `default` is already absent from `required`, so it LOOKS like an ordinary
    // optional one — and treating it as one is invisible in the rendered schema. `.default(x)` and
    // `.default(x).optional()` render byte-identically; they differ only in what the host actually
    // sends. The SDK forwards the PARSED arguments to the handler, so the second form forwards a
    // call with the key missing and the plugin's declared default silently not applied.
    const advertised = render({ mode: z.enum(['a', 'b']).default('a') });
    const shape = jsonSchemaToZodShape(advertised);
    assert.deepEqual(
      z.object(shape).parse({}),
      { mode: 'a' },
      'the host dropped a defaulted key instead of filling it in, so the child is called with different arguments',
    );
    const rebuilt = render(shape);
    assert.equal(rebuilt.properties.mode.default, 'a');
    assert.deepEqual(rebuilt.required, undefined);
  });

  check('an optional property is still optional after the round trip', () => {
    const advertised = render({ needed: z.string(), spare: z.string().optional() });
    assert.deepEqual(advertised.required, ['needed']);
    assert.deepEqual(render(jsonSchemaToZodShape(advertised)).required, ['needed']);
  });

  check('an unrecognised keyword degrades PERMISSIVELY, and says so', () => {
    // The host copy is not the enforcement; the child re-validates. So an unconvertible node must
    // accept the value and let it through, never reject it before it reaches the plugin's own
    // schema. It must also be reported: an operator told a tool is imprecise needs to know which.
    const notes = [];
    const shape = jsonSchemaToZodShape(
      {
        type: 'object',
        properties: { weird: { type: 'geometry', coordinates: true } },
        required: ['weird'],
      },
      (note) => notes.push(note),
    );
    assert.equal(notes.length, 1, `expected exactly one degradation note, saw ${JSON.stringify(notes)}`);
    assert.match(notes[0], /weird/, 'the note must name the property that degraded');
    const parsed = z.object(shape).safeParse({ weird: { anything: [1, 2, 3] } });
    assert.equal(parsed.success, true, 'a host copy stricter than the plugin refuses valid calls at the wrong place');
  });

  check('a tool with no properties yields null, never an empty shape', () => {
    // NOT TIDINESS. `normalizeObjectSchema({})` returns undefined — an empty raw shape is the one
    // input the SDK refuses to recognise as a shape — and validateToolInput then tries to safeParse
    // the bare object, so every call to that tool dies inside the SDK. null means "register no
    // input schema", which is what a tool with no arguments is.
    assert.equal(normalizeObjectSchema({}), undefined, 'the SDK behaviour this guard exists for has changed');
    assert.equal(jsonSchemaToZodShape({ type: 'object', properties: {}, additionalProperties: false }), null);
    assert.equal(jsonSchemaToZodShape(undefined), null);
  });

  check('raw JSON Schema is still unusable at registration, which is why this module exists', () => {
    // The whole justification, pinned against WHATEVER SDK IS INSTALLED rather than asserted in a
    // comment. It is measured on both versions this branch has had to care about and it got
    // stronger, not weaker: 1.26 silently fails to normalise raw JSON Schema and then safeParses a
    // non-schema, while 1.30's `zod-compat.d.ts` narrows the registration surface to
    // `AnySchema = z3.ZodTypeAny | z4.$ZodType` and makes it a compile error. If a future SDK
    // starts accepting JSON Schema directly, this fails and the converter can be deleted.
    assert.equal(
      normalizeObjectSchema({ type: 'object', properties: { a: { type: 'string' } } }),
      undefined,
      'the SDK now understands raw JSON Schema — the host no longer needs to reconstitute zod',
    );
  });

  check('json-schema-to-zod returns SOURCE TEXT, which is why the ratified answer was not followed', () => {
    // THE REASON, MEASURED RATHER THAN ASSERTED IN A COMMENT. §10 question 1 was ratified as "the
    // host promotes json-schema-to-zod and converts at replay". The package is a CODE GENERATOR:
    // the call below returns the STRING `z.object({…})`, so following the ratification means the
    // host running `new Function` over text derived from data the sandboxed child sent — the
    // container evaluating the output of the thing it contains.
    //
    // This is the pin that decides the question either way. If the package ever grows an API that
    // returns a schema instead of source text, this fails, and src/sandbox/schema-bridge.ts can be
    // deleted in favour of the ratified answer.
    const { jsonSchemaToZod } = require(path.join(REPO_ROOT, 'node_modules', 'json-schema-to-zod'));
    const generated = jsonSchemaToZod({ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] });
    assert.equal(
      typeof generated,
      'string',
      'json-schema-to-zod no longer generates source; the ratified answer is now usable without eval',
    );
    assert.match(generated, /^z\.object\(/, 'the returned text is zod source, which only runs through eval');
  });

  check('a MAP argument (z.record) survives the round trip, in both the schema and the DATA', () => {
    // THE DEFECT THIS PINS, AND IT WAS SILENT IN BOTH DIRECTIONS. `additionalProperties` has three
    // readings — `true`, `false`/absent, and a SCHEMA — and the converter tested only for `true`.
    // A schema-valued `additionalProperties`, which is exactly how `z.record(v)` renders, matched
    // neither arm and fell through to `z.object({})`. Measured consequences, both of them wrong in
    // the STRICTER direction this module's header forbids: tools/list advertised
    // `{"type":"object","properties":{},"additionalProperties":false}` where the in-process source
    // advertised `{"type":"object","additionalProperties":{"type":"string"}}`, and every key of the
    // argument was DELETED by strip semantics before the call reached the plugin — a client sending
    // `{bag:{k:'v'}}` had the routed handler receive `{bag:{}}`. No report() fired either, so
    // nothing anywhere said so.
    //
    // Both halves are asserted because either alone would have passed at some point: a converter
    // that made the schema right but parsed to `{}` would still lose the caller's data.
    const surface = {
      bag: z.record(z.string()),
      deep: z.record(z.object({ n: z.number() })),
      mixed: z.object({ a: z.string() }).catchall(z.number()),
    };
    const advertised = render(surface);
    const notes = [];
    const rebuilt = jsonSchemaToZodShape(advertised, (note) => notes.push(note));
    assert.deepEqual(notes, [], `a map argument must not degrade, but: ${notes.join('; ')}`);
    assert.deepEqual(
      render(rebuilt),
      advertised,
      'the routed tool advertises a different input schema than the identical source does in-process',
    );

    const sent = { bag: { k: 'v', k2: 'v2' }, deep: { inner: { n: 1 } }, mixed: { a: 'x', b: 2 } };
    const throughHost = z.object(surface).parse(sent);
    const throughBridge = z.object(rebuilt).parse(sent);
    assert.deepEqual(
      throughBridge,
      throughHost,
      'the reconstituted schema silently dropped argument keys the plugin would have received',
    );
    assert.deepEqual(throughBridge, sent, 'a map argument must arrive at the plugin whole');
  });

  check('a strict object still strips, so the record fix did not make the converter permissive', () => {
    // The negative control for the check above. `additionalProperties:false` and an absent
    // `additionalProperties` must both keep their strip semantics; widening them would be the
    // opposite mistake and would let a routed tool accept arguments the in-process one refuses.
    const strict = jsonSchemaToZodShape({
      type: 'object',
      properties: { q: { type: 'string' } },
      required: ['q'],
      additionalProperties: false,
    });
    assert.deepEqual(z.object(strict).parse({ q: 'a', extra: 1 }), { q: 'a' });

    const open = jsonSchemaToZodShape({
      type: 'object',
      properties: { q: { type: 'object', additionalProperties: true } },
      required: ['q'],
    });
    assert.deepEqual(z.object(open).parse({ q: { anything: 1 } }), { q: { anything: 1 } });
  });

  check('the converter does not evaluate anything the child sent', () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'src', 'sandbox', 'schema-bridge.ts'), 'utf8');
    const code = source
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('*') && !line.trimStart().startsWith('//'))
      .join('\n');
    assert.doesNotMatch(code, /new Function\s*\(/, 'the host must not build code from child-supplied data');
    assert.doesNotMatch(code, /\beval\s*\(/, 'the host must not eval child-supplied data');
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(
      manifest.dependencies['json-schema-to-zod'],
      undefined,
      'json-schema-to-zod is a code generator; promoting it to a runtime dependency is a decision, not a fix',
    );
  });

  if (failures > 0) {
    console.error(`FAIL test_sandbox_schema_bridge (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_sandbox_schema_bridge (the host describes a proxied tool exactly as its plugin declared it)');
}

main();
