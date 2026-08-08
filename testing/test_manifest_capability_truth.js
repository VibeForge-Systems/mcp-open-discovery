'use strict';

// A MANIFEST IS A CLAIM. THIS SUITE CHECKS IT AGAINST WHAT THE CODE ACTUALLY REGISTERS.
//
// `capabilities.tools` in mcp-plugin.json is not documentation. It is load-bearing:
//   - plugin_tools rows are reconciled against it, and getActiveToolNames() reads those rows;
//   - the capability enable/disable gate addresses tools by the names recorded there;
//   - the marketplace and registry surfaces show it to an operator deciding whether to install.
// A name in that list that no code registers is a capability the server advertises and cannot
// serve. A name the code registers that the list omits is a capability that ships past the gate
// unannounced. Both are failures, and neither was detected anywhere before this file.
//
// WHY THE EXISTING COVERAGE MISSED IT, which is the more useful lesson:
//
//   validate-typed-plugin-manager.ts compares COUNTS — expectedCapabilities.tools is
//   `manifest.capabilities.tools.length`, matched against `activeRegistration.tools.length`.
//   Five tools registered under five wrong names passes that check. So does any swap.
//
//   test_plugin_tool_handlers.js does compare NAMES, and properly — but only for net-utils and
//   nmap, and against a list HARDCODED IN THE TEST FILE. A manifest that disagrees with both the
//   code and the test is invisible to it, and the other nine plugins were never checked at all.
//
// So the gap was not "nobody compared names", it was "nobody compared names TO THE MANIFEST, for
// every plugin". That is what this does.
//
// THE FIRST THING IT CAUGHT. openapi-bridge declared five tools and registered two. The three
// missing ones — petstore_listpets, petstore_createpets, petstore_showpetbyid — were copied out of
// an ILLUSTRATIVE EXAMPLE in docs/openapi-plugin-design/openapi-to-mcp-enterprise-plan.md. They
// were never real. openapi-bridge derives tools from whatever OpenAPI spec is configured at
// activation, so spec-derived names cannot be static manifest entries: with no spec configured the
// plugin correctly registers only its two built-in tools, and the manifest claimed three more.
//
// PLUGINS ARE DISCOVERED, NOT LISTED. The plugin set comes from the filesystem, so a plugin added
// tomorrow is covered without anyone remembering to add it here. A hardcoded list is how
// test_plugin_tool_handlers.js ended up covering two of eleven.
//
// THE BASELINE IS "NO EXTERNAL CONFIGURATION". Env vars that make a plugin register a different
// surface are cleared before capture, so the contract under test is precise: the manifest declares
// what the plugin registers on its own. Anything derived from operator configuration is dynamic
// and does not belong in a static manifest.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const PLUGIN_SRC_ROOT = path.join(REPO_ROOT, 'plugins', 'src');

// Cleared before every capture. Each of these makes some plugin register a surface that depends on
// operator configuration rather than on its own code, which would make this suite's result depend
// on the machine it runs on.
const CONFIG_ENV_KEYS = [
  'OPENAPI_BRIDGE_CONFIG',
  'OPENAPI_BRIDGE_SPECS',
  'STRICT_CAPABILITIES',
  'PLUGIN_STRICT_CAPABILITIES',
];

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

function discoverPlugins() {
  const names = fs
    .readdirSync(PLUGIN_SRC_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => fs.existsSync(path.join(PLUGIN_SRC_ROOT, name, 'mcp-plugin.json')))
    .sort();

  if (names.length === 0) {
    throw new Error(`No plugin manifests found under ${PLUGIN_SRC_ROOT} — the suite would vacuously pass`);
  }
  return names;
}

function declaredCapabilities(pluginName) {
  const manifestPath = path.join(PLUGIN_SRC_ROOT, pluginName, 'mcp-plugin.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  return {
    manifestPath,
    tools: manifest.capabilities?.tools ?? [],
    resources: manifest.capabilities?.resources ?? [],
    prompts: manifest.capabilities?.prompts ?? [],
  };
}

/**
 * Compare two name lists as SETS and report the difference in both directions.
 *
 * Reported separately on purpose: a missing name and an undeclared name are different bugs with
 * different fixes, and a single "these differ" message sends the reader to diff them by eye.
 */
function assertSameNames(kind, pluginName, declared, registered, manifestPath) {
  const missing = declared.filter((name) => !registered.includes(name));
  const undeclared = registered.filter((name) => !declared.includes(name));

  const problems = [];
  if (missing.length > 0) {
    problems.push(
      `${manifestPath} DECLARES ${kind} that the code never registers: ${JSON.stringify(missing)}. ` +
        `The server would advertise ${missing.length === 1 ? 'a capability it' : 'capabilities it'} cannot serve.`,
    );
  }
  if (undeclared.length > 0) {
    problems.push(
      `the code REGISTERS ${kind} the manifest does not declare: ${JSON.stringify(undeclared)}. ` +
        `${undeclared.length === 1 ? 'It ships' : 'They ship'} past the capability gate unannounced.`,
    );
  }

  // assert.fail rather than assert.equal(problems.length, 0): equal would append a bare "1 !== 0"
  // after a message that already says exactly what is wrong.
  if (problems.length > 0) {
    assert.fail(`${pluginName}: ${problems.join(' ALSO: ')}`);
  }

  // Duplicates would let the set comparison above pass while the counts disagree, and a duplicate
  // registration means one handler silently shadows another.
  assert.equal(
    new Set(registered).size,
    registered.length,
    `${pluginName}: registered ${kind} contains duplicates: ${JSON.stringify(registered)}`,
  );
  assert.equal(
    new Set(declared).size,
    declared.length,
    `${pluginName}: ${manifestPath} declares duplicate ${kind}: ${JSON.stringify(declared)}`,
  );
}

async function main() {
  // A DATA_DIR that exists, in a temp tree. Several plugins touch the database or the credential
  // store during createPlugin(); pointing them at the real data directory would make this suite
  // mutate developer state, and a first-run mkdir failure would surface as a bogus capability
  // mismatch rather than as the environment problem it is.
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-capability-truth-'));
  const dataDir = path.join(tempRoot, 'data');
  const pluginsRoot = path.join(tempRoot, 'plugins');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(pluginsRoot, { recursive: true });

  process.env.DATA_DIR = dataDir;
  process.env.PLUGIN_DB_PATH = path.join(dataDir, 'plugin_store.db');
  process.env.PLUGINS_ROOT = pluginsRoot;
  for (const key of CONFIG_ENV_KEYS) {
    delete process.env[key];
  }

  // Required after the env is set: the harness pulls in plugin code that reads DATA_DIR on load.
  const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

  try {
    const pluginNames = discoverPlugins();
    console.log(`  discovered ${pluginNames.length} plugin manifest(s): ${pluginNames.join(', ')}`);

    for (const pluginName of pluginNames) {
      const declared = declaredCapabilities(pluginName);

      let captured;
      try {
        captured = await captureTypedPlugin(pluginName);
      } catch (error) {
        // A capture failure is NOT a capability mismatch. Reporting it as one would send someone
        // to edit a manifest when the real problem is a build or a missing dependency.
        failures += 1;
        console.error(`  FAIL ${pluginName}: could not capture the plugin at all: ${error.message}`);
        continue;
      }

      const registered = {
        tools: captured.tools.map((tool) => tool.name),
        resources: captured.resources.map((resource) => resource.name),
        prompts: captured.prompts.map((prompt) => prompt.name),
      };

      check(`${pluginName}: manifest tools match what createPlugin registers`, () => {
        assertSameNames('tools', pluginName, declared.tools, registered.tools, declared.manifestPath);
      });

      check(`${pluginName}: manifest resources and prompts match what createPlugin registers`, () => {
        assertSameNames('resources', pluginName, declared.resources, registered.resources, declared.manifestPath);
        assertSameNames('prompts', pluginName, declared.prompts, registered.prompts, declared.manifestPath);
      });

      check(`${pluginName}: every registered tool is actually callable`, () => {
        // Registration is not wiring. A tool whose handler is undefined registers fine, appears in
        // tools/list, and throws "handler is not a function" on the first call — which is exactly
        // the shape of failure that made registration-only validation untrustworthy.
        for (const tool of captured.tools) {
          assert.equal(
            typeof tool.handler,
            'function',
            `${pluginName}: tool ${tool.name} registered without a callable handler`,
          );
          assert.ok(
            tool.inputSchema && typeof tool.inputSchema.safeParse === 'function',
            `${pluginName}: tool ${tool.name} registered without a usable zod inputSchema, so its ` +
              `arguments are never validated`,
          );
          assert.ok(
            typeof tool.description === 'string' && tool.description.trim().length > 0,
            `${pluginName}: tool ${tool.name} registered without a description — a client cannot ` +
              `tell an operator what it does`,
          );
        }
      });
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`FAIL test_manifest_capability_truth (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_manifest_capability_truth (every manifest matches what its plugin registers)');
}

main().catch((error) => {
  console.error('FAIL test_manifest_capability_truth (suite error)', error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
