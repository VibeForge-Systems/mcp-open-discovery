'use strict';

// Every array a tool accepts from a caller declares an upper bound, and zod honours it before it
// parses a single element.
//
// WHY A BOUND, AND NOT JUST THE UPGRADE. GHSA-mrhx-c7xc-m3w5: zod collects one issue for every
// failing element of an array, with no cap. Measured on 2026-10-27 against z.array(z.string()) with
// 2,000,000 numbers in it (about 4 MB of JSON; the HTTP transport accepts 10 MB):
//
//   zod 3.25.76           2,000,000 issues   ~555 MB heap   with or without .max()
//   zod 4.6.5             2,000,000 issues  ~1080 MB heap   with or without .max()
//   zod 4.6.7, no .max()  2,000,000 issues  ~1080 MB heap
//   zod 4.6.7, .max(1000)         1 issue      ~0 MB heap   2 ms
//
// The 4.6.6 fix refuses an oversized array on its LEADING size checks before any element is parsed.
// An array that declares no bound gets nothing from it. So the upgrade clears the audit, and the
// bound is what actually closes the hole; this suite holds both halves.
//
// WHAT IS CHECKED:
//   1. The zod OD runs, and the copy every builtin bundle vendors, is at or past the fixed release.
//   2. Every array in every builtin tool's input schema, as the SDK itself renders it for
//      tools/list, carries maxItems. The arrays found are listed, and the known ones must be among
//      them, so a renderer that silently produced {} cannot pass this vacuously.
//   3. The bound does what the table says on a real tool: a 2,000,000-element bad array costs ONE
//      issue. The control is the same element schema without the bound, at a size small enough to
//      run quickly, and it must cost one issue per element.
//   4. Both JSON Schema -> zod translators turn maxItems into a bound zod short-circuits on: the
//      sandbox's schema-bridge, and openapi-bridge's schema-translator.
//
// BINDS NOTHING. Builtins are captured through the typed harness against a fake server.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

const { z } = require(path.join(REPO_ROOT, 'node_modules', 'zod'));
const AdmZip = require(path.join(REPO_ROOT, 'node_modules', 'adm-zip'));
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
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');
const { jsonSchemaToZodShape } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'schema-bridge.js'));
const { jsonSchemaToZod } = require(
  path.join(REPO_ROOT, 'dist-ts', 'plugins', 'src', 'openapi-bridge', 'src', 'schema-translator.js'),
);

/** The first zod release carrying the GHSA-mrhx-c7xc-m3w5 fix. */
const FIXED_ZOD = [4, 6, 6];

const BUILTINS = [
  'credentials',
  'marketplace',
  'memory-cmdb',
  'net-utils',
  'nmap',
  'openapi-bridge',
  'prompts',
  'proxmox',
  'registry-tools',
  'snmp',
  'zabbix',
];

/** Arrays known to exist today. Finding none of them means the walk saw nothing, not that all is well. */
const KNOWN_ARRAYS = [
  'mcp_od_snmp_get#/properties/oids',
  'mcp_od_snmp_get_next#/properties/oids',
  'mcp_od_zabbix_get_alerts#/properties/actionIds',
  'mcp_od_zabbix_get_alerts#/properties/eventIds',
];

const OVERSIZED = 2_000_000;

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

function atLeastFixed(version) {
  const parts = version.split(/[.-]/).slice(0, 3).map(Number);
  for (let i = 0; i < 3; i++) {
    if (parts[i] !== FIXED_ZOD[i]) {
      return parts[i] > FIXED_ZOD[i];
    }
  }
  return true;
}

/** Every `type: 'array'` node in a rendered JSON Schema, as `<pointer>` -> node. */
function arrayNodes(node, pointer = '#', found = []) {
  if (!node || typeof node !== 'object') {
    return found;
  }
  const types = Array.isArray(node.type) ? node.type : [node.type];
  if (types.includes('array')) {
    found.push({ pointer, node });
  }
  for (const [key, child] of Object.entries(node)) {
    if (child && typeof child === 'object') {
      arrayNodes(child, `${pointer}/${key}`, found);
    }
  }
  return found;
}

function oversizedIssueCount(schema, value) {
  const result = schema.safeParse(value);
  assert.equal(result.success, false, 'an oversized array of the wrong element type must be refused');
  return result.error.issues.length;
}

async function main() {
  console.log('test_tool_input_arrays_bounded');

  await check(`the installed zod is at or past ${FIXED_ZOD.join('.')}`, () => {
    const { version } = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'node_modules', 'zod', 'package.json'), 'utf8'),
    );
    assert.ok(atLeastFixed(version), `node_modules/zod is ${version}`);
  });

  await check(`every builtin bundle vendors zod at or past ${FIXED_ZOD.join('.')}`, () => {
    const dir = path.join(REPO_ROOT, 'plugins', 'builtin');
    const zips = fs.readdirSync(dir).filter((name) => name.endsWith('.zip'));
    assert.equal(zips.length, BUILTINS.length, `expected ${BUILTINS.length} builtin bundles, found ${zips.length}`);
    for (const name of zips) {
      const entry = new AdmZip(path.join(dir, name)).getEntry('dist/node_modules/zod/package.json');
      assert.ok(entry, `${name} vendors no zod`);
      const { version } = JSON.parse(entry.getData().toString('utf8'));
      assert.ok(atLeastFixed(version), `${name} vendors zod ${version}; rebuild with npm run build:plugins:blessed`);
    }
  });

  const tools = [];
  for (const name of BUILTINS) {
    const plugin = await captureTypedPlugin(name);
    tools.push(...plugin.tools.filter((tool) => tool.inputSchema));
  }

  await check('every array in a builtin tool input, as the SDK renders it, declares maxItems', () => {
    const found = [];
    const unbounded = [];
    for (const tool of tools) {
      for (const { pointer, node } of arrayNodes(toJsonSchemaCompat(tool.inputSchema, { pipeStrategy: 'input' }))) {
        const id = `${tool.name}${pointer}`;
        found.push(id);
        if (typeof node.maxItems !== 'number') {
          unbounded.push(id);
        }
      }
    }
    console.log(`     arrays found: ${found.join(', ')}`);
    for (const known of KNOWN_ARRAYS) {
      assert.ok(found.includes(known), `${known} was not found; the walk is not seeing the schemas`);
    }
    assert.deepEqual(unbounded, [], 'unbounded arrays accept a whole request body of elements');
  });

  await check(`a ${OVERSIZED.toLocaleString('en-US')}-element bad array costs one issue on a real tool`, () => {
    const tool = tools.find((candidate) => candidate.name === 'mcp_od_snmp_get');
    const issues = oversizedIssueCount(tool.inputSchema, { sessionId: 's', oids: new Array(OVERSIZED).fill(1) });
    assert.equal(issues, 1, `the bound must refuse the array before its elements are parsed; got ${issues} issues`);
  });

  await check('control: without the bound, every bad element costs an issue', () => {
    const issues = oversizedIssueCount(z.object({ oids: z.array(z.string()) }), { oids: new Array(10_000).fill(1) });
    assert.equal(issues, 10_000);
  });

  const boundedArray = { type: 'array', items: { type: 'string' }, maxItems: 3 };

  await check("the sandbox's schema-bridge turns maxItems into a bound zod short-circuits on", () => {
    const shape = jsonSchemaToZodShape({ type: 'object', properties: { list: boundedArray }, required: ['list'] });
    const schema = z.object(shape);
    assert.equal(schema.safeParse({ list: ['a', 'b', 'c'] }).success, true);
    assert.equal(schema.safeParse({ list: ['a', 'b', 'c', 'd'] }).success, false);
    assert.equal(oversizedIssueCount(schema, { list: new Array(OVERSIZED).fill(1) }), 1);
  });

  await check("openapi-bridge's translator turns maxItems into a bound zod short-circuits on", () => {
    const schema = jsonSchemaToZod(boundedArray);
    assert.equal(schema.safeParse(['a', 'b', 'c']).success, true);
    assert.equal(schema.safeParse(['a', 'b', 'c', 'd']).success, false);
    assert.equal(oversizedIssueCount(schema, new Array(OVERSIZED).fill(1)), 1);
  });

  if (failures > 0) {
    console.error(`FAIL test_tool_input_arrays_bounded (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_tool_input_arrays_bounded (caller arrays are bounded, and the bound is enforced first)');
}

main().catch((error) => {
  console.error(`FAIL test_tool_input_arrays_bounded: ${error.stack || error.message}`);
  process.exit(1);
});
