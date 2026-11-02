'use strict';

// HOST-PROVIDED DEPENDENCIES: a bundle that needs a native addon declares it, carries none of it, and
// the host binds the plugin's require() to the host's own copy.
//
// WHY. memory-cmdb's committed bundle vendored better-sqlite3's compiled addon, which exported
// node_register_module_v127 — Node 22's ABI — and was linked against glibc. The first CI run on Node 24
// (ABI 137) failed testing/test_blessed_build_is_content_addressed.js because the blessed build packed
// the runner's binary, not the repository's. The test was right, and the same bundle is what the
// marketplace redistributes: installed from there it could not load on Node 24, on musl (the
// node:24-alpine image) or on arm64, all of which package.json's engines range admits. The rule that
// replaced it is in src/plugins/host-dependencies.ts; this suite pins each part of it:
//
//   1. the host's list and the builder's list are the same list, and their range checks agree;
//   2. every refusal fires, by name, before any plugin code runs;
//   3. the binding is SCOPED — a root that declared the name gets the host's copy, a root that did
//      not resolves exactly as it would have, a sibling whose name shares a prefix gets nothing, and
//      a symlinked root still binds (Node reports real paths);
//   4. end to end, the SHIPPED memory-cmdb zip installs into a PLUGINS_ROOT outside the application
//      tree — the Docker and systemd layout, where walking up from the bundle never reaches the
//      server's node_modules — activates, and persists through SQLite over a real MCP client, sharing
//      the host's single better-sqlite3 module instance; and without PLUGIN_ALLOW_NATIVE the same
//      install is refused naming the flag.
//
// Item 4 runs in child processes: PLUGINS_ROOT and PLUGIN_DB_PATH are read into module-level constants
// at require() time, and the resolve hook is process-global, so a fresh process per case is the only
// way to give each case its own world.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AdmZip = require('adm-zip');

const REPO = path.resolve(__dirname, '..');
const HOST_DEPS = path.join(REPO, 'dist-ts', 'src', 'plugins', 'host-dependencies.js');
const BUILDER = path.join(REPO, 'plugins', 'scripts', 'build-blessed-plugins.js');
const BUILTIN = path.join(REPO, 'plugins', 'builtin');

const host = require(HOST_DEPS);
const builder = require(BUILDER);

let failures = 0;
const pending = [];
function check(label, fn) {
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      pending.push(
        result.then(
          () => console.log(`  ok ${label}`),
          (error) => {
            failures += 1;
            console.error(`  FAIL ${label}: ${error.message}`);
          },
        ),
      );
      return;
    }
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

const scratchRoots = [];
function scratch(prefix) {
  // os.tmpdir(), never under REPO: a fixture inside the checkout would resolve the repository's
  // node_modules by plain directory walk and prove nothing about the binding.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  scratchRoots.push(dir);
  return dir;
}

function withEnv(overrides, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const manifestWith = (hostDependencies) => ({
  manifestVersion: '2',
  name: 'host-deps-fixture',
  version: '1.0.0',
  entry: 'dist/index.js',
  dist: { hash: `sha256:${'0'.repeat(64)}` },
  ...(hostDependencies === undefined ? {} : { hostDependencies }),
});

const HOST_SQLITE_VERSION = require(path.join(REPO, 'node_modules', 'better-sqlite3', 'package.json')).version;

// ── 1. One list, one range rule ───────────────────────────────────────────────────────────────

function testListsAndRangesAgree() {
  check("the builder's host-bound list is the host's host-provided list", () => {
    assert.deepEqual([...builder.HOST_BOUND_PACKAGES].sort(), [...host.HOST_PROVIDED_DEPENDENCIES].sort());
    assert.ok(host.HOST_PROVIDED_DEPENDENCIES.length > 0, 'CONTROL: the list must not be empty');
  });

  check('every host-provided package is one the host itself loads at boot', () => {
    // The admission test for the list (host-dependencies.ts). plugin-db opens the store with it, so
    // a host whose copy does not load for its own ABI never starts.
    const pluginDb = fs.readFileSync(path.join(REPO, 'src', 'plugins', 'db', 'plugin-db.ts'), 'utf8');
    for (const name of host.HOST_PROVIDED_DEPENDENCIES) {
      assert.match(pluginDb, new RegExp(`from '${name}'`), `${name} is not imported by plugin-db.ts`);
    }
  });

  // [host version, range, expected]. null means "not a range this host accepts".
  const table = [
    ['12.11.1', '^12.8.0', true],
    ['12.8.0', '^12.8.0', true],
    ['12.8.1', '^12.8.0', true],
    ['12.7.9', '^12.8.0', false],
    ['12.8.0', '^12.8.1', false],
    ['13.0.0', '^12.8.0', false],
    ['11.99.99', '^12.8.0', false],
    ['12.9.0-beta.1', '^12.8.0', false],
    ['12.11.1', '12.8.0', null],
    ['12.11.1', '>=12.0.0', null],
    ['12.11.1', '^12.8', null],
    ['12.11.1', '^12.08.0', null],
    ['0.8.1', '^0.8.0', null],
    ['12.11.1', '^12.8.0 ', null],
  ];
  check('the host and the builder give the same verdict on every range case', () => {
    for (const [version, range, expected] of table) {
      assert.equal(host.satisfiesCaret(version, range), expected, `host: ${version} vs ${range}`);
      assert.equal(builder.satisfiesCaret(version, range), expected, `builder: ${version} vs ${range}`);
    }
  });

  check("CONTROL: this host's own better-sqlite3 satisfies memory-cmdb's declaration", () => {
    const declared = JSON.parse(
      fs.readFileSync(path.join(REPO, 'plugins', 'src', 'memory-cmdb', 'mcp-plugin.json')),
    ).hostDependencies;
    assert.deepEqual(
      declared.map((entry) => entry.name),
      ['better-sqlite3'],
    );
    assert.equal(host.hostDependencyVersion('better-sqlite3'), HOST_SQLITE_VERSION);
    assert.equal(host.satisfiesCaret(HOST_SQLITE_VERSION, declared[0].version), true);
  });
}

// ── 2. Refusals, by name, before any plugin code runs ──────────────────────────────────────────

function testRefusals() {
  const refuses = (
    label,
    declaration,
    pattern,
    options = { isBuiltin: false },
    env = { PLUGIN_ALLOW_NATIVE: 'true' },
  ) =>
    check(label, () => {
      withEnv(env, () => {
        assert.throws(() => host.assertHostDependenciesSatisfiable(manifestWith(declaration), options), pattern);
      });
    });

  refuses(
    'a package the host does not provide is refused, and the message says to vendor it',
    [{ name: 'axios', version: '^1.0.0' }],
    /declares host dependency 'axios', which this host does not provide.*Vendor it/,
  );
  refuses(
    'a major the host does not have is refused, naming both versions',
    [{ name: 'better-sqlite3', version: '^13.0.0' }],
    new RegExp(
      `needs the host's better-sqlite3 at \\^13\\.0\\.0, and this host provides ${HOST_SQLITE_VERSION.replace(/\./g, '\\.')}`,
    ),
  );
  refuses(
    'a range that is not a caret on a release is refused',
    [{ name: 'better-sqlite3', version: '>=12.0.0' }],
    /must be a caret range on a release/,
  );
  refuses(
    'a name declared twice is refused',
    [
      { name: 'better-sqlite3', version: '^12.8.0' },
      { name: 'better-sqlite3', version: '^12.9.0' },
    ],
    /names 'better-sqlite3' twice/,
  );
  refuses('a declaration that is not an array is refused', { 'better-sqlite3': '^12.8.0' }, /must be an array/);
  refuses(
    'an entry missing its version is refused',
    [{ name: 'better-sqlite3' }],
    /must be \{ name, version \} strings/,
  );
  refuses(
    'an INSTALLED plugin binding a native addon is refused without PLUGIN_ALLOW_NATIVE',
    [{ name: 'better-sqlite3', version: '^12.8.0' }],
    /binds the host's native better-sqlite3 addon.*PLUGIN_ALLOW_NATIVE=false.*Set PLUGIN_ALLOW_NATIVE=true/,
    { isBuiltin: false },
    { PLUGIN_ALLOW_NATIVE: undefined },
  );

  check('CONTROL: the same declaration is accepted for an installed plugin once the flag is set', () => {
    withEnv({ PLUGIN_ALLOW_NATIVE: 'true' }, () =>
      host.assertHostDependenciesSatisfiable(manifestWith([{ name: 'better-sqlite3', version: '^12.8.0' }]), {
        isBuiltin: false,
      }),
    );
  });
  check('CONTROL: and for a builtin without it, as the builtin path always resolved the host copy', () => {
    withEnv({ PLUGIN_ALLOW_NATIVE: undefined }, () =>
      host.assertHostDependenciesSatisfiable(manifestWith([{ name: 'better-sqlite3', version: '^12.8.0' }]), {
        isBuiltin: true,
      }),
    );
  });
  check('CONTROL: a manifest that declares nothing is untouched by any of it', () => {
    withEnv({ PLUGIN_ALLOW_NATIVE: undefined }, () => {
      host.assertHostDependenciesSatisfiable(manifestWith(undefined), { isBuiltin: false });
      host.assertHostDependenciesSatisfiable(manifestWith([]), { isBuiltin: false });
    });
  });

  check('the shared sandbox refuses a bundle that declares a host dependency, naming the placement', () => {
    assert.throws(
      () =>
        host.assertNoHostDependencies(
          manifestWith([{ name: 'better-sqlite3', version: '^12.8.0' }]),
          'the shared sandbox child',
        ),
      /bound in the host tier only and cannot be honoured in the shared sandbox child/,
    );
    host.assertNoHostDependencies(manifestWith(undefined), 'the shared sandbox child');
  });

  check('the load-time guard treats only a DECLARED host dependency as one', () => {
    const declared = manifestWith([{ name: 'better-sqlite3', version: '^12.8.0' }]);
    assert.equal(host.isDeclaredHostDependency(declared, 'better-sqlite3'), true);
    assert.equal(host.isDeclaredHostDependency(declared, 'better-sqlite3/lib/index.js'), true);
    assert.equal(host.isDeclaredHostDependency(declared, 'better-sqlite3-evil'), false);
    assert.equal(host.isDeclaredHostDependency(declared, 'axios'), false);
    assert.equal(host.isDeclaredHostDependency(declared, './better-sqlite3'), false);
    assert.equal(host.isDeclaredHostDependency(manifestWith(undefined), 'better-sqlite3'), false);
  });

  // The builder's side of the same contract: the declaration must match what the code needs.
  const declare = (version) => ({ hostDependencies: [{ name: 'better-sqlite3', version }] });
  check('the build refuses code that needs a host-bound package the manifest does not declare', () => {
    assert.throws(
      () => builder.assertHostDependenciesDeclared({}, new Set(['better-sqlite3'])),
      new RegExp(
        `dist requires better-sqlite3.*"hostDependencies": \\[\\{ "name": "better-sqlite3", "version": "\\^${HOST_SQLITE_VERSION.replace(/\./g, '\\.')}" \\}\\]`,
      ),
    );
  });
  check('the build refuses a declaration nothing in the bundle uses', () => {
    assert.throws(
      () => builder.assertHostDependenciesDeclared(declare('^12.8.0'), new Set()),
      /nothing in dist\/ or its vendored packages requires it/,
    );
  });
  check('the build refuses a declaration hosts cannot honour', () => {
    assert.throws(
      () =>
        builder.assertHostDependenciesDeclared({ hostDependencies: [{ name: 'axios', version: '^1.0.0' }] }, new Set()),
      /"axios", which hosts do not provide/,
    );
    assert.throws(
      () => builder.assertHostDependenciesDeclared(declare('^13.0.0'), new Set(['better-sqlite3'])),
      /this build host has/,
    );
    assert.throws(
      () => builder.assertHostDependenciesDeclared(declare('12.8.0'), new Set(['better-sqlite3'])),
      /not a caret range/,
    );
  });
  check('CONTROL: the build accepts a declaration that matches the code and this host', () => {
    builder.assertHostDependenciesDeclared(declare('^12.8.0'), new Set(['better-sqlite3']));
  });

  check('the build refuses a staged bundle carrying a compiled addon, naming it', () => {
    const dist = path.join(scratch('mcpod-hostdeps-addon-'), 'dist');
    fs.mkdirSync(path.join(dist, 'node_modules', 'native', 'build', 'Release'), { recursive: true });
    fs.writeFileSync(path.join(dist, 'index.js'), 'module.exports = {};\n');
    builder.assertNoCompiledAddons(dist);
    fs.writeFileSync(path.join(dist, 'node_modules', 'native', 'build', 'Release', 'native.node'), 'ELF');
    assert.throws(
      () => builder.assertNoCompiledAddons(dist),
      /compiled addon\(s\): node_modules\/native\/build\/Release\/native\.node.*pins one Node ABI and one libc/,
    );
  });
}

// ── 3. The binding is scoped ───────────────────────────────────────────────────────────────────

const BINDING_CHILD = `
  const fs = require('node:fs');
  const path = require('node:path');
  const [hostDepsPath, repo, workspace] = process.argv.slice(1);
  const host = require(hostDepsPath);
  const probe = (root) => {
    try {
      const mod = require(path.join(root, 'dist', 'probe.js'));
      return { ok: true, resolved: mod.resolved, selectOne: mod.selectOne };
    } catch (error) {
      return { ok: false, code: error.code || null, message: error.message.split('\\n')[0] };
    }
  };
  const declared = { name: 'declared', hostDependencies: [{ name: 'better-sqlite3', version: '^12.8.0' }] };
  const silent = { name: 'silent' };
  host.bindHostDependencies(path.join(workspace, 'declared'), declared);
  host.bindHostDependencies(path.join(workspace, 'silent'), silent);
  // Bound through the SYMLINK; required through it too. Node reports the real path as the filename.
  host.bindHostDependencies(path.join(workspace, 'linked'), declared);
  const out = {
    hostResolved: require.resolve('better-sqlite3', { paths: [repo] }),
    declared: probe(path.join(workspace, 'declared')),
    // 'declared-evil' starts with 'declared': a prefix match without the separator would bind it.
    sibling: probe(path.join(workspace, 'declared-evil')),
    silent: probe(path.join(workspace, 'silent')),
    linked: probe(path.join(workspace, 'linked')),
  };
  host.unbindHostDependencies(path.join(workspace, 'declared'));
  delete require.cache[path.join(workspace, 'declared', 'dist', 'probe.js')];
  out.afterUnbind = probe(path.join(workspace, 'declared-copy'));
  console.log(JSON.stringify(out));
`;

const PROBE_SOURCE = `
  const resolved = require.resolve('better-sqlite3');
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  module.exports = { resolved, selectOne: db.prepare('select 1 as one').get().one };
  db.close();
`;

function testBindingScope() {
  const workspace = scratch('mcpod-hostdeps-scope-');
  for (const name of ['declared', 'declared-evil', 'silent', 'declared-copy']) {
    fs.mkdirSync(path.join(workspace, name, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(workspace, name, 'dist', 'probe.js'), PROBE_SOURCE);
  }
  const linkTarget = path.join(workspace, 'link-target');
  fs.mkdirSync(path.join(linkTarget, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(linkTarget, 'dist', 'probe.js'), PROBE_SOURCE);
  fs.symlinkSync(linkTarget, path.join(workspace, 'linked'), 'dir');

  const run = spawnSync(process.execPath, ['-e', BINDING_CHILD, HOST_DEPS, REPO, workspace], {
    cwd: workspace,
    encoding: 'utf8',
  });
  check('binding-scope child ran', () => {
    assert.equal(run.status, 0, `child exited ${run.status}: ${run.stderr}`);
  });
  if (run.status !== 0) return;
  const out = JSON.parse(run.stdout.trim().split('\n').pop());

  check("a root that DECLARED better-sqlite3 gets the host's copy, and it works", () => {
    assert.equal(out.declared.ok, true, JSON.stringify(out.declared));
    assert.equal(out.declared.resolved, out.hostResolved);
    assert.equal(out.declared.selectOne, 1);
  });
  check('a root that declared NOTHING resolves as it always did: not found, outside the app tree', () => {
    assert.equal(out.silent.ok, false, 'an undeclared plugin must not be handed the host copy');
    assert.equal(out.silent.code, 'MODULE_NOT_FOUND', JSON.stringify(out.silent));
  });
  check('a sibling whose directory name shares the prefix is not bound', () => {
    assert.equal(out.sibling.ok, false);
    assert.equal(out.sibling.code, 'MODULE_NOT_FOUND', JSON.stringify(out.sibling));
  });
  check('a root bound through a symlink still binds, because the key is the real path', () => {
    assert.equal(out.linked.ok, true, JSON.stringify(out.linked));
    assert.equal(out.linked.resolved, out.hostResolved);
  });
  check('an unbound root stops resolving it', () => {
    assert.equal(out.afterUnbind.ok, false);
    assert.equal(out.afterUnbind.code, 'MODULE_NOT_FOUND', JSON.stringify(out.afterUnbind));
  });
}

// ── 4. End to end: the shipped zip, installed outside the application tree ────────────────────

const KEY_ID = 'host-deps-suite-key';

const INSTALL_CHILD = `
  const fs = require('node:fs');
  const path = require('node:path');
  const [repo, zipPath, publicKeyPem, keyId] = process.argv.slice(1);
  const { McpServer } = require(path.join(repo, 'node_modules/@modelcontextprotocol/sdk/dist/cjs/server/mcp.js'));
  const { Client } = require(path.join(repo, 'node_modules/@modelcontextprotocol/sdk/dist/cjs/client/index.js'));
  const { InMemoryTransport } = require(path.join(repo, 'node_modules/@modelcontextprotocol/sdk/dist/cjs/inMemory.js'));
  const pm = require(path.join(repo, 'dist-ts/src/plugins/plugin-manager.js'));
  const db = require(path.join(repo, 'dist-ts/src/plugins/db/plugin-db.js'));
  const report = (value) => { console.log('RESULT' + JSON.stringify(value)); process.exit(0); };
  (async () => {
    db.insertTrustedKey({
      id: keyId, key_type: 'enterprise', algorithm: 'Ed25519', public_key_pem: publicKeyPem,
      owner: 'host dependencies suite', enterprise_id: null,
      added_at: new Date().toISOString(), added_by: 'suite',
    });
    const build = (name) => new McpServer({ name, version: '1.0.0' }, { capabilities: { tools: { listChanged: true } } });
    pm.setMcpServer(build('host-deps-template'));
    const session = build('host-deps-session');
    await pm.attachSessionServer(session);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'host-deps-client', version: '1.0.0' }, { capabilities: {} });
    await session.connect(serverTransport);
    await client.connect(clientTransport);

    let installed;
    try {
      installed = await pm.install(zipPath, { actor: 'host-deps-suite', autoActivate: true });
    } catch (error) {
      return report({ ok: false, error: error.message });
    }
    const text = (result) => result.content[0].text;
    const set = await client.callTool({
      name: 'mcp_od_memory_set',
      arguments: { key: 'ci:host:10.0.0.1', value: { type: 'host', ip: '10.0.0.1' } },
    });
    const save = await client.callTool({ name: 'mcp_od_memory_save', arguments: {} });
    const stats = await client.callTool({ name: 'mcp_od_memory_stats', arguments: { response_format: 'json' } });
    const sqliteModules = Object.keys(require.cache).filter((file) =>
      /[\\\\/]better-sqlite3[\\\\/]lib[\\\\/]index\\.js$/.test(file));
    const installRoot = path.join(process.env.PLUGINS_ROOT, '.installed', installed.pluginId);
    report({
      ok: true,
      pluginId: installed.pluginId,
      installRootHasNodeModulesSqlite: fs.existsSync(path.join(installRoot, 'dist', 'node_modules', 'better-sqlite3')),
      installRootExists: fs.existsSync(installRoot),
      setError: Boolean(set.isError), setText: text(set).slice(0, 200),
      saveError: Boolean(save.isError), saveText: text(save).slice(0, 300),
      statsError: Boolean(stats.isError), statsText: text(stats).slice(0, 600),
      sqliteModules,
      dbBytes: fs.existsSync(process.env.MEMORY_DB_PATH) ? fs.statSync(process.env.MEMORY_DB_PATH).size : -1,
    });
  })().catch((error) => report({ ok: false, error: 'harness: ' + (error && error.stack || error) }));
`;

function signedMemoryCmdbZip(workspace, keys) {
  const shipped = fs.readdirSync(BUILTIN).find((name) => name.startsWith('memory-cmdb@'));
  assert.ok(shipped, 'fixture problem: no memory-cmdb bundle under plugins/builtin');
  const zip = new AdmZip(path.join(BUILTIN, shipped));
  const manifest = JSON.parse(zip.getEntry('mcp-plugin.json').getData().toString('utf8'));
  // The signature covers dist.hash, and mcp-plugin.json sits BESIDE dist/, so adding it leaves the
  // shipped dist/ bytes — the thing under test — exactly as committed.
  manifest.signatures = [
    {
      alg: 'Ed25519',
      keyId: KEY_ID,
      signature: crypto.sign(null, Buffer.from(manifest.dist.hash, 'utf8'), keys.privateKey).toString('base64'),
    },
  ];
  zip.updateFile('mcp-plugin.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
  const out = path.join(workspace, shipped);
  zip.writeZip(out);
  return out;
}

function runInstallChild({ allowNative }) {
  const workspace = scratch('mcpod-hostdeps-install-');
  const keys = crypto.generateKeyPairSync('ed25519');
  const zipPath = signedMemoryCmdbZip(workspace, keys);
  const dataDir = path.join(workspace, 'data');
  const pluginsRoot = path.join(workspace, 'plugins');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(pluginsRoot, { recursive: true });

  const env = { ...process.env };
  for (const name of [
    'REQUIRE_SIGNATURES',
    'PLUGIN_REQUIRE_SIGNED',
    'PLUGIN_ALLOW_UNSIGNED_NETWORK',
    'PLUGIN_ALLOW_RUNTIME_DEPS',
    'STRICT_CAPABILITIES',
    'PLUGIN_STRICT_CAPABILITIES',
    'MCPOD_SANDBOX_TIER',
  ]) {
    delete env[name];
  }
  Object.assign(env, {
    DATA_DIR: dataDir,
    PLUGIN_DB_PATH: path.join(dataDir, 'plugin_store.db'),
    // OUTSIDE the application tree, as in docker/Dockerfile (/home/mcpuser/plugins beside
    // /home/mcpuser/app) and scripts/server.env.template ({{DATA_DIR}}/plugins): nothing under it can
    // reach REPO/node_modules by walking up.
    PLUGINS_ROOT: pluginsRoot,
    MEMORY_DB_PATH: path.join(dataDir, 'mcp_memory.db'),
    MEMORY_AUTO_SAVE: 'false',
  });
  if (allowNative) env.PLUGIN_ALLOW_NATIVE = 'true';
  else delete env.PLUGIN_ALLOW_NATIVE;

  const run = spawnSync(
    process.execPath,
    ['-e', INSTALL_CHILD, REPO, zipPath, keys.publicKey.export({ type: 'spki', format: 'pem' }), KEY_ID],
    // cwd is the application root, as in a deployment; PLUGINS_ROOT is what sits outside it.
    { cwd: REPO, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 120000 },
  );
  const line = String(run.stdout || '')
    .split('\n')
    .find((entry) => entry.startsWith('RESULT'));
  if (!line) {
    throw new Error(`install child printed no RESULT (status ${run.status}, signal ${run.signal}): ${run.stderr}`);
  }
  return { result: JSON.parse(line.slice('RESULT'.length)), pluginsRoot };
}

function testEndToEnd() {
  let installed;
  check('the shipped memory-cmdb installs from outside the app tree and persists through the host SQLite', () => {
    const { result, pluginsRoot } = runInstallChild({ allowNative: true });
    installed = result;
    assert.equal(result.ok, true, `install failed: ${result.error}`);
    assert.ok(!pluginsRoot.startsWith(REPO + path.sep), 'CONTROL: the fixture must sit outside the repository');
    assert.equal(result.installRootExists, true, 'CONTROL: it must have been extracted under PLUGINS_ROOT');
    assert.equal(result.installRootHasNodeModulesSqlite, false, 'the installed bundle must carry no better-sqlite3');
    assert.equal(result.setError, false, result.setText);
    assert.equal(result.saveError, false, result.saveText);
    assert.equal(result.statsError, false, result.statsText);
    assert.match(
      result.statsText,
      /"sqliteCIs":\s*1/,
      `the CI must be in SQLite, not only in memory: ${result.statsText}`,
    );
    assert.ok(result.dbBytes > 0, `MEMORY_DB_PATH must exist and hold data (size ${result.dbBytes})`);
  });
  check("and it shares the host's ONE better-sqlite3 module instead of loading a second", () => {
    assert.ok(installed && installed.ok, 'depends on the install above');
    assert.deepEqual(installed.sqliteModules, [
      fs.realpathSync(path.join(REPO, 'node_modules', 'better-sqlite3', 'lib', 'index.js')),
    ]);
  });
  check('without PLUGIN_ALLOW_NATIVE the same install is refused, naming the flag', () => {
    const { result } = runInstallChild({ allowNative: false });
    assert.equal(result.ok, false, 'an installed plugin binding native code must need the operator flag');
    assert.match(result.error, /binds the host's native better-sqlite3 addon.*PLUGIN_ALLOW_NATIVE=false/);
  });
}

async function main() {
  console.log('test_host_dependencies');
  testListsAndRangesAgree();
  testRefusals();
  testBindingScope();
  testEndToEnd();
  await Promise.all(pending);
}

main()
  .catch((error) => {
    failures += 1;
    console.error(`  FAIL harness: ${error.stack || error}`);
  })
  .finally(() => {
    for (const dir of scratchRoots) fs.rmSync(dir, { recursive: true, force: true });
    if (failures > 0) {
      console.error(`FAIL test_host_dependencies (${failures} assertion(s) failed)`);
      process.exit(1);
    }
    console.log('PASS test_host_dependencies');
  });
