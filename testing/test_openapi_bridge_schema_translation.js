'use strict';

// PORTED from the un-versioned openapi-bridge Phase 1 snapshot (test/schema-translator.test.ts,
// 18 vitest tests). The snapshot's test evidence lived outside version control; this suite brings
// the assertions — not the vitest files — into the host tree, on plain node assert.
//
// What it pins: the translator is where an OpenAPI spec becomes the zod validators that gate
// every dynamic tool's arguments. A regression here does not crash anything — it silently
// LOOSENS or TIGHTENS validation on every spec-derived tool at once. Two properties matter most:
//
//   - fidelity: integer means int (1.5 refused), enums constrain, required[] is honored in
//     nested objects, anyOf/allOf compose — so bad arguments are refused BEFORE a network call;
//   - degradation, not failure: a lingering $ref or an unknown type maps to z.any() rather than
//     throwing, so one odd corner of a spec never takes down tool registration for the rest.
//
// And two structural contracts of buildInputShape: path params are FORCED required regardless of
// the spec's declared flag (an optional path param would interpolate 'undefined' into a URL), and
// the result is a raw ZodRawShape — NOT a ZodObject — because that is the shape registerTool
// expects; wrapping it would nest the schema one level too deep and break every generated tool.

const assert = require('node:assert/strict');
const path = require('node:path');
const { z } = require('zod');

const REPO_ROOT = path.resolve(__dirname, '..');
const { jsonSchemaToZod, buildInputShape } = require(
  path.join(REPO_ROOT, 'dist-ts', 'plugins', 'src', 'openapi-bridge', 'src', 'schema-translator.js'),
);

/** Minimal ParsedOperation factory, mirroring the snapshot's op() helper. */
function op(partial) {
  return { apiId: 'test', method: 'GET', path: '/x', parameters: [], ...partial };
}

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

function main() {
  // --- jsonSchemaToZod: scalar mapping ---

  check('maps integer to an int-constrained number', () => {
    const zt = jsonSchemaToZod({ type: 'integer' });
    assert.equal(zt.safeParse(5).success, true);
    assert.equal(zt.safeParse(1.5).success, false, 'integer must refuse a non-int number');
    assert.equal(zt.safeParse('5').success, false, 'integer must refuse a numeric string');
  });

  check('maps number to a float-tolerant number', () => {
    const zt = jsonSchemaToZod({ type: 'number' });
    assert.equal(zt.safeParse(1.5).success, true);
    assert.equal(zt.safeParse('x').success, false);
  });

  check('maps boolean strictly', () => {
    const zt = jsonSchemaToZod({ type: 'boolean' });
    assert.equal(zt.safeParse(true).success, true);
    assert.equal(zt.safeParse('true').success, false, "boolean must refuse the string 'true'");
  });

  check('maps string with date format via regex', () => {
    const zt = jsonSchemaToZod({ type: 'string', format: 'date' });
    assert.equal(zt.safeParse('2026-07-18').success, true);
    assert.equal(zt.safeParse('18/07/2026').success, false);
  });

  check('maps string with date-time format', () => {
    const zt = jsonSchemaToZod({ type: 'string', format: 'date-time' });
    assert.equal(zt.safeParse('2026-07-18T12:00:00Z').success, true);
    assert.equal(zt.safeParse('not-a-date').success, false);
  });

  // --- jsonSchemaToZod: enums ---

  check('maps a string enum to an enum validator', () => {
    const zt = jsonSchemaToZod({ type: 'string', enum: ['available', 'pending', 'sold'] });
    assert.equal(zt.safeParse('pending').success, true);
    assert.equal(zt.safeParse('unknown').success, false, 'a value outside the enum must be refused');
  });

  check('maps a non-string enum to a union of literals', () => {
    const zt = jsonSchemaToZod({ enum: [1, 2, 3] });
    assert.equal(zt.safeParse(2).success, true);
    assert.equal(zt.safeParse(4).success, false);
  });

  // --- jsonSchemaToZod: composites ---

  check('maps an array of strings', () => {
    const zt = jsonSchemaToZod({ type: 'array', items: { type: 'string' } });
    assert.equal(zt.safeParse(['a', 'b']).success, true);
    assert.equal(zt.safeParse(['a', 1]).success, false);
    assert.equal(zt.safeParse('a').success, false, 'a bare string is not an array');
  });

  check('maps an array with no items to array of any', () => {
    const zt = jsonSchemaToZod({ type: 'array' });
    assert.equal(zt.safeParse([1, 'x', true]).success, true);
  });

  check('maps a nested object honoring required[]', () => {
    const zt = jsonSchemaToZod({
      type: 'object',
      properties: {
        name: { type: 'string' },
        address: {
          type: 'object',
          properties: { city: { type: 'string' }, zip: { type: 'string' } },
          required: ['city'],
        },
      },
      required: ['name'],
    });
    assert.equal(zt.safeParse({ name: 'a', address: { city: 'Springfield' } }).success, true);
    assert.equal(zt.safeParse({ address: { city: 'Springfield' } }).success, false, 'missing required name');
    assert.equal(zt.safeParse({ name: 'a', address: { zip: '00000' } }).success, false, 'missing nested required city');
    assert.equal(zt.safeParse({ name: 'a' }).success, true, 'address itself is optional');
  });

  check('maps anyOf to a union', () => {
    const zt = jsonSchemaToZod({ anyOf: [{ type: 'string' }, { type: 'integer' }] });
    assert.equal(zt.safeParse('x').success, true);
    assert.equal(zt.safeParse(3).success, true);
    assert.equal(zt.safeParse(true).success, false);
  });

  check('maps allOf to an intersection of object constraints', () => {
    const zt = jsonSchemaToZod({
      allOf: [
        { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
        { type: 'object', properties: { b: { type: 'integer' } }, required: ['b'] },
      ],
    });
    assert.equal(zt.safeParse({ a: 'x', b: 1 }).success, true);
    assert.equal(zt.safeParse({ a: 'x' }).success, false, 'allOf must require both halves');
  });

  check('degrades a lingering $ref and unknown types to accept-anything', () => {
    // Degradation, not failure: one odd corner of a spec must never break registration.
    assert.equal(jsonSchemaToZod({ $ref: '#/components/schemas/Pet' }).safeParse({ any: 1 }).success, true);
    assert.equal(jsonSchemaToZod({}).safeParse('anything').success, true);
  });

  // --- buildInputShape ---

  check('handles path + query + header params with required/optional semantics', () => {
    const operation = op({
      operationId: 'getPetById',
      parameters: [
        { name: 'petId', location: 'path', required: false, schema: { type: 'integer' }, description: 'Pet id' },
        {
          name: 'status',
          location: 'query',
          required: false,
          schema: { type: 'string', enum: ['available', 'pending', 'sold'] },
        },
        { name: 'X-Trace', location: 'header', required: false, schema: { type: 'string' } },
      ],
    });
    const schema = z.object(buildInputShape(operation));

    // Valid: path present, optional query/header omitted.
    assert.equal(schema.safeParse({ petId: 5 }).success, true);
    assert.equal(schema.safeParse({ petId: 5, status: 'available', 'X-Trace': 'abc' }).success, true);

    // Path param is always required even though required:false was declared.
    assert.equal(
      schema.safeParse({ status: 'available' }).success,
      false,
      'a path param must be required even when the spec declares required:false',
    );

    // Enum + integer type enforcement.
    assert.equal(schema.safeParse({ petId: 5, status: 'nope' }).success, false);
    assert.equal(schema.safeParse({ petId: 'x' }).success, false);
  });

  check('carries the param description onto the field', () => {
    const shape = buildInputShape(
      op({
        parameters: [
          { name: 'petId', location: 'path', required: true, schema: { type: 'integer' }, description: 'The pet id' },
        ],
      }),
    );
    assert.equal(shape.petId.description, 'The pet id');
  });

  check('maps a required request body under _body', () => {
    const operation = op({
      operationId: 'createPet',
      method: 'POST',
      path: '/pet',
      parameters: [{ name: 'id', location: 'path', required: true, schema: { type: 'integer' } }],
      requestBodySchema: {
        type: 'object',
        properties: { name: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } },
        required: ['name'],
      },
      requestBodyRequired: true,
    });
    const schema = z.object(buildInputShape(operation));

    assert.equal(schema.safeParse({ id: 1, _body: { name: 'Rex', tags: ['dog'] } }).success, true);
    assert.equal(schema.safeParse({ id: 1, _body: { tags: ['dog'] } }).success, false, 'missing required body field');
    assert.equal(schema.safeParse({ id: 1 }).success, false, 'a required body must not be omittable');
  });

  check('makes an optional request body genuinely optional', () => {
    const operation = op({
      method: 'POST',
      requestBodySchema: { type: 'object', properties: { note: { type: 'string' } } },
      requestBodyRequired: false,
    });
    const schema = z.object(buildInputShape(operation));
    assert.equal(schema.safeParse({}).success, true, 'an optional body must be omittable');
    assert.equal(schema.safeParse({ _body: { note: 'hi' } }).success, true);
  });

  check('returns a raw shape object, not a ZodObject', () => {
    const shape = buildInputShape(
      op({ parameters: [{ name: 'q', location: 'query', required: true, schema: { type: 'string' } }] }),
    );
    assert.equal(
      shape instanceof z.ZodObject,
      false,
      'buildInputShape must return a raw ZodRawShape — registerTool wraps it itself, and a ' +
        'pre-wrapped ZodObject would nest every generated tool schema one level too deep',
    );
    assert.equal(shape.q instanceof z.ZodString, true, 'each field must be a live zod validator');
  });

  if (failures > 0) {
    console.error(`FAIL test_openapi_bridge_schema_translation (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log(
    'PASS test_openapi_bridge_schema_translation (spec schemas become the validators that actually gate arguments)',
  );
}

main();
