'use strict';

// PORTED from the un-versioned openapi-bridge Phase 1 snapshot (test/spec-loader.test.ts, 8
// vitest tests). The snapshot's test evidence lived outside version control; this suite brings
// the assertions — not the vitest files — into the host tree, on plain node assert.
//
// What it pins: loadSpec() is the plugin's entire ingestion path. Every registered tool is
// downstream of it, so a quiet normalization regression here (a dropped path-level parameter, a
// $ref left unresolved, a filter that stops filtering) surfaces later as a WRONG TOOL SCHEMA at
// activation with nothing pointing back at the loader. These checks fail at the loader instead:
//
//   - operations are enumerated and normalized (method upper-cased, template path kept verbatim);
//   - servers[0].url is the derived baseUrl, and an explicit spec.baseUrl overrides it;
//   - path-level parameters are inherited by operations, and path params are FORCED required;
//   - a local $ref request body is resolved to the concrete schema, with no $ref remaining;
//   - include/exclude/tag filters select exactly the operations they name;
//   - YAML input and external/remote $refs are rejected with the exact Phase 1 messages;
//   - a spec with neither url nor file throws rather than silently loading nothing.
//
// The pinned document is written to a temp dir at runtime, exactly as the snapshot did —
// SYNTHETIC throughout: no real hostname or path appears in this file.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const { loadSpec } = require(
  path.join(REPO_ROOT, 'dist-ts', 'plugins', 'src', 'openapi-bridge', 'src', 'spec-loader.js'),
);

// A small pinned OpenAPI 3.0 document: three operations, one path-level parameter,
// and a $ref from a request body into components/schemas. Mirrors the snapshot's PINNED_DOC.
const PINNED_DOC = {
  openapi: '3.0.0',
  info: { title: 'Pinned Pet API', version: '1.0.0' },
  servers: [{ url: 'https://api.example.invalid/v1' }],
  paths: {
    '/pets': {
      get: {
        operationId: 'listPets',
        summary: 'List all pets',
        tags: ['pets'],
        parameters: [{ name: 'limit', in: 'query', required: false, schema: { type: 'integer' } }],
      },
      post: {
        operationId: 'createPet',
        summary: 'Create a pet',
        tags: ['pets'],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/Pet' },
            },
          },
        },
      },
    },
    '/pets/{petId}': {
      // Path-level parameter shared by all methods on this path. DELIBERATELY declared
      // required:false (the snapshot's doc said true): the loader must force path params
      // required, and with true in the document that assertion passed both ways — the
      // output's `true` could not be traced to the forcing rule. With false here it can.
      parameters: [{ name: 'petId', in: 'path', required: false, schema: { type: 'string' } }],
      get: {
        operationId: 'getPetById',
        summary: 'Get a pet by id',
        tags: ['pets', 'detail'],
      },
    },
  },
  components: {
    schemas: {
      Pet: {
        type: 'object',
        required: ['name'],
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
        },
      },
    },
  },
};

let failures = 0;
function check(label, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log(`  ok ${label}`);
    })
    .catch((error) => {
      failures += 1;
      console.error(`  FAIL ${label}: ${error.message}`);
    });
}

/** Assert an async fn rejects, and return the error — loud when it resolves instead. */
async function captureRejection(promise, label) {
  let thrown;
  let resolved;
  let didThrow = false;
  try {
    resolved = await promise;
  } catch (error) {
    didThrow = true;
    thrown = error;
  }
  // Asserted OUTSIDE the catch on purpose: a bare try/catch that only asserts on the error path
  // silently passes when nothing throws.
  assert.ok(didThrow, `${label} must reject, but it resolved with ${JSON.stringify(resolved)}`);
  return thrown;
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-spec-loader-'));
  const pinnedFile = path.join(tempDir, 'pinned.json');
  fs.writeFileSync(pinnedFile, JSON.stringify(PINNED_DOC), 'utf8');

  try {
    await check('loads and normalizes all operations from a JSON file', async () => {
      const loaded = await loadSpec({ apiId: 'petstore', file: pinnedFile });
      assert.equal(loaded.apiId, 'petstore');
      // servers[0].url is absolute -> used verbatim as baseUrl.
      assert.equal(loaded.baseUrl, 'https://api.example.invalid/v1');
      // listPets + createPet + getPetById = 3 operations.
      assert.equal(loaded.operations.length, 3, 'listPets + createPet + getPetById = 3 operations');
    });

    await check('normalizes method and path, and merges path-level parameters', async () => {
      const loaded = await loadSpec({ apiId: 'petstore', file: pinnedFile });
      const getById = loaded.operations.find((op) => op.operationId === 'getPetById');
      assert.ok(getById, 'getPetById must be enumerated');
      assert.equal(getById.method, 'GET', 'method must be normalized to upper case');
      assert.equal(getById.path, '/pets/{petId}', 'the template path must be kept verbatim');

      // The path-level petId param is inherited by the operation.
      assert.equal(getById.parameters.length, 1, 'the path-level petId param must be inherited');
      const petId = getById.parameters[0];
      assert.equal(petId.name, 'petId');
      assert.equal(petId.location, 'path');
      // Path params are always required — the document declares required:false, so a true
      // here can ONLY come from the loader's forcing rule.
      assert.equal(petId.required, true, 'path params must be forced required even when the doc says false');
      assert.deepEqual(petId.schema, { type: 'string' });
    });

    await check('resolves a $ref request body into a concrete schema', async () => {
      const loaded = await loadSpec({ apiId: 'petstore', file: pinnedFile });
      const createPet = loaded.operations.find((op) => op.operationId === 'createPet');
      assert.ok(createPet, 'createPet must be enumerated');
      assert.equal(createPet.requestBodyRequired, true);

      // The $ref must be replaced by the concrete Pet schema (no $ref left).
      const schema = createPet.requestBodySchema;
      assert.ok(schema, 'the request body schema must survive normalization');
      assert.equal(schema.$ref, undefined, 'no $ref may remain after resolution');
      assert.equal(schema.type, 'object');
      assert.deepEqual(schema.properties.name, { type: 'string' });
      assert.deepEqual(schema.required, ['name']);
    });

    await check('applies include/exclude/tag filters', async () => {
      const included = await loadSpec({ apiId: 'petstore', file: pinnedFile, include: ['listPets'] });
      assert.deepEqual(
        included.operations.map((o) => o.operationId),
        ['listPets'],
        'include must select exactly the named operation',
      );

      const excluded = await loadSpec({ apiId: 'petstore', file: pinnedFile, exclude: ['createPet'] });
      assert.deepEqual(
        excluded.operations.map((o) => o.operationId).sort(),
        ['getPetById', 'listPets'],
        'exclude must drop exactly the named operation',
      );

      const tagged = await loadSpec({ apiId: 'petstore', file: pinnedFile, tags: ['detail'] });
      assert.deepEqual(
        tagged.operations.map((o) => o.operationId),
        ['getPetById'],
        'a tag filter must keep only operations carrying the tag',
      );
    });

    await check('honors an explicit baseUrl override', async () => {
      const loaded = await loadSpec({
        apiId: 'petstore',
        file: pinnedFile,
        baseUrl: 'https://override.example.invalid',
      });
      assert.equal(loaded.baseUrl, 'https://override.example.invalid');
    });

    await check('rejects a YAML document with the exact JSON-only error', async () => {
      const yamlFile = path.join(tempDir, 'spec.yaml');
      const yaml = ['openapi: 3.0.0', 'info:', '  title: YAML API', '  version: 1.0.0', 'paths: {}'].join('\n');
      fs.writeFileSync(yamlFile, yaml, 'utf8');

      const error = await captureRejection(loadSpec({ apiId: 'yamlapi', file: yamlFile }), 'loadSpec(yaml)');
      assert.match(
        error.message,
        /openapi-bridge Phase 1 supports JSON OpenAPI documents only \(YAML not yet supported\)/,
        'the Phase 1 JSON-only message is the operator-facing contract',
      );
    });

    await check('rejects an external/remote $ref', async () => {
      const refFile = path.join(tempDir, 'external-ref.json');
      const doc = {
        openapi: '3.0.0',
        info: { title: 'Ext', version: '1.0.0' },
        paths: {
          '/x': {
            get: {
              operationId: 'x',
              requestBody: {
                content: {
                  'application/json': { schema: { $ref: 'https://remote.example.invalid/schema.json' } },
                },
              },
            },
          },
        },
      };
      fs.writeFileSync(refFile, JSON.stringify(doc), 'utf8');

      const error = await captureRejection(loadSpec({ apiId: 'ext', file: refFile }), 'loadSpec(external $ref)');
      assert.match(error.message, /external\/remote \$ref/, 'a remote $ref must be refused, never fetched');
    });

    await check('throws when neither url nor file is provided', async () => {
      const error = await captureRejection(loadSpec({ apiId: 'nope' }), 'loadSpec({})');
      assert.match(error.message, /spec requires url or file/);
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`FAIL test_openapi_bridge_spec_loader (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_openapi_bridge_spec_loader (loadSpec normalizes, resolves, filters, and refuses as pinned)');
}

main().catch((error) => {
  console.error(
    'FAIL test_openapi_bridge_spec_loader (suite error)',
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exit(1);
});
