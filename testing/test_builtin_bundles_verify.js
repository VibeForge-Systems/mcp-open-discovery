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
//
// AND THEN better-sqlite3 STOPPED BEING VENDORED AT ALL. Pruning the toolchain still left the
// compiled addon in the bundle, which pinned it to one Node ABI and one libc (see
// src/plugins/host-dependencies.ts). memory-cmdb now declares better-sqlite3 in `hostDependencies`
// and the host binds it, so the INSTALL_TIME_ONLY_DEPENDENCIES entry that pruned its downloader is
// gone and the guard is exercised against a fixture below. What this suite now pins for memory-cmdb
// is the replacement: no vendored better-sqlite3, no compiled addon, the declaration present, and an
// installed copy refused without PLUGIN_ALLOW_NATIVE and accepted with it.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');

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
  assertNoCompiledAddons,
  VENDORED_NON_RUNTIME_PATHS,
  assertNotRuntimePath,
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

/** Run `fn` with `overrides` applied to process.env (undefined deletes), restoring afterwards. */
function withEnv(overrides, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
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
  const bindsHostNative = (manifest) =>
    Array.isArray(manifest.hostDependencies) && manifest.hostDependencies.length > 0;
  for (const [zip, { root, manifest }] of unpacked) {
    check(`${zip} passes the loader's verifyPluginBundle as an installed bundle would`, () => {
      // An installed bundle that binds a host native addon needs the operator's PLUGIN_ALLOW_NATIVE.
      // That refusal is pinned on its own below; here the flag is granted so the dist hash, policy,
      // scan and containment checks are what this asserts, for every bundle alike.
      withEnv(bindsHostNative(manifest) ? { PLUGIN_ALLOW_NATIVE: 'true' } : {}, () =>
        verifyPluginBundle(root, manifest, { isBuiltin: false }),
      );
    });
    check(`${zip} carries no compiled addon`, () => {
      // The builder refuses one at build time; this holds for the COMMITTED bytes, whoever made them.
      assertNoCompiledAddons(path.join(root, 'dist'));
    });
  }

  const memory = [...unpacked].find(([zip]) => zip.startsWith('memory-cmdb@'));
  check('memory-cmdb binds better-sqlite3 to the host and vendors none of it', () => {
    assert.ok(memory, 'fixture problem: no memory-cmdb bundle');
    const { root, manifest } = memory[1];
    const packages = vendored(root);
    for (const unwanted of [
      'better-sqlite3',
      'bindings',
      'file-uri-to-path',
      'prebuild-install',
      'simple-get',
      'tunnel-agent',
      'detect-libc',
    ]) {
      assert.ok(!packages.includes(unwanted), `${unwanted} is still vendored`);
    }
    assert.deepEqual(
      (manifest.hostDependencies || []).map((entry) => entry.name),
      ['better-sqlite3'],
      'the bundle must DECLARE what it needs the host to bind, or nothing binds it',
    );
    assert.ok(
      !(manifest.build?.bundledRuntimeDependencies || []).includes('better-sqlite3'),
      'the embedded manifest must not claim to bundle it',
    );
  });

  check('an INSTALLED memory-cmdb is refused without PLUGIN_ALLOW_NATIVE, naming the flag', () => {
    const { root, manifest } = memory[1];
    withEnv({ PLUGIN_ALLOW_NATIVE: undefined }, () => {
      assert.throws(
        () => verifyPluginBundle(root, manifest, { isBuiltin: false }),
        /binds the host's native better-sqlite3 addon.*PLUGIN_ALLOW_NATIVE=false/,
      );
    });
  });

  check('CONTROL: the builtin placement needs no flag, as it never has', () => {
    const { root, manifest } = memory[1];
    withEnv({ PLUGIN_ALLOW_NATIVE: undefined }, () => verifyPluginBundle(root, manifest, { isBuiltin: true }));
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

  check('the edge list is empty, because its one former entry is host-bound and never reached', () => {
    assert.deepEqual([...INSTALL_TIME_ONLY_DEPENDENCIES], []);
    const reached = new Set();
    const closure = [...collectRecursiveRuntimePackages(['better-sqlite3'], reached).keys()];
    assert.deepEqual(closure, [], 'a host-bound package must never enter the vendoring closure');
    assert.deepEqual([...reached], ['better-sqlite3'], 'and the closure must report that it met one');
  });

  check('the build refuses an entry the declaring package contradicts', () => {
    const fake = path.join(scratch, 'fake-native');
    fs.mkdirSync(path.join(fake, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(fake, 'lib', 'index.js'), "module.exports = require('prebuild-install');\n");
    assert.throws(() => assertInstallTimeOnly(fake, 'fake-native', 'prebuild-install'), /lib\/index\.js loads it/);
  });

  check('CONTROL: the guard passes real code that agrees with a claim', () => {
    // better-sqlite3's former entry, still true of its code: it lists prebuild-install and never loads
    // it. Kept as the control because it is real third-party source, not a fixture written to pass.
    const root = path.dirname(require.resolve('better-sqlite3/package.json', { paths: [REPO] }));
    assertInstallTimeOnly(root, 'better-sqlite3', 'prebuild-install');
  });

  // The second prune list: directories inside a vendored package that Node never loads. zod 4 ships
  // its TypeScript sources and test suite under src/, and with them memory-cmdb's bundle crossed the
  // 5 MiB per-file bar.
  check('the path list prunes only zod/src', () => {
    assert.deepEqual([...VENDORED_NON_RUNTIME_PATHS], [['zod', ['src']]]);
  });

  for (const [zip, { root }] of unpacked) {
    check(`${zip} carries no zod/src, and its zod still loads the way the plugin loads it`, () => {
      assert.ok(!fs.existsSync(path.join(root, 'dist', 'node_modules', 'zod', 'src')), 'zod/src is still vendored');
      // Resolved from inside the bundle, through zod's exports map, as the plugin's own require does.
      const bundleRequire = createRequire(path.join(root, 'dist', 'index.js'));
      assert.equal(bundleRequire.resolve('zod'), path.join(root, 'dist', 'node_modules', 'zod', 'index.cjs'));
      assert.equal(bundleRequire('zod').z.string().max(3).safeParse('abcd').success, false);
      assert.equal(typeof bundleRequire('zod/v3').z.object, 'function');
    });
  }

  const fakePackage = (name, packageJson, files = {}) => {
    const root = path.join(scratch, name);
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(packageJson));
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(root, file), text);
    return root;
  };

  check('the build refuses a pruned path the package exports to Node', () => {
    const root = fakePackage('fake-exports', {
      exports: { '.': { '@fake/source': './src/index.ts', require: './src/index.cjs' } },
    });
    assert.throws(
      () => assertNotRuntimePath(root, 'fake-exports', 'src'),
      /exports map can resolve to \.\/src\/index\.cjs/,
    );
  });

  check('the build refuses a pruned path the package code loads', () => {
    const root = fakePackage(
      'fake-loads',
      { exports: { '.': { require: './lib/index.cjs' } } },
      { 'lib/index.cjs': "module.exports = require('../src/impl.cjs');\n" },
    );
    assert.throws(() => assertNotRuntimePath(root, 'fake-loads', 'src'), /lib\/index\.cjs loads \.\.\/src\/impl\.cjs/);
  });

  check('the build refuses a pruned path that holds the package main', () => {
    const root = fakePackage('fake-main', { main: 'src/index.js' });
    assert.throws(() => assertNotRuntimePath(root, 'fake-main', 'src'), /"main" is src\/index\.js/);
  });

  check('CONTROL: the real zod satisfies its own entry', () => {
    const root = path.dirname(require.resolve('zod/package.json', { paths: [REPO] }));
    assertNotRuntimePath(root, 'zod', 'src');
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
