'use strict';

// One built-in that fails while bootstrapBuiltinPlugins installs or activates it must not stop the
// server: the others serve, the failure is an ERROR line and an 'error' row, and the next boot tries
// it again. When nothing at all is left to serve, the server refuses to start.
//
// testing/test_boot_activation_failures.js covers the plugins initialize() activates, which are the
// ones a previous boot left active. This suite covers the rest: a first boot, and a built-in the
// operator had turned off.
//
// The built-ins are broken in a staged copy of the app tree (testing/helpers/app_tree.js), and the
// host runs from that copy. A "boot" is a fresh set of host modules over the same data directory.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { stageAppTree } = require('./helpers/app_tree.js');
const distHashV2 = require('./helpers/dist_hash_v2.js');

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

const buildServer = (name) =>
  new McpServer(
    { name, version: '1.0.0' },
    {
      capabilities: { tools: { listChanged: true }, resources: { listChanged: true }, prompts: { listChanged: true } },
    },
  );

async function main() {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-bootstrap-failures-')));
  const appRoot = path.join(temp, 'app');
  fs.mkdirSync(appRoot);
  const tree = stageAppTree(appRoot, { builtins: true });
  const pluginDir = (name) => path.join(tree.builtinSourceRoot, name);
  const manifestFile = (name) => path.join(pluginDir(name), 'mcp-plugin.json');
  const readManifest = (name) => JSON.parse(fs.readFileSync(manifestFile(name), 'utf8'));
  const idOf = (name) => `${name}@${readManifest(name).version}`;
  const builtins = fs.readdirSync(tree.builtinSourceRoot).filter((name) => fs.existsSync(manifestFile(name)));

  let dataDir;
  const useNewDatabase = (name) => {
    dataDir = path.join(temp, name);
    fs.mkdirSync(dataDir);
    process.env.DATA_DIR = dataDir;
    process.env.PLUGIN_DB_PATH = path.join(dataDir, 'plugin_store.db');
    process.env.PLUGINS_ROOT = path.join(dataDir, 'plugins');
    process.env.PLUGIN_STAGING_DIR = path.join(dataDir, 'staging');
  };

  const boot = async (prepareDb = () => {}) => {
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(appRoot + path.sep)) delete require.cache[key];
    }
    const registry = require(tree.modulePath('plugins', 'plugin-registry.js'));
    const manager = require(tree.modulePath('plugins', 'plugin-manager.js'));
    const db = require(tree.modulePath('plugins', 'db', 'plugin-db.js'));
    let log = '';
    let error = null;
    const write = process.stderr.write;
    process.stderr.write = (chunk, ...rest) => {
      log += chunk;
      rest.find((arg) => typeof arg === 'function')?.();
      return true;
    };
    prepareDb(db.getDb());
    try {
      await registry.initialize(buildServer('template'));
      await registry.bootstrapBuiltinPlugins();
    } catch (caught) {
      error = caught;
    } finally {
      process.stderr.write = write;
    }
    const lines = log.split('\n').filter((line) => line.includes('failed to activate at boot'));
    const row = (name) => db.getDb().prepare('SELECT * FROM plugins WHERE name = ?').all(name);
    const tools = async () => {
      const server = buildServer('session');
      await manager.attachSessionServer(server);
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'client', version: '1.0.0' }, { capabilities: {} });
      await server.connect(serverSide);
      await client.connect(clientSide);
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      await client.close();
      return names;
    };
    return {
      error,
      lines,
      manager,
      registry,
      db,
      tools,
      row,
      state: (name) => row(name).map((r) => r.lifecycle_state),
    };
  };

  const backup = path.join(temp, 'backup');
  fs.cpSync(tree.builtinSourceRoot, backup, { recursive: true });
  const repair = (name) => {
    fs.rmSync(pluginDir(name), { recursive: true, force: true });
    fs.cpSync(path.join(backup, name), pluginDir(name), { recursive: true });
  };
  const breakActivation = (name) => {
    const manifest = readManifest(name);
    const dist = path.join(pluginDir(name), 'dist');
    fs.appendFileSync(
      path.join(pluginDir(name), manifest.entry),
      `\nmodule.exports.createPlugin = async () => { throw new Error('refuses to start in ${dist}'); };\n`,
    );
    manifest.dist.hash = distHashV2.distHashOf(dist);
    delete manifest.dist.checksums;
    fs.writeFileSync(manifestFile(name), JSON.stringify(manifest));
  };

  process.chdir(appRoot);
  // Every plugin in this process: what is under test is the registry, and no child is left to reap.
  process.env.MCPOD_SANDBOX_TIER = 'off';
  delete process.env.STRICT_CAPABILITIES;
  delete process.env.PLUGIN_STRICT_CAPABILITIES;

  // ---- a first boot with three broken built-ins --------------------------------------------------
  useNewDatabase('first');
  breakActivation('snmp');
  fs.rmSync(path.join(pluginDir('nmap'), 'dist'), { recursive: true });
  fs.writeFileSync(manifestFile('zabbix'), '{ not json');
  const broken = ['nmap', 'snmp', 'zabbix'];

  const first = await boot();
  await check('a first boot with three broken built-ins starts and serves the others', async () => {
    assert.equal(first.error, null, `boot threw: ${first.error?.message}`);
    for (const name of builtins.filter((entry) => !broken.includes(entry))) {
      assert.deepEqual(first.state(name), ['active'], name);
    }
    const names = await first.tools();
    assert.ok(names.includes('mcp_od_net_ping'));
    assert.ok(names.includes('mcp_od_registry_list_plugins'));
    assert.ok(!names.some((name) => name.startsWith('mcp_od_snmp')), 'the failed built-in serves tools');
  });
  await check('each has one ERROR line, which carries no absolute path', () => {
    const ids = first.lines.map((line) => JSON.parse(line.slice(line.indexOf(' {') + 1)).pluginId);
    assert.deepEqual(ids, ['nmap@1.0.0', 'snmp@1.0.0', 'zabbix']);
    for (const line of first.lines) {
      assert.match(line, /\[ERROR\]/);
      assert.ok(!line.includes(temp), line);
    }
  });
  await check("the one that has a row is 'error', with the cause, and is not counted as served", () => {
    const [row] = first.row('snmp');
    assert.equal(row.lifecycle_state, 'error');
    assert.match(row.last_error, /refuses to start in <path>/);
    assert.equal(first.registry.getStats().activePlugins, builtins.length - broken.length);
    const audited = first.db.getAuditLog(row.id, 20).filter((entry) => entry.event === 'activation_failed');
    assert.ok(audited.length > 0);
    for (const entry of audited)
      assert.ok(!entry.detail.includes(temp), `the audit log carries a path: ${entry.detail}`);
  });
  await check('the next boot starts too, and a repaired built-in serves again', async () => {
    const second = await boot();
    assert.equal(second.error, null, `boot threw: ${second.error?.message}`);
    assert.deepEqual(second.state('snmp'), ['error']);
    broken.forEach(repair);
    const third = await boot();
    assert.equal(third.error, null);
    assert.deepEqual(third.lines, []);
    for (const name of builtins) assert.deepEqual(third.state(name), ['active'], name);
  });

  // ---- a built-in the operator had turned off ----------------------------------------------------
  await check('a built-in that was turned off and now fails does not stop the boot', async () => {
    await (await boot()).manager.deactivate(idOf('snmp'), { actor: 'suite' });
    breakActivation('snmp');
    const next = await boot();
    assert.equal(next.error, null, `boot threw: ${next.error?.message}`);
    assert.deepEqual(next.state('snmp'), ['error']);
    assert.equal(next.lines.length, 1);
    repair('snmp');
    assert.deepEqual((await boot()).state('snmp'), ['active']);
  });

  // ---- a built-in whose version changed ----------------------------------------------------------
  await check('a built-in under a new version does not stop the boot, and its tools are served once', async () => {
    fs.writeFileSync(manifestFile('snmp'), JSON.stringify({ ...readManifest('snmp'), version: '1.0.1' }));
    for (const which of ['first', 'second']) {
      const next = await boot();
      assert.equal(next.error, null, `${which} boot threw: ${next.error?.message}`);
      assert.deepEqual(
        next.row('snmp').map((row) => `${row.version} ${row.lifecycle_state}`),
        ['1.0.0 active', '1.0.1 error'],
        `${which} boot`,
      );
      assert.equal((await next.tools()).filter((name) => name === 'mcp_od_snmp_get').length, 1);
    }
    repair('snmp');
  });

  // The new version is tried at every boot and has never served. '1.10.0' sorts before '1.9.0' as text.
  await check(
    'the version that serves keeps serving, and its switched-off tools stay off when the new one takes over',
    async () => {
      const TOOL = 'mcp_od_snmp_get';
      useNewDatabase('versions');
      const shipAs = (version) =>
        fs.writeFileSync(manifestFile('snmp'), JSON.stringify({ ...readManifest('snmp'), version }));
      shipAs('1.9.0');
      await boot();
      shipAs('1.10.0');
      const upgraded = await boot();
      assert.ok((await upgraded.tools()).includes(TOOL), 'CONTROL: the tool is served before it is switched off');
      await upgraded.manager.setCapabilityEnabled('snmp@1.9.0', 'tool', TOOL, false, { actor: 'suite' });
      const versions = (next) => Object.fromEntries(next.row('snmp').map((row) => [row.version, row.lifecycle_state]));
      const restarted = await boot();
      assert.deepEqual(versions(restarted), { '1.9.0': 'active', '1.10.0': 'error' });
      assert.ok(!(await restarted.tools()).includes(TOOL), 'served again after a restart');
      await restarted.manager.deactivate('snmp@1.9.0', { actor: 'suite' });
      await restarted.manager.activate('snmp@1.10.0', { actor: 'suite' });
      assert.ok(!(await restarted.tools()).includes(TOOL), 'activating the new version by hand serves it');
      const switched = await boot();
      assert.deepEqual(versions(switched), { '1.9.0': 'inactive', '1.10.0': 'active' });
      const names = await switched.tools();
      assert.ok(names.includes('mcp_od_snmp_walk'), 'CONTROL: the new version serves');
      assert.ok(!names.includes(TOOL), 'the new version serves a tool that was switched off');
      repair('snmp');
    },
  );

  // ---- a failure after the plugin has registered -------------------------------------------------
  for (const [label, turnOff] of [
    ['on a first boot', false],
    ['when it was turned off', true],
  ]) {
    await check(`a built-in whose state cannot be written is not served, ${label}`, async () => {
      useNewDatabase(`state-write-${turnOff}`);
      if (turnOff) await (await boot()).manager.deactivate(idOf('snmp'), { actor: 'suite' });
      const refuse = (database) =>
        database.exec(
          "CREATE TEMP TRIGGER refuse BEFORE UPDATE ON plugins WHEN NEW.name = 'snmp' AND NEW.lifecycle_state = 'active' " +
            "BEGIN SELECT RAISE(ABORT, 'no write'); END",
        );
      const next = await boot(refuse);
      assert.equal(next.error, null);
      assert.deepEqual(next.state('snmp'), ['error']);
      assert.ok(!(await next.tools()).some((name) => name.startsWith('mcp_od_snmp')), 'its tools are served');
      next.db.getDb().exec('DROP TRIGGER refuse');
      await next.manager.activate(idOf('snmp'), { actor: 'suite' });
      assert.ok((await next.tools()).includes('mcp_od_snmp_get'), 'activating it by hand does not repair it');
    });
  }

  await check('plugins whose rows cannot be updated keep serving, and are not reported as failed', async () => {
    useNewDatabase('read-only-rows');
    await boot();
    const next = await boot((database) => {
      for (const table of ['plugins', 'plugin_tools'])
        database.exec(
          `CREATE TEMP TRIGGER refuse_${table} BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, 'no write'); END`,
        );
    });
    assert.equal(next.error, null);
    assert.deepEqual(next.lines, []);
    assert.ok((await next.tools()).includes('mcp_od_snmp_get'));
  });

  await check('a built-in with an unreadable manifest is reported once on a database that has it', async () => {
    useNewDatabase('unreadable');
    await boot();
    fs.writeFileSync(manifestFile('zabbix'), '{ not json');
    const next = await boot();
    assert.equal(next.error, null);
    assert.equal(next.lines.length, 1, next.lines.join('\n'));
    repair('zabbix');
  });

  // ---- nothing left to serve ---------------------------------------------------------------------
  for (const [label, prepare] of [
    ['on a new database', () => useNewDatabase('nothing')],
    ['on a database that served before', () => {}],
  ]) {
    await check(`the server refuses to start when no plugin activates, ${label}`, async () => {
      prepare();
      process.env.MCPOD_SANDBOX_TIER = 'no-such-plugin';
      for (const which of ['first', 'second']) {
        const next = await boot();
        assert.match(
          String(next.error?.message),
          new RegExp(`No plugin is active: ${builtins.length} plugin\\(s\\) failed`),
          which,
        );
        assert.ok(
          next.lines.some((line) => line.includes('no-such-plugin is not a shared-tier plugin')),
          which,
        );
      }
      process.env.MCPOD_SANDBOX_TIER = 'off';
      const fixed = await boot();
      assert.equal(fixed.error, null);
      for (const name of builtins) assert.deepEqual(fixed.state(name), ['active'], name);
    });
  }

  await check('it refuses to start, with the full count, when the failures cannot be recorded', async () => {
    useNewDatabase('unrecorded');
    await boot();
    const database = new (require('better-sqlite3'))(process.env.PLUGIN_DB_PATH);
    database.prepare("DELETE FROM plugins WHERE name = 'zabbix'").run();
    database.close();
    process.env.MCPOD_SANDBOX_TIER = 'no-such-plugin';
    const next = await boot((live) =>
      live.exec("CREATE TEMP TRIGGER refuse BEFORE UPDATE ON plugins BEGIN SELECT RAISE(ABORT, 'no write'); END"),
    );
    assert.match(String(next.error?.message), new RegExp(`No plugin is active: ${builtins.length} plugin`));
    process.env.MCPOD_SANDBOX_TIER = 'off';
  });

  process.chdir(os.tmpdir());
  fs.rmSync(temp, { recursive: true, force: true });
  if (failures) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\nPASS test_builtin_bootstrap_failures');
  process.exit(0);
}

process.exitCode = 1;
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
