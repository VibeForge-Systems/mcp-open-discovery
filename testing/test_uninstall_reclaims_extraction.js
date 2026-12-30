'use strict';

// UNINSTALL MUST GIVE THE BYTES BACK — and must never delete a directory it does not own.
//
// THE LEAK. uninstall() called unregisterCaptured and deletePlugin and stopped there. deletePlugin
// runs `DELETE FROM plugins`, which takes the plugin row and (via ON DELETE CASCADE) its
// plugin_extractions row with it — and touches nothing on disk. The extracted tree under
// plugins/.installed/<id> therefore survived every uninstall at the full size of the plugin, with
// the only record of where it lived deleted in the same breath. Nothing else ever reclaimed it:
// there is no sweep of the install root, and reinstalling the same id copies OVER the directory
// rather than replacing it, so stale files from an uninstalled version outlive it too.
//
// THE HALF THAT MATTERS MORE. extraction_path is a plain TEXT column, and the naive fix —
// `fs.rm(row.extraction_path, { recursive: true, force: true })` — is far worse than the leak. It
// is not only a tampered-database concern: install() records the CALLER'S OWN directory whenever
// the source was a directory rather than an archive, so an ordinary `install('/srv/my-plugin')`
// followed by an ordinary uninstall would delete the operator's plugin source. Test 4 is that
// case, driven through the real product path rather than by poking the database.
//
// So the delete is containment-checked exactly as staging.ts does it: BOTH sides resolved through
// realpathNearestExisting, then assertContainedIn on the resolved paths. Tests 2 and 3 poison the
// column (absolute escape, and a symlinked intermediate component); test 5 covers the failure that
// a lexical check would introduce in the other direction — a symlinked PLUGINS_ROOT making every
// reclaim refuse and restoring the leak in full.
//
// Every fixture is synthetic and lives in a fresh mkdtemp: no real plugin, no network, no port.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildRawZip } = require('./helpers/raw-zip.js');

const REPO_ROOT = path.join(__dirname, '..');
const PM = JSON.stringify(path.join(REPO_ROOT, 'dist-ts/src/plugins/plugin-manager.js'));
const DB = JSON.stringify(path.join(REPO_ROOT, 'dist-ts/src/plugins/db/plugin-db.js'));

const tempRoots = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}
function cleanupTempDirs() {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function walkFiles(root) {
  const found = [];
  if (!fs.existsSync(root)) return found;
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) found.push(full);
    }
  })(root);
  return found;
}

// --- fixtures ---------------------------------------------------------------------------------

const distHashV2 = require('./helpers/dist_hash_v2.js');

// mcpod-dist-v2, by the core itself (testing/helpers/dist_hash_v2.js). This suite used to restate
// the retired v1 digest inline; the independent check on the core is now
// testing/test_dist_hash_v2_parity.js, which holds it to the shared fixture.
function distHash(files) {
  return distHashV2.distHashOfFiles(files);
}

const DIST_FILES = [
  { rel: 'index.js', content: Buffer.from('module.exports = { handlers: {} };\n') },
  { rel: 'sub/util.js', content: Buffer.from('module.exports = 1;\n') },
];

// FIXTURE SIGNING. A local-path install is signature-checked UNCONDITIONALLY now
// (src/plugins/plugin-manager.ts, pinned by testing/test_local_install_requires_signature.js), so
// a third-party fixture has to be signed exactly as a real third-party plugin would be. That is
// the only correct fix available: no environment variable re-opens the local path any more, and
// marking a fixture builtin would change the dist-hash check, the root resolution and the tier
// decision — silently moving the goalposts of what this suite tests.
//
// ONE EPHEMERAL KEYPAIR PER RUN, never a committed private key: nothing in this public repository
// should carry key material, and a per-run key also keeps two suites from sharing trust.
//
// The install happens in a CHILD PROCESS, so the key is trusted by SOURCE injected into that
// child (TRUST_FIXTURE_KEY_JS below) rather than by a call here: the parent's database handle is
// not the child's. Every child that installs a signed fixture must include it.
const FIXTURE_KEY_ID = 'reclaim-fixture-key';
const fixtureKeys = crypto.generateKeyPairSync('ed25519');
const FIXTURE_PUBLIC_KEY_PEM = fixtureKeys.publicKey.export({ type: 'spki', format: 'pem' });

function signatureFor(distHash) {
  return [
    {
      alg: 'Ed25519',
      keyId: FIXTURE_KEY_ID,
      signature: crypto.sign(null, Buffer.from(distHash, 'utf8'), fixtureKeys.privateKey).toString('base64'),
    },
  ];
}

/** Child-process source that trusts this run's fixture key. Requires a `db` binding in scope. */
const TRUST_FIXTURE_KEY_JS = `db.insertTrustedKey({
  id: ${JSON.stringify(FIXTURE_KEY_ID)},
  key_type: 'enterprise',
  algorithm: 'Ed25519',
  public_key_pem: ${JSON.stringify(FIXTURE_PUBLIC_KEY_PEM)},
  owner: 'test fixtures',
  enterprise_id: null,
  added_at: new Date().toISOString(),
  added_by: 'test',
});`;

/** A plugin that installs cleanly, as an ARCHIVE — so install() copies it into the install root. */
function cleanBundle(name) {
  const hash = distHash(DIST_FILES);
  const manifest = {
    manifestVersion: '2',
    name,
    version: '1.0.0',
    entry: 'dist/index.js',
    dist: { hash },
    signatures: signatureFor(hash),
    capabilities: { tools: [], resources: [], prompts: [] },
  };
  return buildRawZip([
    ...DIST_FILES.map((file) => ({ name: `dist/${file.rel}`, content: file.content })),
    { name: 'mcp-plugin.json', content: JSON.stringify(manifest) },
  ]);
}

/** The same plugin as a DIRECTORY on disk — the BORROWED-path case install() records verbatim. */
function writePluginDirectory(root, name) {
  fs.mkdirSync(path.join(root, 'dist', 'sub'), { recursive: true });
  for (const file of DIST_FILES) {
    fs.writeFileSync(path.join(root, 'dist', file.rel), file.content);
  }
  fs.writeFileSync(
    path.join(root, 'mcp-plugin.json'),
    JSON.stringify(
      {
        manifestVersion: '2',
        name,
        version: '1.0.0',
        entry: 'dist/index.js',
        dist: { hash: distHash(DIST_FILES) },
        signatures: signatureFor(distHash(DIST_FILES)),
        capabilities: { tools: [], resources: [], prompts: [] },
      },
      null,
      2,
    ),
  );
  return root;
}

function freshWorkspace(prefix, options = {}) {
  const workspace = tempDir(prefix);
  const dataDir = path.join(workspace, 'data');
  const realPluginsRoot = path.join(workspace, 'plugins');
  const staging = path.join(workspace, 'staging');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(realPluginsRoot, { recursive: true });
  fs.mkdirSync(staging, { recursive: true });

  // The symlinked-root case: PLUGINS_ROOT names a link, the bytes live behind it. Resolving only
  // the CANDIDATE and comparing it against a lexical root makes the two strings incomparable and
  // refuses every delete — measured for staging, and available here for the same reason.
  let pluginsRoot = realPluginsRoot;
  if (options.symlinkPluginsRoot) {
    pluginsRoot = path.join(workspace, 'plugins-link');
    fs.symlinkSync(realPluginsRoot, pluginsRoot, 'dir');
  }

  return {
    workspace,
    realPluginsRoot,
    installRoot: path.join(realPluginsRoot, '.installed'),
    env: {
      DATA_DIR: dataDir,
      PLUGIN_DB_PATH: path.join(dataDir, 'plugin_store.db'),
      PLUGINS_ROOT: pluginsRoot,
      PLUGIN_STAGING_DIR: staging,
    },
  };
}

/** Run a script in a child with its own DB and plugins root; it prints one JSON line. */
function runChild(script, env) {
  const preamble = Object.entries(env)
    .map(([key, value]) => `process.env[${JSON.stringify(key)}] = ${JSON.stringify(String(value))};`)
    .join('\n');
  const out = execFileSync(process.execPath, ['-e', `${preamble}\n${script}`], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(out.trim().split('\n').pop());
}

/**
 * Install `source`, optionally rewrite the recorded extraction_path, then uninstall.
 *
 * The rewrite is how a POISONED column is simulated: it is the same UPDATE any tampering,
 * restored backup or future bug would leave behind, and it is applied through the product's own
 * database connection rather than a second one, so the row under test is exactly the row
 * uninstall() reads.
 */
function installThenUninstall(source, env, poisonPath) {
  const script = `
    const pm = require(${PM});
    const db = require(${DB});
    ${TRUST_FIXTURE_KEY_JS}
    (async () => {
      const installed = await pm.install(${JSON.stringify(source)}, { actor: 'uninstall_regression' });
      const before = db.getCurrentExtraction(installed.pluginId).extraction_path;
      ${
        poisonPath
          ? `db.getDb().prepare('UPDATE plugin_extractions SET extraction_path = ? WHERE plugin_id = ?')
               .run(${JSON.stringify(poisonPath)}, installed.pluginId);`
          : ''
      }
      const recorded = db.getCurrentExtraction(installed.pluginId).extraction_path;
      const result = await pm.uninstall(installed.pluginId, { actor: 'uninstall_regression' });
      const rows = db.getDb().prepare('SELECT COUNT(*) AS c FROM plugin_extractions').get().c;
      const plugins = db.getDb().prepare('SELECT COUNT(*) AS c FROM plugins').get().c;
      const audit = db
        .getAuditLog(installed.pluginId, 20)
        .map((entry) => entry.detail)
        .filter((detail) => detail && detail.includes('extractionReclaimed'));
      const uninstalledActors = db
        .getAuditLog(installed.pluginId, 20)
        .filter((entry) => entry.event === 'uninstalled')
        .map((entry) => entry.actor);
      console.log(JSON.stringify({
        pluginId: installed.pluginId,
        installedPath: before,
        recorded,
        uninstalled: result.uninstalled,
        extractionRows: rows,
        pluginRows: plugins,
        audit,
        uninstalledActors,
      }));
    })().catch((error) => {
      console.log(JSON.stringify({ threw: error.message }));
    });
  `;
  return runChild(script, env);
}

function reclaimOutcome(result) {
  assert.equal(result.threw, undefined, `uninstall must not throw: ${result.threw}`);
  assert.equal(result.audit.length, 1, `exactly one uninstall audit entry expected, got ${result.audit.length}`);
  // deletePlugin used to add a second 'uninstalled' entry with the constant actor 'operator'.
  assert.deepEqual(result.uninstalledActors, ['uninstall_regression'], 'one uninstall entry, by the caller');
  return JSON.parse(result.audit[0]).extractionReclaimed;
}

// ---------------------------------------------------------------------------------------------
// 1. The leak itself. An archive install owns its extraction directory; uninstall must reclaim it.
// ---------------------------------------------------------------------------------------------

function testArchiveInstallDirectoryIsReclaimed() {
  const { env, installRoot } = freshWorkspace('mcpod-uninstall-clean-');
  const bundlePath = path.join(tempDir('mcpod-uninstall-fixture-'), 'clean.zip');
  fs.writeFileSync(bundlePath, cleanBundle('reclaim-probe'));

  const result = installThenUninstall(bundlePath, env);

  assert.equal(result.threw, undefined, `install/uninstall must succeed: ${result.threw}`);
  assert.equal(result.uninstalled, true, 'uninstall must report success');
  assert.equal(
    path.resolve(result.installedPath),
    path.resolve(path.join(installRoot, result.pluginId)),
    `install must extract into the install root, got ${result.installedPath}`,
  );

  // Pre-fix: the directory and both dist files survived here, permanently.
  assert.equal(
    fs.existsSync(result.installedPath),
    false,
    `uninstall must remove the extraction directory, ${result.installedPath} still exists`,
  );
  const survivors = walkFiles(installRoot);
  assert.deepEqual(survivors, [], `no extracted file may survive uninstall, found: ${survivors.join(', ')}`);

  assert.equal(result.pluginRows, 0, `the plugins row must be gone, ${result.pluginRows} left`);
  // STATED PLAINLY, because a test that cannot fail is worse than no test: this assertion passed
  // BEFORE the fix too. plugin_extractions.plugin_id declares ON DELETE CASCADE and getDb() execs
  // a schema that turns `PRAGMA foreign_keys` ON, so the row already went with the plugins row —
  // it was the DIRECTORY, not the row, that survived. deleteExtractionRecords now spells the
  // delete out so the guarantee does not depend on a per-connection pragma, and this line is a
  // regression guard on the invariant (it fails if either mechanism is removed), not evidence of
  // the fix.
  assert.equal(result.extractionRows, 0, `no plugin_extractions row may survive, ${result.extractionRows} left`);
  assert.equal(reclaimOutcome(result), 'removed', 'the audit log must record the reclaim');

  console.log('  ok archive install: uninstall removes the extraction directory and its rows (was: kept forever)');
}

// ---------------------------------------------------------------------------------------------
// 2. THE IMPORTANT ONE. A poisoned extraction_path outside the install root is REFUSED.
// ---------------------------------------------------------------------------------------------

function testPoisonedPathOutsideTheRootIsRefused() {
  const { env } = freshWorkspace('mcpod-uninstall-poison-');
  const bundlePath = path.join(tempDir('mcpod-uninstall-fixture-poison-'), 'clean.zip');
  fs.writeFileSync(bundlePath, cleanBundle('poison-probe'));

  // Stands in for anything an operator would be devastated to lose. Deliberately NOT inside the
  // workspace: an rm -rf driven by a database column has no undo and no blast radius.
  const bystander = tempDir('mcpod-uninstall-bystander-');
  fs.mkdirSync(path.join(bystander, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(bystander, 'nested', 'irreplaceable.txt'), 'synthetic bystander file\n');

  const result = installThenUninstall(bundlePath, env, bystander);

  assert.equal(result.recorded, bystander, 'the poisoned path must be what uninstall reads');
  assert.equal(result.uninstalled, true, 'a refused reclaim must not fail the uninstall');
  assert.equal(
    fs.existsSync(path.join(bystander, 'nested', 'irreplaceable.txt')),
    true,
    'a path outside the install root must be REFUSED, not deleted',
  );
  assert.deepEqual(
    walkFiles(bystander).map((file) => path.relative(bystander, file)),
    ['nested/irreplaceable.txt'],
    'the bystander tree must be untouched',
  );
  assert.equal(result.extractionRows, 0, 'the row must still be dropped even when the directory is not');
  assert.equal(reclaimOutcome(result), 'not-owned', 'the audit log must record the refusal');

  console.log('  ok a poisoned extraction_path outside the install root is refused, not deleted');
}

// ---------------------------------------------------------------------------------------------
// 3. A symlinked INTERMEDIATE component. Lexically inside the root, physically outside it.
// ---------------------------------------------------------------------------------------------

function testSymlinkedComponentEscapeIsRefused() {
  const { env, installRoot } = freshWorkspace('mcpod-uninstall-symlink-');
  const bundlePath = path.join(tempDir('mcpod-uninstall-fixture-symlink-'), 'clean.zip');
  fs.writeFileSync(bundlePath, cleanBundle('symlink-probe'));

  const bystander = tempDir('mcpod-uninstall-symlink-target-');
  fs.mkdirSync(path.join(bystander, 'payload'), { recursive: true });
  fs.writeFileSync(path.join(bystander, 'payload', 'irreplaceable.txt'), 'synthetic bystander file\n');

  // `<installRoot>/escape` is a link to the bystander, so `<installRoot>/escape/payload` starts
  // with the install root as a STRING while naming a directory outside it. A lexical containment
  // check accepts it and rm -rf takes the real target with it; resolving first does not.
  fs.mkdirSync(installRoot, { recursive: true });
  fs.symlinkSync(bystander, path.join(installRoot, 'escape'), 'dir');
  const poisoned = path.join(installRoot, 'escape', 'payload');

  const result = installThenUninstall(bundlePath, env, poisoned);

  assert.equal(result.uninstalled, true, `uninstall must still succeed: ${result.threw}`);
  assert.equal(
    fs.existsSync(path.join(bystander, 'payload', 'irreplaceable.txt')),
    true,
    'a symlinked component must not smuggle an rm -rf out of the install root',
  );
  assert.equal(reclaimOutcome(result), 'not-owned', 'the audit log must record the refusal');

  console.log('  ok a symlinked path component cannot smuggle the delete outside the install root');
}

// ---------------------------------------------------------------------------------------------
// 4. A directory install owns its copy and never the source. A row from an earlier release, which
//    recorded the operator's own directory, is uninstalled without touching it.
// ---------------------------------------------------------------------------------------------

function testDirectoryInstallCopyIsReclaimed() {
  const { env, installRoot } = freshWorkspace('mcpod-uninstall-copied-');
  const source = writePluginDirectory(tempDir('mcpod-uninstall-copy-source-'), 'copied-probe');
  const files = walkFiles(source).sort();

  const result = installThenUninstall(source, env);

  assert.equal(result.recorded, path.join(installRoot, 'copied-probe@1.0.0'), 'the copy is what is recorded');
  assert.equal(fs.existsSync(result.recorded), false, 'uninstall removes the copy');
  assert.equal(reclaimOutcome(result), 'removed');
  assert.deepEqual(walkFiles(source).sort(), files, 'and leaves the source alone');

  console.log('  ok uninstalling a directory install removes its copy and leaves the source');
}

function testDirectoryInstallSourceSurvivesUninstall() {
  const { env } = freshWorkspace('mcpod-uninstall-borrowed-');
  const source = writePluginDirectory(tempDir('mcpod-uninstall-source-'), 'borrowed-probe');

  // The row an earlier release wrote: extraction_path is the operator's source. An unchecked rm here
  // deletes it.
  const result = installThenUninstall(source, env, source);

  assert.equal(result.recorded, source, `the fixture must record the source path, got ${result.recorded}`);
  assert.equal(result.uninstalled, true, `uninstall must succeed: ${result.threw}`);
  assert.equal(
    fs.existsSync(path.join(source, 'mcp-plugin.json')),
    true,
    'uninstalling a directory-installed plugin must NOT delete the operator source directory',
  );
  assert.deepEqual(
    walkFiles(source)
      .map((file) => path.relative(source, file))
      .sort(),
    ['dist/index.js', 'dist/sub/util.js', 'mcp-plugin.json'],
    'every file of the borrowed source directory must survive',
  );
  assert.equal(result.extractionRows, 0, 'the row must still be dropped');
  assert.equal(reclaimOutcome(result), 'not-owned', 'a borrowed directory must be reported as not owned');

  console.log('  ok a directory install keeps its source: uninstall refuses to delete what it did not create');
}

// ---------------------------------------------------------------------------------------------
// 5. The other direction. A symlinked PLUGINS_ROOT must not make every reclaim refuse.
// ---------------------------------------------------------------------------------------------

function testSymlinkedPluginsRootStillReclaims() {
  const { env, installRoot } = freshWorkspace('mcpod-uninstall-linkroot-', { symlinkPluginsRoot: true });
  const bundlePath = path.join(tempDir('mcpod-uninstall-fixture-linkroot-'), 'clean.zip');
  fs.writeFileSync(bundlePath, cleanBundle('linkroot-probe'));

  const result = installThenUninstall(bundlePath, env);

  assert.equal(result.uninstalled, true, `uninstall must succeed: ${result.threw}`);
  // Resolving only the candidate against a lexical root would report 'not-owned' here and reclaim
  // nothing — the fail-closed regression that already bit staging on a symlinked DATA_DIR.
  assert.equal(
    reclaimOutcome(result),
    'removed',
    'a symlinked PLUGINS_ROOT must not turn every reclaim into a refusal',
  );
  const survivors = walkFiles(installRoot);
  assert.deepEqual(survivors, [], `nothing may survive behind the symlinked root, found: ${survivors.join(', ')}`);

  console.log('  ok a symlinked PLUGINS_ROOT still reclaims (both sides of the check are resolved)');
}

function main() {
  try {
    testArchiveInstallDirectoryIsReclaimed();
    testPoisonedPathOutsideTheRootIsRefused();
    testSymlinkedComponentEscapeIsRefused();
    testDirectoryInstallCopyIsReclaimed();
    testDirectoryInstallSourceSurvivesUninstall();
    testSymlinkedPluginsRootStillReclaims();
    console.log('PASS test_uninstall_reclaims_extraction');
  } finally {
    cleanupTempDirs();
  }
}

try {
  main();
} catch (error) {
  console.error('FAIL test_uninstall_reclaims_extraction');
  console.error(error);
  process.exit(1);
}
