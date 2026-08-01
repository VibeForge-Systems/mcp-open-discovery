'use strict';

// The credentials store used to fail silently in four separate ways, and they compounded:
// a write reported success:true while storing something unreadable, and the eventual read
// reported Node's verbatim "Invalid initialization vector" — a message about the legacy CBC
// fallback's assumption, not about what was actually wrong. On a live server that produced four
// identical reproductions that distinguished nothing.
//
// Each test below asserts the SPECIFIC diagnosis is reachable, not merely that something threw.
// A test that only asserts `throws` would pass against the original code, which also threw.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DIST = path.join(__dirname, '..', 'plugins', 'src', 'credentials', 'dist', 'store.js');

// The store reads DATA_DIR at module load, so each case needs a fresh dir AND a fresh require.
function withStore(env, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-creds-test-'));
  const saved = { DATA_DIR: process.env.DATA_DIR, MCP_CREDS_KEY: process.env.MCP_CREDS_KEY };
  process.env.DATA_DIR = dir;
  if (env.MCP_CREDS_KEY === undefined) delete process.env.MCP_CREDS_KEY;
  else process.env.MCP_CREDS_KEY = env.MCP_CREDS_KEY;
  delete require.cache[require.resolve(DIST)];
  try {
    return fn(require(DIST), dir);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    delete require.cache[require.resolve(DIST)];
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const GOOD_KEY = crypto.randomBytes(32).toString('base64');

function testMalformedKeyIsNamed() {
  // A trailing newline is the realistic case: systemd EnvironmentFile values pick one up, and
  // Buffer.from(x, 'base64') absorbs it without complaint, yielding a short key.
  for (const [label, key] of [
    ['truncated', crypto.randomBytes(16).toString('base64')],
    ['not base64 at all', '!!!!not-a-key!!!!'],
  ]) {
    withStore({ MCP_CREDS_KEY: key }, (store) => {
      assert.throws(
        () => store.addCredential({ id: 'k', type: 'password', password: 'p' }),
        (err) => {
          assert.match(err.message, /MCP_CREDS_KEY must be 32 bytes/, `${label}: must name the variable`);
          assert.match(err.message, /openssl rand -base64 32/, `${label}: must give the fix`);
          return true;
        },
        `${label}: a wrong-length key must be rejected by name`,
      );
    });
  }
  console.log('  ok a malformed MCP_CREDS_KEY is rejected by name, with the command to fix it');
}

function testUnrecognisedFormatIsNotReportedAsAnIvProblem() {
  withStore({ MCP_CREDS_KEY: GOOD_KEY }, (store, dir) => {
    store.addCredential({ id: 'c', type: 'password', password: 'secret' });

    // Corrupt the stored value into something in NEITHER format — exactly what the live server
    // hit. Previously this surfaced as "Invalid initialization vector".
    const file = path.join(dir, 'mcp_creds_store.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.c.password = 'not-a-real-blob:neither-is-this';
    fs.writeFileSync(file, JSON.stringify(raw));

    assert.throws(
      () => store.getCredential('c'),
      (err) => {
        assert.match(err.message, /Unrecognised credential format/, 'must say the format is unrecognised');
        assert.doesNotMatch(
          err.message,
          /Invalid initialization vector/,
          'must NOT surface the raw crypto message — that was the original defect',
        );
        assert.match(err.message, /DATA_DIR/, 'must point at the likely cause');
        return true;
      },
    );
  });
  console.log('  ok a value in neither format names the format problem, not the IV');
}

function testValueWithNoSeparatorIsNamed() {
  withStore({ MCP_CREDS_KEY: GOOD_KEY }, (store, dir) => {
    store.addCredential({ id: 'c', type: 'password', password: 'secret' });
    const file = path.join(dir, 'mcp_creds_store.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.c.password = 'plaintext-that-was-never-encrypted';
    fs.writeFileSync(file, JSON.stringify(raw));

    assert.throws(() => store.getCredential('c'), /contains no separator/);
  });
  console.log('  ok a value with no separator is named rather than mis-parsed');
}

function testAddVerifiesTheRoundTrip() {
  withStore({ MCP_CREDS_KEY: GOOD_KEY }, (store, dir) => {
    // The happy path must still work, and must actually be readable.
    const result = store.addCredential({ id: 'ok', type: 'password', password: 'hunter2' });
    assert.equal(result.success, true);
    assert.equal(store.getCredential('ok').password, 'hunter2', 'the value must round-trip');

    // Now make the write unreadable at the moment it lands, by corrupting on save. The store
    // must refuse to report success, and must not leave the bad record behind.
    const file = path.join(dir, 'mcp_creds_store.json');
    const realWrite = fs.writeFileSync;
    let armed = true;
    fs.writeFileSync = function patched(target, data, ...rest) {
      if (armed && String(target) === file) {
        armed = false;
        const corrupted = JSON.parse(data);
        if (corrupted.bad) corrupted.bad.password = 'wrecked:wrecked';
        return realWrite.call(fs, target, JSON.stringify(corrupted), ...rest);
      }
      return realWrite.call(fs, target, data, ...rest);
    };
    try {
      assert.throws(
        () => store.addCredential({ id: 'bad', type: 'password', password: 'p' }),
        /could not be read back/,
        'a write that cannot be read back must not report success',
      );
    } finally {
      fs.writeFileSync = realWrite;
    }

    assert.equal(
      store.listCredentials().credentials.find((c) => c.id === 'bad'),
      undefined,
      'the unreadable record must be removed, not left in the store',
    );
  });
  console.log('  ok addCredential verifies the round-trip and removes what it cannot read back');
}

function main() {
  if (!fs.existsSync(DIST)) {
    throw new Error(`build the credentials plugin first: ${DIST} is missing`);
  }
  testMalformedKeyIsNamed();
  testUnrecognisedFormatIsNotReportedAsAnIvProblem();
  testValueWithNoSeparatorIsNamed();
  testAddVerifiesTheRoundTrip();
  console.log('PASS test_credentials_failure_modes');
}

main();
