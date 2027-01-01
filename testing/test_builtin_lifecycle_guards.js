'use strict';

// Two guards on built-in plugins, through the real compiled manager on a real sqlite database.
//
// 1. AN INSTALL FLAGGED isBuiltin MUST COME FROM A BUILT-IN'S OWN DIRECTORY. The flag waives the
//    signature and dist-hash checks and writes is_builtin, which the tier decision reads. A source
//    outside <app>/plugins/src, the root itself, a directory nested deeper, a directory whose
//    manifest names another plugin, and a URL are each refused, and none leaves a row.
//
// 2. UNINSTALLING A BUILT-IN IS REFUSED BEFORE ANYTHING IS WITHDRAWN. The refusal used to come
//    from deletePlugin, after uninstall had already unregistered the plugin from every session and
//    set its row to 'uninstalling'. The built-in then served nothing until the next boot. Here a
//    connected client still lists and calls the tool after the refusal, and the row stays 'active'.
//
// The suite stages its own app root (a copy of dist-ts beside a plugins/src it writes), because the
// built-in source root is derived from where the host's modules live. Every fixture is synthetic.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { expectCompletion } = require('./helpers/suite-completion');
const distHashV2 = require('./helpers/dist_hash_v2.js');

const done = expectCompletion('test_builtin_lifecycle_guards');

const REPO = path.resolve(__dirname, '..');
const BUILTIN_NAME = 'guard-builtin';
const BUILTIN_ID = `${BUILTIN_NAME}@1.0.0`;
const TOOL_NAME = 'guard_builtin_ping';
const REFUSAL = /An install flagged isBuiltin must come from the built-in's own directory/;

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

/** A plugin directory with one tool. `name` is what its manifest says, whatever the directory. */
function writePlugin(rootDir, name) {
  const distDir = path.join(rootDir, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(
    path.join(distDir, 'index.js'),
    `module.exports.createPlugin = async (server) => {
  server.registerTool('${TOOL_NAME}', { description: 'A built-in fixture tool.' }, async () => ({
    content: [{ type: 'text', text: 'still-served' }],
  }));
};
`,
  );
  const manifest = {
    manifestVersion: '2',
    name,
    version: '1.0.0',
    entry: 'dist/index.js',
    dist: { hash: distHashV2.distHashOf(distDir) },
    capabilities: { tools: [TOOL_NAME] },
  };
  fs.writeFileSync(path.join(rootDir, 'mcp-plugin.json'), JSON.stringify(manifest, null, 2));
  return rootDir;
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-builtin-guards-'));
  const appRoot = path.join(tempRoot, 'app');
  const builtinRoot = path.join(appRoot, 'plugins', 'src');
  const dataDir = path.join(tempRoot, 'data');
  const pluginsRoot = path.join(tempRoot, 'installed');
  fs.mkdirSync(builtinRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(pluginsRoot, { recursive: true });
  fs.cpSync(path.join(REPO, 'dist-ts'), path.join(appRoot, 'dist-ts'), { recursive: true });
  fs.symlinkSync(fs.realpathSync(path.join(REPO, 'node_modules')), path.join(appRoot, 'node_modules'));

  const builtinDir = writePlugin(path.join(builtinRoot, BUILTIN_NAME), BUILTIN_NAME);
  // Inside the built-in root, but its manifest claims the real built-in's name.
  const decoyDir = writePlugin(path.join(builtinRoot, 'guard-decoy'), BUILTIN_NAME);
  const nestedDir = writePlugin(path.join(builtinRoot, 'guard-nest', 'inner'), 'guard-nested');
  const outsideDir = writePlugin(path.join(tempRoot, 'elsewhere', 'guard-outside'), 'guard-outside');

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
  // Host tier for everything: what is under test is the manager, and no child is left to reap.
  process.env.MCPOD_SANDBOX_TIER = 'off';
  for (const key of keys.slice(5)) delete process.env[key];

  const fromApp = (...parts) => require(path.join(appRoot, 'dist-ts', 'src', ...parts));
  const appRootModule = fromApp('runtime', 'app-root.js');
  const manager = fromApp('plugins', 'plugin-manager.js');
  const db = fromApp('plugins', 'db', 'plugin-db.js');
  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

  const buildServer = (name) =>
    new McpServer({ name, version: '1.0.0' }, { capabilities: { tools: { listChanged: true } } });

  let client = null;
  try {
    await check('CONTROL: the staged host reads built-ins from the staged plugins/src', () => {
      assert.equal(appRootModule.BUILTIN_SOURCE_ROOT, builtinRoot);
    });

    manager.setMcpServer(buildServer('builtin-guards-template'));

    // ---- 1. where an isBuiltin install may come from ---------------------------------------------

    const refusedCases = [
      ['a directory outside the built-in source root', outsideDir],
      ['a path that climbs out of the built-in source root', path.join(builtinRoot, '..', '..', 'elsewhere')],
      ['the built-in source root itself', builtinRoot],
      ['a directory nested below a built-in directory', nestedDir],
      ['a built-in directory whose manifest names another built-in', decoyDir],
      ['a URL', 'https://builtin-guard.invalid/plugin.zip'],
    ];
    for (const [label, source] of refusedCases) {
      await check(`an isBuiltin install from ${label} is refused and leaves no row`, async () => {
        await assert.rejects(manager.install(source, { actor: 'suite', isBuiltin: true }), REFUSAL);
        assert.equal(db.getAllPlugins().length, 0, 'a refused install must leave no plugins row');
        const installed = path.join(pluginsRoot, '.installed');
        assert.deepEqual(fs.existsSync(installed) ? fs.readdirSync(installed) : [], []);
      });
    }

    await check('CONTROL: an isBuiltin install from the built-in directory itself is accepted', async () => {
      const result = await manager.install(builtinDir, { actor: 'suite', isBuiltin: true, autoActivate: true });
      assert.equal(result.pluginId, BUILTIN_ID);
      // Its manifest declares no license, and the repository's own LICENSE covers it.
      assert.equal(result.warnings, undefined);
      const row = db.getPlugin(BUILTIN_ID);
      assert.equal(row.is_builtin, 1);
      assert.equal(row.lifecycle_state, 'active');
    });

    await check('CONTROL: the same directory with a trailing separator is the same directory', () => {
      // Installed already, so the refusal must be the duplicate one, not the source guard.
      return assert.rejects(
        manager.install(`${builtinDir}${path.sep}`, { actor: 'suite', isBuiltin: true }),
        /Plugin already installed/,
      );
    });

    // ---- 2. uninstalling a built-in ---------------------------------------------------------------

    const session = buildServer('builtin-guards-session');
    await manager.attachSessionServer(session);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'builtin-guards-client', version: '1.0.0' }, { capabilities: {} });
    await session.connect(serverTransport);
    await client.connect(clientTransport);
    const listedNames = async () => (await client.listTools()).tools.map((tool) => tool.name);

    await check('CONTROL: a connected session serves the built-in before the uninstall', async () => {
      assert.ok((await listedNames()).includes(TOOL_NAME));
    });

    await check('uninstalling a built-in is refused', async () => {
      await assert.rejects(
        manager.uninstall(BUILTIN_ID, { actor: 'suite' }),
        /^Error: Cannot uninstall built-in plugin: guard-builtin@1\.0\.0$/,
      );
    });

    await check('after the refusal the connected session still lists and calls the tool', async () => {
      assert.ok((await listedNames()).includes(TOOL_NAME), 'the tool was withdrawn from the session');
      const result = await client.callTool({ name: TOOL_NAME, arguments: {} });
      assert.equal(result.isError ?? false, false, JSON.stringify(result));
      assert.equal(result.content[0].text, 'still-served');
    });

    await check("after the refusal the row is still 'active', with its tool counted", () => {
      assert.equal(db.getPlugin(BUILTIN_ID).lifecycle_state, 'active');
      assert.ok(db.getActiveToolNames().includes(TOOL_NAME), 'the tool row was marked inactive');
      assert.ok(manager.getActiveRegistrations().has(BUILTIN_ID), 'the registrations were swept');
    });

    await check('after the refusal the audit log records no uninstall', () => {
      const actions = db.getAuditLog(BUILTIN_ID).map((entry) => entry.action);
      assert.ok(!actions.includes('uninstalled'), `audit log: ${actions.join(', ')}`);
    });

    await check('after the refusal the built-in directory is untouched', () => {
      assert.ok(fs.existsSync(path.join(builtinDir, 'mcp-plugin.json')));
      assert.ok(fs.existsSync(path.join(builtinDir, 'dist', 'index.js')));
    });
  } finally {
    if (client) await client.close().catch(() => undefined);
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
    console.error(`FAIL test_builtin_lifecycle_guards (${failures} check(s) failed)`);
    done();
    process.exit(1);
  }
  console.log('PASS test_builtin_lifecycle_guards');
  done();
}

main().catch((error) => {
  console.error('FAIL test_builtin_lifecycle_guards (suite error)', error instanceof Error ? error.stack : error);
  done();
  process.exit(1);
});
