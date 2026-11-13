'use strict';

// Regression tests for the PARTIAL-WRITE LITTER and the temp-directory leak, and — more
// importantly — for the ownership trap that a naive fix walks straight into.
//
// THE LEAK. Nothing in src/plugins/ contained a single fs.rm / rmSync / rmdir. Every
// importPluginFromFile created an mkdtemp and left it, on failure AND on success. Reproduced on
// this build before the fix: three REJECTED imports of a ~16 KB hostile bundle left three
// mcpod-plugin-* directories and 12,601,081 bytes stranded (at a shrunk 8 MiB budget); a fourth,
// CLEAN, SUCCEEDING import left a fourth directory. At shipped defaults one rejected request
// strands up to 256 MiB — measured, a 612,884-byte archive left 251,658,264 bytes across 6 files
// — and it ACCUMULATES, so N sequential requests cost N x that. Separately, the mcpod-remote-*
// download directory leaked on every remote install regardless of outcome.
//
// THE TRAP, WHICH IS WHAT MOST OF THIS FILE IS ABOUT. `extractedPath` is sometimes OWNED and
// sometimes BORROWED. importPluginFromDirectory returns the CALLER'S OWN directory, and
// install() then writes it into the extraction record — the plugin loads and executes from that
// directory forever after. A `finally { rm(artifact.extractedPath) }` in install() therefore
// deletes the operator's plugin directory on a directory install, and in-repo plugin source on
// the builtin/dev path. There is no undo.
//
// So cleanup is a CLOSURE returned by whichever function performed the mkdtemp, defaulting to a
// no-op chosen at the site that knows it created nothing. Tests 4-7 below are the ones that catch
// the catastrophic edit; they are the reason this file exists as much as the leak is.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createStagingDir,
  removeStagingDir,
  stagingRoot,
  sweepStagingRoot,
} = require('../dist-ts/src/plugins/marketplace/staging.js');
const { importPluginFromFile } = require('../dist-ts/src/plugins/marketplace/local-import.js');
const { buildRawZip } = require('./helpers/raw-zip.js');

const MIB = 1024 * 1024;
const REPO_ROOT = path.join(__dirname, '..');

const tempRoots = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}
function cleanup() {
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
function bytesOnDisk(root) {
  return walkFiles(root).reduce((total, file) => total + fs.statSync(file).size, 0);
}
function stagingDirs(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).filter((name) => name.startsWith('mcpod-plugin-') || name.startsWith('mcpod-remote-'));
}

/**
 * Orphaned staging directories AS A DEAD PROCESS LEAVES THEM — created in a child that then exits.
 *
 * Why not just call createStagingDir() here, which is what this fixture used to do: a staging
 * directory now carries a claim file naming the process that created it, and sweepStagingRoot()
 * skips any candidate whose holder is still alive. That is the point of the claim — the sweep runs
 * in EVERY booting process, and under Restart=on-failure a booting process was deleting a live
 * import's staging directory out from under its copyDirectory. A directory this very process
 * created is therefore not an orphan by construction, and a fixture that made one was describing a
 * state that cannot occur.
 *
 * A child that creates and exits leaves exactly what a SIGKILL leaves: the directory, plus a claim
 * whose pid is gone. The dead-pid assertion below is what keeps that honest rather than assumed.
 */
function orphanStagingDirs(root, prefixes) {
  const stagingModule = path.join(REPO_ROOT, 'dist-ts/src/plugins/marketplace/staging.js');
  const script = `
    process.env.PLUGIN_STAGING_DIR = ${JSON.stringify(root)};
    const { createStagingDir } = require(${JSON.stringify(stagingModule)});
    (async () => {
      const dirs = [];
      for (const prefix of ${JSON.stringify(prefixes)}) dirs.push(await createStagingDir(prefix));
      console.log(JSON.stringify({ pid: process.pid, dirs }));
    })();
  `;
  const out = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', cwd: REPO_ROOT });
  const { pid, dirs } = JSON.parse(out.trim().split('\n').pop());
  assert.throws(
    () => process.kill(pid, 0),
    'the fixture process must be gone, or these are not orphans and the sweep is right to skip them',
  );
  return dirs;
}

async function withEnv(overrides, run) {
  const previous = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// --- fixtures ---------------------------------------------------------------------------------

const distHashV2 = require('./helpers/dist_hash_v2.js');

// mcpod-dist-v2, by the core itself (testing/helpers/dist_hash_v2.js). This suite used to restate
// the retired v1 digest inline; the independent check on the core is now
// testing/test_dist_hash_v2_parity.js, which holds it to the shared fixture.
function distHash(files) {
  return distHashV2.distHashOfFiles(files);
}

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
const FIXTURE_KEY_ID = 'staging-fixture-key';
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

// WHICH FIXTURES ARE SIGNED, and why only one. Signing is applied to writePluginDirectory alone,
// because that is the only fixture here that reaches performInstall's signature gate by a LOCAL
// PATH. hostileBundle must stay unsigned — it is refused earlier as a decompression bomb, and
// signing it would let a regression in that refusal hide behind a later one. cleanBundle must
// stay unsigned too: it is consumed either by importPluginFromFile, which is the importer and has
// no signature gate at all, or by case 7b over the network with PLUGIN_ALLOW_UNSIGNED_NETWORK
// on — where an UNSIGNED bundle is precisely the thing under test. The builtin-bootstrap case
// installs real in-repo source with { isBuiltin: true } and is the exemption proof; it stays
// unsigned as well.
/**
 * A bundle whose dist/ hash is HONEST, so it passes integrity and reaches the extraction sink,
 * where it is refused part-way through writing.
 *
 * Its bombs sit INSIDE dist/ (dist/assets/b<i>.bin). They used to sit in assets/ beside dist/,
 * which mcpod-dist-v2 refuses at classification (ENTRY_OUTSIDE_DIST) before a byte is written,
 * so a fixture laid out that way would no longer reach the sink this file is about. Every bomb
 * but the last two declares its real size and is written; the last two declare 0, so the
 * declared-size pre-check passes and the bounded read refuses the first of them once the total
 * budget has been spent on the honest ones. With the default 6 x 4 MiB at an 8/20 MiB budget,
 * 16 MiB has been written to staging when the refusal fires; at 4 x 2 MiB and 4/5 MiB, 4 MiB has.
 * A forged size alone is not enough under v2: an entry that inflates within its allowance but
 * not to its declared size is ENTRY_CORRUPT on its own first read, before anything follows it.
 */
function hostileBundle(name = 'leak-probe', bombCount = 6, bombBytes = 4 * MIB) {
  const bombs = Array.from({ length: bombCount }, (_, index) => ({
    rel: `assets/b${index}.bin`,
    content: Buffer.alloc(bombBytes),
    forged: index >= bombCount - 2,
  }));
  const distFiles = [{ rel: 'index.js', content: Buffer.from('module.exports = {};\n') }, ...bombs];
  const manifest = {
    manifestVersion: '2',
    name,
    version: '1.0.0',
    entry: 'dist/index.js',
    dist: { hash: distHash(distFiles) },
  };
  return buildRawZip([
    { name: 'dist/index.js', content: distFiles[0].content },
    { name: 'mcp-plugin.json', content: JSON.stringify(manifest) },
    ...bombs.map((bomb) => ({
      name: `dist/${bomb.rel}`,
      content: bomb.content,
      method: 'deflate',
      ...(bomb.forged ? { forgedUncompressedSize: 0 } : {}),
    })),
  ]);
}

/** A bundle that installs cleanly. The SUCCESS path is where a failure-only fix silently leaks. */
function cleanBundle(name = 'clean-probe') {
  const distFiles = [
    { rel: 'index.js', content: Buffer.from('module.exports = { handlers: {} };\n') },
    { rel: 'sub/util.js', content: Buffer.from('module.exports = 1;\n') },
  ];
  const manifest = {
    manifestVersion: '2',
    name,
    version: '1.0.0',
    entry: 'dist/index.js',
    dist: { hash: distHash(distFiles) },
    capabilities: { tools: [], resources: [], prompts: [] },
  };
  return buildRawZip([
    ...distFiles.map((file) => ({ name: `dist/${file.rel}`, content: file.content })),
    { name: 'mcp-plugin.json', content: JSON.stringify(manifest) },
  ]);
}

/** A valid plugin as a DIRECTORY on disk, outside any staging root. The borrowed-path case. */
function writePluginDirectory(root, name = 'dir-probe') {
  const distDir = path.join(root, 'dist');
  fs.mkdirSync(path.join(distDir, 'sub'), { recursive: true });
  const files = [
    { rel: 'index.js', content: Buffer.from('module.exports = { handlers: {} };\n') },
    { rel: 'sub/util.js', content: Buffer.from('module.exports = 1;\n') },
  ];
  for (const file of files) {
    fs.writeFileSync(path.join(distDir, file.rel), file.content);
  }
  const hash = distHash(files);
  const manifest = {
    manifestVersion: '2',
    name,
    version: '1.0.0',
    entry: 'dist/index.js',
    dist: { hash },
    signatures: signatureFor(hash),
    capabilities: { tools: [], resources: [], prompts: [] },
  };
  fs.writeFileSync(path.join(root, 'mcp-plugin.json'), JSON.stringify(manifest, null, 2));
  return root;
}

/** Run a script against a fresh DB / plugins root, the way test_manifest_identity does. */
function runInstall(script, env = {}) {
  const preamble =
    Object.entries(env)
      .map(([key, value]) => `process.env[${JSON.stringify(key)}] = ${JSON.stringify(String(value))};`)
      .join('\n') +
    // Trust this run's fixture key in the database the env lines above just named, so a signed
    // local-path fixture can install. Must follow those lines: plugin-db reads PLUGIN_DB_PATH at
    // require time. Cases whose fixture is deliberately unsigned are unaffected — an unused
    // trusted key changes no outcome.
    `\ntry { const db = require(${DB}); ${TRUST_FIXTURE_KEY_JS} } catch (error) {
       if (!/UNIQUE constraint|PRIMARY KEY/i.test(String(error && error.message))) throw error;
     }\n`;
  const out = execFileSync(process.execPath, ['-e', `${preamble}\n${script}`], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    maxBuffer: 8 * MIB,
  });
  return JSON.parse(out.trim().split('\n').pop());
}

function freshWorkspace(prefix) {
  const workspace = tempDir(prefix);
  const dataDir = path.join(workspace, 'data');
  const pluginsRoot = path.join(workspace, 'plugins');
  const staging = path.join(workspace, 'staging');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(pluginsRoot, { recursive: true });
  fs.mkdirSync(staging, { recursive: true });
  return {
    workspace,
    staging,
    env: {
      DATA_DIR: dataDir,
      PLUGIN_DB_PATH: path.join(dataDir, 'plugin_store.db'),
      PLUGINS_ROOT: pluginsRoot,
      PLUGIN_STAGING_DIR: staging,
    },
  };
}

const PM = JSON.stringify(path.join(REPO_ROOT, 'dist-ts/src/plugins/plugin-manager.js'));
const DB = JSON.stringify(path.join(REPO_ROOT, 'dist-ts/src/plugins/db/plugin-db.js'));

// ---------------------------------------------------------------------------------------------
// 1. Partial-write release: the ~250 MiB case, scaled.
// ---------------------------------------------------------------------------------------------

async function testRejectedImportStrandsNothing() {
  const staging = tempDir('mcpod-staging-');
  const fixture = tempDir('mcpod-fixture-');
  const bundlePath = path.join(fixture, 'hostile.zip');
  const bundle = hostileBundle();
  fs.writeFileSync(bundlePath, bundle);

  await withEnv(
    {
      PLUGIN_STAGING_DIR: staging,
      PLUGIN_MAX_ARCHIVE_ENTRY_BYTES: 8 * MIB,
      PLUGIN_MAX_ARCHIVE_TOTAL_BYTES: 20 * MIB,
    },
    async () => {
      let error = null;
      try {
        await importPluginFromFile(bundlePath);
      } catch (caught) {
        error = caught;
      }
      assert.ok(error, 'a bundle whose dist/assets/ exceed the budget must be refused');
      assert.match(error.message, /decompression bomb/, error.message);
    },
  );

  // Pre-fix: one surviving mcpod-plugin-* directory holding 20,971,520 bytes (251,658,264 at
  // shipped defaults, from a 612,884-byte archive).
  assert.deepEqual(stagingDirs(staging), [], 'a rejected import must leave no staging directory');
  assert.equal(bytesOnDisk(staging), 0, `a rejected import must strand 0 bytes, found ${bytesOnDisk(staging)}`);

  console.log(
    `  ok rejected import (${bundle.length} B bundle) strands 0 bytes, 0 directories (was 20,971,520 B in 1 dir)`,
  );
}

// ---------------------------------------------------------------------------------------------
// 2. Leak on failure across REPEATED attempts, and 3. leak on SUCCESS.
// ---------------------------------------------------------------------------------------------

async function testRepeatedFailuresAndSuccessBothClean() {
  const staging = tempDir('mcpod-staging-repeat-');
  const fixture = tempDir('mcpod-fixture-repeat-');
  const hostilePath = path.join(fixture, 'hostile.zip');
  const cleanPath = path.join(fixture, 'clean.zip');
  fs.writeFileSync(hostilePath, hostileBundle());
  fs.writeFileSync(cleanPath, cleanBundle());

  await withEnv(
    {
      PLUGIN_STAGING_DIR: staging,
      PLUGIN_MAX_ARCHIVE_ENTRY_BYTES: 8 * MIB,
      PLUGIN_MAX_ARCHIVE_TOTAL_BYTES: 20 * MIB,
    },
    async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await assert.rejects(() => importPluginFromFile(hostilePath), /decompression bomb/);
      }
      assert.deepEqual(stagingDirs(staging), [], 'three rejected imports must leave zero directories (was 3)');
      assert.equal(bytesOnDisk(staging), 0, 'three rejected imports must strand zero bytes');

      // THE CASE A FAILURE-ONLY FIX MISSES. A clean import creates the same staging directory and
      // returns successfully — pre-fix that directory survived too, so even a perfectly healthy
      // marketplace leaked one directory per install.
      const imported = await importPluginFromFile(cleanPath);
      assert.equal(
        stagingDirs(staging).length,
        1,
        'a successful import holds its staging dir until cleanup() is called',
      );
      assert.ok(fs.existsSync(path.join(imported.extractedPath, 'dist', 'index.js')), 'extraction must have happened');

      await imported.cleanup();
      assert.deepEqual(stagingDirs(staging), [], 'cleanup() on a SUCCESSFUL import must release it too (was 1 dir)');
      assert.equal(bytesOnDisk(staging), 0, 'nothing may survive a successful import');

      // Idempotent: install() calls it in a finally, and a second call must not throw.
      await imported.cleanup();
    },
  );

  console.log('  ok 3 rejected + 1 SUCCESSFUL import leave 0 staging dirs (was 3 then 4), cleanup() is idempotent');
}

// ---------------------------------------------------------------------------------------------
// 4-7. THE OWNERSHIP TRAP. These catch the catastrophic edit.
// ---------------------------------------------------------------------------------------------

function testDirectoryInstallDoesNotDeleteItsSource() {
  // A valid plugin directory OUTSIDE any staging root, installed as a directory source. If
  // cleanup were wired to artifact.extractedPath rather than to an ownership-carrying closure,
  // this rm -rf's the operator's own directory — and the extraction record points AT IT, so the
  // plugin would then fail to load forever after.
  const { staging, env } = freshWorkspace('mcpod-dirinstall-');
  const source = writePluginDirectory(tempDir('mcpod-plugin-source-'));
  const before = walkFiles(source)
    .map((file) => path.relative(source, file))
    .sort();
  assert.ok(before.length >= 3, 'fixture must have real content to lose');

  const result = runInstall(
    `
    const pm = require(${PM});
    const db = require(${DB});
    pm.install(${JSON.stringify(source)}, { actor: 'test' })
      .then((r) => {
        const extraction = db.getCurrentExtraction(r.pluginId);
        console.log(JSON.stringify({ ok: true, pluginId: r.pluginId, extractionPath: extraction && extraction.extraction_path }));
      })
      .catch((e) => { console.log(JSON.stringify({ ok: false, error: e.message })); });
  `,
    env,
  );

  assert.equal(result.ok, true, `directory install must succeed: ${result.error}`);

  // (a) THE SOURCE SURVIVES, with every file intact.
  assert.ok(fs.existsSync(source), 'the operator source directory must still exist after install');
  const after = walkFiles(source)
    .map((file) => path.relative(source, file))
    .sort();
  assert.deepEqual(after, before, 'every file in the source directory must survive install');

  // (b) ...and the extraction record still resolves to it, which is what makes (a) load-bearing:
  // this directory IS where the plugin executes from.
  assert.equal(
    result.extractionPath && fs.realpathSync(result.extractionPath),
    fs.realpathSync(source),
    'a directory install records the SOURCE as its extraction root — deleting it breaks every later load',
  );

  // (c) no staging directory was created or left behind for a directory install.
  assert.deepEqual(stagingDirs(staging), [], 'a directory install stages nothing');

  console.log('  ok directory install leaves its source intact and still recorded as the extraction root');
}

function testDirectoryInstallSurvivesAFailingInstall() {
  // Same assertion on the THROW path. install() fails after loadInstallArtifact has already
  // returned the borrowed path — here via the "Plugin already installed" branch, which is reached
  // after the artifact exists and therefore after cleanup() would be armed.
  const { env } = freshWorkspace('mcpod-dirinstall-fail-');
  const source = writePluginDirectory(tempDir('mcpod-plugin-source-fail-'), 'dir-twice');
  const before = walkFiles(source)
    .map((file) => path.relative(source, file))
    .sort();

  const result = runInstall(
    `
    const pm = require(${PM});
    pm.install(${JSON.stringify(source)}, { actor: 'test' })
      .then(() => pm.install(${JSON.stringify(source)}, { actor: 'test' }))
      .then(() => { console.log(JSON.stringify({ ok: true })); })
      .catch((e) => { console.log(JSON.stringify({ ok: false, error: e.message })); });
  `,
    env,
  );

  assert.equal(result.ok, false, 'the second install must fail');
  assert.match(result.error, /already installed/i, `expected the duplicate-id refusal, got: ${result.error}`);
  assert.ok(fs.existsSync(source), 'a FAILED directory install must not delete the source either');
  assert.deepEqual(
    walkFiles(source)
      .map((file) => path.relative(source, file))
      .sort(),
    before,
    'every file must survive a failed install',
  );

  console.log('  ok a FAILING directory install leaves the operator source untouched');
}

function testBuiltinBootstrapDoesNotDeleteRepoSource() {
  // The most expensive version of the same mistake: builtins install from plugins/src/<name>/,
  // which is IN-REPO SOURCE. A cleanup keyed off extractedPath deletes the repository.
  const { env } = freshWorkspace('mcpod-builtin-');
  const builtinSource = path.join(REPO_ROOT, 'plugins', 'src', 'net-utils');
  const before = walkFiles(builtinSource).length;
  assert.ok(before > 5, 'fixture precondition: the builtin source tree has content');

  const result = runInstall(
    `
    const pm = require(${PM});
    pm.install(${JSON.stringify(builtinSource)}, { actor: 'test', isBuiltin: true })
      .then((r) => { console.log(JSON.stringify({ ok: true, pluginId: r.pluginId })); })
      .catch((e) => { console.log(JSON.stringify({ ok: false, error: e.message })); });
  `,
    env,
  );

  assert.equal(result.ok, true, `builtin install must succeed: ${result.error}`);
  assert.ok(fs.existsSync(builtinSource), 'plugins/src/net-utils must still exist');
  assert.equal(walkFiles(builtinSource).length, before, 'no file under plugins/src/net-utils may be removed');
  assert.ok(
    fs.existsSync(path.join(builtinSource, 'mcp-plugin.json')),
    'the builtin manifest must survive a builtin bootstrap install',
  );

  console.log(`  ok builtin bootstrap leaves plugins/src/net-utils intact (${before} files)`);
}

async function testCleanupRefusesPathsItDoesNotOwn() {
  // rm -rf on a path derived from mkdtemp is safe; on anything else it is not, and there is no
  // undo. Every one of these must be REFUSED rather than deleted.
  const staging = tempDir('mcpod-guard-');
  const sibling = tempDir('mcpod-sibling-');
  fs.writeFileSync(path.join(sibling, 'precious.txt'), 'do not delete me');

  await withEnv({ PLUGIN_STAGING_DIR: staging }, async () => {
    for (const [label, candidate] of [
      ['filesystem root', '/'],
      ['a sibling temp dir', sibling],
      ['the staging root itself', staging],
      ['the staging root parent', path.dirname(staging)],
      ['home', os.homedir()],
    ]) {
      await assert.rejects(
        () => removeStagingDir(candidate),
        /escapes its root/,
        `${label} must be refused, not deleted`,
      );
    }
    assert.ok(fs.existsSync(path.join(sibling, 'precious.txt')), 'the sibling directory must be untouched');
    assert.ok(fs.existsSync(staging), 'the staging root itself must be untouched');

    // A SYMLINK planted inside the staging root that points OUTSIDE it must not redirect the
    // delete. The path is real-pathed before the containment decision, so this refuses.
    const link = path.join(staging, 'mcpod-plugin-symlink');
    fs.symlinkSync(sibling, link);
    await assert.rejects(
      () => removeStagingDir(link),
      /escapes its root/,
      'a symlink out of the staging root must be refused, not followed',
    );
    assert.ok(fs.existsSync(path.join(sibling, 'precious.txt')), 'the symlink target must be untouched');

    // ...and a genuine staging directory IS deleted, so the guard is not simply refusing
    // everything. Without this the four assertions above would pass on a no-op.
    fs.unlinkSync(link);
    const real = await createStagingDir('mcpod-plugin-');
    fs.writeFileSync(path.join(real, 'payload.bin'), Buffer.alloc(1024));
    assert.ok(fs.existsSync(real));
    await removeStagingDir(real);
    assert.equal(fs.existsSync(real), false, 'a real staging directory must actually be deleted');
  });

  console.log(
    '  ok cleanup refuses /, siblings, the staging root, home and out-of-root symlinks — and still deletes real staging dirs',
  );
}

// ---------------------------------------------------------------------------------------------
// 7a. THE SYMLINKED DATA_DIR. The cleanup above is a no-op on a very ordinary deployment.
// ---------------------------------------------------------------------------------------------

async function testCleanupWorksThroughASymlinkedDataDir() {
  // THE DEFECT. stagingRoot() built its path with path.resolve(), which is purely LEXICAL, while
  // removeStagingDir realpath'd the candidate and compared the two through assertContainedIn —
  // also lexical. The instant ANY component of DATA_DIR or PLUGIN_STAGING_DIR was a symlink the
  // two strings disagreed, every delete was refused with `Plugin staging directory escapes its
  // root`, sweepStagingRoot() reclaimed 0, and the whole 256-MiB-per-rejected-attempt leak this
  // file exists to close came straight back.
  //
  // Not a contrived layout: scripts/install_ubuntu.sh writes
  //   DATA_DIR=/var/lib/mcp-open-discovery
  //   PLUGIN_STAGING_DIR=$DATA_DIR/plugin-staging
  // into the unit file, so an operator who relocates /var/lib/mcp-open-discovery onto another
  // volume with a symlink — the standard way to do that — gets exactly this. Reproduced at
  // shipped defaults before the fix.
  //
  // Everything below runs with the SAME env the installer writes, differing only in that
  // DATA_DIR is reached through a symlink.
  const base = tempDir('mcpod-symlink-');
  const real = path.join(base, 'real-volume');
  fs.mkdirSync(real, { recursive: true });
  const link = path.join(base, 'mcp-open-discovery');
  fs.symlinkSync(real, link);

  await withEnv({ DATA_DIR: link, PLUGIN_STAGING_DIR: path.join(link, 'plugin-staging') }, async () => {
    const root = stagingRoot();
    assert.equal(root, path.join(link, 'plugin-staging'), 'stagingRoot must still report the CONFIGURED path');

    // 1. A directory this module created is actually deleted.
    const dir = await createStagingDir('mcpod-plugin-');
    fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(64 * 1024));
    await removeStagingDir(dir);
    assert.equal(fs.existsSync(dir), false, 'a staging directory under a symlinked DATA_DIR must be deleted');

    // 2. A rejected import leaves nothing — the actual leak, end to end.
    const fixture = tempDir('mcpod-symlink-fixture-');
    const bundlePath = path.join(fixture, 'hostile.zip');
    fs.writeFileSync(bundlePath, hostileBundle('symlink-leak-probe', 4, 2 * MIB));
    // 5 MiB, not 4: two honest 2 MiB bombs and dist/index.js must fit under the declared-size
    // pre-check so that they are written before the refusal (see hostileBundle).
    await withEnv({ PLUGIN_MAX_ARCHIVE_TOTAL_BYTES: String(5 * MIB) }, async () => {
      await assert.rejects(() => importPluginFromFile(bundlePath), /decompression bomb|budget/);
    });
    assert.equal(stagingDirs(root).length, 0, 'a rejected import must strand no staging directory');
    assert.equal(bytesOnDisk(root), 0, `a rejected import must strand 0 bytes, found ${bytesOnDisk(root)}`);

    // 3. The boot sweep reclaims orphans rather than reporting 0 forever.
    const [orphan] = orphanStagingDirs(root, ['mcpod-plugin-']);
    fs.writeFileSync(path.join(orphan, 'stranded.bin'), Buffer.alloc(1024));
    assert.equal(await sweepStagingRoot(), 1, 'sweepStagingRoot must reclaim the orphan, not refuse it');
    assert.equal(fs.existsSync(orphan), false);

    // 4. THE GUARD IS STILL A GUARD. Resolving the root must not turn the containment check into
    //    a formality: a symlink planted INSIDE the staging root that points outside still resolves
    //    out of the root, and is still refused.
    const outside = tempDir('mcpod-symlink-outside-');
    fs.writeFileSync(path.join(outside, 'precious.txt'), 'do not delete me');
    const escape = path.join(root, 'mcpod-plugin-escape');
    fs.symlinkSync(outside, escape);
    await assert.rejects(
      () => removeStagingDir(escape),
      /escapes its root/,
      'a symlink out of a symlinked staging root must still be refused',
    );
    assert.ok(fs.existsSync(path.join(outside, 'precious.txt')), 'the symlink target must be untouched');
    fs.unlinkSync(escape);

    // 5. ...and so are the paths this module never created.
    for (const candidate of ['/', root, path.dirname(root), outside]) {
      await assert.rejects(() => removeStagingDir(candidate), /escapes its root/, `${candidate} must be refused`);
    }

    // 6. A directory that is ALREADY gone is a clean no-op, not a containment failure. realpath
    //    throws ENOENT on a missing path, so this is the case the nearest-existing-ancestor
    //    resolution exists for.
    await removeStagingDir(path.join(root, 'mcpod-plugin-neverexisted'));
  });

  console.log('  ok staging cleanup, the boot sweep and the containment guard all hold through a symlinked DATA_DIR');
}

// ---------------------------------------------------------------------------------------------
// 7b. The REMOTE download directory — a second, independent leak on every network install.
// ---------------------------------------------------------------------------------------------

function testRemoteDownloadDirectoryIsReleased() {
  // loadInstallArtifact wrote the downloaded bundle into its own mcpod-remote-* mkdtemp and never
  // removed it — on success OR failure, so every remote install leaked one directory holding a
  // full copy of the bundle. It is disposable the moment importPluginFromFile returns, because the
  // bytes are already in memory.
  //
  // Driven over a REAL loopback HTTP server rather than a stubbed axios: the content-type check,
  // the size cap and the temp-file write are all part of the path under test, and a stub that
  // replaced axios would skip them.
  const { staging, env } = freshWorkspace('mcpod-remote-');
  const good = cleanBundle('remote-clean');
  const bad = hostileBundle('remote-hostile');

  const script = `
    const http = require('node:http');
    const fs = require('node:fs');
    const pm = require(${PM});
    const bodies = {
      '/good.zip': Buffer.from(${JSON.stringify(good.toString('base64'))}, 'base64'),
      '/bad.zip': Buffer.from(${JSON.stringify(bad.toString('base64'))}, 'base64'),
    };
    const server = http.createServer((req, res) => {
      const body = bodies[req.url];
      if (!body) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(body.length) });
      res.end(body);
    });
    server.listen(0, '127.0.0.1', async () => {
      const base = 'http://127.0.0.1:' + server.address().port;
      const outcomes = {};
      try { const r = await pm.install(base + '/good.zip', { actor: 'test' }); outcomes.good = 'ok:' + r.pluginId; }
      catch (e) { outcomes.good = 'threw:' + e.message; }
      try { await pm.install(base + '/bad.zip', { actor: 'test' }); outcomes.bad = 'ok'; }
      catch (e) { outcomes.bad = 'threw:' + e.message; }
      server.close();
      console.log(JSON.stringify(outcomes));
    });
  `;

  const result = runInstall(script, {
    ...env,
    PLUGIN_ALLOW_UNSIGNED_NETWORK: 'true',
    PLUGIN_MAX_ARCHIVE_ENTRY_BYTES: String(8 * MIB),
    PLUGIN_MAX_ARCHIVE_TOTAL_BYTES: String(20 * MIB),
  });

  assert.match(result.good, /^ok:remote-clean@1\.0\.0$/, `the clean remote install must succeed: ${result.good}`);
  assert.match(result.bad, /decompression bomb/, `the hostile remote install must be refused: ${result.bad}`);

  // Pre-fix: two surviving mcpod-remote-* directories (one per install, success and failure) plus
  // two mcpod-plugin-* extraction directories.
  const survivors = stagingDirs(staging);
  assert.deepEqual(
    survivors,
    [],
    `no staging directory may survive either remote install, found: ${survivors.join(', ')}`,
  );
  assert.equal(bytesOnDisk(staging), 0, 'remote installs must strand no bytes on either path');

  console.log(
    '  ok remote install releases its mcpod-remote-* download dir on BOTH success and failure (was 2 leaked)',
  );
}

// ---------------------------------------------------------------------------------------------
// 8. The boot sweep. Required because try/finally does not survive SIGKILL.
// ---------------------------------------------------------------------------------------------

async function testBootSweepReclaimsOrphans() {
  const staging = tempDir('mcpod-sweep-');
  await withEnv({ PLUGIN_STAGING_DIR: staging }, async () => {
    assert.equal(stagingRoot(), fs.realpathSync(staging), 'PLUGIN_STAGING_DIR must select the staging root');

    // Two orphans of each kind, as a SIGKILL mid-install leaves them: created by a process that is
    // now gone, so their claims are stale and the sweep may break them.
    for (const orphan of orphanStagingDirs(staging, [
      'mcpod-plugin-',
      'mcpod-plugin-',
      'mcpod-remote-',
      'mcpod-remote-',
    ])) {
      fs.mkdirSync(path.join(orphan, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(orphan, 'dist', 'blob.bin'), Buffer.alloc(64 * 1024));
    }
    // ...and an operator file that must NOT be swept. A sweep that deletes everything in the
    // directory is a different bug wearing the same shape.
    fs.writeFileSync(path.join(staging, 'README-do-not-delete'), 'operator note');
    fs.mkdirSync(path.join(staging, 'operator-scratch'), { recursive: true });

    assert.equal(stagingDirs(staging).length, 4, 'fixture must have four orphans');
    const reclaimed = await sweepStagingRoot();

    assert.equal(reclaimed, 4, `the sweep must reclaim all four orphans, reclaimed ${reclaimed}`);
    assert.deepEqual(stagingDirs(staging), [], 'no orphan may survive the sweep');
    assert.equal(bytesOnDisk(path.join(staging)), 'operator note'.length, 'only the operator file may remain');
    assert.ok(fs.existsSync(path.join(staging, 'README-do-not-delete')), 'the sweep must not touch operator files');
    assert.ok(fs.existsSync(path.join(staging, 'operator-scratch')), 'the sweep must not touch unrelated directories');

    // Idempotent, and safe on a missing root.
    assert.equal(await sweepStagingRoot(), 0, 'a second sweep must find nothing');
  });

  await withEnv({ PLUGIN_STAGING_DIR: path.join(staging, 'does-not-exist') }, async () => {
    assert.equal(await sweepStagingRoot(), 0, 'a missing staging root must not throw at boot');
  });

  console.log(
    '  ok boot sweep reclaims 4 SIGKILL orphans, leaves operator files, is idempotent and safe on a missing root',
  );
}

// ---------------------------------------------------------------------------------------------
// 9. Soak: the property that actually matters operationally is NON-ACCUMULATION.
// ---------------------------------------------------------------------------------------------

async function testSequentialRejectionsDoNotAccumulate() {
  // 32 sequential rejected imports rather than the 128 the finding describes, at 1/12th the caps —
  // same arithmetic, cheap enough to gate on. The pre-fix cost of this loop at shipped defaults is
  // the ~8 GB fill the finding describes; the property asserted is that it is FLAT, not merely
  // smaller.
  const staging = tempDir('mcpod-soak-');
  const fixture = tempDir('mcpod-soak-fixture-');
  const bundlePath = path.join(fixture, 'hostile.zip');
  fs.writeFileSync(bundlePath, hostileBundle('soak-probe', 4, 2 * MIB));

  let peakDirs = 0;
  await withEnv(
    {
      PLUGIN_STAGING_DIR: staging,
      PLUGIN_MAX_ARCHIVE_ENTRY_BYTES: 4 * MIB,
      PLUGIN_MAX_ARCHIVE_TOTAL_BYTES: 5 * MIB,
    },
    async () => {
      for (let attempt = 0; attempt < 32; attempt += 1) {
        await assert.rejects(() => importPluginFromFile(bundlePath), /decompression bomb/);
        peakDirs = Math.max(peakDirs, stagingDirs(staging).length);
      }
    },
  );

  assert.equal(peakDirs, 0, `staging must return to empty after every attempt, peak was ${peakDirs}`);
  assert.equal(bytesOnDisk(staging), 0, `32 rejected imports must leave 0 bytes, found ${bytesOnDisk(staging)}`);

  console.log('  ok 32 sequential rejected imports leave 0 bytes and 0 directories (cost is flat, not merely smaller)');
}

// ---------------------------------------------------------------------------------------------

async function main() {
  await testRejectedImportStrandsNothing();
  await testRepeatedFailuresAndSuccessBothClean();
  testDirectoryInstallDoesNotDeleteItsSource();
  testDirectoryInstallSurvivesAFailingInstall();
  testBuiltinBootstrapDoesNotDeleteRepoSource();
  testRemoteDownloadDirectoryIsReleased();
  await testCleanupRefusesPathsItDoesNotOwn();
  await testCleanupWorksThroughASymlinkedDataDir();
  await testBootSweepReclaimsOrphans();
  await testSequentialRejectionsDoNotAccumulate();

  console.log('PASS test_plugin_staging_cleanup');
}

main()
  .then(cleanup)
  .catch((error) => {
    cleanup();
    console.error(error);
    process.exit(1);
  });
