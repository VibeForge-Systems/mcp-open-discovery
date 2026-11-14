'use strict';

// A PLUGIN ROW IN 'error' ALWAYS SAYS WHY, AND A ROW THAT DOES NOT IS STILL HANDLED.
//
// Boot records a failed activation as 'error' with `<code>: <message>` in last_error. update() did
// not: when an update of a plugin in 'error' failed, it restored 'error' with no detail, and
// setPluginLifecycleState wrote that missing detail over last_error. The row then said 'error' and
// nothing else, and deployments may hold such rows already.
//
// Asserted through the real compiled manager and registry on a real sqlite database:
//   1. boot over two legacy 'error' rows with a NULL last_error completes, retries both, and leaves
//      the one that activates 'active' and the one that fails 'error' with its message;
//   2. a failed update of a plugin in 'error' keeps its message, both when the new version does
//      not install and when it installs and then fails to activate;
//   3. setPluginLifecycleState never stores NULL for 'error', even from a caller that passes none.
//
// Every fixture is synthetic, signed with a keypair generated for this run. Binds no ports.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const distHashV2 = require('./helpers/dist_hash_v2.js');
const { expectCompletion } = require('./helpers/suite-completion');

const done = expectCompletion('test_lifecycle_error_message');

const REPO = path.resolve(__dirname, '..');
const FIXTURE_KEY_ID = 'error-message-fixture-key';
const fixtureKeys = crypto.generateKeyPairSync('ed25519');
const SEEDED_MESSAGE = 'SEEDED: failed before this run';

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

/** A signed plugin directory. `fails` makes its createPlugin throw, so activation fails. */
function writePlugin(rootDir, name, version, { fails = false } = {}) {
  const distDir = path.join(rootDir, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  const tool = `${name.replace(/-/g, '_')}_ping`;
  fs.writeFileSync(
    path.join(distDir, 'index.js'),
    fails
      ? "module.exports.createPlugin = async () => { throw new Error('activation refused on purpose'); };\n"
      : `module.exports.createPlugin = async (server) => {
  server.registerTool('${tool}', { description: 'fixture' }, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
};
`,
  );
  const hash = distHashV2.distHashOf(distDir);
  const manifest = {
    manifestVersion: '2',
    name,
    version,
    entry: 'dist/index.js',
    dist: { hash },
    signatures: [
      {
        alg: 'Ed25519',
        keyId: FIXTURE_KEY_ID,
        signature: crypto.sign(null, Buffer.from(hash, 'utf8'), fixtureKeys.privateKey).toString('base64'),
      },
    ],
    capabilities: { tools: fails ? [] : [tool] },
  };
  fs.writeFileSync(path.join(rootDir, 'mcp-plugin.json'), JSON.stringify(manifest, null, 2));
  return rootDir;
}

async function quietly(fn) {
  const original = process.stderr.write;
  process.stderr.write = function swallow(_chunk, ...rest) {
    const callback = rest.find((arg) => typeof arg === 'function');
    if (callback) callback();
    return true;
  };
  try {
    return await fn();
  } finally {
    process.stderr.write = original;
  }
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-error-message-'));
  const dataDir = path.join(tempRoot, 'data');
  const pluginsRoot = path.join(tempRoot, 'plugins');
  const fixtures = path.join(tempRoot, 'fixtures');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(pluginsRoot, { recursive: true });

  const keys = [
    'DATA_DIR',
    'PLUGIN_DB_PATH',
    'PLUGINS_ROOT',
    'PLUGIN_STAGING_DIR',
    'MCPOD_SANDBOX_TIER',
    'REQUIRE_SIGNATURES',
    'PLUGIN_REQUIRE_SIGNED',
    'STRICT_CAPABILITIES',
    'PLUGIN_STRICT_CAPABILITIES',
  ];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.DATA_DIR = dataDir;
  process.env.PLUGIN_DB_PATH = path.join(dataDir, 'plugin_store.db');
  process.env.PLUGINS_ROOT = pluginsRoot;
  process.env.PLUGIN_STAGING_DIR = path.join(tempRoot, 'staging');
  process.env.MCPOD_SANDBOX_TIER = 'off';
  for (const key of keys.slice(5)) delete process.env[key];

  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const db = require(path.join(REPO, 'dist-ts', 'src', 'plugins', 'db', 'plugin-db.js'));
  const manager = require(path.join(REPO, 'dist-ts', 'src', 'plugins', 'plugin-manager.js'));
  const registry = require(path.join(REPO, 'dist-ts', 'src', 'plugins', 'plugin-registry.js'));

  db.insertTrustedKey({
    id: FIXTURE_KEY_ID,
    key_type: 'enterprise',
    algorithm: 'Ed25519',
    public_key_pem: fixtureKeys.publicKey.export({ type: 'spki', format: 'pem' }),
    owner: 'test fixtures',
    enterprise_id: null,
    added_at: new Date().toISOString(),
    added_by: 'test',
  });

  /** What update() used to leave, and what a deployment may hold: 'error' with no message. */
  const makeLegacyErrorRow = (id) =>
    db.getDb().prepare("UPDATE plugins SET lifecycle_state = 'error', last_error = NULL WHERE id = ?").run(id);

  try {
    // ---- 1. boot over legacy rows -------------------------------------------------------------

    const legacyOk = (await manager.install(writePlugin(path.join(fixtures, 'legacy-ok'), 'legacy-ok', '1.0.0')))
      .pluginId;
    const legacyBad = (
      await manager.install(writePlugin(path.join(fixtures, 'legacy-bad'), 'legacy-bad', '1.0.0', { fails: true }))
    ).pluginId;
    makeLegacyErrorRow(legacyOk);
    makeLegacyErrorRow(legacyBad);

    await check("CONTROL: both legacy rows are 'error' with a NULL last_error", () => {
      for (const id of [legacyOk, legacyBad]) {
        assert.equal(db.getPlugin(id).lifecycle_state, 'error');
        assert.equal(db.getPlugin(id).last_error, null);
      }
    });

    const template = new McpServer(
      { name: 'error-message-template', version: '1.0.0' },
      { capabilities: { tools: { listChanged: true } } },
    );
    let bootResult;
    await check('boot over legacy rows with a NULL last_error completes and retries both', async () => {
      bootResult = await quietly(() => registry.initialize(template));
      assert.deepEqual(
        bootResult.loaded.map((entry) => entry.id),
        [legacyOk],
      );
      assert.deepEqual(
        bootResult.failed.map((entry) => entry.id),
        [legacyBad],
      );
    });

    await check("the legacy row that activates is 'active'; the one that fails is 'error' with its message", () => {
      assert.equal(db.getPlugin(legacyOk).lifecycle_state, 'active');
      const bad = db.getPlugin(legacyBad);
      assert.equal(bad.lifecycle_state, 'error');
      assert.match(bad.last_error, /activation refused on purpose/);
    });

    await check("the status listing and the counts read the rows, and no 'error' row lacks a message", () => {
      assert.deepEqual(
        manager.list({ state: 'error' }).map((row) => row.id),
        [legacyBad],
      );
      assert.equal(registry.getStats().activePlugins, 1);
      const unexplained = db
        .getDb()
        .prepare("SELECT id FROM plugins WHERE lifecycle_state = 'error' AND last_error IS NULL")
        .all();
      assert.deepEqual(unexplained, []);
    });

    // ---- 2. a failed update of a plugin in 'error' --------------------------------------------

    const probeV1 = (await manager.install(writePlugin(path.join(fixtures, 'probe-1.0.0'), 'probe', '1.0.0'))).pluginId;
    db.setPluginLifecycleState(probeV1, 'error', SEEDED_MESSAGE);

    await check("an update whose new version does not install keeps the 'error' row's message", async () => {
      await assert.rejects(quietly(() => manager.update('probe', path.join(fixtures, 'no-such-plugin'))));
      const row = db.getPlugin(probeV1);
      assert.equal(row.lifecycle_state, 'error');
      assert.equal(row.last_error, SEEDED_MESSAGE);
    });

    await check("an update whose new version fails to activate keeps the 'error' row's message", async () => {
      const failing = writePlugin(path.join(fixtures, 'probe-1.0.1'), 'probe', '1.0.1', { fails: true });
      await assert.rejects(
        quietly(() => manager.update('probe', failing)),
        /activation refused on purpose/,
      );
      const row = db.getPlugin(probeV1);
      assert.equal(row.lifecycle_state, 'error');
      assert.equal(row.last_error, SEEDED_MESSAGE);
      assert.equal(db.getPlugin('probe@1.0.1'), undefined, 'the failed version is removed');
    });

    // ---- 3. the store itself -------------------------------------------------------------------

    await check("setPluginLifecycleState never stores NULL for 'error', whatever the caller passes", () => {
      makeLegacyErrorRow(legacyOk);
      db.setPluginLifecycleState(legacyOk, 'error');
      assert.equal(db.getPlugin(legacyOk).last_error, db.UNRECORDED_LAST_ERROR);

      makeLegacyErrorRow(legacyOk);
      db.setPluginLifecycleState(legacyOk, 'error', '   ');
      assert.equal(db.getPlugin(legacyOk).last_error, db.UNRECORDED_LAST_ERROR);

      db.setPluginLifecycleState(probeV1, 'error', null);
      assert.equal(db.getPlugin(probeV1).last_error, SEEDED_MESSAGE, 'an existing message is kept');

      db.setPluginLifecycleState(probeV1, 'error', 'NEW: a later failure');
      assert.equal(db.getPlugin(probeV1).last_error, 'NEW: a later failure', 'a new message replaces it');
    });
  } finally {
    try {
      db.closeDb();
    } catch {
      // Already closed, or never opened.
    }
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`FAIL test_lifecycle_error_message (${failures} check(s) failed)`);
    done();
    process.exit(1);
  }
  console.log("PASS test_lifecycle_error_message (an 'error' row always says why)");
  done();
}

main().catch((error) => {
  console.error('FAIL test_lifecycle_error_message (suite error)', error instanceof Error ? error.stack : error);
  done();
  process.exit(1);
});
