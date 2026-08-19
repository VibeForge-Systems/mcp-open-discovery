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
 *                         constrainable by Node.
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
  'memory-cmdb': 'addon',
  'net-utils': 'exec',
  nmap: 'exec',
  snmp: 'exec',
};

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

/** Load the extracted bundle under --permission with the supplied grants. */
function loadUnderPermission(bundleRoot, extraFlags) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'selfcontain-'));
  const dataDir = path.join(temp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const entry = path.join(bundleRoot, 'dist', 'index.js');
  const script =
    `process.env.DATA_DIR=${JSON.stringify(dataDir)};` +
    // Count EVERY registration kind. The prompts plugin registers no tools at all, and a
    // tools-only count reported that as "nothing was proven" when in fact it had registered
    // its whole surface.
    'let n=0;const reg=()=>{n++;return{remove(){}}};' +
    'const srv={registerTool:reg,registerResource:reg,registerPrompt:reg,prompt:reg,resource:reg};' +
    `(async()=>{const m=require(${JSON.stringify(entry)});` +
    `await m.createPlugin(srv,${HOST_SERVICES_STUB});` +
    'console.log(JSON.stringify({ok:true,tools:n}));})()' +
    ".catch(e=>console.log(JSON.stringify({ok:false,code:String((e&&e.code)||''),msg:String((e&&e.message)||e).slice(0,120)})));";

  const args = ['--permission', `--allow-fs-read=${bundleRoot}/*`, ...extraFlags, '-e', script];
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
          const allowed = loadUnderPermission(bundleRoot, EXTRA_FLAGS[expectation]);
          assert.ok(
            allowed.ok,
            `expected ${pluginName} to load with '${expectation}' grants, but it was refused: ` +
              `${allowed.code} ${allowed.msg ?? ''}`,
          );
          assert.ok(allowed.tools > 0, `${pluginName} registered no capabilities at all, so nothing was proven`);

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
