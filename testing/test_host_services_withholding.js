'use strict';

// THE HOST MODULES ARE HANDED TO FIRST-PARTY BUILTINS AND TO NOTHING ELSE.
//
// WHAT IS AT STAKE. `getHostServices()` returns the `plugin-manager` and `plugin-db` MODULES by
// reference — every export both files have, `install()` among them. `install()` takes
// `isBuiltin?: boolean` (src/types/lifecycle.types.ts), and `resolvePluginRoot` answers a row that
// claims builtin status but is not a real builtin by falling through to its extraction record —
// the plugin's own directory. So a plugin holding that reference could write itself a row that
// reads `is_builtin` while pointing at its own bytes, and `is_builtin` is the column the tier
// decision reads: a plugin that got in once could opt itself out of any future containment.
// The loader used to pass those modules to EVERY in-process plugin unconditionally, on the
// reasoning that a plugin "that does not take a second argument ignores it" — true of the nine
// builtins that do not declare the parameter, and no constraint at all on one that does.
//
// WHAT THIS SUITE PINS, in two layers that fail independently:
//
//   THE GATE (phase A) is called directly, against the REAL builtin tree of this checkout, so the
//   rule being asserted is the one production runs rather than a restatement of it here.
//
//   THE LOADER (phase B) is driven end to end in a CHILD PROCESS with a synthetic deployment, so
//   what is measured is what `createPlugin` was actually handed. A gate nothing calls would leave
//   phase A green forever; only phase B can see that the loader stopped consulting it.
//
// EVERY PROBE HAS A CONTROL ROW. A withholding test whose fixture never loads at all denies
// everything and passes vacuously, so each phase asserts a bundle that MUST receive both modules
// beside every bundle that must receive none.
//
// THE CHILD IS NOT DECORATION. `plugin-manager` takes its builtin source root from the app root,
// which src/runtime/app-root.ts derives from where the host modules LIVE. A synthetic deployment
// therefore needs host modules that live in it: phase B stages a copy of the build in a temp
// directory (testing/helpers/app_tree.js) and loads the loader from THAT copy in a child, so
// `<tempRoot>/plugins/src/<name>` is the builtin tree and a bundle anywhere else is third-party by
// construction rather than by a flag. The child runs with this checkout as its cwd, whose own
// builtin tree does not hold the fixture, so a gate that drifted back to the working directory
// would deny the control row.
//
// BINDS NOTHING, spawns one short-lived node process, and writes only inside a temp directory.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { stageAppTree } = require('./helpers/app_tree.js');

const REPO_ROOT = path.resolve(__dirname, '..');

const LOADER_PATH = path.join(REPO_ROOT, 'dist-ts', 'src', 'plugins', 'plugin-loader.js');
const { hostServicesFor } = require(LOADER_PATH);
const { computeDistHash } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'plugins', 'integrity', 'hash-utils.js'));

const BUILTIN_SRC = path.join(REPO_ROOT, 'plugins', 'src');

/** The two builtins that declare the second parameter, and therefore the only two consumers. */
const CONSUMERS = ['marketplace', 'registry-tools'];
/** The other nine, by name and not by count: a population asserted against a literal. */
const NON_CONSUMERS = [
  'credentials',
  'memory-cmdb',
  'net-utils',
  'nmap',
  'openapi-bridge',
  'prompts',
  'proxmox',
  'snmp',
  'zabbix',
];
const ALL_BUILTINS = [...CONSUMERS, ...NON_CONSUMERS].sort();

/** The fixture's probe tool. Prefixed so it cannot collide with a shipped capability. */
const PROBE_TOOL = 'hostsvc_withholding_probe';
const FIXTURE_NAME = 'hostsvc-fixture';
/** A directory inside the builtin tree that is NOT the one the fixture's manifest names. */
const DECOY_DIR = 'hostsvc-decoy';
const FIXTURE_VERSION = '1.0.0';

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

/** What a plugin actually received, as a string it can compute inside its own createPlugin. */
function describesServices(value) {
  return value === undefined ? 'none' : Object.keys(value).sort().join('+');
}

// -------------------------------------------------------------------------------------------
// Phase A — the gate itself, against this checkout's real builtin tree.
// -------------------------------------------------------------------------------------------

function phaseA() {
  // CONTROL. Every builtin, loaded out of its own directory, must still receive both modules.
  // Without this row the four denials below would be satisfied by a gate that denies everyone —
  // which would also silently take marketplace and registry-tools back to requiring the host build.
  //
  // Driven with the name the SHIPPED manifest carries, read off disk, rather than the directory
  // name spelled twice. The gate resolves `findBuiltinPluginRoot(manifest.name)` and compares the
  // answer to the directory about to be executed, so the whole production grant rests on each
  // builtin's `manifest.name` naming its own directory. A builtin that broke that would be denied
  // services in production and fall silently back to require()ing the host build — the wider
  // permission budget PR #57 removed — so the invariant is asserted here, not assumed.
  check('CONTROL: every builtin, under its own manifest name, receives both host modules', () => {
    const received = {};
    const declaredNames = {};
    for (const name of ALL_BUILTINS) {
      const shipped = JSON.parse(fs.readFileSync(path.join(BUILTIN_SRC, name, 'mcp-plugin.json'), 'utf8'));
      declaredNames[name] = shipped.name;
      received[name] = describesServices(hostServicesFor(path.join(BUILTIN_SRC, name), shipped));
    }
    assert.deepEqual(
      Object.keys(received).sort(),
      ALL_BUILTINS,
      'the population under test is the eleven builtins, named — not however many happen to be found',
    );
    for (const name of ALL_BUILTINS) {
      assert.equal(
        declaredNames[name],
        name,
        `${name}/mcp-plugin.json must name its own directory, or the gate resolves it to no builtin root`,
      );
      assert.equal(
        received[name],
        'pluginDb+pluginManager',
        `${name} runs out of the builtin tree and must receive both host modules`,
      );
    }
  });

  // THE POINT. Same manifest name as a real consumer, different bytes.
  check('an installed bundle wearing a builtin name receives NOTHING', () => {
    const installedRoot = path.join(REPO_ROOT, 'plugins', '.installed', 'marketplace@9.9.9');
    assert.equal(
      hostServicesFor(installedRoot, { name: 'marketplace' }),
      undefined,
      'a bundle outside plugins/src must not be handed install() merely for calling itself marketplace',
    );
  });

  check('a plugin that is no builtin at all receives NOTHING', () => {
    const outside = path.join(os.tmpdir(), 'hostsvc-not-a-builtin');
    assert.equal(hostServicesFor(outside, { name: 'not-a-builtin' }), undefined);
  });

  // Name-to-directory IDENTITY, not mere containment: being somewhere under plugins/src is not the
  // test, because the question the loader asks is whether THIS directory is the builtin directory
  // for THIS manifest's name.
  check('a bundle in another builtin’s directory receives NOTHING', () => {
    assert.equal(
      hostServicesFor(path.join(BUILTIN_SRC, 'prompts'), { name: 'marketplace' }),
      undefined,
      'the directory must be the one this manifest name resolves to, not just one inside the tree',
    );
  });

  check('an escaping manifest name receives NOTHING and does not throw', () => {
    for (const hostile of ['../../etc', '..', 'a/../../..']) {
      assert.equal(
        hostServicesFor(path.resolve('/etc'), { name: hostile }),
        undefined,
        `the escaping name ${hostile} must resolve to no builtin root, and so to no services`,
      );
    }
  });

  // The merge bar's other half: the one-argument authoring API is unchanged. Note exactly what
  // that does NOT say. All eleven builtins are HANDED both modules — the CONTROL row above asserts
  // it by name — because the gate's question is first-party-or-not and all eleven run out of their
  // own builtin directory. The nine simply never declare the parameter, so the reference they are
  // given goes unused. Unused is not unreachable: `arguments[1]` inside any of the nine would show
  // it. What this row pins is the authoring API, not a second withholding.
  check('exactly two builtins declare the services parameter; the other nine take one argument', () => {
    const arity = {};
    for (const name of ALL_BUILTINS) {
      const entry = path.join(REPO_ROOT, 'dist-ts', 'plugins', 'src', name, 'src', 'index.js');
      const module = require(entry);
      assert.equal(typeof module.createPlugin, 'function', `${name} must export createPlugin`);
      arity[name] = module.createPlugin.length;
    }
    assert.deepEqual(
      Object.keys(arity)
        .filter((name) => arity[name] >= 2)
        .sort(),
      [...CONSUMERS].sort(),
      'the consumers of the injected services are marketplace and registry-tools, by name',
    );
    assert.deepEqual(
      Object.keys(arity)
        .filter((name) => arity[name] < 2)
        .sort(),
      [...NON_CONSUMERS].sort(),
      'the other nine still declare one parameter, so the modules they are handed go unused',
    );
  });
}

// -------------------------------------------------------------------------------------------
// Phase B — the loader, end to end, in a deployment where "first-party" is a real directory.
// -------------------------------------------------------------------------------------------

/**
 * The fixture's entry. It reports what it was HANDED — the argument count and the shape of the
 * second argument — in the description of the one tool it registers, so the measurement survives
 * the capture/apply round trip as ordinary registration data.
 */
const FIXTURE_ENTRY = `'use strict';
module.exports.createPlugin = function createPlugin(server, services) {
  var shape = services === undefined ? 'none' : Object.keys(services).sort().join('+');
  server.registerTool(
    ${JSON.stringify(PROBE_TOOL)},
    { description: 'argc=' + arguments.length + ' services=' + shape },
    async function () {
      return { content: [] };
    },
  );
};
`;

/** The child: loads each case through the REAL loader and records what the plugin saw. */
const PROBE_SCRIPT = `'use strict';
const fs = require('node:fs');
const path = require('node:path');

const [loaderPath, casesPath, outPath] = process.argv.slice(2);
const loader = require(loaderPath);
const cases = JSON.parse(fs.readFileSync(casesPath, 'utf8'));

(async () => {
  const observed = {};
  for (const testCase of cases) {
    const seen = [];
    const server = {
      registerTool(name, config) {
        seen.push(name + ' ' + config.description);
        return { remove() {} };
      },
    };
    await loader.loadAndRegisterPlugin(server, testCase.rootDir, testCase.manifest, {
      isBuiltin: testCase.isBuiltin,
    });
    observed[testCase.label] = seen.join('; ');
  }
  fs.writeFileSync(outPath, JSON.stringify(observed), 'utf8');
})().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exit(1);
});
`;

function writeFixtureBundle(rootDir, manifestName) {
  const distDir = path.join(rootDir, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.js'), FIXTURE_ENTRY, 'utf8');
  const manifest = {
    manifestVersion: '2',
    name: manifestName,
    version: FIXTURE_VERSION,
    entry: 'dist/index.js',
    // The real host walk, not a second implementation of it: a fixture whose hash was computed by
    // a copy of the algorithm would stop loading the day the algorithm moved.
    dist: { hash: computeDistHash(distDir).hash },
    capabilities: { tools: [PROBE_TOOL] },
  };
  fs.writeFileSync(path.join(rootDir, 'mcp-plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

function phaseB() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mcpod-hostsvc-${process.pid}-`));
  try {
    const app = stageAppTree(tempRoot);
    const builtinRoot = path.join(tempRoot, 'plugins', 'src', FIXTURE_NAME);
    const decoyRoot = path.join(tempRoot, 'plugins', 'src', DECOY_DIR);
    const installedRoot = path.join(tempRoot, 'installed', FIXTURE_NAME);

    const manifest = writeFixtureBundle(builtinRoot, FIXTURE_NAME);
    // Byte-identical bundles. The ONLY thing that differs between these rows is where the bytes
    // live and what the caller claims about them.
    writeFixtureBundle(decoyRoot, FIXTURE_NAME);
    writeFixtureBundle(installedRoot, FIXTURE_NAME);

    const cases = [
      // CONTROL ROW.
      { label: 'builtin-directory', rootDir: builtinRoot, manifest, isBuiltin: true },
      // The same bundle, with the flag the row would carry for a third-party install. The flag is
      // not what decides, in EITHER direction.
      { label: 'builtin-directory-flag-false', rootDir: builtinRoot, manifest, isBuiltin: false },
      // THE ATTACK: attacker-controlled bytes, `isBuiltin: true` for the asking.
      { label: 'installed-claiming-builtin', rootDir: installedRoot, manifest, isBuiltin: true },
      // Inside the builtin tree, but not in the directory this manifest name resolves to.
      { label: 'decoy-directory-in-builtin-tree', rootDir: decoyRoot, manifest, isBuiltin: true },
    ];

    const casesPath = path.join(tempRoot, 'cases.json');
    const outPath = path.join(tempRoot, 'observed.json');
    const scriptPath = path.join(tempRoot, 'probe.js');
    fs.writeFileSync(casesPath, JSON.stringify(cases), 'utf8');
    fs.writeFileSync(scriptPath, PROBE_SCRIPT, 'utf8');

    const result = spawnSync(
      process.execPath,
      [scriptPath, app.modulePath('plugins', 'plugin-loader.js'), casesPath, outPath],
      {
        // The deployment is wherever the loader LIVES (the staged copy), not the working directory.
        // This checkout is the cwd on purpose: its builtin tree has no fixture in it.
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          DATA_DIR: path.join(tempRoot, 'data'),
          PLUGIN_DB_PATH: path.join(tempRoot, 'data', 'plugin_store.db'),
          PLUGINS_ROOT: path.join(tempRoot, 'installed'),
        },
      },
    );

    check('the loader consults the gate: what each bundle was HANDED, measured in the child', () => {
      assert.equal(
        result.status,
        0,
        `the probe child must complete: status=${result.status} signal=${result.signal}\n${result.stderr || ''}`,
      );
      const observed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      assert.deepEqual(
        Object.keys(observed).sort(),
        cases.map((testCase) => testCase.label).sort(),
        'every case must have been loaded — a case that never ran is not a case that passed',
      );

      // CONTROL: the fixture in its own builtin directory receives both modules. If this row ever
      // reads `none`, the gate has stopped recognising first-party bundles and marketplace and
      // registry-tools are back on the fallback path.
      assert.equal(
        observed['builtin-directory'],
        `${PROBE_TOOL} argc=2 services=pluginDb+pluginManager`,
        'a bundle running out of its own builtin directory must receive both host modules',
      );
      assert.equal(
        observed['builtin-directory-flag-false'],
        `${PROBE_TOOL} argc=2 services=pluginDb+pluginManager`,
        'trust follows the bytes, so isBuiltin=false does not withhold from a real builtin directory',
      );

      // THE WHOLE POINT.
      assert.equal(
        observed['installed-claiming-builtin'],
        `${PROBE_TOOL} argc=2 services=none`,
        'a non-first-party bundle must receive undefined, however loudly its row claims isBuiltin',
      );
      assert.equal(
        observed['decoy-directory-in-builtin-tree'],
        `${PROBE_TOOL} argc=2 services=none`,
        'a bundle in a directory that is not the one its name resolves to must receive undefined',
      );
    });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function main() {
  phaseA();
  phaseB();

  if (failures > 0) {
    console.error(`FAIL test_host_services_withholding (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_host_services_withholding (host modules reach first-party builtins and nothing else)');
}

main();
