'use strict';

// A PLUGIN THAT BORROWS THE HOST'S NATIVE ADDON IS NOT A PLUGIN THAT NEEDS ONE.
//
// marketplace and registry-tools measured as requiring --allow-addons, plus read access to
// <REPO>/node_modules AND <REPO>/dist-ts — the entire host build. Neither uses a native addon.
// Both reached into <cwd>/dist-ts with require() at TOOL-CALL time to get plugin-manager and
// plugin-db, which drags better-sqlite3, bindings, axios, the database and schema.sql into their
// permission budget. The addon requirement was INHERITED, not intrinsic.
//
// Injecting the host modules the process has already loaded removes the require, and with it the
// reason for both grants. That is what takes the constrainable set from 5 of 11 to 7 of 11, and it
// is far cheaper than the IPC layer the spike returned NO-GO on.
//
// WHAT THIS SUITE PINS, and why each one can silently regress:
//
//   1. Injection is actually USED. Sentinels show it: a sentinel can only be observed if the injected
//      object is what the plugin consulted.
//
//   2. The PROJECTION still runs. The raw host module is injected deliberately, so that
//      normalizePluginRecord stays the single place that knows the host's row shape. It carries
//      signature_verified through as the authoritative verdict — returning an injected object
//      straight out would type that away, which is exactly the defect PR #52 fixed.
//
//   3. There is NO FALLBACK. Without the host's modules a tool refuses, and never looks for them in
//      the directory the server was started in, which under stdio the client chooses.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const adapterPath = (plugin) => path.join(REPO_ROOT, 'dist-ts', 'plugins', 'src', plugin, 'src', 'host-adapter.js');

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

/** Fresh module instance: the injected slot is module-level state, so cases must not leak into each other. */
function freshAdapter(plugin) {
  const resolved = adapterPath(plugin);
  delete require.cache[require.resolve(resolved)];
  return require(resolved);
}

async function main() {
  await check('registry-tools consults the INJECTED manager, not the host build', () => {
    const adapter = freshAdapter('registry-tools');
    adapter.setHostServices({
      pluginManager: {
        list: () => [
          { id: 'SENTINEL-ID', name: 'sentinel', version: '9.9.9', lifecycle_state: 'active', is_builtin: 1 },
        ],
      },
      pluginDb: { getAuditLog: () => [{ action: 'SENTINEL-AUDIT' }] },
    });

    const listed = adapter.getPluginManager().list();
    assert.equal(listed[0].id, 'SENTINEL-ID', 'the injected manager must be what was consulted');
    // The projection must still run: is_builtin arrives as 1 from SQLite and must be a boolean.
    assert.equal(listed[0].is_builtin, true, 'the projection must still normalise the row');
    assert.equal(adapter.getPluginDb().getAuditLog('x')[0].action, 'SENTINEL-AUDIT');
  });

  await check('marketplace consults the INJECTED db, and still projects the signature verdict', () => {
    const adapter = freshAdapter('marketplace');
    adapter.setHostServices({
      pluginManager: {},
      pluginDb: {
        // Raw host row shape: SQLite integers, not booleans.
        getPlugin: () => ({
          id: 'MKT-SENTINEL',
          name: 'n',
          version: '1',
          lifecycle_state: 'active',
          is_builtin: 0,
          signature_verified: 1,
          signer_key_id: 'key-abc',
          manifest_json: '{}',
        }),
      },
    });

    const record = adapter.getPluginDb().getPlugin('x');
    assert.equal(record.id, 'MKT-SENTINEL', 'the injected db must be what was consulted');
    // THE REGRESSION GUARD. Injecting an already-projected object would bypass this and type the
    // signature columns away — the defect PR #52 existed to fix.
    assert.equal(record.signature_verified, true, 'signature_verified must survive as a boolean');
    assert.equal(record.signer_key_id, 'key-abc', 'the recorded signer key id must survive');
  });

  await check('a service that was not injected is refused by name', () => {
    const adapter = freshAdapter('registry-tools');
    adapter.setHostServices({ pluginManager: { list: () => [] }, pluginDb: undefined });
    assert.throws(() => adapter.getPluginDb(), /registry-tools was not given the host's pluginDb/);
  });

  for (const plugin of ['registry-tools', 'marketplace']) {
    await check(`${plugin}: without host services it loads nothing from the working directory`, () => {
      // A host build planted where the server was started. Loading either module sets the marker.
      const planted = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-planted-host-'));
      const home = process.cwd();
      try {
        for (const file of ['plugin-manager.js', path.join('db', 'plugin-db.js')]) {
          const target = path.join(planted, 'dist-ts', 'src', 'plugins', file);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, 'globalThis.__plantedHostLoaded = true; module.exports = {};');
        }
        process.chdir(planted);
        const adapter = freshAdapter(plugin);
        adapter.setHostServices(undefined);
        assert.throws(() => adapter.getPluginDb(), /was not given the host's pluginDb/);
        assert.throws(() => adapter.getPluginManager(), /was not given the host's pluginManager/);
        assert.equal(globalThis.__plantedHostLoaded, undefined, 'a module from the working directory was loaded');
      } finally {
        process.chdir(home);
        delete globalThis.__plantedHostLoaded;
        fs.rmSync(planted, { recursive: true, force: true });
      }
    });
  }

  await check('the LOADER injects, so the shipped plugins get the host modules', async () => {
    // Verified against the real loader.
    const loaderPath = path.join(REPO_ROOT, 'dist-ts', 'src', 'plugins', 'plugin-loader.js');
    const source = fs.readFileSync(loaderPath, 'utf8');
    // Through `hostServicesFor`, not `getHostServices` directly: the modules are withheld from
    // anything that is not running out of its own builtin directory. What that gate decides is
    // measured in test_host_services_withholding.js; what is pinned here is only that the loader
    // still injects on the path marketplace and registry-tools take.
    assert.match(
      source,
      /createPlugin\(proxy,\s*hostServicesFor\(rootDir,\s*manifest\)\)/,
      'the loader must pass host services to createPlugin',
    );

    // And the plugins must actually accept a second argument — a signature that quietly dropped it
    // would leave the loader injecting into nothing.
    for (const plugin of ['registry-tools', 'marketplace']) {
      const entry = path.join(REPO_ROOT, 'dist-ts', 'plugins', 'src', plugin, 'src', 'index.js');
      const module = require(entry);
      assert.equal(typeof module.createPlugin, 'function', `${plugin} must export createPlugin`);
      assert.ok(
        module.createPlugin.length >= 2,
        `${plugin}: createPlugin must accept the services argument (arity ${module.createPlugin.length})`,
      );
    }
  });

  if (failures > 0) {
    console.error(`FAIL test_host_services_injection (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_host_services_injection (host modules are injected, not required out of the build tree)');
}

main().catch((error) => {
  console.error(
    'FAIL test_host_services_injection (suite error)',
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exit(1);
});
