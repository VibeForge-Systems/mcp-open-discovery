'use strict';

// Regression tests for the manifest-identity hole: arbitrary file write via manifest.name.
//
// The zip-slip hardening in test_plugin_security.js covers ENTRY NAMES. This covers the other
// half of the same primitive: an archive whose entry names are ALL benign — passing every
// assertSafeZipEntry check — but whose manifest declares `name: "../../VICTIM/pwned"`. The id
// is built as `name@version` and joined onto EXTRACT_ROOT to pick the install directory, so
// before the fix that archive installed "successfully" and wrote dist/index.js and
// mcp-plugin.json outside plugins/.installed. Reproduced end to end, then closed.
//
// The identity check runs BEFORE signature verification, and it has to: it is what decides the
// directory the bundle is written into. A local-path install is now signature-checked
// unconditionally (src/plugins/plugin-manager.ts, pinned by
// testing/test_local_install_requires_signature.js), so the archives below would be refused twice
// over — but they are refused HERE, on identity, and the assertions require the error to name the
// offending manifest field rather than the signature. That ordering is the property: `source` on
// both mcp_od_registry_install and mcp_od_store_install is an unvalidated string, so an escaping
// id has to be stopped before it is joined onto EXTRACT_ROOT, not merely before it is trusted.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');

const {
  PLUGIN_NAME_MAX_LENGTH,
  PLUGIN_NAME_PATTERN,
  PLUGIN_VERSION_MAX_LENGTH,
  PLUGIN_VERSION_PATTERN,
  assertContainedIn,
  assertValidPluginIdentity,
  pluginId,
} = require('../dist-ts/src/plugins/manifest-identity.js');
// Exported specifically so this file can call it. See testFindBuiltinRootIsNotAnEscape.
const { findBuiltinPluginRoot } = require('../dist-ts/src/plugins/plugin-manager.js');

const REPO_ROOT = path.join(__dirname, '..');
const SCHEMA_PATH = path.join(REPO_ROOT, 'docs/mcp-od-marketplace/specs/schemas/mcp-plugin.schema.v2.json');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// A genuinely well-formed archive except for its identity fields: every entry name is benign,
// the manifest is v2, and the dist hash really does match what computeDistHashFromZip computes.
// Nothing but the name/version check can stop it.
function buildHostileArchive(name, version) {
  const indexJs = Buffer.from('module.exports = { handlers: {} };\n', 'utf8');
  const digest = crypto.createHash('sha256');
  digest.update('index.js');
  digest.update('\n');
  digest.update(indexJs);

  const manifest = {
    manifestVersion: '2',
    name,
    version,
    description: 'identity regression fixture',
    entry: 'dist/index.js',
    dist: { hash: `sha256:${digest.digest('hex')}` },
    capabilities: { tools: [], resources: [], prompts: [] },
  };

  const zip = new AdmZip();
  zip.addFile('dist/index.js', indexJs);
  zip.addFile('mcp-plugin.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
  const file = path.join(tmpDir('mcpod-identity-'), 'plugin.zip');
  zip.writeZip(file);
  return file;
}

// ---------------------------------------------------------------------------------------------
// 1. The exploit itself, through the real entry point.
// ---------------------------------------------------------------------------------------------

async function testInstallRejectsEscapingIdentity() {
  const cases = [
    { name: '../../VICTIM/pwned', version: '1.0.0', expect: /manifest name/i, victim: 'VICTIM' },
    // The version half alone is enough: it pops the trailing @version component, so the
    // directory is still fully attacker-chosen even with a blameless name.
    { name: 'pwned', version: '1.0.0-x/../../..', expect: /manifest version/i, victim: 'VICTIM' },
    { name: 'pwned', version: '..', expect: /manifest version/i, victim: 'VICTIM' },
  ];

  for (const testCase of cases) {
    const workspace = tmpDir('mcpod-identity-run-');
    const dataDir = path.join(workspace, 'data');
    const pluginsRoot = path.join(workspace, 'plugins');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(pluginsRoot, { recursive: true });

    // The module reads these at import time, so set them before the first require and run each
    // case in its own child process to keep the DB and roots genuinely fresh.
    const script = `
      process.env.DATA_DIR = ${JSON.stringify(dataDir)};
      process.env.PLUGIN_DB_PATH = ${JSON.stringify(path.join(dataDir, 'plugin_store.db'))};
      process.env.PLUGINS_ROOT = ${JSON.stringify(pluginsRoot)};
      const pm = require(${JSON.stringify(path.join(REPO_ROOT, 'dist-ts/src/plugins/plugin-manager.js'))});
      const db = require(${JSON.stringify(path.join(REPO_ROOT, 'dist-ts/src/plugins/db/plugin-db.js'))});
      pm.install(${JSON.stringify(buildHostileArchive(testCase.name, testCase.version))}, {})
        .then((r) => { console.log(JSON.stringify({ ok: true, pluginId: r.pluginId, rows: db.getAllPlugins().length })); })
        .catch((e) => { console.log(JSON.stringify({ ok: false, error: e.message, rows: db.getAllPlugins().length })); });
    `;
    const out = require('node:child_process').execFileSync(process.execPath, ['-e', script], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
    });
    const result = JSON.parse(out.trim().split('\n').pop());

    // (a) it rejects, and (b) the error names the field that was wrong.
    assert.equal(result.ok, false, `install must reject ${testCase.name}@${testCase.version}`);
    assert.match(result.error, testCase.expect, 'the error must name the offending manifest field');

    // (c) nothing was written outside the plugins root. Checked against the WORKSPACE, the
    // parent of both roots — walking only the install root is how a containment probe becomes
    // unfalsifiable, because a file written outside it is never enumerated.
    const strays = fs
      .readdirSync(workspace, { withFileTypes: true })
      .map((entry) => entry.name)
      .filter((entryName) => entryName !== 'data' && entryName !== 'plugins')
      .sort();
    assert.deepEqual(strays, [], `install wrote outside its roots: ${strays.join(', ')}`);
    assert.equal(fs.existsSync(path.join(workspace, testCase.victim)), false, 'the victim directory must not exist');

    // (d) no DB row. This is why the containment assert sits before insertPlugin, not just
    // before copyDirectory: a rejected install must leave no trace to clean up.
    assert.equal(result.rows, 0, 'a rejected install must not leave a plugins row behind');
  }

  console.log('  ok install rejects an escaping manifest identity, writes nothing, records nothing');
}

// ---------------------------------------------------------------------------------------------
// 2. Non-regression: the fix must not over-reject the plugins that actually ship.
// ---------------------------------------------------------------------------------------------

function testCommittedBuiltinsStillPass() {
  const EXPECTED = 11;

  const sourceRoot = path.join(REPO_ROOT, 'plugins', 'src');
  const sourceManifests = fs
    .readdirSync(sourceRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(sourceRoot, entry.name, 'mcp-plugin.json'))
    .filter((file) => fs.existsSync(file))
    .map((file) => JSON.parse(fs.readFileSync(file, 'utf8')));

  // Assert the COUNT, not just that each one passes: a plugin quietly disappearing would
  // otherwise make this test vacuously green.
  assert.equal(sourceManifests.length, EXPECTED, `expected ${EXPECTED} in-repo plugin manifests`);
  for (const manifest of sourceManifests) {
    assert.doesNotThrow(
      () => assertValidPluginIdentity(manifest),
      `committed builtin ${manifest.name}@${manifest.version} must still validate`,
    );
  }

  const zipRoot = path.join(REPO_ROOT, 'plugins', 'builtin');
  const zips = fs.readdirSync(zipRoot).filter((file) => file.endsWith('.zip'));
  assert.equal(zips.length, EXPECTED, `expected ${EXPECTED} committed builtin archives`);
  for (const file of zips) {
    const entry = new AdmZip(path.join(zipRoot, file)).getEntry('mcp-plugin.json');
    assert.ok(entry, `${file} must carry a manifest`);
    const manifest = JSON.parse(entry.getData().toString('utf8'));
    assert.doesNotThrow(() => assertValidPluginIdentity(manifest), `archived builtin ${file} must still validate`);
    // Pins `id === name@version`. If anyone ever replaces reject-with-slugify, the id stops
    // matching the archive name and two other files that rebuild it independently
    // (plugin-registry.ts, validate-typed-plugin-manager.ts) silently desynchronise.
    assert.equal(pluginId(manifest), file.replace(/\.zip$/, ''), `${file} name must equal its id`);
  }

  console.log(`  ok all ${EXPECTED} committed builtins validate, on both sides, and id === name@version`);
}

// ---------------------------------------------------------------------------------------------
// 3. Anti-drift: hardcoding the regexes is only safe if they cannot fork from the schema.
// ---------------------------------------------------------------------------------------------

function testCodeAndSchemaAgree() {
  const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));

  assert.equal(
    schema.properties.name.pattern,
    PLUGIN_NAME_PATTERN.source,
    'PLUGIN_NAME_PATTERN has drifted from the published schema',
  );
  assert.equal(
    schema.properties.name.maxLength,
    PLUGIN_NAME_MAX_LENGTH,
    'PLUGIN_NAME_MAX_LENGTH has drifted from the published schema',
  );
  assert.equal(
    schema.$defs.semver.pattern,
    PLUGIN_VERSION_PATTERN.source,
    'PLUGIN_VERSION_PATTERN has drifted from the published schema',
  );
  // The bound lives on $defs.semver, NOT as a sibling of the `version` property's $ref.
  // draft-07 (this schema's declared dialect) says siblings of $ref are ignored; ajv 8 honours
  // them as an extension, but the schema is a PUBLISHED artifact validated by third parties
  // with their own tooling, so a bound that only some validators see is not a bound.
  assert.equal(
    schema.$defs.semver.maxLength,
    PLUGIN_VERSION_MAX_LENGTH,
    'PLUGIN_VERSION_MAX_LENGTH has drifted from the published schema',
  );
  assert.equal(
    schema.properties.version.maxLength,
    undefined,
    'a maxLength beside the version $ref would be ignored by a conformant draft-07 validator',
  );

  console.log('  ok the hardcoded identity constraints match mcp-plugin.schema.v2.json');
}

// ---------------------------------------------------------------------------------------------
// 4. The rejection vector table.
// ---------------------------------------------------------------------------------------------

function testRejectionVectors() {
  const badNames = [
    '..',
    '../../VICTIM/pwned',
    '.',
    '',
    'a/b',
    'a\\b',
    'C:/x',
    'x'.repeat(PLUGIN_NAME_MAX_LENGTH + 1),
    'Net-Utils',
    '@scope/pkg',
    'a\u0000b',
    '..%2f',
    'net.utils',
    // JSON.parse hands back whatever the attacker wrote. typeof is the only thing between a
    // number and a template-literal id.
    null,
    undefined,
    42,
    {},
    ['net-utils'],
  ];
  for (const name of badNames) {
    assert.throws(
      () => assertValidPluginIdentity({ name, version: '1.0.0' }),
      /Invalid plugin manifest name/,
      `name must be rejected: ${JSON.stringify(name)}`,
    );
  }

  const badVersions = [
    '..',
    '../..',
    '',
    '1.0',
    'v1.0.0',
    '1.0.0/../..',
    `1.0.0-${'a'.repeat(PLUGIN_VERSION_MAX_LENGTH)}`,
    '1.0.0+build',
    '2024-01-15',
    null,
    42,
    {},
  ];
  for (const version of badVersions) {
    assert.throws(
      () => assertValidPluginIdentity({ name: 'net-utils', version }),
      /Invalid plugin manifest version/,
      `version must be rejected: ${JSON.stringify(version)}`,
    );
  }

  // And the shapes that MUST keep working.
  for (const good of [
    { name: 'net-utils', version: '1.0.0' },
    { name: 'openapi-bridge', version: '0.1.0' },
    { name: 'memory_cmdb', version: '10.20.30' },
    { name: 'a', version: '0.0.0' },
    { name: 'x'.repeat(PLUGIN_NAME_MAX_LENGTH), version: '1.0.0' },
    { name: 'p', version: '1.0.0-rc.1' },
  ]) {
    assert.doesNotThrow(() => assertValidPluginIdentity(good), `must accept ${good.name}@${good.version}`);
    assert.equal(pluginId(good), `${good.name}@${good.version}`);
  }

  console.log(`  ok ${badNames.length} hostile names and ${badVersions.length} hostile versions rejected`);
}

// ---------------------------------------------------------------------------------------------
// 5. The containment primitive itself.
// ---------------------------------------------------------------------------------------------

function testContainment() {
  assert.equal(assertContainedIn('/a/b', '/a/b/c', 'x'), path.resolve('/a/b/c'));
  assert.equal(assertContainedIn('/a/b', '/a/b/c/d/e', 'x'), path.resolve('/a/b/c/d/e'));

  // The string-prefix bug: `/a/b-evil`.startsWith('/a/b') is true, and that is exactly the
  // mistake path.relative exists to avoid here.
  assert.throws(() => assertContainedIn('/a/b', '/a/b-evil', 'x'), /escapes its root/);
  assert.throws(() => assertContainedIn('/a/b', '/a/b', 'x'), /escapes its root/, 'equal to root');
  assert.throws(() => assertContainedIn('/a/b', '/a', 'x'), /escapes its root/);
  assert.throws(() => assertContainedIn('/a/b', '/a/b/../../c', 'x'), /escapes its root/);
  assert.throws(() => assertContainedIn('/a/b', '/', 'x'), /escapes its root/);

  // MUST NOT over-reject. `1.0.0-..` is schema-legal (the semver prerelease class includes '.'),
  // giving the directory `x@1.0.0-..` — one path segment that merely CONTAINS '..', which
  // path.join does not collapse. If this over-rejected, a legitimate prerelease would be
  // uninstallable.
  assert.equal(
    assertContainedIn('/a/b', '/a/b/x@1.0.0-..', 'x'),
    path.resolve('/a/b/x@1.0.0-..'),
    'a schema-legal prerelease containing .. is contained, not an escape',
  );

  console.log('  ok assertContainedIn rejects escapes, including the string-prefix case, without over-rejecting');
}

function testFindBuiltinRootIsNotAnEscape() {
  // The read-side twin: findBuiltinPluginRoot(name) feeds rootDir to loadAndRegisterPlugin, i.e.
  // arbitrary code load, and it is called with the DB's `name` column — which for a row written
  // before this fix was never validated. It must answer "not a builtin", not throw and not escape.
  //
  // THIS TEST USED TO LIE. It printed "ok builtin-root lookup cannot escape plugins/src" while
  // never calling findBuiltinPluginRoot — the function was module-private, so it asserted on
  // assertContainedIn instead and called that equivalent. It is not: reverting
  // findBuiltinPluginRoot to its unguarded body (a bare path.join) left this test, and every other
  // suite, green. The function is now exported, and this calls it.
  const builtinRoot = path.join(REPO_ROOT, 'plugins', 'src');

  for (const hostile of ['../../etc', '..', '../src', 'a/../../..', '../../../../../../etc']) {
    // (a) THE REAL FUNCTION. Must answer "not a builtin" — null — rather than throwing, because a
    //     pre-existing DB row with an unchecked name must still resolve through its extraction
    //     record instead of bricking the server at boot.
    assert.equal(
      findBuiltinPluginRoot(hostile),
      null,
      `findBuiltinPluginRoot must return null for the escaping name ${hostile}, not a path`,
    );
    // (b) ...and the primitive underneath, so a failure points at which layer moved.
    assert.throws(
      () => assertContainedIn(builtinRoot, path.join(builtinRoot, hostile), 'Builtin plugin root'),
      /escapes its root/,
      `builtin lookup must not escape for ${hostile}`,
    );
  }

  // MUST NOT OVER-REJECT: a real builtin still resolves, or bootstrap breaks.
  assert.equal(
    findBuiltinPluginRoot('net-utils'),
    path.join(builtinRoot, 'net-utils'),
    'a genuine builtin must still resolve — otherwise the guard has bricked bootstrap',
  );
  assert.equal(
    assertContainedIn(builtinRoot, path.join(builtinRoot, 'net-utils'), 'Builtin plugin root'),
    path.join(builtinRoot, 'net-utils'),
  );

  // A name that is contained but simply absent is "not a builtin" too, and must not throw.
  assert.equal(findBuiltinPluginRoot('no-such-plugin'), null, 'an absent-but-contained name is simply not a builtin');

  // Worth pinning because it looks like an escape and is not: path.join CONCATENATES its
  // second argument, so a leading-slash name yields <root>/etc — contained. The escape is
  // upward traversal, not a leading separator. findBuiltinPluginRoot still returns null here
  // because <root>/etc does not exist, which is the right answer for a different reason.
  assert.equal(
    assertContainedIn(builtinRoot, path.join(builtinRoot, '/etc'), 'Builtin plugin root'),
    path.join(builtinRoot, 'etc'),
  );
  assert.equal(findBuiltinPluginRoot('/etc'), null);

  console.log(
    '  ok findBuiltinPluginRoot itself (not just its primitive) refuses escapes and still resolves real builtins',
  );
}

async function main() {
  await testInstallRejectsEscapingIdentity();
  testCommittedBuiltinsStillPass();
  testCodeAndSchemaAgree();
  testRejectionVectors();
  testContainment();
  testFindBuiltinRootIsNotAnEscape();
  console.log('PASS test_manifest_identity');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
