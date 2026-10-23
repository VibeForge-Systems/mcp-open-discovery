'use strict';

// Every shipped builtin bundle passes the checks an installed bundle gets.
//
// THE DEFECT. memory-cmdb's packaged bundle failed the loader's static scan, so the one validator
// that exercises a PACKAGED artefact rather than in-repo source could never pass for it:
//
//     Security scan failed: child_process import in node_modules/detect-libc/lib/detect-libc.js;
//     http import in node_modules/simple-get/index.js; ... tunnel-agent ...
//
// The scan was RIGHT that the bundle carried that code, and wrong to be the thing that gave way:
// better-sqlite3 lists prebuild-install (the downloader its INSTALL script runs) under
// `dependencies`, and the blessed build followed every `dependencies` edge, so the bundle vendored a
// whole install-time toolchain it can never execute. The fix trims that edge by name
// (INSTALL_TIME_ONLY_DEPENDENCIES in plugins/scripts/build-blessed-plugins.js), and the build refuses
// the entry if the declaring package's own code ever loads what it lists.
//
// Nothing ran the packaged artefacts through the loader before this suite, which is how one of
// eleven stayed broken unnoticed. Each zip is unpacked and handed to the loader's own
// verifyPluginBundle — dist hash, dependency policy, static scan and entry containment, exactly as a
// third-party install is checked — and a planted child_process import must still be refused, so a
// green run cannot mean the scan stopped looking.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const BUILTIN_ZIPS = path.join(REPO, 'plugins', 'builtin');
const SRC = path.join(REPO, 'plugins', 'src');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-bundle-verify-'));
process.env.DATA_DIR = scratch;
process.env.PLUGIN_DB_PATH = path.join(scratch, 'plugin_store.db');
delete process.env.PLUGIN_ALLOW_NATIVE;

const AdmZip = require('adm-zip');
const { verifyPluginBundle } = require(path.join(REPO, 'dist-ts', 'src', 'plugins', 'plugin-loader.js'));
const {
  INSTALL_TIME_ONLY_DEPENDENCIES,
  assertInstallTimeOnly,
  collectRecursiveRuntimePackages,
  computeDistHashDetailed,
} = require(path.join(REPO, 'plugins', 'scripts', 'build-blessed-plugins.js'));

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

function unpack(zipName) {
  const root = path.join(scratch, zipName.replace(/\.zip$/, ''));
  new AdmZip(path.join(BUILTIN_ZIPS, zipName)).extractAllTo(root, true);
  return { root, manifest: JSON.parse(fs.readFileSync(path.join(root, 'mcp-plugin.json'), 'utf8')) };
}

const vendored = (root) => {
  const modules = path.join(root, 'dist', 'node_modules');
  return fs.existsSync(modules) ? fs.readdirSync(modules) : [];
};

function main() {
  console.log('test_builtin_bundles_verify');
  const zips = fs
    .readdirSync(BUILTIN_ZIPS)
    .filter((name) => name.endsWith('.zip'))
    .sort();
  const sources = fs.readdirSync(SRC).filter((dir) => fs.existsSync(path.join(SRC, dir, 'mcp-plugin.json')));

  check('there is one shipped bundle per builtin source', () => {
    assert.ok(zips.length > 0, 'fixture problem: no bundles under plugins/builtin');
    assert.equal(zips.length, sources.length, `${zips.length} zips for ${sources.length} builtin sources`);
  });

  const unpacked = new Map(zips.map((zip) => [zip, unpack(zip)]));
  for (const [zip, { root, manifest }] of unpacked) {
    check(`${zip} passes the loader's verifyPluginBundle as an installed bundle would`, () => {
      verifyPluginBundle(root, manifest, { isBuiltin: false });
    });
  }

  const memory = [...unpacked].find(([zip]) => zip.startsWith('memory-cmdb@'));
  check("memory-cmdb's bundle carries no install-time toolchain", () => {
    assert.ok(memory, 'fixture problem: no memory-cmdb bundle');
    const packages = vendored(memory[1].root);
    assert.ok(packages.includes('better-sqlite3'), 'CONTROL: the runtime dependency must still be vendored');
    assert.ok(packages.includes('bindings'), 'CONTROL: and what it requires at runtime');
    for (const unwanted of ['prebuild-install', 'simple-get', 'tunnel-agent', 'detect-libc']) {
      assert.ok(!packages.includes(unwanted), `${unwanted} is still vendored`);
    }
  });

  check('a child_process import planted in a passing bundle is still refused', () => {
    // A bundle whose manifest does not declare `exec`: for one that does (net-utils, nmap, snmp),
    // child_process is permitted and the plant would rightly pass.
    const target = [...unpacked].find(([, { manifest }]) => !manifest.permissions?.exec);
    assert.ok(target, 'fixture problem: every bundle declares exec');
    const { root, manifest } = target[1];
    const planted = path.join(scratch, 'planted');
    fs.cpSync(root, planted, { recursive: true });
    fs.appendFileSync(path.join(planted, manifest.entry), "\nrequire('child_process');\n");
    // Re-declare the hash so the dist-hash check passes and the SCAN is what has to refuse it.
    const tampered = {
      ...manifest,
      dist: { ...manifest.dist, hash: computeDistHashDetailed(path.join(planted, 'dist')).hash },
    };
    assert.throws(() => verifyPluginBundle(planted, tampered, { isBuiltin: false }), /child_process import/);
  });

  check('the edge list prunes prebuild-install from better-sqlite3 and nothing it needs', () => {
    assert.deepEqual([...INSTALL_TIME_ONLY_DEPENDENCIES.get('better-sqlite3')], ['prebuild-install']);
    const closure = [...collectRecursiveRuntimePackages(['better-sqlite3']).keys()].sort();
    assert.deepEqual(closure, ['better-sqlite3', 'bindings', 'file-uri-to-path']);
  });

  check('the build refuses an entry the declaring package contradicts', () => {
    const fake = path.join(scratch, 'fake-native');
    fs.mkdirSync(path.join(fake, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(fake, 'lib', 'index.js'), "module.exports = require('prebuild-install');\n");
    assert.throws(() => assertInstallTimeOnly(fake, 'fake-native', 'prebuild-install'), /lib\/index\.js loads it/);
  });

  check('CONTROL: the real better-sqlite3 satisfies its own entry', () => {
    const root = path.dirname(require.resolve('better-sqlite3/package.json', { paths: [REPO] }));
    assertInstallTimeOnly(root, 'better-sqlite3', 'prebuild-install');
  });
}

try {
  main();
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
if (failures > 0) {
  console.error(`FAIL test_builtin_bundles_verify (${failures} assertion(s) failed)`);
  process.exit(1);
}
console.log('PASS test_builtin_bundles_verify');
