'use strict';

// memory-cmdb told operators it encrypted their data. It does not, and never did.
//
// mcp_od_memory_rotate_key generated 32 random bytes, INSERTed them into a memory_keys table and
// returned success:true with the message "Memory encryption key rotated successfully" — while the
// plugin contains no cipher call of any kind. storeMemoryData writes JSON.stringify(value) as
// plaintext into memory_store.ci_data, and nothing ever reads key_data back. A CMDB is exactly
// where infrastructure detail accumulates, so a tool named rotate_key confirming a rotation is a
// security guarantee an operator can reasonably act on, and it was not true.
//
// The invariant asserted here is deliberately conditional: NEVER CLAIM ENCRYPTION YOU DO NOT
// HAVE. If someone implements real encryption at rest later, the first branch takes over and this
// test tells them to cover the positive case rather than simply going red for doing the right thing.
//
// THE MANIFEST IS PART OF THAT INVARIANT, and this file did not read it for a long time. The code
// retracted the claim in public — rotate_key refuses, the tool description says plaintext — while
// mcp-plugin.json went on describing memory-cmdb as "SQLite persistence and AES-256 encryption".
// That is the line an operator reads in the marketplace and registry surfaces before handing the
// plugin data, so the retraction never reached the person it was for. Two assertions below close it,
// and they are not the same assertion: the description must not CLAIM encryption, and it must
// DISCLOSE the plaintext storage this file proves on disk a few lines later. Deleting the AES words
// and saying nothing satisfies the first and fails the second, which is the point.
//
// The cross-plugin form of the same rule — no manifest may advertise encryption its code does not
// perform — lives in test_manifest_capability_truth.js and covers all eleven plugins.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cryptoClaims, hasCipherCall, readPluginSourceText } = require('./helpers/manifest_claims');

const REPO = path.resolve(__dirname, '..');
const PLUGIN_ROOT = path.join(REPO, 'plugins', 'src', 'memory-cmdb');
const MANIFEST = path.join(PLUGIN_ROOT, 'mcp-plugin.json');
const DIST = path.join(PLUGIN_ROOT, 'dist', 'store.js');

function main() {
  if (!fs.existsSync(DIST)) {
    throw new Error(`build the memory-cmdb plugin first: ${DIST} is missing`);
  }

  // Comments in this plugin now discuss the absence of encryption at length, so hasCipherCall looks
  // for actual calls rather than the words.
  const encrypts = hasCipherCall(readPluginSourceText(PLUGIN_ROOT));
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  const claims = cryptoClaims(manifest.description);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-memclaims-'));
  const saved = { DATA_DIR: process.env.DATA_DIR, MEMORY_AUTO_SAVE: process.env.MEMORY_AUTO_SAVE };
  process.env.DATA_DIR = dir;
  process.env.MEMORY_AUTO_SAVE = 'false';

  try {
    const store = require(DIST);

    if (encrypts) {
      // Someone implemented encryption at rest. Good — but then rotation has to actually work,
      // and this branch needs real coverage rather than an assumption.
      assert.fail(
        'memory-cmdb now contains cipher calls. Encryption at rest appears to be implemented, so ' +
          'replace this branch with a real round-trip test: write a value, rotate the key, and ' +
          'assert the value still reads back — and that the stored bytes are not plaintext. Then ' +
          `update the description in ${MANIFEST}, which currently disclaims encryption.`,
      );
    }

    // THE MANIFEST MUST NOT CLAIM WHAT rotate_key IS ABOUT TO REFUSE. mcp-plugin.json advertised
    // "SQLite persistence and AES-256 encryption" while this very file proved the store was
    // plaintext, because nothing here read the manifest.
    assert.equal(
      claims.affirmative.length,
      0,
      `${MANIFEST} advertises encryption memory-cmdb does not perform: ` +
        `${JSON.stringify(claims.affirmative.map((claim) => claim.clause))}. That description is what ` +
        `an operator reads before trusting this plugin with data, and rotate_key refuses on the very ` +
        `next line because there is no encryption at all.`,
    );

    assert.throws(
      () => store.rotateMemoryKey(),
      (error) => {
        assert.match(
          error.message,
          /does not encrypt/i,
          'the refusal must state plainly that there is no encryption, not fail vaguely',
        );
        assert.doesNotMatch(
          error.message,
          /rotated successfully/i,
          'it must not still claim a successful rotation',
        );
        return true;
      },
      'rotate_key must refuse rather than report a rotation it never performed',
    );

    // The plaintext claim itself: a stored value must be findable verbatim in the database file,
    // which is what makes the old success message a false guarantee rather than a wording nit.
    const canary = 'plaintext-canary-value-9f3a';
    store.setMemoryValue('claims-probe', { note: canary });
    store.triggerSave();

    const dbFiles = fs.readdirSync(dir).filter((file) => file.includes('memory') || file.endsWith('.db'));
    assert.ok(dbFiles.length > 0, `expected a database file in ${dir}, saw: ${fs.readdirSync(dir).join(', ')}`);
    const onDisk = dbFiles.some((file) => fs.readFileSync(path.join(dir, file)).includes(canary));
    assert.ok(
      onDisk,
      'the canary was not found verbatim on disk — storage may have changed; if data is now ' +
        'encrypted, update this test rather than deleting it',
    );

    // The canary just proved the store is plaintext. SAY SO WHERE IT IS READ. Silence is not the
    // fix for an overstated claim: an operator choosing between plugins learns nothing from a
    // description that has merely stopped mentioning encryption.
    assert.match(
      manifest.description,
      /plaintext|not encrypted|unencrypted|no encryption/i,
      `${MANIFEST} does not disclose that memory-cmdb stores data unencrypted, and the canary above ` +
        `just found ${JSON.stringify(canary)} verbatim in the database file. Dropping the old ` +
        `AES-256 wording is not enough — the description has to state plainly that values are ` +
        `stored as plaintext, which is what the operator needs in order to keep secrets out of it.`,
    );

    console.log('  ok memory-cmdb stores plaintext and no longer claims otherwise');
    console.log('  ok the memory-cmdb manifest description matches: no encryption claim, plaintext disclosed');
    console.log('PASS test_memory_cmdb_claims');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main();
