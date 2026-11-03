'use strict';

// MCP 2026-07-28 says a server SHOULD return tools from tools/list in a deterministic order so
// clients can cache them. Nothing here guaranteed that.
//
// Three separate places decided the order, and none of them was sorted:
//
//   getActiveToolNames  — a bare SELECT with no ORDER BY. Feeds the /health tool count and the
//                         registry stats. SQLite's scan order is stable in practice and promised
//                         by nothing.
//   getActivePlugins    — also unordered, and it drives the activation loop at boot. The SDK
//                         derives the WIRE order of tools/list from registration order, so an
//                         arbitrary activation sequence is an arbitrary wire sequence.
//   readdirSync         — filesystem order (ext4 returns directory-hash order). On a FRESH
//                         database this is what installs and first registers every builtin.
//
// The tests below drive the real compiled code. The recurring shape is: write things in a
// deliberately scrambled sequence and assert the read comes back in the same order as if they had
// been written alphabetically. A test that inserts in order and asserts order proves nothing.
//
// The last test is the one that would be easy to leave out. Fresh boot orders by DIRECTORY name
// and warm boot orders by MANIFEST name; those are the same sequence today only because every
// builtin happens to name both the same. Nothing enforces that but this.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { assertSortedBy } = require('./helpers/ordering');

const REPO = path.resolve(__dirname, '..');
const DB_DIST = path.join(REPO, 'dist-ts', 'src', 'plugins', 'db');
const BUILTIN_SRC = path.join(REPO, 'plugins', 'src');

let failures = 0;
// Awaits fn so an async check's teardown cannot run while the code under test is still going.
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-order-'));
  const saved = { DATA_DIR: process.env.DATA_DIR, PLUGIN_DB_PATH: process.env.PLUGIN_DB_PATH };
  process.env.DATA_DIR = dir;
  process.env.PLUGIN_DB_PATH = path.join(dir, 'plugin_store.db');

  const purge = () => {
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(DB_DIST + path.sep)) delete require.cache[key];
    }
  };
  purge();

  try {
    return fn(require(path.join(DB_DIST, 'plugin-db.js')));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    purge();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function install(db, { id, name, version, tools, isBuiltin = 1, state = 'active' }) {
  db.insertPlugin({
    id,
    name,
    version,
    manifest_json: JSON.stringify({ capabilities: { tools } }),
    bundle_blob: Buffer.from(''),
    dist_hash: 'sha256:test',
    bundle_size_bytes: 0,
    signature_data: null,
    signature_verified: 0,
    signer_key_id: null,
    signer_type: null,
    lifecycle_state: state,
    is_builtin: isBuiltin,
    installed_at: '2026-01-01T00:00:00.000Z',
    installed_by: 'test',
    source_url: null,
    source_type: 'builtin',
    previous_version_id: null,
    update_pending: 0,
    manifest: { capabilities: { tools, resources: [], prompts: [] } },
  });
  db.setPluginCapabilityActiveState(id, true);
}

async function main() {
  await check('the tool list is sorted, whatever order the rows were written in', () => {
    // Scrambled deliberately: plugin names, tool names and the interleaving between them are all
    // out of order, so a result that comes back sorted cannot be insertion order in disguise.
    const scrambled = withDb((db) => {
      install(db, { id: 'zeta@1.0.0', name: 'zeta', version: '1.0.0', tools: ['mcp_od_zed', 'mcp_od_alpha'] });
      install(db, { id: 'alpha@1.0.0', name: 'alpha', version: '1.0.0', tools: ['mcp_od_mid'] });
      install(db, { id: 'mid@1.0.0', name: 'mid', version: '1.0.0', tools: ['mcp_od_beta', 'mcp_od_yankee'] });
      return db.getActiveToolNames();
    });

    assert.deepEqual(scrambled, ['mcp_od_alpha', 'mcp_od_beta', 'mcp_od_mid', 'mcp_od_yankee', 'mcp_od_zed']);
    // Stated through the shared vocabulary: this surface's contract really IS sortedness, unlike
    // the wire order of tools/list. See helpers/ordering.js and test_ordering_contract.js.
    assertSortedBy(scrambled, (name) => name, 'getActiveToolNames');

    // Same set, written alphabetically. Deterministic means these two agree.
    const ordered = withDb((db) => {
      install(db, { id: 'alpha@1.0.0', name: 'alpha', version: '1.0.0', tools: ['mcp_od_mid'] });
      install(db, { id: 'mid@1.0.0', name: 'mid', version: '1.0.0', tools: ['mcp_od_beta', 'mcp_od_yankee'] });
      install(db, { id: 'zeta@1.0.0', name: 'zeta', version: '1.0.0', tools: ['mcp_od_alpha', 'mcp_od_zed'] });
      return db.getActiveToolNames();
    });

    assert.deepEqual(scrambled, ordered, 'two different write orders must read back identically');
  });

  await check('a tool_name shared by two plugins still reports both rows', () => {
    // plugin_tools is UNIQUE(plugin_id, tool_name) — the name is unique only WITHIN a plugin, so two
    // plugins may each hold a row for the same tool. Reachable in practice: rows survive
    // deactivation, so two versions of one plugin can both carry it.
    const names = withDb((db) => {
      install(db, { id: 'shared@2.0.0', name: 'shared', version: '2.0.0', tools: ['mcp_od_dup'] });
      install(db, { id: 'shared@1.0.0', name: 'shared', version: '1.0.0', tools: ['mcp_od_dup'] });
      return db.getActiveToolNames();
    });
    assert.deepEqual(names, ['mcp_od_dup', 'mcp_od_dup'], 'sorting must not collapse or drop a duplicate name');
  });

  await check('the tool query sorts on a TOTAL key, so tied names cannot reorder', () => {
    // Read against the compiled query text rather than behaviour, and deliberately so: the tie above
    // is invisible through getActiveToolNames, which returns names only — both orderings of those two
    // rows produce the identical array. There is no behavioural probe for it.
    //
    // It still matters. ORDER BY on a non-total key leaves ties in whatever order SQLite reaches
    // them, so the moment anything selects plugin_id alongside the name — per-plugin tool identity is
    // the obvious next consumer — the nondeterminism is back. The tiebreak costs nothing; this keeps
    // someone from tidying it away as redundant.
    const compiled = fs.readFileSync(path.join(DB_DIST, 'plugin-db.js'), 'utf8');
    const query = compiled.match(/SELECT tool_name FROM plugin_tools WHERE is_active = 1[^']*/);
    assert.ok(query, 'the active-tool query moved or was rewritten — update this guard');
    assert.match(query[0], /ORDER BY tool_name ASC, plugin_id ASC/, `not a total order: ${query[0]}`);
  });

  await check('the boot activation sequence is fixed, so the wire order is too', () => {
    const scrambled = withDb((db) => {
      install(db, { id: 'zabbix@1.0.0', name: 'zabbix', version: '1.0.0', tools: ['z'] });
      install(db, { id: 'credentials@1.0.0', name: 'credentials', version: '1.0.0', tools: ['c'] });
      install(db, { id: 'nmap@1.0.0', name: 'nmap', version: '1.0.0', tools: ['n'] });
      return db.getActivePlugins().map((plugin) => plugin.id);
    });
    assert.deepEqual(scrambled, ['credentials@1.0.0', 'nmap@1.0.0', 'zabbix@1.0.0']);
  });

  await check('builtins activate before third-party plugins', () => {
    // Matches how getAllPlugins already orders. Worth pinning: an ordering that disagrees with the
    // other view of the same table is a trap for anyone diffing the two.
    const ids = withDb((db) => {
      install(db, {
        id: 'aaa-third-party@1.0.0',
        name: 'aaa-third-party',
        version: '1.0.0',
        tools: ['a'],
        isBuiltin: 0,
      });
      install(db, { id: 'zzz-builtin@1.0.0', name: 'zzz-builtin', version: '1.0.0', tools: ['z'], isBuiltin: 1 });
      return db.getActivePlugins().map((plugin) => plugin.id);
    });
    assert.deepEqual(ids, ['zzz-builtin@1.0.0', 'aaa-third-party@1.0.0'], 'is_builtin outranks the name');
  });

  await check('two active rows sharing a name are ordered by id', () => {
    // plugins.name is not unique — getPluginByName exists precisely because several rows can share
    // one — so `name ASC` alone is not a total order. id is the PRIMARY KEY and always is.
    const ids = withDb((db) => {
      install(db, { id: 'proxmox@1.2.0', name: 'proxmox', version: '1.2.0', tools: ['b'] });
      install(db, { id: 'proxmox@1.10.0', name: 'proxmox', version: '1.10.0', tools: ['a'] });
      return db.getActivePlugins().map((plugin) => plugin.id);
    });
    assert.deepEqual(ids, ['proxmox@1.10.0', 'proxmox@1.2.0'], 'a name tie must resolve identically every boot');
  });

  await check('only active plugins and active rows are returned', () => {
    const { plugins, tools } = withDb((db) => {
      install(db, { id: 'live@1.0.0', name: 'live', version: '1.0.0', tools: ['mcp_od_live'] });
      install(db, { id: 'dead@1.0.0', name: 'dead', version: '1.0.0', tools: ['mcp_od_dead'], state: 'inactive' });
      db.setPluginCapabilityActiveState('dead@1.0.0', false);
      return { plugins: db.getActivePlugins().map((p) => p.id), tools: db.getActiveToolNames() };
    });
    // Sorting must not have widened what the queries select.
    assert.deepEqual(plugins, ['live@1.0.0']);
    assert.deepEqual(tools, ['mcp_od_live']);
  });

  await check('deterministic is not frozen — a tool added later appears, in its sorted position', () => {
    // The failure mode worth guarding against is over-reaching on "deterministic" and pinning the
    // list. A client that re-reads tools/list after a plugin activates expects the change.
    const names = withDb((db) => {
      install(db, { id: 'p@1.0.0', name: 'p', version: '1.0.0', tools: ['mcp_od_aaa', 'mcp_od_zzz'] });
      const before = db.getActiveToolNames();
      assert.deepEqual(before, ['mcp_od_aaa', 'mcp_od_zzz']);

      db.reconcilePluginCapabilities('p@1.0.0', {
        tools: ['mcp_od_aaa', 'mcp_od_zzz', 'mcp_od_mmm'],
        resources: [],
        prompts: [],
      });
      return db.getActiveToolNames();
    });
    assert.deepEqual(names, ['mcp_od_aaa', 'mcp_od_mmm', 'mcp_od_zzz'], 'the new tool must appear, sorted into place');
  });

  await check('bootstrap enumerates builtin directories sorted, not in filesystem order', async () => {
    // Behavioural, not a source grep. readdirSync is patched to hand back the real entries in
    // REVERSE, and existsSync is patched to report no manifest so the loop enumerates all eleven
    // and installs none. What the loop asks about, in the order it asks, is the sequence that
    // becomes the first-boot registration order.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-bootstrap-'));
    const saved = { DATA_DIR: process.env.DATA_DIR, PLUGIN_DB_PATH: process.env.PLUGIN_DB_PATH };
    const realFs = require('node:fs');
    const realReaddir = realFs.readdirSync;
    const realExists = realFs.existsSync;
    const asked = [];

    process.env.DATA_DIR = dir;
    process.env.PLUGIN_DB_PATH = path.join(dir, 'plugin_store.db');

    const registryDist = path.join(REPO, 'dist-ts', 'src', 'plugins');
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(registryDist + path.sep)) delete require.cache[key];
    }

    try {
      realFs.readdirSync = (target, options) => {
        const entries = realReaddir(target, options);
        return path.resolve(String(target)) === BUILTIN_SRC ? [...entries].reverse() : entries;
      };
      realFs.existsSync = (target) => {
        const value = String(target);
        if (value.endsWith('mcp-plugin.json') && value.startsWith(BUILTIN_SRC + path.sep)) {
          asked.push(path.basename(path.dirname(value)));
          return false;
        }
        return realExists(target);
      };

      const registry = require(path.join(registryDist, 'plugin-registry.js'));
      // Awaited INSIDE the try, not returned out of it. Returning the promise would run the finally
      // — restoring readdirSync and existsSync — while bootstrap was still walking the directory.
      //
      // EXPECTED TO REJECT. Every manifest is reported missing, so the walk finds no built-in
      // plugin, and bootstrap fails closed rather than starting empty (discoverBuiltinPluginRoots in
      // src/plugins/plugin-registry.ts; testing/test_foreign_cwd_boot.js owns that behaviour). The
      // refusal comes after the walk, so the order the walk asked in is still what is measured.
      await assert.rejects(registry.bootstrapBuiltinPlugins(), /No built-in plugins found/);

      const expected = realReaddir(BUILTIN_SRC, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();

      assert.ok(asked.length > 1, `nothing was enumerated (${asked.length} entries) — the patch missed`);
      assert.deepEqual(asked, expected, 'builtins must be enumerated alphabetically, not in readdir order');

      // The point of the whole exercise: fresh boot orders by DIRECTORY name and warm boot orders
      // by MANIFEST name. They are one sequence only while those agree.
      const manifestNames = expected.map(
        (name) => JSON.parse(realFs.readFileSync(path.join(BUILTIN_SRC, name, 'mcp-plugin.json'), 'utf8')).name,
      );
      assert.deepEqual(
        manifestNames,
        expected,
        'a builtin whose directory name differs from its manifest name splits first-boot order from every later boot',
      );
    } finally {
      realFs.readdirSync = realReaddir;
      realFs.existsSync = realExists;
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      for (const key of Object.keys(require.cache)) {
        if (key.startsWith(registryDist + path.sep)) delete require.cache[key];
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

main()
  .then(() => {
    if (failures > 0) {
      console.error(`FAIL test_deterministic_capability_order (${failures} assertion(s) failed)`);
      process.exit(1);
    }
    console.log('PASS test_deterministic_capability_order');
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
