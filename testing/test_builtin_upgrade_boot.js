'use strict';

// An UPGRADED server must boot over the built-in rows an earlier release wrote, whatever changed
// inside the built-ins since.
//
// THE DEFECT THIS GUARDS. bootstrapBuiltinPlugins (src/plugins/plugin-registry.ts) looks each
// built-in up by `name@version`. On a hit it refreshes the stored row from the manifest on disk;
// on a miss it INSTALLS AND ACTIVATES a new row. So a built-in whose version changes between
// releases misses on every upgraded server: the new `name@<new>` row is activated beside the still
// active `name@<old>` row, both register the same tools, and the new row fails on every boot with
// `Tool ... is already registered`. It used to stop the boot. A fresh install has no old
// row, which is why nothing else in the bar saw it.
//
// The convention that avoids it: a built-in keeps its version across releases and is refreshed in
// place (testing/test_builtin_row_refresh.js covers the refresh itself). Changing a built-in's
// version therefore needs a migration of the old row first, and this test is where that shows up:
// PREVIOUSLY_SHIPPED lists the versions an upgraded server can hold, and a bump fails here until
// the migration exists and the list says so.
//
// Driven through the real compiled host (dist-ts/) against a real sqlite database, with every row
// seeded the way an earlier release's first boot left it: active, built-in, and recording a
// different dist/ than the one on disk now. Every fixture value is synthetic.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
// The marketplace plugin's host-adapter fallback resolves the typed host as <cwd>/dist-ts/...
process.chdir(REPO);

const PLUGINS_DIST = path.join(REPO, 'dist-ts', 'src', 'plugins');
const BUILTIN_SRC = path.join(REPO, 'plugins', 'src');

// The built-in versions released servers hold rows for. Changing a built-in's version without a
// migration of these rows breaks every upgraded server's boot; add the migration first, then the
// new version here beside the old one.
const PREVIOUSLY_SHIPPED = Object.freeze({
  credentials: '1.0.0',
  marketplace: '1.0.0',
  'memory-cmdb': '1.0.0',
  'net-utils': '1.0.0',
  nmap: '1.0.0',
  'openapi-bridge': '0.1.0',
  prompts: '1.0.0',
  proxmox: '1.0.0',
  'registry-tools': '1.0.0',
  snmp: '1.0.0',
  zabbix: '1.0.0',
});

// What an earlier build recorded: a retired-format hash, so it differs from every current one.
const EARLIER_HASH = `sha256:${'b'.repeat(64)}`;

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

function purgeHostCache() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(PLUGINS_DIST + path.sep)) delete require.cache[key];
  }
}

async function withFreshStore(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-builtin-upgrade-'));
  const keys = ['DATA_DIR', 'PLUGIN_DB_PATH', 'PLUGINS_ROOT', 'PLUGIN_STAGING_DIR'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.DATA_DIR = dir;
  process.env.PLUGIN_DB_PATH = path.join(dir, 'plugin_store.db');
  // The boot sweep reclaims undeclared directories under PLUGINS_ROOT/.installed; it must never
  // see the repository's.
  process.env.PLUGINS_ROOT = path.join(dir, 'plugins');
  process.env.PLUGIN_STAGING_DIR = path.join(dir, 'staging');
  purgeHostCache();
  try {
    return await fn({ db: require(path.join(PLUGINS_DIST, 'db', 'plugin-db.js')) });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    purgeHostCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function builtinsOnDisk() {
  return fs
    .readdirSync(BUILTIN_SRC, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(BUILTIN_SRC, entry.name, 'mcp-plugin.json')))
    .map((entry) => ({
      root: path.join(BUILTIN_SRC, entry.name),
      manifest: JSON.parse(fs.readFileSync(path.join(BUILTIN_SRC, entry.name, 'mcp-plugin.json'), 'utf8')),
    }))
    .sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
}

/** The row an earlier release's first boot wrote for this built-in. */
function seedEarlierRow(db, { root, manifest }) {
  const version = PREVIOUSLY_SHIPPED[manifest.name];
  const stored = { ...manifest, version, dist: { ...manifest.dist, hash: EARLIER_HASH } };
  const id = `${manifest.name}@${version}`;
  db.insertPlugin({
    id,
    name: manifest.name,
    version,
    manifest_json: JSON.stringify(stored),
    bundle_blob: Buffer.from(''),
    dist_hash: EARLIER_HASH,
    bundle_size_bytes: 0,
    signature_data: null,
    signature_verified: 0,
    signer_key_id: null,
    signer_type: null,
    lifecycle_state: 'active',
    is_builtin: 1,
    installed_at: '2026-10-01T00:00:00.000Z',
    installed_by: 'system',
    source_url: null,
    source_type: 'local',
  });
  db.saveExtractionRecord(id, root, EARLIER_HASH);
  return id;
}

async function main() {
  const onDisk = builtinsOnDisk();

  await check('every built-in on disk is one an upgraded server can already hold', () => {
    const unknown = onDisk.map(({ manifest }) => manifest.name).filter((name) => !(name in PREVIOUSLY_SHIPPED));
    assert.deepEqual(unknown, [], 'a new built-in needs no migration, but must be listed here once released');
  });

  await withFreshStore(async ({ db }) => {
    const seeded = new Map(onDisk.map((builtin) => [builtin.manifest.name, seedEarlierRow(db, builtin)]));

    let bootError = null;
    try {
      await require(path.join(PLUGINS_DIST, 'plugin-registry.js')).bootstrapBuiltinPlugins();
    } catch (error) {
      bootError = error;
    }

    await check('the upgraded server boots', () => {
      assert.equal(bootError, null, `bootstrap threw: ${bootError?.message}`);
    });

    await check('each built-in still has exactly one row, the one the earlier release wrote', () => {
      const rows = db.getAllPlugins();
      for (const { manifest } of onDisk) {
        const ids = rows.filter((row) => row.name === manifest.name).map((row) => row.id);
        assert.deepEqual(
          ids,
          [seeded.get(manifest.name)],
          `${manifest.name}: version ${manifest.version} on disk, but upgraded servers hold ` +
            `${seeded.get(manifest.name)}; changing a built-in's version needs a migration of that row`,
        );
      }
    });

    await check('each of those rows is refreshed to the dist/ on disk and stays active', () => {
      for (const { manifest } of onDisk) {
        const row = db.getPlugin(seeded.get(manifest.name));
        assert.equal(row.dist_hash, manifest.dist.hash, `${manifest.name}: the row was not refreshed`);
        assert.equal(row.lifecycle_state, 'active', `${manifest.name}: lifecycle ${row.lifecycle_state}`);
      }
    });

    await check('no tool is registered by two active rows', () => {
      const names = db.getActiveToolNames();
      const duplicated = names.filter((name, index) => names.indexOf(name) !== index);
      assert.deepEqual(duplicated, []);
    });
  });

  if (failures) {
    console.error(`\n${failures} built-in upgrade-boot check(s) failed`);
    process.exit(1);
  }
  console.log('\nPASS test_builtin_upgrade_boot');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
