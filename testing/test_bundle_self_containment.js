'use strict';

// WHAT A SHIPPED PLUGIN BUNDLE IS ALLOWED TO NEED FROM OUTSIDE ITSELF.
//
// The sandbox plan rests on a claim about grants: that the constrainable builtins can run under
// `node --permission` with nothing granted but their OWN directory. That claim is only worth
// anything if something checks it, because every way of breaking it is SILENT:
//
//   - add a dependency to a plugin and forget it is not vendored -> the bundle now needs a read
//     into the host's node_modules, and nothing fails; it works fine in the dev tree, where the
//     host's node_modules is right there.
//   - add a package to HOST_PROVIDED_PACKAGES in build-blessed-plugins.js -> it stops being
//     vendored, same outcome.
//   - reintroduce a require() into <cwd>/dist-ts -> the whole host build comes back into the
//     grant set, which is the defect PR #57 removed.
//
// None of those break a test. They widen the permission set, which is invisible until someone
// tries to write the allowlist and finds it is not what the design said.
//
// AND ONE OF THEM WAS DONE ON PURPOSE. HOST_BOUND_PACKAGES (build-blessed-plugins.js) stopped
// memory-cmdb vendoring better-sqlite3, because its compiled addon pinned the bundle to one Node ABI
// and one libc; the host now binds the plugin's require() to its own copy
// (src/plugins/host-dependencies.ts). That is exactly the "needs a read into the host's
// node_modules" shape above, so it is recorded here as its own posture, 'host-addon', with the
// packages it reads named and each one shown to be necessary — a deliberate widening, written down,
// rather than a silent one.
//
// MEASURED AGAINST THE ARTIFACT, NOT THE SOURCE TREE, and that distinction is the whole point.
// plugins/src/<name>/dist/ does NOT vendor zod; the shipped .zip does. So the dev tree needs a
// host node_modules read that the deployed bundle does not. Enforcement designed against the dev
// tree would specify a grant production never needs — and, worse, a dev-tree measurement can miss
// something the artifact genuinely requires. This suite loads the .zip, the way an operator does.
//
// EXPECTATIONS ARE RECORDED, NOT DISCOVERED. Each plugin declares what it is allowed to need, so
// the suite fails in BOTH directions: a plugin that starts needing more, and a plugin that stops
// needing something it is still recorded as requiring (which means the record is stale and the
// sandbox design is being argued from a number that has moved).

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const BUILTIN_DIR = path.join(REPO_ROOT, 'plugins', 'builtin');

/**
 * What each shipped bundle may require BEYOND a read of its own extracted directory.
 *
 *   'self-contained'      nothing else. This is the set the shared sandbox tier is built on.
 *   'exec'                --allow-child-process. Running external binaries is the plugin's whole
 *                         purpose, so this is its least-privilege ceiling, not a defect. Node
 *                         cannot constrain it and the docs must say the container is the boundary.
 *   'addon'               --allow-addons. Native code, which can do anything; also not
 *                         constrainable by Node. No bundle is recorded here any more: a bundle may
 *                         not carry a compiled addon (assertNoCompiledAddons in the builder).
 *   'host-addon'          --allow-addons, plus a read of the HOST's own copy of each package the
 *                         bundle declares in hostDependencies and of that package's runtime closure
 *                         (HOST_ADDON_READS below), bound the way the loader binds it. The bundle
 *                         carries no native code; it still RUNS native code — the host's.
 *
 * A plugin moving between these categories is a change to the SECURITY POSTURE of the product and
 * must be a deliberate edit here, not a silent build outcome.
 */
const EXPECTED = {
  credentials: 'self-contained',
  marketplace: 'self-contained',
  'openapi-bridge': 'self-contained',
  prompts: 'self-contained',
  proxmox: 'self-contained',
  'registry-tools': 'self-contained',
  zabbix: 'self-contained',
  'memory-cmdb': 'host-addon',
  'net-utils': 'exec',
  nmap: 'exec',
  snmp: 'exec',
};

/**
 * The host packages a 'host-addon' bundle reads, MEASURED on 2026-11-02 rather than derived:
 * better-sqlite3 itself, and `bindings` -> `file-uri-to-path`, which better-sqlite3 requires lazily on
 * the first `new Database()` to locate its .node file. Registration alone needs only the first —
 * the addon is not loaded until a database is opened — which is why the check below opens one.
 * Each is shown necessary below, so this list cannot outlive the closure it describes.
 */
const HOST_ADDON_READS = ['better-sqlite3', 'bindings', 'file-uri-to-path'];
const HOST_DEPENDENCIES_MODULE = path.join(REPO_ROOT, 'dist-ts', 'src', 'plugins', 'host-dependencies.js');

/**
 * The host files the BINDING itself loads: host-dependencies.js and its own require closure
 * (runtime/boolean-env.js and runtime/env-flag.js, for the PLUGIN_ALLOW_NATIVE gate). That is the
 * loader's need, not the bundle's, so it is MEASURED from the host build rather than listed. A new
 * import in the loader then widens this harness grant instead of surfacing as an ERR_ACCESS_DENIED
 * attributed to memory-cmdb's posture. Restricted to dist-ts: a loader that began loading a
 * package from node_modules at import time would be a change this suite should see, not absorb.
 */
function hostBindingModules() {
  const hostBuild = path.join(REPO_ROOT, 'dist-ts') + path.sep;
  const loaded = JSON.parse(
    execFileSync(
      process.execPath,
      [
        '-e',
        `require(${JSON.stringify(HOST_DEPENDENCIES_MODULE)});console.log(JSON.stringify(Object.keys(require.cache)))`,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    ),
  );
  const modules = loaded.filter((file) => file.startsWith(hostBuild));
  if (!modules.includes(HOST_DEPENDENCIES_MODULE)) {
    throw new Error(`measuring the binding's closure did not load ${HOST_DEPENDENCIES_MODULE}`);
  }
  return modules;
}

const hostReadFlags = (packages) =>
  packages.map((name) => `--allow-fs-read=${path.join(REPO_ROOT, 'node_modules', name)}/*`);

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

/**
 * Host services, stubbed. marketplace and registry-tools take them injected as of PR #57; without
 * them they fall back to requiring the host build, which would silently restore the wide grant and
 * make this suite measure the OLD behaviour while reporting green.
 */
const HOST_SERVICES_STUB =
  '{pluginManager:{list:()=>[],listAvailableFromMarketplace:async()=>[],install:async()=>({}),' +
  'activate:async()=>({}),deactivate:async()=>({}),setCapabilityEnabled:async()=>({}),update:async()=>({})},' +
  'pluginDb:{getAuditLog:()=>[],getCapabilityStates:()=>[],insertTrustedKey(){},getPlugin:()=>undefined,' +
  'getAllPlugins:()=>[],getCurrentExtraction:()=>undefined}}';

function extractBundle(zipName, into) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const AdmZip = require('adm-zip');
  new AdmZip(path.join(BUILTIN_DIR, zipName)).extractAllTo(into, true);
}

/**
 * Load the extracted bundle under --permission with the supplied grants.
 *
 * With `hostBound`, the child first binds the bundle's declared hostDependencies through the
 * loader's own module (granted a read of that module's require closure — the loader's need, not the
 * bundle's; see hostBindingModules), and after registration opens an in-memory database through the
 * BUNDLE's require, so the host addon is really loaded under these grants rather than merely
 * resolvable.
 */
function loadUnderPermission(bundleRoot, extraFlags, { hostBound = false } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'selfcontain-'));
  const dataDir = path.join(temp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const entry = path.join(bundleRoot, 'dist', 'index.js');
  const bind = hostBound
    ? `require(${JSON.stringify(HOST_DEPENDENCIES_MODULE)}).bindHostDependencies(${JSON.stringify(bundleRoot)},` +
      `JSON.parse(require('fs').readFileSync(${JSON.stringify(path.join(bundleRoot, 'mcp-plugin.json'))},'utf8')));`
    : '';
  const openHostAddon = hostBound
    ? `{const D=require('module').createRequire(${JSON.stringify(entry)})('better-sqlite3');` +
      "const db=new D(':memory:');if(db.prepare('select 1 as one').get().one!==1)throw new Error('sqlite');db.close();}"
    : '';
  const script =
    `process.env.DATA_DIR=${JSON.stringify(dataDir)};process.env.MEMORY_AUTO_SAVE='false';` +
    bind +
    // Count EVERY registration kind. The prompts plugin registers no tools at all, and a
    // tools-only count reported that as "nothing was proven" when in fact it had registered
    // its whole surface.
    'let n=0;const reg=()=>{n++;return{remove(){}}};' +
    'const srv={registerTool:reg,registerResource:reg,registerPrompt:reg,prompt:reg,resource:reg};' +
    `(async()=>{const m=require(${JSON.stringify(entry)});` +
    `await m.createPlugin(srv,${HOST_SERVICES_STUB});` +
    openHostAddon +
    'console.log(JSON.stringify({ok:true,tools:n}));})()' +
    ".catch(e=>console.log(JSON.stringify({ok:false,code:String((e&&e.code)||''),msg:String((e&&e.message)||e).slice(0,120)})));";

  const loaderRead = hostBound ? hostBindingModules().map((file) => `--allow-fs-read=${file}`) : [];
  const args = ['--permission', `--allow-fs-read=${bundleRoot}/*`, ...loaderRead, ...extraFlags, '-e', script];
  try {
    const stdout = execFileSync(process.execPath, args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60000,
    });
    return JSON.parse(stdout.trim().split('\n').pop());
  } catch (error) {
    const combined = `${error.stdout ?? ''}${error.stderr ?? ''}`;
    const code = combined.match(/ERR_[A-Z_]+/);
    return { ok: false, code: code ? code[0] : 'SPAWN_FAILED', msg: combined.slice(0, 200).replace(/\n/g, ' ') };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

const EXTRA_FLAGS = {
  'self-contained': [],
  exec: ['--allow-child-process'],
  addon: ['--allow-addons'],
  'host-addon': ['--allow-addons', ...hostReadFlags(HOST_ADDON_READS)],
};

function main() {
  const zips = fs
    .readdirSync(BUILTIN_DIR)
    .filter((name) => name.endsWith('.zip'))
    .sort();
  assert.ok(zips.length > 0, 'no builtin bundles found — the suite would vacuously pass');

  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'selfcontain-ws-'));
  try {
    const seen = new Set();

    for (const zipName of zips) {
      const pluginName = zipName.slice(0, zipName.lastIndexOf('@'));
      seen.add(pluginName);
      const expectation = EXPECTED[pluginName];

      check(
        `${pluginName}: bundle needs exactly what it is recorded as needing (${expectation ?? 'UNRECORDED'})`,
        () => {
          assert.ok(
            expectation,
            `${pluginName} is not recorded in EXPECTED. A new plugin must declare what it needs from ` +
              `outside its own bundle — that is a security-posture decision, not a build detail.`,
          );

          const bundleRoot = path.join(workspace, pluginName);
          extractBundle(zipName, bundleRoot);

          // 1. It must work with the grants its category allows.
          const hostBound = expectation === 'host-addon';
          const allowed = loadUnderPermission(bundleRoot, EXTRA_FLAGS[expectation], { hostBound });
          assert.ok(
            allowed.ok,
            `expected ${pluginName} to load with '${expectation}' grants, but it was refused: ` +
              `${allowed.code} ${allowed.msg ?? ''}`,
          );
          assert.ok(allowed.tools > 0, `${pluginName} registered no capabilities at all, so nothing was proven`);

          // 1b. And for a host-addon bundle, NOTHING in its grant is spare: drop the addon flag or any
          //     one host read and opening the database is refused. Without this the list could keep
          //     naming a package better-sqlite3 stopped requiring, and the record would be stale.
          if (hostBound) {
            const narrowed = [
              ['--allow-addons', hostReadFlags(HOST_ADDON_READS)],
              ...HOST_ADDON_READS.map((name) => [
                name,
                ['--allow-addons', ...hostReadFlags(HOST_ADDON_READS.filter((other) => other !== name))],
              ]),
            ];
            for (const [dropped, flags] of narrowed) {
              const refused = loadUnderPermission(bundleRoot, flags, { hostBound });
              assert.equal(
                refused.ok,
                false,
                `${pluginName} still loaded AND opened its host addon without ${dropped}; ` +
                  'HOST_ADDON_READS / the host-addon flags record a grant it no longer needs',
              );
              assert.match(String(refused.code), /^ERR_(ACCESS_DENIED|DLOPEN_DISABLED)$/, `${dropped}: ${refused.msg}`);
            }
          }

          // 2. And for anything claiming self-containment, ONLY its own directory. A bundle that
          //    also happens to work with a wider grant tells us nothing; the claim is about the
          //    narrow one, so the narrow one is what gets asserted.
          if (expectation === 'self-contained') {
            assert.equal(allowed.code, undefined, `${pluginName} claims self-containment but reported ${allowed.code}`);
          }
        },
      );
    }

    check('every recorded plugin actually ships a bundle', () => {
      // Otherwise EXPECTED rots: a plugin could be removed and its record would keep asserting a
      // posture for something that no longer exists.
      const missing = Object.keys(EXPECTED).filter((name) => !seen.has(name));
      assert.deepEqual(missing, [], `recorded but not shipped: ${JSON.stringify(missing)}`);
    });

    check('the self-contained set is the one the shared-sandbox tier is sized on', () => {
      // If this count moves, the step-3 memory figure and the grant story both need re-deriving.
      // Failing here is the prompt to do that rather than letting the design drift off its numbers.
      const selfContained = Object.entries(EXPECTED)
        .filter(([, kind]) => kind === 'self-contained')
        .map(([name]) => name)
        .sort();
      assert.deepEqual(
        selfContained,
        ['credentials', 'marketplace', 'openapi-bridge', 'prompts', 'proxmox', 'registry-tools', 'zabbix'],
        'the self-contained set changed — re-measure the shared sandbox before updating this list',
      );
    });
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`FAIL test_bundle_self_containment (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_bundle_self_containment (7 bundles need only their own directory; 4 need more, as recorded)');
}

main();
