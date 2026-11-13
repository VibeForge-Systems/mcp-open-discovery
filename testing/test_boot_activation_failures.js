'use strict';

// A plugin that fails to activate at boot must be logged, recorded on its row, and left out of
// every count of what the server serves.
//
// FOUND ON A REDEPLOY. Three installed plugins still recorded with a retired v1 dist hash and
// lifecycle_state 'active' were refused at boot activation (validatePluginRoot -> parseDistHash,
// DIST_HASH_V1, before any of their code was required). The refusal was right; nothing said so.
// initialize() collected the failures into a result server.ts never reads, so the journal showed
// "Plugin tier resolved" for each and then nothing. The rows stayed 'active', and their tool rows
// active, so /health, the "runtime started" line and mcp_od_registry_list_plugins kept reporting
// all three as served.
//
// What this pins, through the real compiled host and the real builtin set on a real sqlite
// database:
//   - one ERROR line per failed plugin, naming it and its error code, with no absolute path, and a
//     bounded number of them;
//   - the row moves to 'error' with the code in last_error and an activation_failed audit entry;
//   - getStats(), and so /health, counts only what activated, and its tool count equals the wire;
//   - mcp_od_registry_list_plugins lists the failed plugins under filter_state 'error';
//   - an 'error' row is tried again at the next boot, and one that now activates serves again;
//   - a BUILT-IN that fails at boot does not stop the boot: bootstrap does not retry it and throw.
//
// Every fixture value is synthetic.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { expectCompletion } = require('./helpers/suite-completion');

const done = expectCompletion('test_boot_activation_failures');

const REPO = path.resolve(__dirname, '..');
const DIST_SRC = path.join(REPO, 'dist-ts', 'src');
const BUILTIN_SRC = path.join(REPO, 'plugins', 'src');

// A dist hash in the retired v1 format: what the rows on the redeployed host carried.
const V1_HASH = `sha256:${'0123456789abcdef'.repeat(4)}`;
// Sorts after LEGACY_ID, so the bounded log names the plugins this suite asserts on first.
const BULK_PREFIX = 'zz-bulk-v1-';
const BULK_COUNT = 21;
const LEGACY_ID = 'legacy-probe@1.0.1';
const LEGACY_TOOLS = ['legacy_probe_ping', 'legacy_probe_scan'];
// A built-in made to fail at boot (by a stub, below), and one seeded as a previous boot's 'error'.
const FAILING_BUILTIN = 'nmap';
const RECOVERING_BUILTIN = 'prompts';
const LOG_LIMIT = 20;
const MESSAGE_LIMIT = 300;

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

async function captureStderr(fn) {
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = function capture(chunk, ...rest) {
    written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    // Swallowed: a full boot of the builtin set is a screenful, and only the lines below matter.
    const callback = rest.find((arg) => typeof arg === 'function');
    if (callback) callback();
    return true;
  };
  try {
    return { value: await fn(), stderr: written.join('') };
  } catch (error) {
    error.stderr = written.join('');
    throw error;
  } finally {
    process.stderr.write = original;
  }
}

function builtinManifest(name) {
  return JSON.parse(fs.readFileSync(path.join(BUILTIN_SRC, name, 'mcp-plugin.json'), 'utf8'));
}

function seedRow(db, { manifest, isBuiltin, state, extractionPath }) {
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
    lifecycle_state: state,
    is_builtin: isBuiltin ? 1 : 0,
    installed_at: '2026-10-01T00:00:00.000Z',
    installed_by: 'system',
    source_url: null,
    source_type: 'local',
  });
  if (state === 'error') {
    db.setPluginLifecycleState(id, 'error', 'SEEDED: failed on the previous boot');
  } else {
    // What a row that served before the restart holds: its capability rows active.
    db.setPluginCapabilityActiveState(id, true);
  }
  db.saveExtractionRecord(id, extractionPath, manifest.dist.hash);
  return id;
}

/**
 * An installed v1 plugin as an extracted tree, whose entry would leave a marker file if it were
 * ever required. The refusal must come before that.
 */
function seedV1Plugin(db, pluginsRoot, name, tools, markerPath) {
  const manifest = {
    manifestVersion: '2',
    name,
    version: '1.0.1',
    description: 'synthetic plugin installed under the retired dist hash',
    entry: 'dist/index.js',
    dist: { hash: V1_HASH },
    capabilities: { tools },
  };
  const root = path.join(pluginsRoot, '.installed', `${name}@${manifest.version}`);
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'mcp-plugin.json'), JSON.stringify(manifest));
  fs.writeFileSync(
    path.join(root, 'dist', 'index.js'),
    `require('fs').writeFileSync(${JSON.stringify(markerPath)}, 'ran');\n` +
      'exports.createPlugin = function createPlugin() {};\n',
  );
  return seedRow(db, { manifest, isBuiltin: false, state: 'active', extractionPath: root });
}

function bootFailureLines(stderr) {
  return stderr
    .split('\n')
    .filter((line) => line.includes('[ERROR] [PLUGIN_REGISTRY]') && line.includes('failed to activate at boot'));
}

function contextOf(line) {
  return JSON.parse(line.slice(line.indexOf(' {') + 1));
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-boot-failures-'));
  const keys = [
    'DATA_DIR',
    'PLUGIN_DB_PATH',
    'PLUGINS_ROOT',
    'PLUGIN_STAGING_DIR',
    'MCPOD_SANDBOX_TIER',
    'REQUIRE_SIGNATURES',
    'PLUGIN_REQUIRE_SIGNED',
  ];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const cwd = process.cwd();
  const pluginsRoot = path.join(dir, 'plugins');
  const marker = path.join(dir, 'v1-entry-ran');

  process.env.DATA_DIR = dir;
  process.env.PLUGIN_DB_PATH = path.join(dir, 'plugin_store.db');
  process.env.PLUGINS_ROOT = pluginsRoot;
  process.env.PLUGIN_STAGING_DIR = path.join(dir, 'staging');
  // Every plugin on the host tier: what is under test is the registry's bookkeeping, not the
  // sandbox, and no child process is left for this suite to reap.
  process.env.MCPOD_SANDBOX_TIER = 'off';
  delete process.env.REQUIRE_SIGNATURES;
  delete process.env.PLUGIN_REQUIRE_SIGNED;
  // The registry-tools plugin's host-adapter fallback resolves the typed host as <cwd>/dist-ts/...;
  // pinning the cwd makes it share this process's modules, and so this database.
  process.chdir(REPO);

  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  const db = require(path.join(DIST_SRC, 'plugins', 'db', 'plugin-db.js'));
  const manager = require(path.join(DIST_SRC, 'plugins', 'plugin-manager.js'));
  const registry = require(path.join(DIST_SRC, 'plugins', 'plugin-registry.js'));

  const buildServer = (name) =>
    new McpServer(
      { name, version: '1.0.0' },
      { capabilities: { tools: { listChanged: true }, resources: { listChanged: true }, prompts: {} } },
    );

  try {
    // ---- the database a restarted server finds --------------------------------------------------

    const legacyId = seedV1Plugin(db, pluginsRoot, 'legacy-probe', LEGACY_TOOLS, marker);
    assert.equal(legacyId, LEGACY_ID);
    const bulkIds = [];
    for (let index = 0; index < BULK_COUNT; index += 1) {
      const name = `${BULK_PREFIX}${String(index).padStart(2, '0')}`;
      bulkIds.push(seedV1Plugin(db, pluginsRoot, name, [`${name.replace(/-/g, '_')}_tool`], marker));
    }
    const failingManifest = builtinManifest(FAILING_BUILTIN);
    const failingId = seedRow(db, {
      manifest: failingManifest,
      isBuiltin: true,
      state: 'active',
      extractionPath: path.join(BUILTIN_SRC, FAILING_BUILTIN),
    });
    const recoveringId = seedRow(db, {
      manifest: builtinManifest(RECOVERING_BUILTIN),
      isBuiltin: true,
      state: 'error',
      extractionPath: path.join(BUILTIN_SRC, RECOVERING_BUILTIN),
    });

    const builtinCount = fs
      .readdirSync(BUILTIN_SRC, { withFileTypes: true })
      .filter(
        (entry) => entry.isDirectory() && fs.existsSync(path.join(BUILTIN_SRC, entry.name, 'mcp-plugin.json')),
      ).length;
    assert.ok(builtinCount > 2, `fixture problem: expected the builtin set, found ${builtinCount}`);

    // The built-in failure. Its message carries an absolute path, as a real one from a missing
    // file would; registry calls activate through the module's exports, so this reaches it.
    const leakedPath = path.join(dir, 'plugins', 'src', FAILING_BUILTIN, 'dist', 'index.js');
    const originalActivate = manager.activate;
    manager.activate = async (pluginIdValue, options) => {
      if (pluginIdValue === failingId) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, open '${leakedPath}'`), {
          code: 'ENOENT',
        });
      }
      return originalActivate(pluginIdValue, options);
    };

    // ---- the boot ------------------------------------------------------------------------------

    let bootError = null;
    let result;
    let stderr = '';
    try {
      ({ value: result, stderr } = await captureStderr(async () => {
        const loaderResult = await registry.initialize(buildServer('boot-failures-template'));
        await registry.bootstrapBuiltinPlugins();
        return loaderResult;
      }));
    } catch (error) {
      bootError = error;
      stderr = error.stderr || '';
    } finally {
      manager.activate = originalActivate;
    }

    await check('the boot completes although a built-in failed to activate', () => {
      assert.equal(bootError, null, `boot threw: ${bootError && bootError.message}`);
    });
    if (bootError) {
      throw bootError;
    }

    const lines = bootFailureLines(stderr);
    const failedIds = [failingId, legacyId, ...bulkIds];

    await check('initialize() returns every failure with its code', () => {
      assert.deepEqual(
        result.failed.map((entry) => entry.id),
        failedIds,
      );
      assert.equal(result.failed.find((entry) => entry.id === legacyId).code, 'DIST_HASH_V1');
      assert.equal(result.failed.find((entry) => entry.id === failingId).code, 'ENOENT');
    });

    await check('one ERROR line names the v1 plugin and DIST_HASH_V1', () => {
      const mine = lines.filter((line) => line.includes(legacyId));
      assert.equal(mine.length, 1, `expected one line for ${legacyId}, got ${mine.length}:\n${lines.join('\n')}`);
      const context = contextOf(mine[0]);
      assert.equal(context.pluginId, legacyId);
      assert.equal(context.code, 'DIST_HASH_V1');
      assert.match(context.error, /retired v1 dist hash/);
    });

    await check('the failed built-in gets its line too, with its code and no absolute path', () => {
      const mine = lines.filter((line) => line.includes(failingId));
      assert.equal(mine.length, 1, `expected one line for ${failingId}, got ${mine.length}`);
      const context = contextOf(mine[0]);
      assert.equal(context.code, 'ENOENT');
      assert.match(context.error, /open '<path>'/);
    });

    await check(`the per-plugin lines stop at ${LOG_LIMIT}, and one more line counts the rest`, () => {
      const perPlugin = lines.filter((line) => line.includes('"pluginId"'));
      assert.equal(perPlugin.length, LOG_LIMIT, `got ${perPlugin.length} per-plugin lines`);
      assert.deepEqual(
        perPlugin.map((line) => contextOf(line).pluginId),
        failedIds.slice(0, LOG_LIMIT),
      );
      const rest = lines.filter((line) => !line.includes('"pluginId"'));
      assert.equal(rest.length, 1, `expected one summary line, got:\n${rest.join('\n')}`);
      assert.match(rest[0], new RegExp(`${failedIds.length - LOG_LIMIT} more plugin\\(s\\) failed to activate`));
    });

    await check('every failure line is one bounded line with no path from this host in it', () => {
      for (const line of lines) {
        assert.ok(!line.includes(dir), `a line carries the data directory: ${line}`);
        assert.ok(!line.includes(REPO), `a line carries the app root: ${line}`);
        const context = contextOf(line);
        if (context.error !== undefined) {
          assert.ok(context.error.length <= MESSAGE_LIMIT + 1, `error text is ${context.error.length} chars`);
        }
      }
    });

    await check('no code from a v1 plugin ran', () => {
      assert.equal(fs.existsSync(marker), false, 'a v1 entry was required');
    });

    await check("the failed rows are 'error', with the code first in last_error", () => {
      const legacy = db.getPlugin(legacyId);
      assert.equal(legacy.lifecycle_state, 'error');
      assert.match(legacy.last_error, /^DIST_HASH_V1: /);
      const failing = db.getPlugin(failingId);
      assert.equal(failing.lifecycle_state, 'error');
      assert.match(failing.last_error, /^ENOENT: /);
      assert.ok(!failing.last_error.includes(dir), 'last_error carries an absolute path');
      for (const id of bulkIds) {
        assert.equal(db.getPlugin(id).lifecycle_state, 'error', `${id} is ${db.getPlugin(id).lifecycle_state}`);
      }
    });

    await check('each failure is audited as activation_failed, without an absolute path', () => {
      const entries = db.getAuditLog(failingId, 10).filter((entry) => entry.event === 'activation_failed');
      assert.equal(entries.length, 1);
      assert.equal(entries[0].actor, 'system_startup');
      const detail = JSON.parse(entries[0].detail);
      assert.equal(detail.code, 'ENOENT');
      assert.ok(!entries[0].detail.includes(dir), `audit detail carries a path: ${entries[0].detail}`);
      const legacy = db.getAuditLog(legacyId, 10).filter((entry) => entry.event === 'activation_failed');
      assert.equal(JSON.parse(legacy[0].detail).code, 'DIST_HASH_V1');
    });

    await check("CONTROL: a previous boot's 'error' row is tried again, and serves when it activates", () => {
      assert.ok(
        result.loaded.some((entry) => entry.id === recoveringId),
        `${recoveringId} was not activated by initialize()`,
      );
      assert.equal(db.getPlugin(recoveringId).lifecycle_state, 'active');
    });

    // ---- what the server reports ---------------------------------------------------------------

    const session = buildServer('boot-failures-session');
    await manager.attachSessionServer(session);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'boot-failures-client', version: '1.0.0' }, { capabilities: {} });
    await session.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const wireNames = (await client.listTools()).tools.map((tool) => tool.name);
      const stats = registry.getStats();

      await check('activePlugins counts what activated, not what was stored as active', () => {
        assert.equal(stats.totalPlugins, builtinCount + 1 + BULK_COUNT);
        // Every built-in but the failed one. No v1 plugin.
        assert.equal(stats.activePlugins, builtinCount - 1);
      });

      await check('activeTools equals the tools/list a client is served', () => {
        assert.equal(stats.activeTools, wireNames.length, `/health ${stats.activeTools}, wire ${wireNames.length}`);
        const counted = db.getActiveToolNames();
        for (const name of LEGACY_TOOLS) {
          assert.ok(!counted.includes(name), `${name} is counted as served`);
          assert.ok(!wireNames.includes(name), `${name} is on the wire`);
        }
        for (const name of failingManifest.capabilities.tools) {
          assert.ok(!counted.includes(name), `${name} of the failed built-in is counted as served`);
        }
      });

      await check("mcp_od_registry_list_plugins lists every failed plugin under filter_state 'error'", async () => {
        const response = await client.callTool({
          name: 'mcp_od_registry_list_plugins',
          arguments: { filter_state: 'error', response_format: 'json', limit: 200 },
        });
        assert.notEqual(response.isError, true, JSON.stringify(response.content));
        const items = response.structuredContent.items;
        assert.deepEqual(
          items.map((item) => item.id),
          failedIds,
        );
        assert.ok(items.every((item) => item.lifecycle_state === 'error'));
      });

      await check('mcp_od_registry_list_plugins reports no capability of a failed plugin as active', async () => {
        const response = await client.callTool({
          name: 'mcp_od_registry_list_plugins',
          arguments: { filter_state: 'all', include_capabilities: true, response_format: 'json', limit: 200 },
        });
        assert.notEqual(response.isError, true, JSON.stringify(response.content));
        const capabilities = response.structuredContent.capabilities;
        const legacy = capabilities.filter((capability) => capability.pluginId === legacyId);
        assert.deepEqual(legacy.map((capability) => capability.name).sort(), [...LEGACY_TOOLS].sort());
        const failedSet = new Set(failedIds);
        const shownActive = capabilities.filter(
          (capability) => failedSet.has(capability.pluginId) && capability.active,
        );
        assert.deepEqual(
          shownActive.map((capability) => `${capability.pluginId} ${capability.name}`),
          [],
          'a capability of a plugin that failed to activate is listed as active',
        );
        // CONTROL: a plugin that did activate still shows its capabilities active.
        assert.ok(
          capabilities.some((capability) => capability.pluginId === recoveringId && capability.active),
          `${recoveringId} lists no active capability`,
        );
      });
    } finally {
      await client.close();
      await session.close();
      manager.detachSessionServer(session);
    }

    // ---- the text kept from an error ------------------------------------------------------------

    const { describeActivationFailure } = registry;
    await check('absolute POSIX and Windows paths and file URLs become <path>; relative paths stay', () => {
      const described = describeActivationFailure(
        new Error(
          "open '/srv/od/plugins/.installed/x@1/dist/a.js' at C:\\od\\plugins\\x and file:///srv/od/x " +
            'beside dist/index.js and ./mcp-plugin.json, from https://example.invalid/releases/x.zip',
        ),
      );
      assert.equal(
        described.message,
        "open '<path>' at <path> and <path> beside dist/index.js and ./mcp-plugin.json, " +
          'from https://example.invalid/releases/x.zip',
      );
      assert.equal(described.code, 'ACTIVATION_FAILED');
    });

    await check('the text is one line and bounded; a code is kept only in the codebase shape', () => {
      const long = describeActivationFailure(Object.assign(new Error(`a\nb ${'x'.repeat(1000)}`), { code: 'E_TOO' }));
      assert.ok(!long.message.includes('\n'));
      assert.equal(long.message.length, MESSAGE_LIMIT + 1);
      assert.equal(long.code, 'E_TOO');
      assert.equal(describeActivationFailure({ code: 'not a code' }).code, 'ACTIVATION_FAILED');
      assert.equal(describeActivationFailure('plain string').message, 'plain string');
    });
  } finally {
    process.chdir(cwd);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`FAIL test_boot_activation_failures (${failures} check(s) failed)`);
    done();
    process.exit(1);
  }
  console.log('PASS test_boot_activation_failures');
  done();
}

main().catch((error) => {
  console.error(error);
  done();
  process.exit(1);
});
