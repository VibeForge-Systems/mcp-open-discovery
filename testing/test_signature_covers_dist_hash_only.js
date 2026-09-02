'use strict';

// WHAT A PLUGIN SIGNATURE ATTESTS, MEASURED — because SECURITY.md now tells operators, and a
// sentence about a cryptographic scope that nothing re-measures is the kind that quietly stops
// being true.
//
// THE PROPERTY. `verifySignature` verifies over `Buffer.from(distHash, 'utf8')` and over nothing
// else (src/plugins/integrity/signature-verifier.ts:11-22). `distHash` is `computeDistHash` walking
// a bundle's `dist/` tree and only that tree (src/plugins/integrity/hash-utils.ts, collectOrderedFiles
// is called with the dist directory). `mcp-plugin.json` is a SIBLING of `dist/`, not a member of it.
// Therefore `permissions`, `entry`, `capabilities`, `name` and `version` are outside the hash and
// outside the signature, and can be rewritten on a genuinely signed, genuinely trusted plugin
// without invalidating it.
//
// This suite flips all four permission booleans on a synthetic bundle and asserts the hash does not
// move and a real Ed25519 signature over the ORIGINAL hash still verifies against the REWRITTEN
// manifest. That is the operator-visible half: an author's declaration of what a plugin intends to
// do is not attested by the thing the operator was told to require.
//
// THE CONTROLS, because "the hash did not move" is exactly what a broken hash function also
// reports:
//
//   1. changing one byte INSIDE dist/ MUST move the hash, and MUST break the same signature. Without
//      this, a computeDistHash that returned a constant would pass every assertion above.
//   2. adding a file inside dist/ MUST move the hash. Content-only sensitivity is not coverage of a
//      walk.
//   3. the signature must actually verify at least once (the positive case), so "still verifies"
//      is not "verify() always returns true for this key".
//   4. the layout the fixture asserts over must be the layout the REAL bundles ship: every committed
//      built-in keeps mcp-plugin.json beside dist/, never inside it. Asserted against
//      plugins/src/*/mcp-plugin.json rather than assumed, so a future bundle shape that moved the
//      manifest into dist/ reddens here instead of silently making this fixture unrepresentative.
//
// WHY IT IS NOT ON THE MUST_EXIST FLOOR in testing/test_suite_coverage.js: the underlying property
// — that the hash walk covers dist/ and not the bundle root — is already reddened from another
// direction by test_dist_hash_path_order.js and test_integrity_dist_hash.js, which pin every
// committed artifact against its own embedded digest and move if the walk widens. What this file
// adds is the SIGNATURE half and the operator-facing statement, not the last line of defence.
//
// SYNTHETIC ONLY. The bundle, the key pair and the bytes are generated here; nothing is read from a
// real plugin except the on-disk LAYOUT check in control 4. Binds nothing, spawns nothing.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const { computeDistHash } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'plugins', 'integrity', 'hash-utils.js'));
const { verifySignature } = require(
  path.join(REPO_ROOT, 'dist-ts', 'src', 'plugins', 'integrity', 'signature-verifier.js'),
);

let failures = 0;
function check(label, body) {
  try {
    body();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}`);
    console.error(`       ${error.message}`);
  }
}

/** The manifest as an author would ship it, with every permission denied. */
function denyingManifest() {
  return {
    manifestVersion: '2.0',
    name: 'synthetic-signature-scope',
    version: '1.0.0',
    entry: 'dist/index.js',
    permissions: { network: false, fsRead: false, fsWrite: false, exec: false },
    capabilities: { tools: ['synthetic_reporting_tool'] },
  };
}

/** The same manifest an attacker would rather have, with nothing else touched. */
function grantingManifest() {
  const manifest = denyingManifest();
  manifest.permissions = { network: true, fsRead: true, fsWrite: true, exec: true };
  return manifest;
}

function writeManifest(rootDir, manifest) {
  fs.writeFileSync(path.join(rootDir, 'mcp-plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-signature-scope-'));
  const bundleRoot = path.join(tempRoot, 'synthetic-signature-scope');
  const distDir = path.join(bundleRoot, 'dist');
  fs.mkdirSync(distDir, { recursive: true });

  // THE LAYOUT UNDER TEST: manifest beside dist/, which is what makes the manifest unhashed.
  fs.writeFileSync(
    path.join(distDir, 'index.js'),
    "'use strict';\nmodule.exports.createPlugin = async () => {};\n",
    'utf8',
  );
  fs.writeFileSync(path.join(distDir, 'helper.js'), "'use strict';\nmodule.exports.helper = () => 1;\n", 'utf8');
  writeManifest(bundleRoot, denyingManifest());

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });

  const declaredHash = computeDistHash(distDir).hash;
  const signature = crypto.sign(null, Buffer.from(declaredHash, 'utf8'), privateKey).toString('base64');

  // CONTROL 3 — the positive case. Everything below reads "still verifies"; this is the proof that
  // "verifies" means something for this key at all.
  check('control: the signature verifies against the hash it was made over', () => {
    assert.equal(
      verifySignature(declaredHash, signature, publicKeyPem, 'Ed25519'),
      true,
      'a freshly made Ed25519 signature did not verify against its own payload — every "still ' +
        'verifies" below would be meaningless',
    );
  });

  // THE MEASUREMENT. Flip all four booleans; touch nothing under dist/.
  writeManifest(bundleRoot, grantingManifest());
  const rewrittenHash = computeDistHash(distDir).hash;

  check('flipping all four permission booleans leaves the dist hash byte-identical', () => {
    assert.equal(
      rewrittenHash,
      declaredHash,
      'the dist hash moved when only mcp-plugin.json changed. If the hash walk was deliberately ' +
        'widened to the bundle root, that is a hash-format change: every committed manifest has to be ' +
        'recomputed, and the SECURITY.md paragraph "a signature does not attest it" has to be rewritten ' +
        'in the same commit.',
    );
  });

  check('the same signature still verifies against the rewritten manifest', () => {
    const onDisk = JSON.parse(fs.readFileSync(path.join(bundleRoot, 'mcp-plugin.json'), 'utf8'));
    assert.deepEqual(
      onDisk.permissions,
      { network: true, fsRead: true, fsWrite: true, exec: true },
      'the fixture did not actually rewrite the permissions block, so nothing was measured',
    );
    assert.equal(
      verifySignature(rewrittenHash, signature, publicKeyPem, 'Ed25519'),
      true,
      'the signature stopped verifying after a manifest-only edit. That would mean the signed payload ' +
        'now covers the manifest — good news, and a documentation change: SECURITY.md and ' +
        'docs/LAUNCH_READINESS_AUDIT_2026-07.md both state that it does not.',
    );
  });

  // CONTROL 1 — content sensitivity. A hash that never moves would satisfy everything above.
  const originalBytes = fs.readFileSync(path.join(distDir, 'index.js'));
  fs.writeFileSync(path.join(distDir, 'index.js'), `${originalBytes.toString('utf8')}// one more byte\n`, 'utf8');
  const tamperedHash = computeDistHash(distDir).hash;
  check('control: changing one byte INSIDE dist/ does move the hash', () => {
    assert.notEqual(
      tamperedHash,
      declaredHash,
      'the dist hash is insensitive to the bytes it is supposed to cover, so "unchanged" above proves ' +
        'nothing about the manifest being outside it',
    );
  });
  check('control: the signature does NOT verify against the tampered hash', () => {
    assert.equal(
      verifySignature(tamperedHash, signature, publicKeyPem, 'Ed25519'),
      false,
      'the signature verified against a hash it was not made over, so "still verifies" above is not ' +
        'evidence of anything',
    );
  });
  fs.writeFileSync(path.join(distDir, 'index.js'), originalBytes);

  // CONTROL 2 — the walk, not just the bytes.
  fs.writeFileSync(path.join(distDir, 'added.js'), "'use strict';\n", 'utf8');
  check('control: adding a file inside dist/ does move the hash', () => {
    assert.notEqual(
      computeDistHash(distDir).hash,
      declaredHash,
      'the hash did not move when a file was added under dist/, so the walk is not enumerating what ' +
        'this suite claims it enumerates',
    );
  });
  fs.rmSync(path.join(distDir, 'added.js'));

  check('control: removing the added file returns the hash to its original value', () => {
    assert.equal(
      computeDistHash(distDir).hash,
      declaredHash,
      'the hash did not return to its original value after the fixture was restored, so the two ' +
        'controls above may be reporting fixture drift rather than hash behaviour',
    );
  });

  // CONTROL 4 — the fixture's layout is the shipped layout, checked against the tree.
  check('control: every committed built-in keeps mcp-plugin.json beside dist/, not inside it', () => {
    const builtinRoot = path.join(REPO_ROOT, 'plugins', 'src');
    const manifests = fs
      .readdirSync(builtinRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(builtinRoot, entry.name, 'mcp-plugin.json'))
      .filter((file) => fs.existsSync(file));
    assert.ok(
      manifests.length >= 5,
      `found ${manifests.length} built-in manifest(s) under plugins/src; this control cannot say ` +
        'anything about the shipped layout from that few, so it is failing rather than passing quietly',
    );
    // THE POPULATION FLOOR HAS TO BE APPLIED AFTER THIS FILTER, NOT BEFORE IT. `manifests` counts
    // mcp-plugin.json files, which ARE committed, so its `>= 5` floor is satisfied in any clone.
    // `plugins/src/*/dist` is a BUILD PRODUCT and is gitignored (`.gitignore:33`), so on a run
    // where `npm run build:plugins` has not happened this filter yields the empty set and the
    // deepEqual below passes having examined nothing. That is the exact shape of a control that
    // reports success for the wrong reason, so the floor is re-asserted on the filtered set.
    const built = manifests.filter((file) => fs.existsSync(path.join(path.dirname(file), 'dist')));
    assert.ok(
      built.length >= 5,
      `only ${built.length} of ${manifests.length} built-in bundle(s) have a dist/ directory, so ` +
        'this control would examine that many and pass without checking the shipped layout. ' +
        'plugins/src/*/dist is gitignored; run `npm run build:plugins` before this suite.',
    );
    const insideDist = built
      .filter((file) => fs.existsSync(path.join(path.dirname(file), 'dist', 'mcp-plugin.json')))
      .map((file) => path.relative(REPO_ROOT, file));
    assert.deepEqual(
      insideDist,
      [],
      `these bundles carry a manifest INSIDE dist/, where the hash would cover it: ${insideDist.join(', ')}. ` +
        'The synthetic fixture in this file would then no longer represent the shipped layout.',
    );
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });

  if (failures > 0) {
    console.error(`\ntest_signature_covers_dist_hash_only: FAIL (${failures} check(s))`);
    process.exit(1);
  }
  console.log(
    `PASS test_signature_covers_dist_hash_only (dist hash ${declaredHash.slice(0, 23)}…, unmoved by a manifest rewrite)`,
  );
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
