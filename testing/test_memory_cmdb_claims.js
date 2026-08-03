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

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const PLUGIN_SRC = path.join(REPO, 'plugins', 'src', 'memory-cmdb', 'src');
const DIST = path.join(REPO, 'plugins', 'src', 'memory-cmdb', 'dist', 'store.js');

function pluginSource() {
  return fs
    .readdirSync(PLUGIN_SRC)
    .filter((file) => file.endsWith('.ts'))
    .map((file) => fs.readFileSync(path.join(PLUGIN_SRC, file), 'utf8'))
    .join('\n');
}

function main() {
  if (!fs.existsSync(DIST)) {
    throw new Error(`build the memory-cmdb plugin first: ${DIST} is missing`);
  }

  const source = pluginSource();
  // Comments in this plugin now discuss the absence of encryption at length, so look for actual
  // calls rather than the words.
  const encrypts = /crypto\.createCipheriv\s*\(|createCipheriv\s*\(/.test(source);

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
          'assert the value still reads back — and that the stored bytes are not plaintext.',
      );
    }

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

    console.log('  ok memory-cmdb stores plaintext and no longer claims otherwise');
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
