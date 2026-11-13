'use strict';

// AN INSTALLED PLUGIN TREE MAY NOT CONTAIN A SYMBOLIC LINK, and this suite drives the real
// install() to prove it rather than reading the copy loop's source.
//
// WHY THE PROPERTY MATTERS. `--allow-fs-read` matches the requested path lexically — Node resolves
// neither the pattern nor the path. So a symlink anywhere inside a granted subtree is a read grant
// on whatever it points at, while the same file at its real path is refused. That is measured, not
// argued: testing/test_sandbox_grant_reachability.js reads a file through a link out of a granted
// directory and is denied the same bytes at their true location. `link -> /` inside such a
// directory therefore yields /etc/passwd, the plugin database and /proc/<ppid>/environ. No grant
// computation can prevent it, because the permission model never sees the link. A tree assembled
// from somebody else's bytes can therefore only be granted as a subtree if no link can get into it,
// and copyDirectory in src/plugins/plugin-manager.ts is where that is decided.
//
// AT WHAT ALTITUDE, because the tree in question has no sandbox tenant today and saying otherwise
// would be worse than saying nothing. copyDirectory writes plugins/.installed/<id>; resolvePluginTier
// refuses to route a non-builtin at all, and every tree the shared tier's computed grants name is
// either first-party or a package manager's own output — dist-ts/src and plugins/src/<name> on one
// side, whatever is granted under node_modules on the other. So this refusal (a) is the precondition
// src/plugins/manifest-identity.ts states out loud for its containment guard, today, and (b) is what
// makes granting an installed tree as a subtree a change somebody could later make —
// docs/adr/ADR-installed-plugin-containment.md (option C) rejects that alternative on exactly this
// ground. It is not the filesystem boundary of a tier that does not grant this tree.
//
// WHAT THIS REPLACES. That invariant was pinned STRUCTURALLY — a regex over the copy loop's source
// asserting it had no symlink branch — because copyDirectory is not exported and driving it end to
// end was out of scope where the assertion lived. The echo that remains in the reachability suite
// reads plugin-manager.TS, so it cannot see two things this suite can: whether the throw survives
// its CALL SITE (a `try { await copyDirectory(...) } catch {}` in performInstall leaves the echo
// green and refuses nothing — measured), and whether the source is what actually RAN, since dist-ts
// is. It also cannot tell a dropped symlink from a copied one, and copying is the dangerous case,
// because a plain copy follows the link. This suite owns the property end to end.
//
// WHY THE LINK IS PLANTED WHERE IT IS, which is the only unobvious thing in this file. An ARCHIVE
// cannot deliver a symlink today: the mcpod-dist-v2 classifier refuses an entry whose external
// attributes say S_IFLNK (NOT_REGULAR_FILE, testing/test_dist_hash_v2_parity.js) before anything is
// extracted, adm-zip would in any case write it as a regular file holding the target text (pinned
// by testSymlinkEntryIsNotMaterialised in testing/test_plugin_security.js), and none of the eleven
// committed builtins declares one. A
// DIRECTORY install never reaches the copy at all — it has no bundle bytes, so its own directory is
// recorded rather than copied. What is left, and what this suite reproduces, is a link that appears
// in the staging tree BETWEEN extraction and the copy: the same cross-process window
// src/plugins/directory-claims.ts documents, in which install() has no concurrency control of any
// kind and other processes write into these roots. Patching fs/promises.readdir in the child is how
// that plant is made deterministic instead of timed — the same technique, and the same
// justification, as the mid-copy pause in testing/test_install_root_sweep.js. The readdir the copy
// loop then consumes is the real one, the link on disk is a real link, and every other step of the
// install is untouched.
//
// EVERY PROBE HAS A CONTROL. Test 3 installs the identical fixture through the identical harness
// with the plant disarmed and asserts the whole file list lands, so a refusal that came from a
// broken fixture rather than from the link cannot pass this suite. Tests 1 and 2 also report the
// path they planted, which is asserted to be inside the staging root — a plant that silently did
// nothing would make them vacuous.
//
// BINDS NOTHING. Short-lived child processes, a temp workspace per test, no port, no network.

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

/** The canary the link points at. If these bytes ever land in the install root, the copy followed it. */
const CANARY = 'SYNTHETIC-CANARY-8f2b1c-DO-NOT-COPY-ME\n';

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

/**
 * Every entry under root, as `<relative path>` plus what kind of thing it is. Symlinks are NOT
 * followed.
 *
 * The kind comes from lstat, never from the readdir dirent, for the same reason copyDirectory reads
 * lstat: a Dirent carries the directory entry's `d_type`, and a filesystem that emulates symlinks
 * inside a regular file (CIFS/SMB with `mfsymlinks`, which is what this repository is developed on)
 * answers DT_REG for a real link. This walk asked the dirent once, and on such a mount it classified
 * a planted link as a plain file — the symlink assertion below went blind and only the canary read
 * caught the failure. An assertion that cannot see the thing it names is not an assertion.
 */
function walkTree(root) {
  const found = [];
  if (!fs.existsSync(root)) return found;
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      const rel = path.relative(root, full);
      const kind = fs.lstatSync(full);
      if (kind.isSymbolicLink()) {
        found.push({ rel, kind: 'symlink', target: fs.readlinkSync(full) });
        continue;
      }
      if (kind.isDirectory()) {
        found.push({ rel, kind: 'directory' });
        walk(full);
        continue;
      }
      found.push({ rel, kind: 'file' });
    }
  })(root);
  return found.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
}

// --- fixture ----------------------------------------------------------------------------------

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

/** The complete installed tree of the fixture below, when nothing goes wrong. Asserted by name. */
const EXPECTED_INSTALLED_TREE = [
  { rel: 'dist', kind: 'directory' },
  { rel: 'dist/index.js', kind: 'file' },
  { rel: 'dist/sub', kind: 'directory' },
  { rel: 'dist/sub/util.js', kind: 'file' },
  { rel: 'mcp-plugin.json', kind: 'file' },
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
const FIXTURE_KEY_ID = 'symlink-fixture-key';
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

// WITHOUT SIGNING, THIS SUITE GOES DORMANT RATHER THAN RED, which is the interesting part. The
// signature gate refuses before copyDirectory's readdir runs, and readdir is what the fixture
// hooks to plant the link — so an unsigned fixture never arms the probe at all. The suite caught
// that itself, via its own liveness guard ("the fixture must have planted a link inside the
// staging root, it planted null"). Signing restores the probe; weakening that guard would have
// hidden it.
/** An ARCHIVE, so install() copies it into the install root — the path this suite is about. */
function bundleFile(name, version = '1.0.0') {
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
  const zip = buildRawZip([
    ...DIST_FILES.map((file) => ({ name: `dist/${file.rel}`, content: file.content })),
    { name: 'mcp-plugin.json', content: JSON.stringify(manifest) },
  ]);
  const file = path.join(tempDir('mcpod-symlink-fixture-'), `${name}-${version}.zip`);
  fs.writeFileSync(file, zip);
  return file;
}

function freshWorkspace(prefix) {
  const workspace = tempDir(prefix);
  const dataDir = path.join(workspace, 'data');
  const pluginsRoot = path.join(workspace, 'plugins');
  const staging = path.join(workspace, 'staging');
  const outside = path.join(workspace, 'outside');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(pluginsRoot, { recursive: true });
  fs.mkdirSync(staging, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  // What the planted link points at. A real file with unmistakable bytes, so "the copy followed
  // the link" is a thing this suite can SEE rather than infer from the link's absence.
  fs.writeFileSync(path.join(outside, 'canary.txt'), CANARY);

  return {
    workspace,
    staging,
    canary: path.join(outside, 'canary.txt'),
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
    // Trust this run's fixture key, in the database the env lines above just named. It runs
    // BEFORE the child installs its readdir hook, so it cannot perturb the dirReads count the
    // plant is keyed off.
    `\ntry { const db = require(${DB}); ${TRUST_FIXTURE_KEY_JS} } catch (error) {
       if (!/UNIQUE constraint|PRIMARY KEY/i.test(String(error && error.message))) throw error;
     }\n`
  );
}

/**
 * Install `bundlePath` in a child with its own DB and plugins root, planting a symlink named
 * `link_out` into the Nth directory the copy loop reads. `plantAt: 0` disarms the plant entirely
 * and is the control.
 *
 * The patch wraps ONLY the withFileTypes form of fs/promises.readdir, which in an install is
 * copyDirectory's own read and nothing else's (directory-claims and the staging sweep read without
 * dirents, extraction is synchronous). The link is created BEFORE the real readdir runs, so the
 * entry the loop iterates is a genuine Dirent for a genuine symlink.
 */
function runInstall(bundlePath, env, { plantAt, linkTarget }) {
  const script = `
    const fsp = require('fs/promises');
    const realReaddir = fsp.readdir;
    let dirReads = 0;
    let planted = null;
    let plantedIsLink = null;
    fsp.readdir = async (dir, options) => {
      if (options && options.withFileTypes) {
        dirReads += 1;
        if (dirReads === ${JSON.stringify(plantAt)}) {
          planted = require('path').join(dir, 'link_out');
          require('fs').symlinkSync(${JSON.stringify(linkTarget)}, planted);
          // Verified HERE, while the staging tree still exists: install() releases it on every
          // path, so by the time the parent looks the link is gone with the directory.
          plantedIsLink = require('fs').lstatSync(planted).isSymbolicLink();
        }
      }
      return realReaddir(dir, options);
    };
    const pm = require(${PM});
    pm.install(${JSON.stringify(bundlePath)}, { actor: 'symlink_refusal' })
      .then((r) => console.log(JSON.stringify({ ok: true, pluginId: r.pluginId, planted, plantedIsLink, dirReads })))
      .catch((e) => console.log(JSON.stringify({ ok: false, error: e.message, planted, plantedIsLink, dirReads })));
  `;
  const out = execFileSync(process.execPath, ['-e', `${preamble(env)}\n${script}`], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(out.trim().split('\n').pop());
}

/**
 * Assert nothing of the link survived the install, and that the install said so.
 *
 * THE ORDER OF THESE IS DELIBERATE. The tree assertions come FIRST because they are the security
 * property and the refusal is only the mechanism: an edit that "preserves" links by copying them
 * still refuses nothing and still passes an is-it-refused check placed first, while it fails here
 * — fs.copyFile FOLLOWS a symlink, so what such an edit puts in the granted tree is not a link at
 * all, it is the TARGET'S BYTES under an innocuous name. That is what the canary is for, and
 * putting the cheap refusal check ahead of it would make it unreachable in exactly the case it
 * exists to catch.
 */
function assertRefusedAndClean(result, fixture, where) {
  assert.ok(
    typeof result.planted === 'string' && result.planted.startsWith(fixture.staging + path.sep),
    `the fixture must have planted a link inside the staging root, it planted ${result.planted}`,
  );
  assert.equal(result.plantedIsLink, true, 'the plant must really have been a symlink on disk when the copy read it');

  const installed = walkTree(fixture.installRoot);
  // The two halves of "nothing of the link survived", and they catch DIFFERENT edits: a copy that
  // FOLLOWS the link is caught by the first, because what lands is a regular file holding the
  // target's bytes; a copy that RECREATES the link is caught only by the second.
  for (const entry of installed) {
    if (entry.kind !== 'file') continue;
    const body = fs.readFileSync(path.join(fixture.installRoot, entry.rel), 'utf8');
    assert.ok(!body.includes(CANARY.trim()), `the canary's bytes were copied into the install root at ${entry.rel}`);
  }
  const links = installed.filter((entry) => entry.kind === 'symlink');
  assert.deepEqual(links, [], `no symlink may exist under the install root: ${JSON.stringify(links)}`);

  assert.equal(result.ok, false, `the install must be refused when a symlink is in the ${where}, it succeeded`);
  assert.match(
    result.error,
    /Refusing to install plugin bundle: symbolic link at /,
    `the refusal must name itself and the link: ${result.error}`,
  );
}

// ---------------------------------------------------------------------------------------------
// 1. A link in the bundle ROOT. The first directory the copy loop reads.
// ---------------------------------------------------------------------------------------------

function testSymlinkInBundleRootIsRefused() {
  const fixture = freshWorkspace('mcpod-symlink-root-');
  const result = runInstall(bundleFile('symlink-root-probe'), fixture.env, {
    plantAt: 1,
    linkTarget: fixture.canary,
  });

  assertRefusedAndClean(result, fixture, 'bundle root');
  console.log('  ok a symlink in the bundle root refuses the install and nothing of it reaches the install root');
}

// ---------------------------------------------------------------------------------------------
// 2. A link one directory DOWN, so the refusal is proved to hold inside the recursion and not
//    merely at the top of it. Copying has already begun when this one is met.
// ---------------------------------------------------------------------------------------------

function testSymlinkInNestedDirectoryIsRefused() {
  const fixture = freshWorkspace('mcpod-symlink-nested-');
  // Read 2 is `dist`: it is the only directory at the bundle root, so the loop recurses into it on
  // whichever iteration reaches it, and no other withFileTypes read happens in between.
  const result = runInstall(bundleFile('symlink-nested-probe'), fixture.env, {
    plantAt: 2,
    linkTarget: fixture.canary,
  });

  assert.ok(
    result.planted.endsWith(path.join('dist', 'link_out')),
    `expected the plant in dist/, got ${result.planted}`,
  );
  assertRefusedAndClean(result, fixture, 'dist directory');
  console.log('  ok a symlink one directory down refuses the install too — the refusal is inside the recursion');
}

// ---------------------------------------------------------------------------------------------
// 3. THE CONTROL. The same fixture, the same harness, the plant disarmed.
// ---------------------------------------------------------------------------------------------

function testCleanBundleStillInstalls() {
  const fixture = freshWorkspace('mcpod-symlink-control-');
  const result = runInstall(bundleFile('symlink-control-probe'), fixture.env, {
    plantAt: 0,
    linkTarget: fixture.canary,
  });

  assert.equal(result.ok, true, `a bundle with no symlink must still install: ${result.error}`);
  assert.equal(result.pluginId, 'symlink-control-probe@1.0.0');
  assert.equal(result.planted, null, 'the control must plant nothing');
  assert.ok(result.dirReads >= 2, `the copy loop must really have read directories, it read ${result.dirReads}`);
  assert.deepEqual(
    walkTree(path.join(fixture.installRoot, result.pluginId)),
    EXPECTED_INSTALLED_TREE,
    'the whole fixture must land when there is no link to refuse',
  );

  console.log('  ok CONTROL: the identical bundle with no symlink installs, and every file of it lands');
}

// ---------------------------------------------------------------------------------------------

function main() {
  testSymlinkInBundleRootIsRefused();
  testSymlinkInNestedDirectoryIsRefused();
  testCleanBundleStillInstalls();

  console.log('PASS test_plugin_install_symlink_refusal');
}

try {
  main();
  cleanupTempDirs();
} catch (error) {
  cleanupTempDirs();
  console.error(error);
  process.exit(1);
}
