'use strict';

// NOTHING EVER RECLAIMED THE INSTALL ROOT — and the sweep that fixes it races install().
//
// WHAT WAS STRANDED. `uninstall-never-reclaims-extraction` taught uninstall() to delete its own
// extraction directory, but only from that commit forward. Two holes were named in that PR and
// deliberately left open:
//
//   1. Every uninstall that ran BEFORE it left its tree under `plugins/.installed/<id>` with the
//      row that named it already deleted. Up to PLUGIN_MAX_ARCHIVE_TOTAL_BYTES (256 MiB) each, on
//      the one volume ProtectSystem=strict + ReadWritePaths=${DATA_DIR} leaves writable, and never
//      reused: reinstalling the same id copies OVER the directory rather than replacing it.
//   2. update() installs the new version under a new id (`name@version`) and DEACTIVATES the old
//      one, so every upgrade stranded exactly one more.
//
// WHY IT WAS FILED RATHER THAN BOLTED ON, and what this suite is really about: a boot-time rm -rf
// under the install root races install(), which has no concurrency control of any kind
// (`plugin-install-no-concurrency-limit`). The systemd unit sets Restart=on-failure, so "a process
// is booting and sweeping" and "another process is part way through an install" are routine
// simultaneous states. Tests 5 and 6 are that race, forced rather than hoped for: a child is
// stopped INSIDE a real fs operation — mid-copyDirectory, mid-rm — and the competing operation is
// run to completion while it is held there. No sleeps stand in for synchronisation; the two
// processes hand off through files.
//
// THE SAME RACE ALREADY SHIPPED IN sweepStagingRoot(), which is a blind prefix delete run by every
// booting process against directories other processes are actively writing into. Test 5 is that
// bug, not a hypothetical: pre-fix, the sweep deletes a live import's staging directory and its
// copyDirectory fails on a file that existed when it read the directory.
//
// AND THE COLUMN IS NOT TRUSTED. `extraction_path` is a plain TEXT column that legitimately holds
// paths outside the install root (a directory install records the operator's own directory), so
// the reclaims driven from it refuse anything that is not exactly the directory install() would
// have created for that id — including another installed plugin's directory, which containment
// alone accepts. Test 3.
//
// Every fixture is synthetic and lives in a fresh mkdtemp: no real plugin, no network, no port.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildRawZip } = require('./helpers/raw-zip.js');

const REPO_ROOT = path.join(__dirname, '..');
const PM = JSON.stringify(path.join(REPO_ROOT, 'dist-ts/src/plugins/plugin-manager.js'));
const DB = JSON.stringify(path.join(REPO_ROOT, 'dist-ts/src/plugins/db/plugin-db.js'));
const CLAIMS = JSON.stringify(path.join(REPO_ROOT, 'dist-ts/src/plugins/directory-claims.js'));
const STAGING_MODULE = path.join(REPO_ROOT, 'dist-ts/src/plugins/marketplace/staging.js');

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

/** Entries of the install root, excluding the `.claims` bookkeeping directory. */
function installRootEntries(root) {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .filter((name) => name !== '.claims')
    .sort();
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
const FIXTURE_KEY_ID = 'sweep-fixture-key';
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
function cleanBundle(name, version = '1.0.0') {
  const hash = distHash(DIST_FILES);
  const manifest = {
    manifestVersion: '2',
    name,
    version,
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

function bundleFile(name, version = '1.0.0') {
  const file = path.join(tempDir('mcpod-sweep-fixture-'), `${name}-${version}.zip`);
  fs.writeFileSync(file, cleanBundle(name, version));
  return file;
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
    installRoot: path.join(pluginsRoot, '.installed'),
    env: {
      DATA_DIR: dataDir,
      PLUGIN_DB_PATH: path.join(dataDir, 'plugin_store.db'),
      PLUGINS_ROOT: pluginsRoot,
      PLUGIN_STAGING_DIR: staging,
    },
  };
}

function preamble(env) {
  return (
    Object.entries(env)
      .map(([key, value]) => `process.env[${JSON.stringify(key)}] = ${JSON.stringify(String(value))};`)
      .join('\n') +
    // Trust this run's fixture key in whatever database the env lines above just named. Injected
    // HERE, in the one preamble every child shares, so a child added later cannot forget it.
    // Must follow the env lines: plugin-db reads PLUGIN_DB_PATH at require time. The catch is for
    // a case whose second child opens a database its first child already seeded.
    `\ntry { const db = require(${DB}); ${TRUST_FIXTURE_KEY_JS} } catch (error) {
       if (!/UNIQUE constraint|PRIMARY KEY/i.test(String(error && error.message))) throw error;
     }\n`
  );
}

/** Run a script in a child with its own DB and plugins root; it prints one JSON line. */
function runChild(script, env) {
  const out = execFileSync(process.execPath, ['-e', `${preamble(env)}\n${script}`], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(out.trim().split('\n').pop());
}

/** Start a child that will keep running while the parent works. Its JSON line arrives later. */
function startChild(script, env) {
  const child = spawn(process.execPath, ['-e', `${preamble(env)}\n${script}`], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const done = new Promise((resolve) => {
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  return {
    child,
    seen: () => ({ stdout, stderr }),
    result: async () => {
      const { code, stdout: out, stderr: err } = await done;
      const lines = out.trim().split('\n').filter(Boolean);
      const last = lines[lines.length - 1];
      if (!last) {
        throw new Error(`child produced no JSON line (exit ${code}): ${err}`);
      }
      return JSON.parse(last);
    },
  };
}

/**
 * Block until the child says it has reached the point under test.
 *
 * This is the handshake that makes the two race tests deterministic rather than timing-dependent:
 * the child creates this file from INSIDE a paused fs call and does not proceed until the parent
 * creates the go file, so the competing operation provably runs while the child is mid-flight. The
 * timeout only ever fires on a genuinely stuck child, and reports what it printed.
 */
async function waitForFile(file, handle, what) {
  const deadline = Date.now() + 60_000;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) {
      const seen = handle.seen();
      throw new Error(`timed out waiting for ${what}; child stdout=${seen.stdout} stderr=${seen.stderr}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// ---------------------------------------------------------------------------------------------
// 1. The strand itself. A directory no row accounts for is reclaimed; everything else is not.
// ---------------------------------------------------------------------------------------------

function testOrphanedDirectoriesAreReclaimed() {
  const { env, installRoot } = freshWorkspace('mcpod-sweep-orphan-');
  fs.mkdirSync(installRoot, { recursive: true });

  // Exactly what a pre-fix uninstall left behind: the extracted tree, and no row anywhere that
  // mentions it. The database is not merely missing the row — it has never seen this plugin.
  for (const id of ['ghost-one@1.0.0', 'ghost-two@2.3.4-rc.1']) {
    fs.mkdirSync(path.join(installRoot, id, 'dist', 'sub'), { recursive: true });
    for (const file of DIST_FILES) {
      fs.writeFileSync(path.join(installRoot, id, 'dist', file.rel), file.content);
    }
  }
  // A sweep that deletes everything under the root is a different bug wearing the same shape.
  fs.writeFileSync(path.join(installRoot, 'operator-notes.txt'), 'synthetic operator file\n');
  fs.mkdirSync(path.join(installRoot, '.operator-scratch'), { recursive: true });

  const result = runChild(
    `
    const pm = require(${PM});
    pm.sweepExtractionRoot()
      .then((r) => console.log(JSON.stringify(r)))
      .catch((e) => console.log(JSON.stringify({ threw: e.message })));
  `,
    env,
  );

  assert.equal(result.threw, undefined, `the sweep must not throw: ${result.threw}`);
  // Pre-fix this was 0 and both trees survived every boot, forever.
  assert.equal(result.reclaimed, 2, `both orphans must be reclaimed, got ${result.reclaimed}`);
  assert.equal(result.refused, 0, 'a plain orphan must not be refused');
  assert.deepEqual(
    installRootEntries(installRoot),
    ['.operator-scratch', 'operator-notes.txt'],
    'only the operator fixtures may survive the sweep',
  );
  assert.equal(
    fs.readFileSync(path.join(installRoot, 'operator-notes.txt'), 'utf8'),
    'synthetic operator file\n',
    'the sweep must not touch an operator file in the install root',
  );

  console.log('  ok two orphaned install directories are reclaimed; operator files and dotfiles are not');
}

// ---------------------------------------------------------------------------------------------
// 2. Reconciled against the DATABASE. An installed plugin's directory is never a candidate.
// ---------------------------------------------------------------------------------------------

function testInstalledPluginsAreNotTouched() {
  const { env, installRoot } = freshWorkspace('mcpod-sweep-installed-');
  const activeBundle = bundleFile('sweep-active');
  const stagedBundle = bundleFile('sweep-staged');

  const result = runChild(
    `
    const pm = require(${PM});
    (async () => {
      const active = await pm.install(${JSON.stringify(activeBundle)}, { actor: 'sweep_regression' });
      await pm.activate(active.pluginId, { actor: 'sweep_regression' });
      // Installed but never activated: lifecycle_state = 'installed'. A sweep that only protected
      // ACTIVE plugins would delete the bytes of a plugin awaiting review.
      const staged = await pm.install(${JSON.stringify(stagedBundle)}, { actor: 'sweep_regression' });
      // ...and one orphan beside them, so a sweep that reclaims 0 cannot pass this test.
      const orphanDir = require('path').join(${JSON.stringify(installRoot)}, 'ghost@9.9.9');
      require('fs').mkdirSync(orphanDir, { recursive: true });
      require('fs').writeFileSync(require('path').join(orphanDir, 'stranded.bin'), 'x');
      const swept = await pm.sweepExtractionRoot();
      console.log(JSON.stringify({ active: active.pluginId, staged: staged.pluginId, swept }));
    })().catch((e) => console.log(JSON.stringify({ threw: e.message })));
  `,
    env,
  );

  assert.equal(result.threw, undefined, `install + sweep must succeed: ${result.threw}`);
  assert.equal(result.swept.reclaimed, 1, `only the orphan may be reclaimed, got ${result.swept.reclaimed}`);
  for (const id of [result.active, result.staged]) {
    assert.deepEqual(
      walkFiles(path.join(installRoot, id))
        .map((file) => path.relative(path.join(installRoot, id), file))
        .sort(),
      ['dist/index.js', 'dist/sub/util.js', 'mcp-plugin.json'],
      `every file of installed plugin ${id} must survive the sweep`,
    );
  }
  assert.equal(fs.existsSync(path.join(installRoot, 'ghost@9.9.9')), false, 'the orphan must still go');

  console.log('  ok an installed plugin (active or merely staged) is reconciled against the DB and left alone');
}

// ---------------------------------------------------------------------------------------------
// 3. THE IMPORTANT ONE. extraction_path is attacker-influenceable and is never followed blindly.
// ---------------------------------------------------------------------------------------------

function testPoisonedExtractionPathIsRefused() {
  // (a) A path OUTSIDE the install root, reached through update()'s reclaim of the superseded
  //     version — the new caller of the reclaim, and therefore the new way to reach a poisoned
  //     column. The bystander stands in for anything an operator would be devastated to lose.
  const outside = freshWorkspace('mcpod-sweep-poison-out-');
  const bystander = tempDir('mcpod-sweep-bystander-');
  fs.mkdirSync(path.join(bystander, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(bystander, 'nested', 'irreplaceable.txt'), 'synthetic bystander file\n');

  const v1 = bundleFile('poison-probe', '1.0.0');
  const v2 = bundleFile('poison-probe', '1.1.0');
  const outsideResult = runChild(
    `
    const pm = require(${PM});
    const db = require(${DB});
    (async () => {
      const first = await pm.install(${JSON.stringify(v1)}, { actor: 'sweep_regression' });
      db.getDb()
        .prepare('UPDATE plugin_extractions SET extraction_path = ? WHERE plugin_id = ?')
        .run(${JSON.stringify(bystander)}, first.pluginId);
      const swap = await pm.update('poison-probe', ${JSON.stringify(v2)}, { actor: 'sweep_regression' });
      const detail = db
        .getAuditLog(swap.newVersion, 20)
        .map((entry) => entry.detail)
        .filter((d) => d && d.includes('supersededExtractionReclaimed'));
      console.log(JSON.stringify({ swap, detail }));
    })().catch((e) => console.log(JSON.stringify({ threw: e.message })));
  `,
    outside.env,
  );

  assert.equal(outsideResult.threw, undefined, `a refused reclaim must not fail the update: ${outsideResult.threw}`);
  assert.equal(outsideResult.swap.hotSwapped, true, 'the update itself must still succeed');
  assert.equal(
    fs.existsSync(path.join(bystander, 'nested', 'irreplaceable.txt')),
    true,
    'a poisoned extraction_path outside the install root must be REFUSED, not followed',
  );
  assert.deepEqual(
    walkFiles(bystander).map((file) => path.relative(bystander, file)),
    ['nested/irreplaceable.txt'],
    'the bystander tree must be byte-for-byte untouched',
  );
  assert.equal(outsideResult.detail.length, 1, 'the hot-swap audit entry must record the outcome');
  assert.equal(
    JSON.parse(outsideResult.detail[0]).supersededExtractionReclaimed,
    'not-owned',
    'the audit log must record the refusal rather than claiming a reclaim',
  );

  // (b) A path INSIDE the install root, naming ANOTHER INSTALLED PLUGIN's directory. Containment
  //     accepts this — it really is under the root — so containment alone lets an uninstall of one
  //     plugin delete a different, still-installed plugin's bytes. The reclaim therefore requires
  //     the resolved path to be exactly the directory install() would have created for THAT id.
  const inside = freshWorkspace('mcpod-sweep-poison-in-');
  const victimBundle = bundleFile('victim-probe');
  const attackerBundle = bundleFile('attacker-probe');
  const insideResult = runChild(
    `
    const pm = require(${PM});
    const db = require(${DB});
    (async () => {
      const victim = await pm.install(${JSON.stringify(victimBundle)}, { actor: 'sweep_regression' });
      const attacker = await pm.install(${JSON.stringify(attackerBundle)}, { actor: 'sweep_regression' });
      const victimPath = db.getCurrentExtraction(victim.pluginId).extraction_path;
      db.getDb()
        .prepare('UPDATE plugin_extractions SET extraction_path = ? WHERE plugin_id = ?')
        .run(victimPath, attacker.pluginId);
      const removed = await pm.uninstall(attacker.pluginId, { actor: 'sweep_regression' });
      const detail = db
        .getAuditLog(attacker.pluginId, 20)
        .map((entry) => entry.detail)
        .filter((d) => d && d.includes('extractionReclaimed'));
      console.log(JSON.stringify({ victim: victim.pluginId, attacker: attacker.pluginId, removed, detail, victimPath }));
    })().catch((e) => console.log(JSON.stringify({ threw: e.message })));
  `,
    inside.env,
  );

  assert.equal(insideResult.threw, undefined, `the uninstall must not throw: ${insideResult.threw}`);
  assert.equal(insideResult.removed.uninstalled, true, 'a refused reclaim must not fail the uninstall');
  assert.deepEqual(
    walkFiles(insideResult.victimPath)
      .map((file) => path.relative(insideResult.victimPath, file))
      .sort(),
    ['dist/index.js', 'dist/sub/util.js', 'mcp-plugin.json'],
    'uninstalling one plugin must not delete a DIFFERENT installed plugin directory',
  );
  assert.equal(
    JSON.parse(insideResult.detail[0]).extractionReclaimed,
    'not-owned',
    'a directory belonging to another plugin must be reported as not owned',
  );

  // (c) The sweep's own version of the same hazard: a symlink planted in the install root. readdir
  //     reports it as a symlink and the sweep never follows it, so the target cannot be reached
  //     even though the link's own name looks exactly like an orphaned plugin id.
  const linked = freshWorkspace('mcpod-sweep-symlink-');
  const linkTarget = tempDir('mcpod-sweep-linktarget-');
  fs.mkdirSync(path.join(linkTarget, 'payload'), { recursive: true });
  fs.writeFileSync(path.join(linkTarget, 'payload', 'irreplaceable.txt'), 'synthetic bystander file\n');
  fs.mkdirSync(linked.installRoot, { recursive: true });
  fs.symlinkSync(linkTarget, path.join(linked.installRoot, 'linked-probe@1.0.0'), 'dir');

  const linkResult = runChild(
    `
    const pm = require(${PM});
    pm.sweepExtractionRoot()
      .then((r) => console.log(JSON.stringify(r)))
      .catch((e) => console.log(JSON.stringify({ threw: e.message })));
  `,
    linked.env,
  );

  assert.equal(linkResult.reclaimed, 0, 'a symlink is not an orphaned install directory');
  assert.equal(
    fs.existsSync(path.join(linkTarget, 'payload', 'irreplaceable.txt')),
    true,
    'the sweep must not follow a symlink planted in the install root',
  );

  console.log('  ok a poisoned extraction_path — outside the root, or another plugin’s directory — is refused');
}

// ---------------------------------------------------------------------------------------------
// 4. update() no longer leaks one directory per upgrade.
// ---------------------------------------------------------------------------------------------

function testUpdateReclaimsTheSupersededVersion() {
  const { env, installRoot } = freshWorkspace('mcpod-sweep-update-');
  const v1 = bundleFile('upgrade-probe', '1.0.0');
  const v2 = bundleFile('upgrade-probe', '1.1.0');

  const result = runChild(
    `
    const pm = require(${PM});
    const db = require(${DB});
    (async () => {
      const first = await pm.install(${JSON.stringify(v1)}, { actor: 'sweep_regression' });
      const before = db.getCurrentExtraction(first.pluginId).extraction_path;
      const swap = await pm.update('upgrade-probe', ${JSON.stringify(v2)}, { actor: 'sweep_regression' });
      const detail = db
        .getAuditLog(swap.newVersion, 20)
        .map((entry) => entry.detail)
        .filter((d) => d && d.includes('supersededExtractionReclaimed'));
      console.log(JSON.stringify({
        previous: swap.previousVersion,
        current: swap.newVersion,
        before,
        supersededRows: db.getDb()
          .prepare('SELECT COUNT(*) AS c FROM plugin_extractions WHERE plugin_id = ?')
          .get(swap.previousVersion).c,
        currentPath: db.getCurrentExtraction(swap.newVersion).extraction_path,
        detail,
      }));
    })().catch((e) => console.log(JSON.stringify({ threw: e.message })));
  `,
    env,
  );

  assert.equal(result.threw, undefined, `the update must succeed: ${result.threw}`);
  assert.equal(result.previous, 'upgrade-probe@1.0.0');
  assert.equal(result.current, 'upgrade-probe@1.1.0');
  // Pre-fix: BOTH directories were here, and one more joined them on every subsequent upgrade.
  assert.deepEqual(
    installRootEntries(installRoot),
    ['upgrade-probe@1.1.0'],
    'update must leave exactly the new version behind in the install root',
  );
  assert.equal(fs.existsSync(result.before), false, `the superseded directory ${result.before} must be gone`);
  assert.deepEqual(
    walkFiles(result.currentPath)
      .map((file) => path.relative(result.currentPath, file))
      .sort(),
    ['dist/index.js', 'dist/sub/util.js', 'mcp-plugin.json'],
    'the NEW version must be complete — the reclaim must not have taken the wrong directory',
  );
  assert.equal(result.supersededRows, 0, 'the superseded extraction rows must go with the bytes');
  assert.equal(
    JSON.parse(result.detail[0]).supersededExtractionReclaimed,
    'removed',
    'the hot-swap audit entry must record the reclaim',
  );

  console.log('  ok update() reclaims the version it superseded (was: one stranded directory per upgrade)');
}

// ---------------------------------------------------------------------------------------------
// 5. THE RACE, in the control that already shipped: a boot sweep versus a live import.
// ---------------------------------------------------------------------------------------------

async function testStagingSweepDoesNotDestroyALiveImport() {
  const { env, staging, installRoot } = freshWorkspace('mcpod-sweep-race-staging-');
  const bundlePath = bundleFile('race-probe');
  const signals = tempDir('mcpod-sweep-signals-');
  const ready = path.join(signals, 'ready');
  const go = path.join(signals, 'go');

  // The child is stopped INSIDE copyDirectory, at its first file copy — the exact state the
  // shipped bug destroys: the archive is fully extracted into the staging directory and is being
  // read out of it. Patching fs/promises is how the pause is made deterministic; nothing about the
  // product path changes, and the copy that follows the handshake is the real one. copyDirectory
  // copies through an O_NOFOLLOW descriptor (fs.open of the staged file, read-only) rather than
  // fs.copyFile, so the pause is on the first read-only open of a path inside the staging root.
  const handle = startChild(
    `
    const fsp = require('fs/promises');
    const path = require('path');
    const { O_WRONLY, O_RDWR } = require('fs').constants;
    const stagingRoot = path.resolve(${JSON.stringify(staging)}) + path.sep;
    const realOpen = fsp.open;
    let armed = true;
    fsp.open = async (target, flags, ...rest) => {
      const readOnly = typeof flags === 'number' ? (flags & (O_WRONLY | O_RDWR)) === 0 : flags === undefined || flags === 'r';
      if (armed && readOnly && typeof target === 'string' && path.resolve(target).startsWith(stagingRoot)) {
        armed = false;
        await fsp.writeFile(${JSON.stringify(ready)}, String(process.pid));
        while (!require('fs').existsSync(${JSON.stringify(go)})) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
      return realOpen(target, flags, ...rest);
    };
    const pm = require(${PM});
    pm.install(${JSON.stringify(bundlePath)}, { actor: 'sweep_race' })
      .then((r) => console.log(JSON.stringify({ ok: true, pluginId: r.pluginId })))
      .catch((e) => console.log(JSON.stringify({ ok: false, error: e.message })));
  `,
    env,
  );

  try {
    await waitForFile(ready, handle, 'the import to reach its first file copy');

    const staged = fs.readdirSync(staging).filter((name) => name.startsWith('mcpod-plugin-'));
    assert.equal(staged.length, 1, `the import must be holding exactly one staging directory, saw ${staged.length}`);

    // The boot sweep, in this process, exactly as bootstrapBuiltinPlugins runs it in a process that
    // is starting while another is mid-install.
    process.env.PLUGIN_STAGING_DIR = staging;
    const { sweepStagingRoot } = require(STAGING_MODULE);
    const reclaimed = await sweepStagingRoot();

    // Pre-fix: 1, and the directory below is already gone.
    assert.equal(reclaimed, 0, `a boot sweep must reclaim nothing while an import is live, took ${reclaimed}`);
    assert.equal(
      fs.existsSync(path.join(staging, staged[0])),
      true,
      'a boot sweep must not delete a live import’s staging directory',
    );

    fs.writeFileSync(go, 'go');
    const result = await handle.result();

    // Pre-fix the resumed copy fails on a file that existed when copyDirectory read the directory.
    assert.equal(result.ok, true, `the import must survive a concurrent boot sweep, failed with: ${result.error}`);
    assert.deepEqual(
      walkFiles(path.join(installRoot, result.pluginId))
        .map((file) => path.relative(path.join(installRoot, result.pluginId), file))
        .sort(),
      ['dist/index.js', 'dist/sub/util.js', 'mcp-plugin.json'],
      'every file of the raced install must have landed',
    );

    // ...and once the import is done, its staging directory really is reclaimable again: the claim
    // is released, not merely honoured forever.
    assert.deepEqual(
      fs.readdirSync(staging).filter((name) => name.startsWith('mcpod-plugin-')),
      [],
      'the finished import must release its staging directory',
    );
    assert.equal(await sweepStagingRoot(), 0, 'a sweep after the import must find nothing left to do');
  } finally {
    fs.writeFileSync(go, 'go');
    handle.child.kill();
  }

  console.log('  ok a boot sweep running DURING an import leaves its staging directory alone (was: rm -rf mid-copy)');
}

// ---------------------------------------------------------------------------------------------
// 6. THE RACE, in the install root: an uninstall's reclaim versus an install of the same id.
// ---------------------------------------------------------------------------------------------

async function testUninstallReclaimCannotDeleteAConcurrentInstall() {
  const { env, installRoot } = freshWorkspace('mcpod-sweep-race-install-');
  const bundlePath = bundleFile('reinstall-probe');
  const signals = tempDir('mcpod-sweep-signals-install-');
  const ready = path.join(signals, 'ready');
  const go = path.join(signals, 'go');
  const targetDir = path.join(installRoot, 'reinstall-probe@1.0.0');

  // Install once, in a child that exits, so the uninstall below starts from a clean process.
  const seeded = runChild(
    `
    const pm = require(${PM});
    pm.install(${JSON.stringify(bundlePath)}, { actor: 'sweep_race' })
      .then((r) => console.log(JSON.stringify({ pluginId: r.pluginId })))
      .catch((e) => console.log(JSON.stringify({ threw: e.message })));
  `,
    env,
  );
  assert.equal(seeded.pluginId, 'reinstall-probe@1.0.0', `seed install failed: ${seeded.threw}`);

  // The uninstall is stopped INSIDE its rm of the extraction directory. By then it has already
  // deleted the plugins row — so the database says the id is free — and an install() of the same
  // id can start, create the very directory this rm is about to remove, and end up as a row with
  // no bytes behind it. That plugin then fails at the next activate with `No plugin root
  // available`, which is a corrupted installation rather than a leak.
  const handle = startChild(
    `
    const fsp = require('fs/promises');
    const realRm = fsp.rm;
    fsp.rm = async (target, ...rest) => {
      if (String(target) === ${JSON.stringify(targetDir)}) {
        await fsp.writeFile(${JSON.stringify(ready)}, String(process.pid));
        while (!require('fs').existsSync(${JSON.stringify(go)})) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
      return realRm(target, ...rest);
    };
    const pm = require(${PM});
    pm.uninstall('reinstall-probe@1.0.0', { actor: 'sweep_race' })
      .then((r) => console.log(JSON.stringify({ ok: true, uninstalled: r.uninstalled })))
      .catch((e) => console.log(JSON.stringify({ ok: false, error: e.message })));
  `,
    env,
  );

  let reinstall;
  try {
    await waitForFile(ready, handle, 'the uninstall to reach its extraction-directory rm');

    reinstall = runChild(
      `
      const pm = require(${PM});
      const db = require(${DB});
      pm.install(${JSON.stringify(bundlePath)}, { actor: 'sweep_race_reinstall' })
        .then((r) => console.log(JSON.stringify({ ok: true, pluginId: r.pluginId })))
        .catch((e) => console.log(JSON.stringify({ ok: false, error: e.message })));
    `,
      env,
    );

    fs.writeFileSync(go, 'go');
    const uninstallResult = await handle.result();
    assert.equal(uninstallResult.ok, true, `the uninstall must still complete: ${uninstallResult.error}`);
  } finally {
    fs.writeFileSync(go, 'go');
    handle.child.kill();
  }

  const rows = runChild(
    `
    const db = require(${DB});
    console.log(JSON.stringify({ plugins: db.getDb().prepare('SELECT COUNT(*) AS c FROM plugins').get().c }));
  `,
    env,
  );

  // THE INVARIANT, stated so that it fails in the broken world and passes in the fixed one whatever
  // the winner: the database and the disk must agree. Pre-fix the reinstall succeeds (row written,
  // directory created) and the paused rm then deletes the directory — a row with no bytes.
  assert.equal(
    rows.plugins > 0,
    fs.existsSync(targetDir),
    `the database and the install root must agree: ${rows.plugins} row(s), directory present=${fs.existsSync(targetDir)}`,
  );
  assert.equal(reinstall.ok, false, 'an install racing an uninstall of the same id must be refused, not silently lost');
  assert.match(reinstall.error, /busy/i, `the refusal must name the conflict, got: ${reinstall.error}`);

  console.log('  ok an install racing an uninstall of the same id is refused rather than deleted out from under');
}

// ---------------------------------------------------------------------------------------------
// 7. The guard must not become the leak. A claim outlives its holder; the sweep must break it.
// ---------------------------------------------------------------------------------------------

async function testStaleClaimsDoNotWedgeTheSweep() {
  const { env, installRoot } = freshWorkspace('mcpod-sweep-claims-');
  fs.mkdirSync(path.join(installRoot, 'stale-probe@1.0.0'), { recursive: true });
  fs.writeFileSync(path.join(installRoot, 'stale-probe@1.0.0', 'stranded.bin'), 'x');
  fs.mkdirSync(path.join(installRoot, 'live-probe@1.0.0'), { recursive: true });
  fs.writeFileSync(path.join(installRoot, 'live-probe@1.0.0', 'in-use.bin'), 'x');

  // A claim whose holder is GONE — what a SIGKILL mid-install leaves. If a claim like this were
  // honoured, one crash would exempt that directory from every future sweep and the guard would
  // have become a permanent version of the leak it exists to bound.
  const dead = runChild(
    `
    const claims = require(${CLAIMS});
    claims
      .acquireDirectoryClaim(${JSON.stringify(installRoot)}, 'stale-probe@1.0.0', 'a killed install')
      .then((taken) => console.log(JSON.stringify({ taken, pid: process.pid })));
  `,
    env,
  );
  assert.equal(dead.taken, true, 'the fixture must have taken a claim');
  assert.throws(() => process.kill(dead.pid, 0), 'the fixture process must be gone for its claim to be stale');

  // ...and one held by a process that is very much alive.
  const signals = tempDir('mcpod-sweep-signals-claims-');
  const ready = path.join(signals, 'ready');
  const go = path.join(signals, 'go');
  const holder = startChild(
    `
    const fsp = require('fs/promises');
    const claims = require(${CLAIMS});
    (async () => {
      const taken = await claims.acquireDirectoryClaim(${JSON.stringify(installRoot)}, 'live-probe@1.0.0', 'a live install');
      await fsp.writeFile(${JSON.stringify(ready)}, String(process.pid));
      while (!require('fs').existsSync(${JSON.stringify(go)})) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      console.log(JSON.stringify({ taken }));
    })();
  `,
    env,
  );

  let swept;
  try {
    await waitForFile(ready, holder, 'the live claim to be taken');
    swept = runChild(
      `
      const pm = require(${PM});
      pm.sweepExtractionRoot()
        .then((r) => console.log(JSON.stringify(r)))
        .catch((e) => console.log(JSON.stringify({ threw: e.message })));
    `,
      env,
    );
  } finally {
    fs.writeFileSync(go, 'go');
    await holder.result();
  }

  assert.equal(swept.reclaimed, 1, `only the stale-claimed orphan may be reclaimed, got ${swept.reclaimed}`);
  assert.equal(
    fs.existsSync(path.join(installRoot, 'stale-probe@1.0.0')),
    false,
    'a claim whose holder is dead must not exempt a directory from the sweep forever',
  );
  assert.equal(
    fs.existsSync(path.join(installRoot, 'live-probe@1.0.0')),
    true,
    'a claim held by a live process must be honoured',
  );
  // The claim file of the reclaimed directory must go with it, or one file per crash accumulates
  // in its place — the same leak at a smaller scale.
  assert.deepEqual(
    fs.existsSync(path.join(installRoot, '.claims')) ? fs.readdirSync(path.join(installRoot, '.claims')).sort() : [],
    ['live-probe@1.0.0.claim'],
    'the stale claim file must be retired along with the directory it named',
  );

  console.log('  ok a dead holder’s claim is broken, a live holder’s claim is honoured, and neither accumulates');
}

/** Whether a claim is broken depends on whether its holder runs, not on how long it has been held. */
async function testAClaimIsJudgedByItsHolder() {
  const { env, installRoot } = freshWorkspace('mcpod-claim-holder-');
  const { held, retaken } = await runChild(
    `
    const fs = require('fs');
    const path = require('path');
    const { spawnSync } = require('child_process');
    const root = ${JSON.stringify(installRoot)};
    const claims = require(${CLAIMS});
    const file = (name) => path.join(root, '.claims', name + '.claim');
    // Another process of the service trying to take the same name.
    const contend = (name) => JSON.parse(spawnSync(process.execPath, ['-e',
      'require(' + JSON.stringify(${CLAIMS}) + ').acquireDirectoryClaim(' + JSON.stringify(root) + ', ' +
      JSON.stringify(name) + ", 'a second one').then((taken) => console.log(JSON.stringify(taken)))",
    ], { encoding: 'utf8' }).stdout);
    const rewrite = (name, change) => {
      const record = { ...JSON.parse(fs.readFileSync(file(name), 'utf8')), ...change };
      fs.writeFileSync(file(name), JSON.stringify(record));
      const old = new Date(Date.now() - 3600_000);
      fs.utimesSync(file(name), old, old);
    };
    (async () => {
      for (const name of ['old@1.0.0', 'reused@1.0.0']) await claims.acquireDirectoryClaim(root, name, 'a first one');
      rewrite('old@1.0.0', { takenAt: new Date(Date.now() - 3600_000).toISOString() });
      // The pid of a process that runs, taken by one that started at another time.
      rewrite('reused@1.0.0', { pidStart: '1' });
      console.log(JSON.stringify({ held: contend('old@1.0.0'), retaken: contend('reused@1.0.0') }));
    })();
  `,
    env,
  );
  assert.equal(held, false, 'an hour-old claim whose holder runs is still its holder’s');
  // Without /proc the start of a process is not known, and such a claim waits for its age.
  if (fs.existsSync('/proc/self/stat')) {
    assert.equal(retaken, true, 'a pid that is in use again is not the holder');
  }
  console.log('  ok a claim is judged by whether its holder runs, not by its age or its bare pid');
}

/** The packaged-bundle check works in a directory it made, whatever already has the old fixed name. */
function testTheValidatorMakesItsOwnDirectory() {
  const temp = tempDir('mcpod-validator-');
  fs.writeFileSync(path.join(temp, 'mcpod-typed-validation'), 'not ours');
  const result = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'dist-ts', 'src', 'validate-typed-plugin-manager.js'), 'prompts'],
    { encoding: 'utf8', env: { ...process.env, TMPDIR: temp }, timeout: 60_000 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(temp), ['mcpod-typed-validation']);
  console.log('  ok the packaged-bundle check works in a new directory of its own, and removes it');
}

// ---------------------------------------------------------------------------------------------
// 8. A DEFERRED reclaim must be a deferral. update()'s `in-use` path stranded the directory FOREVER.
// ---------------------------------------------------------------------------------------------

/**
 * `in-use` says "someone else holds the claim; the next boot's sweep will take these bytes".
 *
 * That is true of uninstall(), which has already deleted the plugins row and every extraction row,
 * so nothing accounts for the directory. It was FALSE of update(), which DEACTIVATES the previous
 * version: its plugins row survives, the sweep read the directory as still accounted for, and
 * skipped it on every boot from then on — measured at two consecutive sweeps reclaiming 0 with the
 * claim holder long dead. The comment, the PR body and the audit entry all said it was not a leak.
 *
 * The holder here is a real second process holding a real claim on the superseded id, released only
 * after the update has run, so the deferral is forced rather than simulated.
 */
async function testDeferredUpdateReclaimIsNotAStrand() {
  const { env, installRoot } = freshWorkspace('mcpod-sweep-deferred-');
  const v1 = bundleFile('defer-probe', '1.0.0');
  const v2 = bundleFile('defer-probe', '1.1.0');
  const signals = tempDir('mcpod-sweep-signals-defer-');
  const ready = path.join(signals, 'ready');
  const go = path.join(signals, 'go');

  const seeded = runChild(
    `
    const pm = require(${PM});
    pm.install(${JSON.stringify(v1)}, { actor: 'sweep_regression' })
      .then((r) => console.log(JSON.stringify(r)))
      .catch((e) => console.log(JSON.stringify({ threw: e.message })));
  `,
    env,
  );
  assert.equal(seeded.pluginId, 'defer-probe@1.0.0', `seed install failed: ${seeded.threw}`);

  const holder = startChild(
    `
    const fsp = require('fs/promises');
    const claims = require(${CLAIMS});
    (async () => {
      const taken = await claims.acquireDirectoryClaim(
        ${JSON.stringify(installRoot)},
        'defer-probe@1.0.0',
        'a concurrent sweep',
      );
      await fsp.writeFile(${JSON.stringify(ready)}, String(process.pid));
      while (!require('fs').existsSync(${JSON.stringify(go)})) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      console.log(JSON.stringify({ taken }));
    })();
  `,
    env,
  );

  let swap;
  try {
    await waitForFile(ready, holder, 'the competing claim on the superseded id');
    swap = runChild(
      `
      const pm = require(${PM});
      const db = require(${DB});
      pm.update('defer-probe', ${JSON.stringify(v2)}, { actor: 'sweep_regression' })
        .then((r) => console.log(JSON.stringify({
          swap: r,
          detail: db.getAuditLog(r.newVersion, 20).map((e) => e.detail).filter((d) => d && d.includes('superseded')),
          supersededPluginRow: !!db.getPlugin(r.previousVersion),
        })))
        .catch((e) => console.log(JSON.stringify({ threw: e.message })));
    `,
      env,
    );
  } finally {
    fs.writeFileSync(go, 'go');
    await holder.result();
  }

  assert.equal(swap.threw, undefined, `a deferred reclaim must not fail the update: ${swap.threw}`);
  assert.equal(
    JSON.parse(swap.detail[0]).supersededExtractionReclaimed,
    'in-use',
    'the fixture must have forced the deferral it is testing',
  );
  assert.equal(
    swap.supersededPluginRow,
    true,
    'update() deactivates rather than uninstalls, so the superseded row survives — that is the trap',
  );
  assert.equal(
    fs.existsSync(path.join(installRoot, 'defer-probe@1.0.0')),
    true,
    'a deferred reclaim must leave the bytes alone, not delete them anyway',
  );

  // The holder is gone. This is the boot the deferral promised, and every boot after it.
  const swept = runChild(
    `
    const pm = require(${PM});
    pm.sweepExtractionRoot()
      .then((r) => console.log(JSON.stringify(r)))
      .catch((e) => console.log(JSON.stringify({ threw: e.message })));
  `,
    env,
  );

  // Pre-fix: 0, and the directory below survives this sweep and every later one, forever.
  assert.equal(
    swept.reclaimed,
    1,
    `a deferred update reclaim must be reclaimed by the next boot sweep, got ${swept.reclaimed}`,
  );
  assert.deepEqual(
    installRootEntries(installRoot),
    ['defer-probe@1.1.0'],
    'the superseded directory must be gone and the new version untouched',
  );
  assert.deepEqual(
    walkFiles(path.join(installRoot, 'defer-probe@1.1.0'))
      .map((file) => path.relative(path.join(installRoot, 'defer-probe@1.1.0'), file))
      .sort(),
    ['dist/index.js', 'dist/sub/util.js', 'mcp-plugin.json'],
    'the NEW version must survive the sweep that reclaims the old one',
  );

  console.log('  ok a deferred update reclaim is reclaimed by a later boot (was: stranded forever)');
}

// ---------------------------------------------------------------------------------------------
// 9. THE GUARD MUST NOT BE ABLE TO STOP THE SERVER. A claim that cannot be written is not fatal.
// ---------------------------------------------------------------------------------------------

/**
 * Both sweeps run from bootstrapBuiltinPlugins, which server.ts awaits with nothing between it and
 * the startup promise — so a rejection out of either one is a server that does not boot.
 *
 * Taking a claim WRITES: `<root>/.claims` and a file inside it. Before the claim existed,
 * sweepStagingRoot had no throw path at all (readdir was its only fallible call and was caught), so
 * the control added to fix a leak introduced a way for a full or read-only volume to stop the
 * service starting — strictly worse than the leak. Reproduced as
 * `EACCES: permission denied, mkdir '<root>/.claims'` propagating out of bootstrap with a mode 0555
 * root; the fixture below uses a `.claims` FILE instead, which fails the same mkdir with EEXIST for
 * every uid, so the test cannot pass by accident when the suite runs as root in a container.
 */
async function testAClaimThatCannotBeWrittenDoesNotFailTheBoot() {
  const { env, staging, installRoot } = freshWorkspace('mcpod-sweep-unwritable-');
  fs.mkdirSync(installRoot, { recursive: true });
  fs.mkdirSync(path.join(installRoot, 'ghost@1.0.0', 'dist'), { recursive: true });
  fs.writeFileSync(path.join(installRoot, 'ghost@1.0.0', 'dist', 'stranded.bin'), 'x');
  fs.mkdirSync(path.join(staging, 'mcpod-plugin-000000000000'), { recursive: true });

  // Nothing can create a claim under either root: the name the claims directory needs is taken by
  // a file. Same failure the volume being full or read-only produces, without needing either.
  fs.writeFileSync(path.join(installRoot, '.claims'), 'not a directory\n');
  fs.writeFileSync(path.join(staging, '.claims'), 'not a directory\n');

  const result = runChild(
    `
    const pm = require(${PM});
    const { sweepStagingRoot } = require(${JSON.stringify(STAGING_MODULE)});
    (async () => {
      const out = {};
      try {
        out.staging = await sweepStagingRoot();
      } catch (e) {
        out.stagingThrew = e.message;
      }
      try {
        out.install = await pm.sweepExtractionRoot();
      } catch (e) {
        out.installThrew = e.message;
      }
      console.log(JSON.stringify(out));
    })();
  `,
    env,
  );

  // Pre-fix BOTH of these are the EACCES/EEXIST from mkdir '<root>/.claims', and in the real boot
  // path they are a server that never starts.
  assert.equal(result.stagingThrew, undefined, `the staging sweep must not throw: ${result.stagingThrew}`);
  assert.equal(result.installThrew, undefined, `the install-root sweep must not throw: ${result.installThrew}`);
  assert.equal(result.staging, 0, 'a sweep that cannot claim must reclaim nothing');
  assert.deepEqual(
    result.install,
    { reclaimed: 0, skipped: 1, refused: 0 },
    'the install-root candidate must be SKIPPED, not deleted unclaimed and not counted as refused',
  );
  // Degrading must mean "leave it alone", never "delete it without the claim".
  assert.equal(
    fs.existsSync(path.join(installRoot, 'ghost@1.0.0', 'dist', 'stranded.bin')),
    true,
    'a sweep that could not take a claim must not delete the directory anyway',
  );
  assert.equal(
    fs.existsSync(path.join(staging, 'mcpod-plugin-000000000000')),
    true,
    'the staging sweep must not delete an unclaimable directory either',
  );

  console.log('  ok neither boot sweep fails when its claim cannot be written (was: the server did not start)');
}

// ---------------------------------------------------------------------------------------------
// 10. THE PRIMITIVE ITSELF. What the claim actually excludes — measured, not asserted in prose.
// ---------------------------------------------------------------------------------------------

/**
 * Two measured holes in the first version of the claim, both reproduced with real processes.
 *
 * (a) `open(file, 'wx')` publishes the NAME before the record is written, so for a moment the claim
 *     file exists and is empty. A second process read that as "no usable record", called it stale
 *     and broke it: both processes returned true for the same name. The record is now link(2)ed
 *     into place fully written, and an unreadable claim is judged by its own age instead of being
 *     assumed to be debris.
 * (b) `takeOver` broke a LIVE claim unconditionally. Its only caller was createStagingDir, which
 *     mkdtemp'd the directory and claimed it afterwards — so a boot sweep could list the unclaimed
 *     directory, take the claim, start deleting, and then have its claim broken by the import that
 *     owned the directory. createStagingDir now claims the name BEFORE the directory exists, and
 *     the option that made overriding a live holder possible is gone.
 */
async function testTheClaimIsHonouredWhileItIsBeingTaken() {
  const { env, staging, installRoot } = freshWorkspace('mcpod-sweep-primitive-');
  fs.mkdirSync(path.join(installRoot, '.claims'), { recursive: true });

  // (a) Exactly what a claim being taken looks like on disk to another process.
  const window = path.join(installRoot, '.claims', 'window-probe@1.0.0.claim');
  fs.writeFileSync(window, '');
  // ...and a claim file from a crash long ago, which must NOT be honoured forever: the grace that
  // protects the window above must not become a permanent exemption.
  const debris = path.join(installRoot, '.claims', 'debris-probe@1.0.0.claim');
  fs.writeFileSync(debris, '');
  const longAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
  fs.utimesSync(debris, longAgo, longAgo);

  const probes = runChild(
    `
    const claims = require(${CLAIMS});
    (async () => {
      const duringWindow = await claims.acquireDirectoryClaim(
        ${JSON.stringify(installRoot)}, 'window-probe@1.0.0', 'a second process');
      const overDebris = await claims.acquireDirectoryClaim(
        ${JSON.stringify(installRoot)}, 'debris-probe@1.0.0', 'a second process');
      // (b) A live claim, then every documented way of asking to override it.
      const live = await claims.acquireDirectoryClaim(
        ${JSON.stringify(installRoot)}, 'held-probe@1.0.0', 'a live install');
      console.log(JSON.stringify({ duringWindow, overDebris, live }));
    })().catch((e) => console.log(JSON.stringify({ threw: e.message })));
  `,
    env,
  );

  assert.equal(probes.threw, undefined, `the claim probes must not throw: ${probes.threw}`);
  // Pre-fix: true. A claim in its create window read as debris and was broken under its holder.
  assert.equal(
    probes.duringWindow,
    false,
    'a claim file that is being written must be honoured, not read as debris and broken',
  );
  assert.equal(probes.overDebris, true, 'an OLD unreadable claim file must still be breakable');

  // (b) The takeover, from a second process, against a claim this one holds and is alive for.
  const signals = tempDir('mcpod-sweep-signals-primitive-');
  const ready = path.join(signals, 'ready');
  const go = path.join(signals, 'go');
  const holder = startChild(
    `
    const fsp = require('fs/promises');
    const claims = require(${CLAIMS});
    (async () => {
      const taken = await claims.acquireDirectoryClaim(
        ${JSON.stringify(staging)}, 'mcpod-plugin-aaaaaaaaaaaa', 'the staging sweep');
      await fsp.writeFile(${JSON.stringify(ready)}, String(process.pid));
      while (!require('fs').existsSync(${JSON.stringify(go)})) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      console.log(JSON.stringify({ taken }));
    })();
  `,
    env,
  );

  let stomp;
  try {
    await waitForFile(ready, holder, 'the live claim to be taken');
    stomp = runChild(
      `
      const claims = require(${CLAIMS});
      claims
        .acquireDirectoryClaim(${JSON.stringify(staging)}, 'mcpod-plugin-aaaaaaaaaaaa', 'an import', { takeOver: true })
        .then((taken) => console.log(JSON.stringify({ taken })))
        .catch((e) => console.log(JSON.stringify({ threw: e.message })));
    `,
      env,
    );
  } finally {
    fs.writeFileSync(go, 'go');
    await holder.result();
  }

  // Pre-fix: true — and the caller that asked for it then wrote into a directory another process
  // was deleting.
  assert.equal(stomp.taken, false, 'no caller may override a live holder’s claim, whatever options it passes');

  console.log('  ok a claim being taken is honoured, old debris is not, and a live claim cannot be overridden');
}

/**
 * The ordering half of the same defect, through the product rather than the primitive.
 *
 * There must be no instant at which a staging directory exists and nothing says it is live: that
 * window is what let a boot sweep list it, claim it and start deleting while the import that
 * created it was still working. The child records, at the moment of creation, whether the claim
 * file for that name already existed — patching BOTH creation calls, so the assertion is about
 * ordering rather than about which call is used. Pre-fix the directory came from mkdtemp with no
 * claim in place, and this reads false.
 */
async function testStagingDirectoryIsClaimedBeforeItExists() {
  const { env, staging } = freshWorkspace('mcpod-sweep-claim-order-');

  const observed = runChild(
    `
    const fsp = require('fs/promises');
    const fs = require('fs');
    const path = require('path');
    const root = ${JSON.stringify(staging)};
    const seen = [];
    const isStagingName = (name) => name.startsWith('mcpod-plugin-') || name.startsWith('mcpod-remote-');
    const claimExists = (name) => fs.existsSync(path.join(root, '.claims', name + '.claim'));

    const realMkdir = fsp.mkdir;
    fsp.mkdir = async (target, ...rest) => {
      const name = path.basename(String(target));
      if (path.dirname(path.resolve(String(target))) === root && isStagingName(name)) {
        seen.push({ via: 'mkdir', name, claimedAtCreation: claimExists(name) });
      }
      return realMkdir(target, ...rest);
    };
    const realMkdtemp = fsp.mkdtemp;
    fsp.mkdtemp = async (prefix, ...rest) => {
      const created = await realMkdtemp(prefix, ...rest);
      const name = path.basename(String(created));
      if (isStagingName(name)) {
        seen.push({ via: 'mkdtemp', name, claimedAtCreation: claimExists(name) });
      }
      return created;
    };

    const staging = require(${JSON.stringify(STAGING_MODULE)});
    (async () => {
      const directory = await staging.createStagingDir('mcpod-plugin-');
      console.log(JSON.stringify({ seen, directory, exists: fs.existsSync(directory) }));
    })().catch((e) => console.log(JSON.stringify({ threw: e.message })));
  `,
    env,
  );

  assert.equal(observed.threw, undefined, `createStagingDir must succeed: ${observed.threw}`);
  assert.equal(observed.exists, true, 'the staging directory must actually have been created');
  assert.equal(observed.seen.length, 1, `exactly one staging directory must be created, saw ${observed.seen.length}`);
  // Pre-fix: false, via mkdtemp — the directory was visible to a sweep before anything claimed it.
  assert.equal(
    observed.seen[0].claimedAtCreation,
    true,
    'a staging directory must be claimed BEFORE it exists, or a sweep can see it unclaimed',
  );
  assert.equal(
    fs.existsSync(path.join(staging, '.claims', `${path.basename(observed.directory)}.claim`)),
    true,
    'the claim must still be held after createStagingDir returns',
  );

  console.log('  ok a staging directory is claimed before it exists, so no sweep can ever see it unclaimed');
}

async function main() {
  try {
    testOrphanedDirectoriesAreReclaimed();
    testInstalledPluginsAreNotTouched();
    testPoisonedExtractionPathIsRefused();
    testUpdateReclaimsTheSupersededVersion();
    await testStagingSweepDoesNotDestroyALiveImport();
    await testUninstallReclaimCannotDeleteAConcurrentInstall();
    await testStaleClaimsDoNotWedgeTheSweep();
    await testAClaimIsJudgedByItsHolder();
    testTheValidatorMakesItsOwnDirectory();
    await testDeferredUpdateReclaimIsNotAStrand();
    await testAClaimThatCannotBeWrittenDoesNotFailTheBoot();
    await testTheClaimIsHonouredWhileItIsBeingTaken();
    await testStagingDirectoryIsClaimedBeforeItExists();
    console.log('PASS test_install_root_sweep');
  } finally {
    cleanupTempDirs();
  }
}

main().catch((error) => {
  console.error('FAIL test_install_root_sweep');
  console.error(error);
  process.exit(1);
});
