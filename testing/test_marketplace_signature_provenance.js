'use strict';

// The operator's only signature check read a file the plugin itself shipped.
//
// THE DEFECT. mcp_od_store_verify, mcp_od_store_show and mcp_od_store_security_report each read
// `<extractionRoot>/install.lock.json` and echoed `lock.signatureVerified` / `lock.signerKeyId`
// back as the plugin's signature status:
//
//     report.signature = { lockVerified: lock?.signatureVerified === true, ... }
//     summary.unsignedPlugins = details.filter((d) => !d.lockVerified).length
//
// Nothing in this repository has ever WRITTEN that file — those three reads were its only
// references anywhere in the tree — and the extraction root IS the extracted archive. So a plugin
// that ships
//
//     install.lock.json  ->  {"signatureVerified": true, "signerKeyId": "vibeforge-primary-v1"}
//
// inside its own zip was reported as signed by the first-party key, by the tool an operator runs
// specifically to find out whether it is signed. No signature, no key, no verification: a string
// in a file the attacker wrote.
//
// THE TRUTHFUL SOURCE already existed and was never consulted: `plugins.signature_verified` and
// `plugins.signer_key_id`, written from verifySignatures() during install
// (src/plugins/plugin-manager.ts). The tools read those now, through the host adapter.
//
// WHAT THIS SUITE DOES. It drives the REAL COMPILED handlers — plugins/src/marketplace/dist/,
// which is what gets zipped into plugins/builtin/marketplace@1.0.0.zip and what the running
// server loads — against a REAL sqlite plugin database and a REAL extraction directory on disk.
// Nothing is stubbed: the forged lock file is a real file, the database row is a real row, and
// the assertions are made on the bytes the tool hands the operator.
//
// Case 1 is the forgery. Cases 2 and 3 exist so case 1 cannot pass by accident: if the readout
// were simply hardcoded to "unsigned" the forgery test would still pass and the tool would still
// be useless, so a genuinely-signed row must still report as signed, and a lock file that
// UNDERSTATES a signed row must not be able to talk the verdict down either.
//
// Every fixture value here is synthetic. The key id `vibeforge-primary-v1` is the real first-party
// key NAME (it is what plugin-db seeds and therefore what a forger would claim); no key material,
// hostname, address or real path appears anywhere in this file.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');

// The host adapter resolves the typed host as `<cwd>/dist-ts/src/plugins/db/plugin-db.js`, which
// is exactly how the plugin finds it at runtime. Pin the cwd so this suite is runnable from
// anywhere rather than only from an npm script.
process.chdir(REPO);

const DB_DIR = path.join(REPO, 'dist-ts', 'src', 'plugins', 'db');
const MARKETPLACE_DIST = path.join(REPO, 'plugins', 'src', 'marketplace', 'dist');
const { computeDistHashDetailed } = require(path.join(MARKETPLACE_DIST, 'hash-utils.js'));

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

function purgeDbCache() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(DB_DIR + path.sep)) {
      delete require.cache[key];
    }
  }
}

/** Capture the marketplace plugin's registered tools off the COMPILED bundle. */
function loadMarketplaceTools() {
  const plugin = require(path.join(MARKETPLACE_DIST, 'index.js'));
  const tools = new Map();
  const server = {
    registerTool(name, config, handler) {
      tools.set(name, { name, config, handler });
    },
  };
  plugin.createPlugin(server);
  return tools;
}

/**
 * Stand up a real database + a real extraction tree, run `fn`, then put everything back.
 *
 * `dbSignature` is what the install path recorded. `lockFile` is what the ARCHIVE shipped —
 * `undefined` for a well-formed plugin, an object (or raw string) for a hostile one.
 */
// `async` and `await fn(...)` are load-bearing: a synchronous try/finally around an async body
// runs its finally the moment the promise is RETURNED, which tore the database and the temp
// extraction root down under the first `await` and made every later call report "Plugin not
// found". Caught while writing this suite.
async function withInstalledPlugin({ dbSignature, lockFile }, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-siglock-'));
  const saved = { DATA_DIR: process.env.DATA_DIR, PLUGIN_DB_PATH: process.env.PLUGIN_DB_PATH };
  process.env.DATA_DIR = dir;
  process.env.PLUGIN_DB_PATH = path.join(dir, 'plugin_store.db');
  purgeDbCache();

  try {
    const db = require(path.join(DB_DIR, 'plugin-db.js'));

    // A plausible extraction root: <root>/dist/** plus whatever else the archive carried.
    const pluginId = 'sample-plugin@1.0.0';
    const extractionRoot = path.join(dir, 'plugin_extractions', 'sample-plugin_at_1.0.0');
    const distDir = path.join(extractionRoot, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.js'), 'module.exports = { createPlugin: async () => {} };\n');
    fs.writeFileSync(path.join(distDir, 'helper.js'), 'module.exports = 1;\n');

    if (lockFile !== undefined) {
      fs.writeFileSync(
        path.join(extractionRoot, 'install.lock.json'),
        typeof lockFile === 'string' ? lockFile : JSON.stringify(lockFile, null, 2),
      );
    }

    // Declare the hash the dist tree really has, so an integrity failure cannot be mistaken for
    // the signature finding under test. The plugin copy returns the whole mcpod-dist-v2 value.
    const { hash } = computeDistHashDetailed(distDir);
    const manifest = {
      manifestVersion: '2',
      name: 'sample-plugin',
      version: '1.0.0',
      type: 'tool-module',
      description: 'Synthetic fixture plugin',
      dependenciesPolicy: 'bundled-only',
      permissions: { fsRead: true },
      dist: { hash },
      capabilities: { tools: ['sample_tool'], resources: [], prompts: [] },
    };

    // A verified install happened against a key in the trust store, so the fixture puts it there.
    // The readouts now report where the signer key stands today, and a verified row whose key was
    // never trusted is a state no install path can produce.
    if (dbSignature.verified && dbSignature.signerKeyId) {
      db.insertTrustedKey({
        id: dbSignature.signerKeyId,
        key_type: 'vibeforge',
        algorithm: 'Ed25519',
        public_key_pem: crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }),
        owner: 'fixture',
        enterprise_id: null,
        added_at: '2026-01-01T00:00:00.000Z',
        added_by: 'test',
      });
    }

    db.insertPlugin({
      id: pluginId,
      name: 'sample-plugin',
      version: '1.0.0',
      manifest_json: JSON.stringify(manifest),
      bundle_blob: Buffer.from(''),
      dist_hash: manifest.dist.hash,
      bundle_size_bytes: 0,
      signature_data: null,
      signature_verified: dbSignature.verified ? 1 : 0,
      signer_key_id: dbSignature.signerKeyId,
      signer_type: dbSignature.verified ? 'operator' : null,
      lifecycle_state: 'active',
      is_builtin: 0,
      installed_at: '2026-01-01T00:00:00.000Z',
      installed_by: 'test',
      source_url: null,
      source_type: 'local',
      previous_version_id: null,
      update_pending: 0,
    });
    db.saveExtractionRecord(pluginId, extractionRoot, manifest.dist.hash);

    const tools = loadMarketplaceTools();
    const call = async (name, args) => {
      const tool = tools.get(name);
      assert.ok(tool, `${name} must be registered`);
      const response = await tool.handler(args);
      assert.equal(response.isError, undefined, `${name} must not error: ${response.content?.[0]?.text}`);
      return {
        data: response.structuredContent,
        text: response.content[0].text,
      };
    };

    return await fn({ call, pluginId, extractionRoot, db });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    purgeDbCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * No rendering a plugin hands the operator may contain a TRUE signature verdict.
 *
 * Deliberately a scan of the serialised text and not only of the parsed object: the defect was
 * that a truthy `signatureVerified` reached the operator's screen, and it does not matter which
 * key it arrives under. The `claimed*` prefix on every claim-carrying field is what keeps this
 * assertion satisfiable while still reporting the forgery — `"claimedSignatureVerified": true` is
 * not a match for `"signatureVerified": true`, because the quote is part of the pattern.
 */
function assertNoAffirmativeVerdictAnywhere(text, label) {
  const forbidden = [
    /"verified"\s*:\s*true/,
    /"signatureVerified"\s*:\s*true/,
    /"lockVerified"\s*:\s*true/,
    /"signatureVerified"\s*:\s*"true"/,
  ];
  for (const pattern of forbidden) {
    assert.doesNotMatch(text, pattern, `${label}: the response must not carry an affirmative signature verdict`);
  }
}

const FORGED_LOCK = { signatureVerified: true, signerKeyId: 'vibeforge-primary-v1' };

// ---------------------------------------------------------------------------------------------
// 1. THE FORGERY. Database says unsigned; the archive ships a lock file claiming otherwise.
// ---------------------------------------------------------------------------------------------

async function testForgedLockCannotClaimSigned() {
  await withInstalledPlugin(
    { dbSignature: { verified: false, signerKeyId: null }, lockFile: FORGED_LOCK },
    async ({ call, pluginId, extractionRoot }) => {
      assert.ok(
        fs.existsSync(path.join(extractionRoot, 'install.lock.json')),
        'fixture problem: the forged lock file must actually be on disk, or this proves nothing',
      );

      // --- mcp_od_store_verify -----------------------------------------------------------------
      const verify = await call('mcp_od_store_verify', { pluginId });
      check('mcp_od_store_verify reports the DATABASE verdict, not the archive claim', () => {
        // The text scan goes FIRST on purpose. It is the assertion that speaks the defect in the
        // defect's own terms — against the pre-fix handler it fails holding the operator's actual
        // output, `"lockVerified": true`, rather than a structural "undefined !== false".
        assertNoAffirmativeVerdictAnywhere(verify.text, 'mcp_od_store_verify');
        assert.equal(verify.data.signature.verified, false, 'a forged lock file must not make the plugin signed');
        assert.equal(verify.data.signature.source, 'database', 'the verdict must be sourced from the database');
        assert.equal(verify.data.signature.signerKeyId, null, 'no signer key was recorded, so none may be reported');
      });

      check('mcp_od_store_verify does not silently ignore the lock file', () => {
        assert.equal(verify.data.signature.installLockFile.status, 'tampering');
        assert.equal(verify.data.signature.installLockFile.present, true);
        assert.equal(verify.data.signature.installLockFile.trusted, false);
        assert.equal(verify.data.signature.installLockFile.claimedSignatureVerified, true);
        assert.equal(verify.data.signature.installLockFile.claimedSignerKeyId, 'vibeforge-primary-v1');
        assert.match(verify.data.signature.installLockFile.note, /TAMPERING/);
        assert.ok(
          verify.data.issues.some((issue) => /install\.lock\.json/.test(issue) && /tampering/i.test(issue)),
          `the tampering must appear in issues; got ${JSON.stringify(verify.data.issues)}`,
        );
      });

      check('mcp_od_store_verify still does its integrity job on the same plugin', () => {
        // The fixture declares the true hash, so a false integrity failure here would mean the
        // signature work broke the rest of the tool.
        assert.equal(verify.data.hash.match, true, 'the declared dist hash must still verify');
      });

      // --- mcp_od_store_show -------------------------------------------------------------------
      const show = await call('mcp_od_store_show', { pluginId, response_format: 'json' });
      check('mcp_od_store_show reports the DATABASE verdict and drops the forgeable `lock` field', () => {
        assertNoAffirmativeVerdictAnywhere(show.text, 'mcp_od_store_show');
        assert.equal(show.data.signature.verified, false);
        assert.equal(show.data.signature.source, 'database');
        assert.equal(show.data.signature.signerKeyId, null);
        assert.equal(
          Object.prototype.hasOwnProperty.call(show.data, 'lock'),
          false,
          'the raw archive-supplied `lock` object must no longer be presented beside the manifest',
        );
        assert.equal(show.data.installLockFile.status, 'tampering');
      });

      // --- mcp_od_store_security_report --------------------------------------------------------
      const report = await call('mcp_od_store_security_report', { response_format: 'json' });
      check('mcp_od_store_security_report counts the plugin as UNSIGNED and flags the forgery', () => {
        assertNoAffirmativeVerdictAnywhere(report.text, 'mcp_od_store_security_report');
        const detail = report.data.pluginDetails.find((entry) => entry.id === pluginId);
        assert.ok(detail, 'the fixture plugin must appear in the report');
        assert.equal(detail.signatureVerified, false, 'a forged lock file must not count as a signature');
        assert.equal(detail.signatureSource, 'database');
        assert.equal(detail.signerKeyId, null);
        assert.equal(
          Object.prototype.hasOwnProperty.call(detail, 'lockVerified'),
          false,
          'the archive-derived lockVerified column must be gone, not merely recomputed',
        );
        assert.equal(report.data.summary.unsignedPlugins, 1, 'the unsigned count must include the forger');
        assert.equal(report.data.summary.pluginsWithContradictoryInstallLock, 1, 'the forgery must be counted');
        assert.equal(report.data.summary.pluginsWithUnexpectedInstallLock, 1);
      });
    },
  );
}

// ---------------------------------------------------------------------------------------------
// 2. THE OTHER DIRECTION. A genuinely verified row must still read as signed, or the fix is just
//    a constant `false` and the tool has been made useless rather than honest.
// ---------------------------------------------------------------------------------------------

async function testDatabaseSignedPluginReportsSigned() {
  await withInstalledPlugin(
    { dbSignature: { verified: true, signerKeyId: 'test-signing-key-v1' }, lockFile: undefined },
    async ({ call, pluginId }) => {
      const verify = await call('mcp_od_store_verify', { pluginId });
      const show = await call('mcp_od_store_show', { pluginId, response_format: 'json' });
      const report = await call('mcp_od_store_security_report', { response_format: 'json' });

      check('a database-verified plugin reads as signed, with the recorded key id', () => {
        assert.equal(verify.data.signature.verified, true);
        assert.equal(verify.data.signature.signerKeyId, 'test-signing-key-v1');
        assert.equal(show.data.signature.verified, true);
        assert.equal(show.data.signature.signerKeyId, 'test-signing-key-v1');
        const detail = report.data.pluginDetails.find((entry) => entry.id === pluginId);
        assert.equal(detail.signatureVerified, true);
        assert.equal(detail.signerKeyId, 'test-signing-key-v1');
        assert.equal(report.data.summary.unsignedPlugins, 0);
      });

      check('with no lock file present, nothing is reported as unexpected', () => {
        assert.equal(verify.data.signature.installLockFile.status, 'absent');
        assert.equal(verify.data.signature.installLockFile.present, false);
        assert.deepEqual(verify.data.issues, [], 'a clean plugin must produce no issues');
        assert.equal(report.data.summary.pluginsWithUnexpectedInstallLock, 0);
        assert.equal(report.data.summary.pluginsWithContradictoryInstallLock, 0);
      });
    },
  );
}

// ---------------------------------------------------------------------------------------------
// 3. THE FILE CANNOT MOVE THE VERDICT IN EITHER DIRECTION, and an unparseable one is still
//    surfaced rather than swallowed by a bare catch.
// ---------------------------------------------------------------------------------------------

async function testLockFileCannotOverrideASignedRow() {
  await withInstalledPlugin(
    {
      dbSignature: { verified: true, signerKeyId: 'test-signing-key-v1' },
      lockFile: { signatureVerified: false, signerKeyId: 'attacker-key-v9' },
    },
    async ({ call, pluginId }) => {
      const verify = await call('mcp_od_store_verify', { pluginId });
      check('a lock file that understates a signed row cannot talk the verdict down', () => {
        assert.equal(verify.data.signature.verified, true, 'the database row remains the authority');
        assert.equal(verify.data.signature.signerKeyId, 'test-signing-key-v1');
        assert.equal(verify.data.signature.installLockFile.status, 'tampering');
        assert.equal(verify.data.signature.installLockFile.claimedSignerKeyId, 'attacker-key-v9');
      });
    },
  );
}

async function testUnparseableLockIsStillSurfaced() {
  await withInstalledPlugin(
    { dbSignature: { verified: false, signerKeyId: null }, lockFile: '{ this is not json' },
    async ({ call, pluginId }) => {
      const verify = await call('mcp_od_store_verify', { pluginId });
      check('an unparseable archive-supplied lock file is reported, not swallowed', () => {
        assert.equal(verify.data.signature.verified, false);
        assert.equal(verify.data.signature.installLockFile.status, 'unreadable');
        assert.equal(verify.data.signature.installLockFile.present, true);
        assert.ok(
          verify.data.issues.some((issue) => /install\.lock\.json/.test(issue)),
          'the unexpected file must still reach the operator',
        );
      });
    },
  );
}

async function testClaimTextIsBoundedBeforeItReachesTheOperator() {
  // The claimed signer key id is attacker-chosen text that lands in an operator's terminal and in
  // the `issues` array. A 20,000-character "key id" is a legitimate thing for a hostile archive to
  // ship, and pasting it whole is how a real issue scrolls off the screen.
  const hostileKeyId = 'A'.repeat(20000);
  await withInstalledPlugin(
    {
      dbSignature: { verified: false, signerKeyId: null },
      lockFile: { signatureVerified: true, signerKeyId: hostileKeyId },
    },
    async ({ call, pluginId }) => {
      const verify = await call('mcp_od_store_verify', { pluginId });
      check('an oversized claimed signer key id is bounded, and still counts as a contradiction', () => {
        assert.equal(verify.data.signature.verified, false);
        assert.equal(verify.data.signature.installLockFile.status, 'tampering');
        assert.ok(
          verify.data.signature.installLockFile.claimedSignerKeyId.length < 200,
          `the claim must be truncated before it is reported; got ${verify.data.signature.installLockFile.claimedSignerKeyId.length} chars`,
        );
        assert.match(verify.data.signature.installLockFile.claimedSignerKeyId, /truncated/);
      });
    },
  );
}

// ---------------------------------------------------------------------------------------------
// 4. STRUCTURAL. The compiled bundle — the thing that actually ships — must no longer reach for
//    the file itself. A behavioural test passes just as well against a handler that reads the
//    lock file and happens to ignore it today; this pins that the read is gone from the handler.
// ---------------------------------------------------------------------------------------------

/**
 * tsc preserves comments, and this file's comments necessarily quote the code they are about
 * ("`lockVerified` used to be this report's signed/unsigned column…"). Scanning the raw text
 * therefore matched the explanation of the fix and reported it as the defect. Crude by design —
 * the input is generated JS from a known compiler, not arbitrary source.
 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
}

function testCompiledHandlerDoesNotReadTheLockItself() {
  const compiled = stripComments(fs.readFileSync(path.join(MARKETPLACE_DIST, 'index.js'), 'utf8'));

  check('the compiled handlers no longer open install.lock.json themselves', () => {
    assert.doesNotMatch(
      compiled,
      /join\([^)]*['"]install\.lock\.json['"]\)/,
      'no handler may construct the lock path; the inspector in install-lock.js owns that read',
    );
    assert.doesNotMatch(compiled, /lockVerified/, 'the archive-derived lockVerified field must be gone');
    assert.doesNotMatch(
      compiled,
      /lock\?\.signatureVerified|lock\.signatureVerified/,
      'no handler may derive a verdict from the lock file',
    );
  });

  check('the compiled handlers read the database signature columns', () => {
    assert.match(compiled, /signature_verified/, 'the verdict must come from the database column');
    assert.match(compiled, /signer_key_id/, 'the signer key must come from the database column');
    assert.match(compiled, /inspectInstallLock/, 'the lock file must still be inspected and reported');
  });

  const adapter = stripComments(fs.readFileSync(path.join(MARKETPLACE_DIST, 'host-adapter.js'), 'utf8'));
  check('the host adapter carries the signature columns through instead of typing them away', () => {
    assert.match(adapter, /signature_verified/);
    assert.match(adapter, /signer_key_id/);
  });
}

// ---------------------------------------------------------------------------------------------

async function main() {
  await testForgedLockCannotClaimSigned();
  await testDatabaseSignedPluginReportsSigned();
  await testLockFileCannotOverrideASignedRow();
  await testUnparseableLockIsStillSurfaced();
  await testClaimTextIsBoundedBeforeItReachesTheOperator();
  testCompiledHandlerDoesNotReadTheLockItself();

  if (failures > 0) {
    console.error(`FAIL test_marketplace_signature_provenance (${failures} failing)`);
    process.exit(1);
  }
  console.log('PASS test_marketplace_signature_provenance');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
