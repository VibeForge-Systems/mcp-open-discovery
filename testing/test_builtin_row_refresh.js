'use strict';

// A builtin's stored row went stale on every upgrade, and mcp_od_store_verify reported the
// difference as a mismatch it did not count as an issue.
//
// THE DEFECT, measured on a live deployment upgraded from a July build. bootstrapBuiltinPlugins
// installs a builtin only when getPlugin(id) finds no row, and builtins keep version 1.0.0 across
// releases, so the row written at first boot was never rewritten. Its manifest_json and dist_hash
// still described the July dist/. Activation never noticed, because it reads a builtin's manifest
// from disk; mcp_od_store_verify reads the ROW, and on all eleven builtins it reported
//
//     hash: { declared: <July>, recomputed: <today>, match: false }, issues: []
//
// Two faults, both fixed and both covered here:
//   1. bootstrap now refreshes a builtin row whose manifest differs from the one on disk, and
//      records it in the audit log. A NON-builtin row is never touched: its manifest is what its
//      signature was verified against.
//   2. store_verify now reports a dist.hash mismatch as an issue, for any plugin. `match: false`
//      beside `issues: []` is a verdict whose empty half gets believed.
//
// Both are driven through the real compiled code (dist-ts/ and plugins/src/marketplace/dist/)
// against a real sqlite database. Every fixture value is synthetic.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
// The host no longer reads its tree through the cwd (src/runtime/app-root.ts), but the marketplace
// plugin's host-adapter FALLBACK still resolves the typed host as <cwd>/dist-ts/..., so pin it.
process.chdir(REPO);

const PLUGINS_DIST = path.join(REPO, 'dist-ts', 'src', 'plugins');
const BUILTIN_SRC = path.join(REPO, 'plugins', 'src');
const MARKETPLACE_DIST = path.join(BUILTIN_SRC, 'marketplace', 'dist');
const { computeDistHashDetailed } = require(path.join(MARKETPLACE_DIST, 'hash-utils.js'));

// A stored built-in row from before the mcpod-dist-v2 cutover: exactly what every server that
// upgrades across it holds at its first boot. refreshBuiltinRecord must rewrite it from the v2
// manifest on disk like any other stale row, so the stale value is deliberately a retired v1 one.
const STALE_HASH = `sha256:${'a'.repeat(64)}`;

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

/** A fresh database and plugin root for `fn`, with every path put back afterwards. */
async function withFreshStore(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-builtin-refresh-'));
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
    // Awaited, not returned: a returned promise would run the finally under the first await.
    return await fn({ db: require(path.join(PLUGINS_DIST, 'db', 'plugin-db.js')), dir });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    purgeHostCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function seedRow(db, { manifest, isBuiltin, extractionPath }) {
  const id = `${manifest.name}@${manifest.version}`;
  db.insertPlugin({
    id,
    name: manifest.name,
    version: manifest.version,
    manifest_json: JSON.stringify(manifest),
    bundle_blob: Buffer.from(''),
    dist_hash: manifest.dist.hash,
    bundle_size_bytes: 0,
    signature_data: null,
    signature_verified: 0,
    signer_key_id: null,
    signer_type: null,
    // Active, so bootstrap has nothing to activate and needs no MCP server.
    lifecycle_state: 'active',
    is_builtin: isBuiltin ? 1 : 0,
    installed_at: '2026-07-26T00:48:08.277Z',
    installed_by: 'system',
    source_url: null,
    source_type: 'local',
  });
  db.saveExtractionRecord(id, extractionPath, manifest.dist.hash);
  return id;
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

/** The manifest an earlier release shipped: same name and version, a different dist/. */
function staleCopy(manifest) {
  return { ...manifest, dist: { ...manifest.dist, hash: STALE_HASH, totalBytes: manifest.dist.totalBytes - 1 } };
}

function refreshEvents(db, id) {
  return db.getAuditLog(id, 50).filter((entry) => entry.event === 'builtin_refreshed');
}

/**
 * Seed every builtin as an active row that is current, except `target`, seeded stale. `targetIsBuiltin`
 * false plants the stale row as an INSTALLED bundle that happens to carry a builtin's id.
 */
function seedBuiltins(db, { target, targetIsBuiltin }) {
  const seeded = new Map();
  for (const { root, manifest } of builtinsOnDisk()) {
    const isTarget = manifest.name === target;
    const stored = isTarget ? staleCopy(manifest) : manifest;
    const id = seedRow(db, { manifest: stored, isBuiltin: isTarget ? targetIsBuiltin : true, extractionPath: root });
    seeded.set(id, { root, onDisk: manifest, storedJson: JSON.stringify(stored) });
  }
  return seeded;
}

async function runBootstrap() {
  await require(path.join(PLUGINS_DIST, 'plugin-registry.js')).bootstrapBuiltinPlugins();
}

async function testBootstrapRefreshesAStaleBuiltinRow() {
  await withFreshStore(async ({ db }) => {
    const seeded = seedBuiltins(db, { target: 'nmap', targetIsBuiltin: true });
    const id = 'nmap@1.0.0';
    assert.ok(seeded.has(id), 'fixture problem: nmap must be one of the builtins on disk');
    const { root, onDisk } = seeded.get(id);
    assert.notEqual(onDisk.dist.hash, STALE_HASH, 'fixture problem: the stale hash must differ from the real one');

    await runBootstrap();

    await check('the stale builtin row now records the manifest shipped on disk', () => {
      const row = db.getPlugin(id);
      assert.equal(row.manifest_json, JSON.stringify(onDisk));
      assert.equal(row.dist_hash, onDisk.dist.hash);
    });

    await check('its current extraction record carries the new hash and the builtin root', () => {
      const extraction = db.getCurrentExtraction(id);
      assert.equal(extraction.extracted_hash, onDisk.dist.hash);
      assert.equal(extraction.extraction_path, root);
    });

    await check('the refresh is in the audit log with the old and new dist hash', () => {
      const events = refreshEvents(db, id);
      assert.equal(events.length, 1, `expected one builtin_refreshed entry, got ${events.length}`);
      assert.equal(events[0].actor, 'system_bootstrap');
      assert.deepEqual(JSON.parse(events[0].detail), { previousDistHash: STALE_HASH, distHash: onDisk.dist.hash });
    });

    await check('CONTROL: builtin rows that were already current are left exactly as they were', () => {
      for (const [otherId, { storedJson }] of seeded) {
        if (otherId === id) continue;
        assert.equal(db.getPlugin(otherId).manifest_json, storedJson, `${otherId} was rewritten`);
        assert.equal(refreshEvents(db, otherId).length, 0, `${otherId} has a builtin_refreshed entry`);
      }
    });

    await runBootstrap();
    await check('CONTROL: a second boot over the refreshed row changes nothing', () => {
      assert.equal(refreshEvents(db, id).length, 1, 'a current row must not be refreshed again');
    });
  });
}

/**
 * THE SECOND UPGRADE. The first refresh shipped green, and the next deploy to change a builtin's
 * manifest crash-looped the live server on boot:
 *
 *     SqliteError: UNIQUE constraint failed: plugin_extractions.plugin_id, plugin_extractions.is_current
 *       at saveExtractionRecord ... at refreshBuiltinRecord ... at bootstrapBuiltinPlugins
 *
 * The table admits ONE superseded extraction per plugin. Install leaves one current row; the first
 * refresh demotes it, filling that slot; the second demoted another into the same slot. The case
 * above refreshes once, so it could not see this. This one replays that server's history.
 */
async function testRepeatedUpgradesKeepRefreshing() {
  await withFreshStore(async ({ db }) => {
    const seeded = seedBuiltins(db, { target: 'nmap', targetIsBuiltin: true });
    const id = 'nmap@1.0.0';
    const { root, onDisk } = seeded.get(id);
    const release = (digit) => ({ ...onDisk, dist: { ...onDisk.dist, hash: `mcpod-dist-v2:${digit.repeat(64)}` } });

    // The upgrade before this one: one superseded row and one current, as that server held them.
    assert.equal(db.refreshBuiltinRecord(id, release('b'), root), true, 'fixture problem: the first refresh');

    await runBootstrap();

    await check('the boot of a second upgrade refreshes the builtin row instead of failing', () => {
      const row = db.getPlugin(id);
      assert.equal(row.dist_hash, onDisk.dist.hash, 'the row was left at the previous release');
      assert.equal(db.getCurrentExtraction(id).extracted_hash, onDisk.dist.hash);
      assert.equal(refreshEvents(db, id).length, 2);
    });

    await check('any number of later upgrades refresh too', () => {
      for (const digit of ['c', 'd', 'e']) {
        assert.equal(db.refreshBuiltinRecord(id, release(digit), root), true, `the refresh to ${digit} did nothing`);
        assert.equal(db.getCurrentExtraction(id).extracted_hash, release(digit).dist.hash);
      }
    });

    await check('a plugin keeps exactly its current extraction and the one it superseded', () => {
      const rows = db.getAllExtractionPaths().filter((row) => row.plugin_id === id);
      assert.equal(rows.length, 2, `expected 2 extraction rows, got ${rows.length}`);
    });
  });
}

/**
 * A refresh is bookkeeping, so one that fails must not take the server down with it. The failure
 * is planted with a trigger, which aborts the refresh exactly where the real defect did.
 */
async function testAFailedRefreshDoesNotStopBoot() {
  await withFreshStore(async ({ db }) => {
    seedBuiltins(db, { target: 'nmap', targetIsBuiltin: true });
    const id = 'nmap@1.0.0';
    db.getDb().exec(`
      CREATE TRIGGER planted_refresh_failure BEFORE INSERT ON plugin_extractions
      BEGIN SELECT RAISE(ABORT, 'planted refresh failure'); END;
    `);

    let bootError = null;
    await runBootstrap().catch((error) => {
      bootError = error;
    });

    await check('a refresh that throws is logged and boot completes', () => {
      assert.equal(bootError, null, `bootstrap rejected: ${bootError?.message}`);
    });

    await check('and the row it could not refresh is left as it was, not half-written', () => {
      assert.equal(db.getPlugin(id).dist_hash, STALE_HASH);
      assert.equal(db.getCurrentExtraction(id).extracted_hash, STALE_HASH);
      assert.equal(refreshEvents(db, id).length, 0);
    });

    db.getDb().exec('DROP TRIGGER planted_refresh_failure');
    await runBootstrap();
    await check('CONTROL: without the planted failure the same boot refreshes it', () => {
      assert.notEqual(db.getPlugin(id).dist_hash, STALE_HASH);
      assert.equal(refreshEvents(db, id).length, 1);
    });
  });
}

async function testBootstrapNeverRewritesAnInstalledBundle() {
  await withFreshStore(async ({ db }) => {
    const seeded = seedBuiltins(db, { target: 'nmap', targetIsBuiltin: false });
    const id = 'nmap@1.0.0';
    const { storedJson, onDisk, root } = seeded.get(id);

    await runBootstrap();

    await check('a non-builtin row carrying a builtin id keeps the manifest it was installed with', () => {
      const row = db.getPlugin(id);
      assert.equal(row.is_builtin, 0, 'fixture problem: the row must be an installed bundle');
      assert.equal(row.manifest_json, storedJson);
      assert.equal(row.dist_hash, STALE_HASH);
      assert.equal(refreshEvents(db, id).length, 0);
    });

    await check('and the helper refuses it when called directly', () => {
      assert.equal(db.refreshBuiltinRecord(id, onDisk, root), false);
      assert.equal(db.getPlugin(id).dist_hash, STALE_HASH);
    });
  });
}

async function testStoreVerifyCountsAHashMismatchAsAnIssue() {
  await withFreshStore(async ({ db, dir }) => {
    const extractionRoot = path.join(dir, 'plugins', '.installed', 'sample-plugin@1.0.0');
    const distDir = path.join(extractionRoot, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.js'), 'module.exports = { createPlugin: async () => {} };\n');

    // The plugin copy of the walk returns the whole mcpod-dist-v2 value, never a bare hex.
    const { hash } = computeDistHashDetailed(distDir);
    const sampleManifest = {
      manifestVersion: '2',
      name: 'sample-plugin',
      version: '1.0.0',
      entry: 'dist/index.js',
      dist: { hash },
      capabilities: { tools: [], resources: [], prompts: [] },
    };
    const id = seedRow(db, { manifest: sampleManifest, isBuiltin: false, extractionPath: extractionRoot });
    // The same tree, recorded under the retired v1 spelling of the same hex. Seeded before the
    // tamper below so both rows see the identical, intact dist/.
    const v1Root = path.join(dir, 'plugins', '.installed', 'sample-v1@1.0.0');
    fs.cpSync(extractionRoot, v1Root, { recursive: true });
    const v1Id = seedRow(db, {
      manifest: {
        ...sampleManifest,
        name: 'sample-v1',
        dist: { hash: `sha256:${hash.slice('mcpod-dist-v2:'.length)}` },
      },
      isBuiltin: false,
      extractionPath: v1Root,
    });

    const tools = new Map();
    require(path.join(MARKETPLACE_DIST, 'index.js')).createPlugin(
      {
        registerTool(name, config, handler) {
          tools.set(name, handler);
        },
      },
      { pluginManager: {}, pluginDb: db },
    );
    const verify = async (pluginId = id) => {
      const response = await tools.get('mcp_od_store_verify')({ pluginId });
      assert.equal(response.isError, undefined, response.content?.[0]?.text);
      return response.structuredContent;
    };

    const intact = await verify();
    await check('CONTROL: an intact dist/ verifies and raises no dist.hash issue', () => {
      assert.equal(intact.hash.match, true);
      assert.equal(intact.hash.recomputed, hash, 'the recomputed value is reported exactly, tag and all');
      assert.ok(!intact.issues.some((issue) => /dist\.hash/.test(issue)), JSON.stringify(intact.issues));
    });

    const retired = await verify(v1Id);
    await check('a row recorded under a v1 dist hash is match:false with "re-sign needed", never compared', () => {
      assert.equal(retired.hash.match, false, 'the same hex under the retired tag must not match');
      assert.equal(retired.hash.code, 'DIST_HASH_V1');
      assert.ok(retired.issues.includes('v1 dist hash: re-sign needed'), JSON.stringify(retired.issues));
      assert.equal(retired.hash.recomputed, hash, 'the tree itself still walks, and its v2 value is shown');
    });

    fs.appendFileSync(path.join(distDir, 'index.js'), '// changed after install\n');
    const tampered = await verify();
    await check('a dist/ changed after install is a mismatch AND an issue', () => {
      assert.equal(tampered.hash.match, false);
      assert.ok(
        tampered.issues.some((issue) => /dist\.hash mismatch/.test(issue) && issue.includes(hash)),
        `the mismatch must be listed in issues; got ${JSON.stringify(tampered.issues)}`,
      );
    });
  });
}

async function main() {
  console.log('test_builtin_row_refresh');
  await testBootstrapRefreshesAStaleBuiltinRow();
  await testRepeatedUpgradesKeepRefreshing();
  await testAFailedRefreshDoesNotStopBoot();
  await testBootstrapNeverRewritesAnInstalledBundle();
  await testStoreVerifyCountsAHashMismatchAsAnIssue();
}

main()
  .then(() => {
    if (failures > 0) {
      console.error(`FAIL test_builtin_row_refresh (${failures} assertion(s) failed)`);
      process.exit(1);
    }
    console.log('PASS test_builtin_row_refresh');
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
