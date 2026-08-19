'use strict';

// PORTED from the un-versioned openapi-bridge Phase 1 snapshot (test/petstore-lifecycle.test.ts,
// 4 vitest tests), updated for what the host has changed since the snapshot was taken:
//
//   - the manifest no longer declares petstore_* names. They were copied from an illustrative
//     doc example and were never real (test_manifest_capability_truth.js tells that story); the
//     manifest's _capabilitiesNote now FORBIDS declaring spec-derived tools statically. So this
//     suite asserts the mapping against tools ACTUALLY REGISTERED at activation with
//     OPENAPI_BRIDGE_CONFIG present — the only place those names legitimately exist — and reads
//     the static side of the reconciliation from the shipped manifest instead of assuming it.
//   - management tools now take response_format, and structuredContent is only attached for
//     'json' — the snapshot called the status handler with {} and would now read undefined.
//
// What it pins, end to end: a real OPENAPI_BRIDGE_CONFIG pointing at the SYNTHETIC petstore
// fixture (plugins/src/openapi-bridge/petstore.fixture.json — this suite is the fixture's
// referencing test) drives the real built plugin through the same capture surface the host
// activation proxy uses. Three operations become exactly three tools under the pinned
// `${apiId}_${operationId}` sanitized names, their input schemas carry the path/query/$ref-body
// fields, the count-equality reconciliation the host validate harness performs distinguishes the
// static manifest from a fully-enumerated one, and a registered tool's handler dispatches to the
// baseUrl derived from the fixture's servers[0].url. Without config, none of the petstore_*
// tools exist — proving they derive from operator configuration, not from static declarations.

const assert = require('node:assert/strict');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const FIXTURE = path.join(REPO_ROOT, 'plugins', 'src', 'openapi-bridge', 'petstore.fixture.json');
const MANIFEST_PATH = path.join(REPO_ROOT, 'plugins', 'src', 'openapi-bridge', 'mcp-plugin.json');

const { MANAGEMENT_TOOL_NAMES, reconcileCapabilities } = require(
  path.join(REPO_ROOT, 'dist-ts', 'plugins', 'src', 'openapi-bridge', 'src', 'capabilities.js'),
);
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

const ENV_KEY = 'OPENAPI_BRIDGE_CONFIG';

// The pinned, canonical operation -> tool-name mapping for the fixture. Names are the
// naming-convention output: `${apiId}_${operationId}`, sanitized (lowercased).
const EXPECTED_API_TOOLS = {
  listPets: 'petstore_listpets',
  createPets: 'petstore_createpets',
  showPetById: 'petstore_showpetbyid',
};
const EXPECTED_API_TOOL_NAMES = Object.values(EXPECTED_API_TOOLS);

/** Activate the real built plugin with OPENAPI_BRIDGE_CONFIG pointing at the fixture. */
async function activateWithFixture() {
  process.env[ENV_KEY] = JSON.stringify({ specs: [{ apiId: 'petstore', file: FIXTURE }] });
  return captureTypedPlugin('openapi-bridge');
}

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

async function main() {
  const hadEnv = Object.prototype.hasOwnProperty.call(process.env, ENV_KEY);
  const savedEnv = process.env[ENV_KEY];

  try {
    await check(
      'with config present, the full pinned petstore mapping registers beside the management tools',
      async () => {
        const captured = await activateWithFixture();
        const names = captured.tools.map((tool) => tool.name).sort();

        assert.deepEqual(
          names,
          [...MANAGEMENT_TOOL_NAMES, ...EXPECTED_API_TOOL_NAMES].sort(),
          'activation with the fixture must register exactly the 3 derived petstore tools plus the 2 management tools',
        );
        // 3 API operations => 3 API tools; +2 management = 5 total.
        assert.equal(captured.tools.length, 5);
      },
    );

    await check(
      'the derived tools map a required path param, an optional query param, and a $ref requestBody',
      async () => {
        const captured = await activateWithFixture();

        const show = captured.findTool(EXPECTED_API_TOOLS.showPetById);
        assert.ok(show, `${EXPECTED_API_TOOLS.showPetById} must be registered`);
        assert.ok(
          Object.keys(show.inputSchema.shape).includes('petId'),
          'showPetById must expose its petId path param as an input field',
        );

        const list = captured.findTool(EXPECTED_API_TOOLS.listPets);
        assert.ok(
          Object.keys(list.inputSchema.shape).includes('limit'),
          'listPets must expose its limit query param as an input field',
        );

        const create = captured.findTool(EXPECTED_API_TOOLS.createPets);
        assert.ok(
          Object.keys(create.inputSchema.shape).includes('_body'),
          'createPets must expose its resolved $ref request body under _body',
        );
        // The $ref resolved into a concrete Pet schema: required fields must be enforced.
        const bodyCheck = create.inputSchema.safeParse({ _body: { tag: 'dog' } });
        assert.equal(bodyCheck.success, false, 'a body missing the required id/name must be refused');
        assert.equal(create.inputSchema.safeParse({ _body: { id: 1, name: 'Rex' } }).success, true);
      },
    );

    await check(
      'count-equality reconciliation: the shipped static manifest does NOT match; a fully-enumerated set DOES',
      async () => {
        const captured = await activateWithFixture();
        const registered = captured.tools.map((tool) => tool.name);

        // The static side comes from the SHIPPED manifest, not an assumption. Its capability list
        // must still be exactly the management tools — the _capabilitiesNote forbids re-adding
        // spec-derived names, which is precisely how the three phantom petstore_* entries shipped.
        const manifest = require(MANIFEST_PATH);
        assert.deepEqual(
          [...manifest.capabilities.tools].sort(),
          [...MANAGEMENT_TOOL_NAMES].sort(),
          'mcp-plugin.json must declare only the built-in management tools; spec-derived names must never be static',
        );

        // (a) Under an active config the static manifest CANNOT match -> the harness's
        //     count-equality check must report the three derived tools as missing.
        const staticReconciliation = reconcileCapabilities(registered, [...manifest.capabilities.tools]);
        assert.equal(staticReconciliation.matches, false);
        assert.deepEqual(staticReconciliation.missingFromManifest.sort(), [...EXPECTED_API_TOOL_NAMES].sort());
        assert.deepEqual(staticReconciliation.extraInManifest, []);

        // (b) A manifest enumerating the FULL registered set matches — exactly the
        //     capabilities.tools a validation/production manifest must declare.
        const fullReconciliation = reconcileCapabilities(registered, registered);
        assert.equal(fullReconciliation.matches, true);
        assert.deepEqual(fullReconciliation.missingFromManifest, []);
        assert.deepEqual(fullReconciliation.extraInManifest, []);
      },
    );

    await check(
      'openapi_bridge_status reports the reconciliation and the capabilities a validating manifest needs',
      async () => {
        const captured = await activateWithFixture();
        const status = captured.findTool('openapi_bridge_status');
        assert.ok(status, 'the status management tool must be registered');

        // response_format: 'json' is required — since the snapshot, structuredContent is only
        // attached for the json format, so the snapshot's handler({}) would read undefined here.
        const res = await status.handler({ response_format: 'json' });
        const sc = res.structuredContent;
        assert.ok(sc, 'the json format must carry structuredContent');

        assert.equal(sc.registeredTools.length, 5);
        assert.equal(sc.dynamicToolCount, 3);
        // manifestCapabilitiesForValidation IS computeRegisteredTools(state); asserting it equals
        // the captured set proves the helper reflects real registration, not bookkeeping.
        assert.deepEqual(
          [...sc.manifestCapabilitiesForValidation].sort(),
          captured.tools.map((tool) => tool.name).sort(),
        );
        assert.equal(sc.reconciliation.matches, false);
        assert.equal(sc.reconciliation.missingFromManifest.length, 3);
      },
    );

    await check(
      'a registered tool dispatches to the baseUrl derived from the fixture, with the path param encoded',
      async () => {
        const captured = await activateWithFixture();
        const show = captured.findTool(EXPECTED_API_TOOLS.showPetById);

        const realFetch = globalThis.fetch;
        const calls = [];
        globalThis.fetch = async (url, init) => {
          calls.push([url, init]);
          return {
            ok: true,
            status: 200,
            headers: { forEach() {} },
            text: async () => '{}',
          };
        };
        try {
          await show.handler({ petId: 'p 1' });
        } finally {
          globalThis.fetch = realFetch;
        }

        assert.equal(calls.length, 1, 'the tool handler must make exactly one upstream request');
        assert.equal(
          calls[0][0],
          'https://petstore.example.invalid/v1/pets/p%201',
          "the URL must be the fixture's servers[0].url plus the encoded, interpolated template path",
        );
      },
    );

    await check(
      'without config, none of the petstore tools exist — they derive from operator configuration',
      async () => {
        delete process.env[ENV_KEY];
        const captured = await captureTypedPlugin('openapi-bridge');
        assert.deepEqual(
          captured.tools.map((tool) => tool.name).sort(),
          [...MANAGEMENT_TOOL_NAMES].sort(),
          'a bare activation must register only the two built-in management tools',
        );
      },
    );
  } finally {
    if (hadEnv) {
      process.env[ENV_KEY] = savedEnv;
    } else {
      delete process.env[ENV_KEY];
    }
  }

  if (failures > 0) {
    console.error(`FAIL test_openapi_bridge_activation (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log(
    'PASS test_openapi_bridge_activation (the fixture config derives exactly the pinned tool set at activation)',
  );
}

main().catch((error) => {
  console.error(
    'FAIL test_openapi_bridge_activation (suite error)',
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exit(1);
});
