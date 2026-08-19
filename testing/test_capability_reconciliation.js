'use strict';

// The plugin database recorded what plugins DECLARED, never what they REGISTERED, and only ever
// added rows.
//
// insertPlugin wrote plugin_tools from manifest.capabilities.tools with INSERT OR IGNORE, at
// install time only. Nothing reconciled, nothing deleted. On a live server that was wrong in both
// directions at once:
//
//   UNDER-COUNT: credentials gained mcp_od_credentials_update in an upgrade. insertPlugin does
//   not run for an already-installed builtin, so the tool registered, worked, and had no row.
//
//   OVER-COUNT: openapi-bridge declares three petstore_* tools that exist only when
//   OPENAPI_BRIDGE_CONFIG points at a spec. Unset, they never register — but they were written at
//   install and sat is_active = 1 indefinitely.
//
// /health reported 79 tools: 77 real, plus 3 phantom, minus 1 missing. It looked measured. It was
// stale bookkeeping, which is worse than a hardcoded number because it looks trustworthy.
//
// These tests drive the real reconcilePluginCapabilities against a real database.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');

function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-recon-'));
  const saved = { DATA_DIR: process.env.DATA_DIR, PLUGIN_DB_PATH: process.env.PLUGIN_DB_PATH };
  process.env.DATA_DIR = dir;
  process.env.PLUGIN_DB_PATH = path.join(dir, 'plugin_store.db');

  const distDir = path.join(REPO, 'dist-ts', 'src', 'plugins', 'db');
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(distDir + path.sep)) delete require.cache[key];
  }

  try {
    return fn(require(path.join(distDir, 'plugin-db.js')), dir);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(distDir + path.sep)) delete require.cache[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function install(db, id, declaredTools) {
  db.insertPlugin({
    id,
    name: id.split('@')[0],
    version: '1.0.0',
    manifest_json: JSON.stringify({ capabilities: { tools: declaredTools } }),
    bundle_blob: Buffer.from(''),
    dist_hash: 'sha256:test',
    bundle_size_bytes: 0,
    signature_data: null,
    signature_verified: 0,
    signer_key_id: null,
    signer_type: null,
    lifecycle_state: 'active',
    is_builtin: 1,
    installed_at: '2026-01-01T00:00:00.000Z',
    installed_by: 'test',
    source_url: null,
    source_type: 'builtin',
    previous_version_id: null,
    update_pending: 0,
    manifest: { capabilities: { tools: declaredTools, resources: [], prompts: [] } },
  });

  // insertPlugin writes rows with is_active = 0 (schema default); activation flips them on.
  // Crucially it flips ALL of the plugin's declared rows indiscriminately — which is exactly how
  // three petstore_* tools that never register ended up is_active = 1 on a live server.
  db.setPluginCapabilityActiveState(id, true);
}

const names = (db) => db.getActiveToolNames().sort();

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

function main() {
  check('a tool added by an upgrade gets a row', () => {
    withDb((db) => {
      install(db, 'creds@1.0.0', ['add', 'get']);
      assert.deepEqual(names(db), ['add', 'get'], 'baseline from install');

      // The upgrade case: same installed plugin, now registering a third tool.
      const changed = db.reconcilePluginCapabilities('creds@1.0.0', {
        tools: ['add', 'get', 'update'],
        resources: [],
        prompts: [],
      });

      assert.deepEqual(names(db), ['add', 'get', 'update'], 'the new tool must be recorded');
      assert.deepEqual(changed.toolsAdded, ['update']);
      assert.deepEqual(changed.toolsRemoved, []);
    });
  });

  check('a declared tool that never registers is removed', () => {
    withDb((db) => {
      // openapi-bridge exactly: five declared, only the two management tools register.
      install(db, 'openapi-bridge@0.1.0', [
        'openapi_bridge_status',
        'openapi_bridge_list_specs',
        'petstore_listpets',
        'petstore_createpets',
        'petstore_showpetbyid',
      ]);
      assert.equal(names(db).length, 5, 'install records every declaration');

      const changed = db.reconcilePluginCapabilities('openapi-bridge@0.1.0', {
        tools: ['openapi_bridge_status', 'openapi_bridge_list_specs'],
        resources: [],
        prompts: [],
      });

      assert.deepEqual(names(db), ['openapi_bridge_list_specs', 'openapi_bridge_status']);
      assert.deepEqual(changed.toolsRemoved.sort(), [
        'petstore_createpets',
        'petstore_listpets',
        'petstore_showpetbyid',
      ]);
      assert.equal(
        names(db).some((n) => n.startsWith('petstore')),
        false,
        'phantom tools must not survive reconciliation',
      );
    });
  });

  check('add and remove in the same upgrade', () => {
    withDb((db) => {
      install(db, 'p@1.0.0', ['keep', 'dropped']);
      const changed = db.reconcilePluginCapabilities('p@1.0.0', {
        tools: ['keep', 'added'],
        resources: [],
        prompts: [],
      });
      assert.deepEqual(names(db), ['added', 'keep']);
      assert.deepEqual(changed.toolsAdded, ['added']);
      assert.deepEqual(changed.toolsRemoved, ['dropped']);
    });
  });

  check('a plugin that registers nothing has all its rows cleared', () => {
    withDb((db) => {
      install(db, 'p@1.0.0', ['a', 'b']);
      // The empty set is the case a naive NOT IN () would turn into a syntax error, silently
      // leaving every stale row behind.
      const changed = db.reconcilePluginCapabilities('p@1.0.0', { tools: [], resources: [], prompts: [] });
      assert.deepEqual(names(db), []);
      assert.deepEqual(changed.toolsRemoved.sort(), ['a', 'b']);
    });
  });

  check('reconciliation is idempotent', () => {
    withDb((db) => {
      install(db, 'p@1.0.0', ['a']);
      const set = { tools: ['a', 'b'], resources: [], prompts: [] };
      db.reconcilePluginCapabilities('p@1.0.0', set);
      const second = db.reconcilePluginCapabilities('p@1.0.0', set);
      assert.deepEqual(names(db), ['a', 'b']);
      assert.deepEqual(second.toolsAdded, [], 'a repeat run must report no change');
      assert.deepEqual(second.toolsRemoved, []);
    });
  });

  check('one plugin cannot disturb another', () => {
    withDb((db) => {
      install(db, 'a@1.0.0', ['a_one', 'a_two']);
      install(db, 'b@1.0.0', ['b_one']);
      db.reconcilePluginCapabilities('b@1.0.0', { tools: ['b_one', 'b_two'], resources: [], prompts: [] });
      assert.deepEqual(names(db), ['a_one', 'a_two', 'b_one', 'b_two'], 'plugin a must be untouched');
      db.reconcilePluginCapabilities('a@1.0.0', { tools: [], resources: [], prompts: [] });
      assert.deepEqual(names(db), ['b_one', 'b_two'], 'clearing a must not clear b');
    });
  });

  check('reconciled rows are active, so the health count sees them', () => {
    withDb((db) => {
      install(db, 'p@1.0.0', ['a']);
      db.setPluginCapabilityActiveState('p@1.0.0', false);
      assert.deepEqual(names(db), [], 'deactivated rows are excluded by design');

      db.reconcilePluginCapabilities('p@1.0.0', { tools: ['a', 'b'], resources: [], prompts: [] });
      assert.deepEqual(names(db), ['a', 'b'], 'reconciliation marks the live set active');
    });
  });

  if (failures > 0) {
    console.error(`FAIL test_capability_reconciliation (${failures} assertion(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_capability_reconciliation');
}

main();
