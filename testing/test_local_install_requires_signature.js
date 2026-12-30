'use strict';

// A LOCAL-PATH INSTALL IS SIGNATURE-CHECKED AND NO ENVIRONMENT VARIABLE RE-OPENS IT — AND THE ONE
// THING THE ENVIRONMENT STILL DECIDES IS PINNED HERE TOO.
//
// This pins the SHIPPED DEFAULT, which is the thing that was actually broken. Until this change
// `requireSignatures` was false for a local source unless REQUIRE_SIGNATURES / PLUGIN_REQUIRE_SIGNED
// was set, and .env.example, scripts/server.env.template and docs/ENVIRONMENT_VARIABLES.md all
// shipped it off — so the control was off on every deployment that had never heard of the flag.
// `source` on mcp_od_registry_install and mcp_od_store_install is an unvalidated string, and an
// installed bundle runs in the host tier, so that was arbitrary code execution behind a default.
//
// WHY IT IS NOT WRITTEN LIKE test_typed_policy_enforcements.js's 'required signatures reject
// unsigned install'. That case sets REQUIRE_SIGNATURES='true' first, so it exercises the code path
// and says nothing about what a deployment that never set it does — which is exactly the question.
// The local-path cases below run with the signature environment REMOVED from the child, and assert
// inside the child that it really was removed before drawing any conclusion from a refusal.
//
// THE TWO NAMED CONTROLS ('a signed local bundle still installs', 'a builtin install is still
// exempt') are what stop this passing for any refusal at all — including an install() that had
// simply stopped working — and what would notice the builtin exemption being taken away with it.
// They are green against BOTH the old and the new expression, which is what makes them controls
// rather than part of the probe.
//
// THE NETWORK CASES PIN THE REMAINDER. `unsignedInstallPermitted` is
// `isNetwork && allowUnsignedNetwork && !envRequireSignatures`, and each of those three terms now
// has a case that reddens when — and only when — that term is deleted. MEASURED, all three:
//   drop `!envRequireSignatures` -> only the two REQUIRE_SIGNATURES / PLUGIN_REQUIRE_SIGNED
//     override cases fail (before they existed, the whole tree stayed green — the flag's sole
//     documented remaining effect was held by no assertion at all);
//   drop `allowUnsignedNetwork`  -> only 'an unsigned NETWORK install is refused when no flag is
//     set' fails;
//   drop `isNetwork`             -> only 'no environment variable re-opens an unsigned local-path
//     install' fails.
// A network case has to go over a real socket to mean anything: loadInstallArtifact sets
// `sourceType: 'marketplace'` on the `http(s)://` branch and nowhere else, so a file path cannot
// reach that expression however the environment is set.
//
// Every fixture is synthetic: an ephemeral keypair generated per run, a two-file dist/, names that
// exist nowhere else, and a loopback listener on an ephemeral port that serves only this process.
// No key material, host, address or credential is committed here.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');
const { LOOPBACK_DOWNLOADS } = require('./helpers/loopback_downloads.js');

const REPO_ROOT = path.join(__dirname, '..');
const PM = path.join(REPO_ROOT, 'dist-ts/src/plugins/plugin-manager.js');
const DB = path.join(REPO_ROOT, 'dist-ts/src/plugins/db/plugin-db.js');

const KEY_ID = 'suite-local-signing-key';
const SIGNATURE_ENV = [
  'REQUIRE_SIGNATURES',
  'PLUGIN_REQUIRE_SIGNED',
  'PLUGIN_ALLOW_UNSIGNED_NETWORK',
  'PLUGIN_ALLOW_NETWORK_AUTOACTIVATE',
];

let failures = 0;
function check(label, fn) {
  try {
    fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// mcpod-dist-v2, by the core itself (testing/helpers/dist_hash_v2.js). This suite used to restate
// the retired v1 digest inline, "so a fixture whose hash came from the same module the install path
// uses could not agree with a broken implementation". That check now lives in ONE place:
// testing/test_dist_hash_v2_parity.js holds the core to the shared fixture, whose digests were
// computed outside this repository.
const distHashV2 = require('./helpers/dist_hash_v2.js');

function computeDistHash(distDir) {
  return distHashV2.distHashOf(distDir);
}

const ENTRY_SOURCE = 'module.exports.createPlugin = async () => {};\n';

function buildManifest(name, distHash, signatures) {
  const manifest = {
    manifestVersion: '2',
    name,
    version: '1.0.0',
    description: 'local-path signature policy fixture',
    entry: 'dist/index.js',
    dist: { hash: distHash },
    capabilities: { tools: [], resources: [], prompts: [] },
  };
  if (signatures) manifest.signatures = signatures;
  return manifest;
}

function buildDirectoryBundle(root, name, sign) {
  const distDir = path.join(root, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.js'), ENTRY_SOURCE);
  const distHash = computeDistHash(distDir);
  const manifest = buildManifest(name, distHash, sign ? [sign(distHash)] : undefined);
  fs.writeFileSync(path.join(root, 'mcp-plugin.json'), JSON.stringify(manifest, null, 2));
  return { source: root, distHash, id: `${name}@1.0.0` };
}

function buildArchiveBundle(dir, name) {
  const entry = Buffer.from(ENTRY_SOURCE, 'utf8');
  const distHash = distHashV2.distHashOfFiles([{ path: 'index.js', content: entry }]);
  const zip = new AdmZip();
  zip.addFile('dist/index.js', entry);
  zip.addFile('mcp-plugin.json', Buffer.from(JSON.stringify(buildManifest(name, distHash), null, 2), 'utf8'));
  const file = path.join(dir, 'plugin.zip');
  zip.writeZip(file);
  return { source: file, distHash, id: `${name}@1.0.0` };
}

// One case = one child process. PLUGINS_ROOT and PLUGIN_DB_PATH are read into module-level consts
// at require() time (plugin-manager.ts, plugin-db.ts), so a fresh process is the only way to give
// a case its own roots — and it is also what lets the case DECLARE its whole environment rather
// than inherit a developer's.
//
// `network: true` serves the bundle over loopback on an ephemeral port and installs from that URL
// instead of from the path. That is not decoration: `isNetwork` is
// `sourceType === 'marketplace' && sourceUrl !== null`, and loadInstallArtifact sets
// `sourceType: 'marketplace'` on exactly one branch — an `http(s)://` source. A file path CANNOT
// reach the PLUGIN_ALLOW_UNSIGNED_NETWORK expression at all, so the network cases below have to
// really go over a socket or they are testing the local branch again under a different name. The
// server lives in the CHILD, because execFileSync blocks this process's event loop and a server
// started here could never answer.
function runInstall({ source, env = {}, options = {}, network = false }) {
  const workspace = tmpDir('mcpod-localsig-run-');
  const dataDir = path.join(workspace, 'data');
  const pluginsRoot = path.join(workspace, 'plugins');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(pluginsRoot, { recursive: true });

  const childEnv = { ...process.env, ...LOOPBACK_DOWNLOADS };
  for (const name of SIGNATURE_ENV) delete childEnv[name];
  Object.assign(childEnv, env);
  delete childEnv.__SIGN_WITH_TRUSTED_KEY;
  childEnv.DATA_DIR = dataDir;
  childEnv.PLUGIN_DB_PATH = path.join(dataDir, 'plugin_store.db');
  childEnv.PLUGINS_ROOT = pluginsRoot;

  const script = `
    const pm = require(${JSON.stringify(PM)});
    const db = require(${JSON.stringify(DB)});
    const observedEnv = {};
    for (const n of ${JSON.stringify(SIGNATURE_ENV)}) observedEnv[n] = process.env[n] ?? null;
    ${
      env.__SIGN_WITH_TRUSTED_KEY
        ? `db.insertTrustedKey({
             id: ${JSON.stringify(KEY_ID)},
             key_type: 'enterprise',
             algorithm: 'Ed25519',
             public_key_pem: ${JSON.stringify(env.__SIGN_WITH_TRUSTED_KEY)},
             owner: 'local signature policy suite',
             enterprise_id: null,
             added_at: new Date().toISOString(),
             added_by: 'suite',
           });`
        : ''
    }
    // installSource is REPORTED, not assumed. It is the only evidence available on the refusal
    // path that the case really went over the network branch — a refused install leaves no row to
    // read a source_type off, so without this a network case that silently degraded to a local
    // path would look exactly like a passing one.
    function go(installSource, done) {
      pm.install(installSource, ${JSON.stringify(options)})
        .then((r) => {
          const row = db.getPlugin(r.pluginId);
          console.log('RESULT' + JSON.stringify({
            ok: true, observedEnv, installSource, pluginId: r.pluginId,
            signatureVerified: r.signatureVerified,
            rows: db.getAllPlugins().length,
            rowSignatureVerified: row ? row.signature_verified : null,
            rowSignerKeyId: row ? row.signer_key_id : null,
            rowIsBuiltin: row ? row.is_builtin : null,
            rowSourceType: row ? row.source_type : null,
          }));
          done();
        })
        .catch((e) => {
          console.log('RESULT' + JSON.stringify({
            ok: false, observedEnv, installSource, error: e.message, rows: db.getAllPlugins().length,
          }));
          done();
        });
    }
    ${
      network
        ? `const http = require('node:http');
    const bytes = require('node:fs').readFileSync(${JSON.stringify(source)});
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/zip', 'content-length': bytes.length });
      res.end(bytes);
    });
    // Port 0 on loopback: no fixed port to collide with, and nothing leaves the machine.
    server.listen(0, '127.0.0.1', () => {
      go('http://127.0.0.1:' + server.address().port + '/plugin.zip', () => server.close());
    });`
        : `go(${JSON.stringify(source)}, () => {});`
    }
  `;
  const out = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', cwd: REPO_ROOT, env: childEnv });
  const line = out.split('\n').find((l) => l.startsWith('RESULT'));
  assert.ok(line, `child produced no RESULT line. Output was:\n${out}`);
  return { ...JSON.parse(line.slice('RESULT'.length)), pluginsRoot };
}

function main() {
  const signedKeys = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = signedKeys.publicKey.export({ type: 'spki', format: 'pem' });
  const signFor = (distHash) => ({
    alg: 'Ed25519',
    keyId: KEY_ID,
    signature: crypto.sign(null, Buffer.from(distHash, 'utf8'), signedKeys.privateKey).toString('base64'),
  });

  const fixtures = tmpDir('mcpod-localsig-fixtures-');
  const zipDir = path.join(fixtures, 'zip');
  fs.mkdirSync(zipDir, { recursive: true });
  const unsignedDir = buildDirectoryBundle(path.join(fixtures, 'unsigned-dir'), 'unsigned-local-dir');
  const unsignedZip = buildArchiveBundle(zipDir, 'unsigned-local-zip');
  const netZipDir = path.join(fixtures, 'zip-network');
  fs.mkdirSync(netZipDir, { recursive: true });
  const unsignedNetworkZip = buildArchiveBundle(netZipDir, 'unsigned-network-zip');
  const signedDir = buildDirectoryBundle(path.join(fixtures, 'signed-dir'), 'signed-local-dir', signFor);
  // Unsigned and outside <app>/plugins/src. The isBuiltin flag does not make it exempt: install()
  // refuses the flag for any source but a built-in's own directory.
  const builtinDir = buildDirectoryBundle(path.join(fixtures, 'builtin-dir'), 'builtin-local-dir');
  // A real built-in: the directory bootstrapBuiltinPlugins installs from.
  const realBuiltinSource = path.join(REPO_ROOT, 'plugins', 'src', 'prompts');

  // The signed control differs from the unsigned probe in the SIGNATURE and nothing else. Without
  // this, a control that passed for some unrelated reason would still look like a control.
  check('the signed control and the unsigned probe carry the same dist payload', () => {
    assert.equal(signedDir.distHash, unsignedDir.distHash, 'the two fixtures must hash identically');
  });

  check('unsigned local directory install is refused with no signature env set', () => {
    const r = runInstall({ source: unsignedDir.source });
    assert.deepEqual(
      r.observedEnv,
      {
        REQUIRE_SIGNATURES: null,
        PLUGIN_REQUIRE_SIGNED: null,
        PLUGIN_ALLOW_UNSIGNED_NETWORK: null,
        PLUGIN_ALLOW_NETWORK_AUTOACTIVATE: null,
      },
      'the case must run with the signature environment genuinely unset',
    );
    assert.equal(r.ok, false, 'an unsigned local-path install must be refused');
    assert.match(r.error, /^Signature verification failed for plugin unsigned-local-dir@1\.0\.0:/);
    assert.equal(r.rows, 0, 'a refused install must leave no plugins row');
  });

  // A second, independent branch of loadInstallArtifact. Closing one is not closing both.
  check('unsigned local archive install is refused with no signature env set', () => {
    const r = runInstall({ source: unsignedZip.source });
    assert.equal(r.ok, false, 'an unsigned local .zip install must be refused');
    assert.match(r.error, /^Signature verification failed for plugin unsigned-local-zip@1\.0\.0:/);
    assert.equal(r.rows, 0, 'a refused install must leave no plugins row');
    assert.equal(
      fs.existsSync(path.join(r.pluginsRoot, '.installed', unsignedZip.id)),
      false,
      'a refused archive install must not leave bytes under the install root',
    );
  });

  // The shipped default spelled out, plus every opt-out an operator could reach for.
  check('no environment variable re-opens an unsigned local-path install', () => {
    const r = runInstall({
      source: unsignedDir.source,
      env: {
        REQUIRE_SIGNATURES: 'false',
        PLUGIN_REQUIRE_SIGNED: 'false',
        PLUGIN_ALLOW_UNSIGNED_NETWORK: 'true',
        PLUGIN_ALLOW_NETWORK_AUTOACTIVATE: 'true',
      },
    });
    assert.equal(r.ok, false, 'the most permissive environment must still refuse a local unsigned install');
    assert.match(r.error, /^Signature verification failed for plugin unsigned-local-dir@1\.0\.0:/);
    assert.equal(r.rows, 0, 'a refused install must leave no plugins row');
  });

  check('CONTROL: a signed local bundle still installs with no signature env set', () => {
    const r = runInstall({ source: signedDir.source, env: { __SIGN_WITH_TRUSTED_KEY: publicKeyPem } });
    assert.equal(r.ok, true, `a trusted-key-signed local install must succeed; got: ${r.error}`);
    assert.equal(r.signatureVerified, true, 'the install result must report the signature as verified');
    assert.equal(r.rows, 1, 'the signed install must leave exactly one plugins row');
    assert.equal(r.rowSignatureVerified, 1, 'the row must record the verification');
    assert.equal(r.rowSignerKeyId, KEY_ID, 'the row must record the signing key');
  });

  // ── THE ONE THING REQUIRE_SIGNATURES STILL DOES ────────────────────────────────────────
  //
  // After the change above, `REQUIRE_SIGNATURES` / `PLUGIN_REQUIRE_SIGNED` has exactly one
  // remaining effect: it overrides `PLUGIN_ALLOW_UNSIGNED_NETWORK` on a NETWORK install. Nothing
  // asserted that. MEASURED, before these cases existed: deleting `&& !envRequireSignatures` from
  // `unsignedInstallPermitted` in src/plugins/plugin-manager.ts makes BOTH flags completely inert
  // and every suite in the tree still passes — while .env.example, scripts/server.env.template and
  // docs/ENVIRONMENT_VARIABLES.md all now describe that override as the flag's sole purpose. Three
  // shipped files documenting behaviour nothing pinned.
  //
  // These three cases are one probe and one control, and they only mean anything together:
  //   - the CONTROL establishes that the network branch is genuinely refusing by default, so that
  //     "permitted" below is a real change of outcome rather than a check that never ran;
  //   - the PROBE establishes PLUGIN_ALLOW_UNSIGNED_NETWORK opens it;
  //   - the ASSERTION establishes REQUIRE_SIGNATURES shuts it again over the top.
  // Delete the `&& !envRequireSignatures` term and only the third reddens, which is exactly the
  // discrimination that was missing. The three differ in the ENVIRONMENT and in nothing else —
  // same bundle, same URL shape, same options.
  check('CONTROL: an unsigned NETWORK install is refused when no flag is set', () => {
    const r = runInstall({ source: unsignedNetworkZip.source, network: true });
    assert.deepEqual(
      r.observedEnv,
      {
        REQUIRE_SIGNATURES: null,
        PLUGIN_REQUIRE_SIGNED: null,
        PLUGIN_ALLOW_UNSIGNED_NETWORK: null,
        PLUGIN_ALLOW_NETWORK_AUTOACTIVATE: null,
      },
      'the case must run with the signature environment genuinely unset',
    );
    assert.match(
      r.installSource,
      /^http:\/\/127\.0\.0\.1:\d+\//,
      'this case is worthless unless the install really went over the network branch',
    );
    assert.equal(r.ok, false, 'an unsigned network install must be refused when nothing opted out');
    assert.match(r.error, /^Signature verification failed for plugin unsigned-network-zip@1\.0\.0:/);
    assert.equal(r.rows, 0, 'a refused install must leave no plugins row');
  });

  check('PLUGIN_ALLOW_UNSIGNED_NETWORK permits an unsigned NETWORK install', () => {
    const r = runInstall({
      source: unsignedNetworkZip.source,
      network: true,
      env: { PLUGIN_ALLOW_UNSIGNED_NETWORK: 'true' },
    });
    assert.equal(r.observedEnv.PLUGIN_ALLOW_UNSIGNED_NETWORK, 'true', 'the opt-out must really be set');
    assert.equal(r.observedEnv.REQUIRE_SIGNATURES, null, 'and REQUIRE_SIGNATURES must really be unset');
    assert.equal(r.observedEnv.PLUGIN_REQUIRE_SIGNED, null, 'and PLUGIN_REQUIRE_SIGNED must really be unset');
    assert.equal(r.ok, true, `PLUGIN_ALLOW_UNSIGNED_NETWORK must permit this install; got: ${r.error}`);
    // The install path this case claims to have taken, read back off the row rather than assumed.
    // `isNetwork` is `sourceType === 'marketplace' && sourceUrl !== null`; anything else here and
    // the case proved something about the local branch.
    assert.equal(r.rowSourceType, 'marketplace', 'the row must record a marketplace (network) source');
    assert.equal(r.signatureVerified, false, 'the point of this case is that it installed UNSIGNED');
    assert.equal(r.rows, 1, 'the permitted install must leave exactly one plugins row');
  });

  check('REQUIRE_SIGNATURES overrides PLUGIN_ALLOW_UNSIGNED_NETWORK and refuses the SAME install', () => {
    const r = runInstall({
      source: unsignedNetworkZip.source,
      network: true,
      env: { PLUGIN_ALLOW_UNSIGNED_NETWORK: 'true', REQUIRE_SIGNATURES: 'true' },
    });
    assert.equal(r.observedEnv.PLUGIN_ALLOW_UNSIGNED_NETWORK, 'true', 'the opt-out must still be set');
    assert.equal(r.observedEnv.REQUIRE_SIGNATURES, 'true', 'and the override must really be set');
    assert.match(r.installSource, /^http:\/\/127\.0\.0\.1:\d+\//, 'still the network branch');
    assert.equal(r.ok, false, 'REQUIRE_SIGNATURES must override PLUGIN_ALLOW_UNSIGNED_NETWORK');
    assert.match(r.error, /^Signature verification failed for plugin unsigned-network-zip@1\.0\.0:/);
    assert.equal(r.rows, 0, 'a refused install must leave no plugins row');
  });

  // BOTH SPELLINGS, because docs/ENVIRONMENT_VARIABLES.md documents both and the code ORs them.
  // Pinning only REQUIRE_SIGNATURES would leave half the documented override unasserted, and a
  // change that dropped the PLUGIN_REQUIRE_SIGNED term would go green.
  check('PLUGIN_REQUIRE_SIGNED is the same override under its other name', () => {
    const r = runInstall({
      source: unsignedNetworkZip.source,
      network: true,
      env: { PLUGIN_ALLOW_UNSIGNED_NETWORK: 'true', PLUGIN_REQUIRE_SIGNED: '1' },
    });
    assert.equal(r.observedEnv.REQUIRE_SIGNATURES, null, 'the other spelling must be absent');
    assert.equal(r.observedEnv.PLUGIN_REQUIRE_SIGNED, '1', 'this spelling must really be set');
    assert.equal(r.ok, false, 'PLUGIN_REQUIRE_SIGNED must override PLUGIN_ALLOW_UNSIGNED_NETWORK too');
    assert.match(r.error, /^Signature verification failed for plugin unsigned-network-zip@1\.0\.0:/);
    assert.equal(r.rows, 0, 'a refused install must leave no plugins row');
  });

  check('CONTROL: a builtin install is still exempt from the local-path signature check', () => {
    const r = runInstall({ source: realBuiltinSource, options: { isBuiltin: true, actor: 'suite' } });
    assert.equal(r.ok, true, `a builtin install must not be signature-checked; got: ${r.error}`);
    assert.equal(r.rows, 1, 'the builtin install must leave exactly one plugins row');
    assert.equal(r.rowIsBuiltin, 1, 'the row must be marked builtin');
  });

  check('an unsigned directory flagged isBuiltin from outside plugins/src is refused', () => {
    const r = runInstall({ source: builtinDir.source, options: { isBuiltin: true, actor: 'suite' } });
    assert.equal(r.ok, false, 'the isBuiltin flag must not exempt a directory outside the built-in source root');
    assert.match(r.error, /must come from the built-in's own directory under the built-in source root/);
    assert.equal(r.rows, 0, 'a refused install must leave no plugins row');
  });

  if (failures > 0) {
    console.error(`FAIL test_local_install_requires_signature (${failures} failure(s))`);
    process.exit(1);
  }
  console.log('PASS test_local_install_requires_signature');
}

main();
