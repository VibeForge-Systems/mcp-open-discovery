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

const DIST_DIR = path.dirname(DIST);

// DATA_DIR is captured at module load, and NOT only by store.js — it lives in the vendored
// creds-crypto.js that store.js imports. Evicting just store.js left creds-crypto.js cached with
// the previous case's temp dir, so the store wrote to a directory that had already been removed.
// Purge the whole plugin dist, not one entry point.
function purgeDist() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(DIST_DIR + path.sep)) {
      delete require.cache[key];
    }
  }
}

// The store reads DATA_DIR at module load, so each case needs a fresh dir AND a fresh require.
async function withStore(env, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-creds-test-'));
  const saved = { DATA_DIR: process.env.DATA_DIR, MCP_CREDS_KEY: process.env.MCP_CREDS_KEY };
  process.env.DATA_DIR = dir;
  if (env.MCP_CREDS_KEY === undefined) delete process.env.MCP_CREDS_KEY;
  else process.env.MCP_CREDS_KEY = env.MCP_CREDS_KEY;
  purgeDist();
  try {
    return await fn(require(DIST), dir);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    purgeDist();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const GOOD_KEY = crypto.randomBytes(32).toString('base64');

async function testMalformedKeyIsNamed() {
  // A trailing newline is the realistic case: systemd EnvironmentFile values pick one up, and
  // Buffer.from(x, 'base64') absorbs it without complaint, yielding a short key.
  for (const [label, key] of [
    ['truncated', crypto.randomBytes(16).toString('base64')],
    ['not base64 at all', '!!!!not-a-key!!!!'],
    // Each of these decodes to 32 bytes when what is not base64 is dropped.
    ['quoted', `"${GOOD_KEY}"`],
    ['with a stray character', `${GOOD_KEY.slice(0, 20)}!${GOOD_KEY.slice(20)}`],
    ['split over two lines', `${GOOD_KEY.slice(0, 20)}\n${GOOD_KEY.slice(20)}`],
    ['followed by a comment', `${GOOD_KEY} # the key`],
  ]) {
    await withStore({ MCP_CREDS_KEY: key }, async (store) => {
      await assert.rejects(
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

async function testUnrecognisedFormatIsNotReportedAsAnIvProblem() {
  await withStore({ MCP_CREDS_KEY: GOOD_KEY }, async (store, dir) => {
    await store.addCredential({ id: 'c', type: 'password', password: 'secret' });

    // Corrupt the stored value into something in NEITHER format — exactly what the live server
    // hit. Previously this surfaced as "Invalid initialization vector".
    const file = path.join(dir, 'mcp_creds_store.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.c.password = 'not-a-real-blob:neither-is-this';
    fs.writeFileSync(file, JSON.stringify(raw));

    await assert.rejects(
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

async function testValueWithNoSeparatorIsNamed() {
  await withStore({ MCP_CREDS_KEY: GOOD_KEY }, async (store, dir) => {
    await store.addCredential({ id: 'c', type: 'password', password: 'secret' });
    const file = path.join(dir, 'mcp_creds_store.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.c.password = 'plaintext-that-was-never-encrypted';
    fs.writeFileSync(file, JSON.stringify(raw));

    await assert.rejects(() => store.getCredential('c'), /contains no separator/);
  });
  console.log('  ok a value with no separator is named rather than mis-parsed');
}

async function testAddVerifiesTheRoundTrip() {
  await withStore({ MCP_CREDS_KEY: GOOD_KEY }, async (store, dir) => {
    // The happy path must still work, and must actually be readable.
    const result = await store.addCredential({ id: 'ok', type: 'password', password: 'hunter2' });
    assert.equal(result.success, true);
    // reveal=true: getCredential masks secrets by default now.
    assert.equal((await store.getCredential('ok', true)).password, 'hunter2', 'the value must round-trip');

    // Now make the write unreadable at the moment it lands, by corrupting on save. The store
    // must refuse to report success, and must not leave the bad record behind.
    //
    // The store is saved atomically: written to a temporary beside it, then renamed over it. The
    // corruption is therefore injected at the rename that lands the store, which is the moment the
    // new content becomes the store on disk.
    const file = path.join(dir, 'mcp_creds_store.json');
    const realRename = fs.renameSync;
    let armed = true;
    fs.renameSync = function patched(from, to, ...rest) {
      if (armed && String(to) === file) {
        armed = false;
        const corrupted = JSON.parse(fs.readFileSync(from, 'utf8'));
        if (corrupted.bad) corrupted.bad.password = 'wrecked:wrecked';
        fs.writeFileSync(from, JSON.stringify(corrupted));
      }
      return realRename.call(fs, from, to, ...rest);
    };
    try {
      await assert.rejects(
        () => store.addCredential({ id: 'bad', type: 'password', password: 'p' }),
        /could not be read back/,
        'a write that cannot be read back must not report success',
      );
    } finally {
      fs.renameSync = realRename;
    }
    assert.equal(armed, false, 'fixture: the injected corruption must actually have fired');

    assert.equal(
      (await store.listCredentials()).credentials.find((c) => c.id === 'bad'),
      undefined,
      'the unreadable record must be removed, not left in the store',
    );
  });
  console.log('  ok addCredential verifies the round-trip and removes what it cannot read back');
}

// addCredential used to hold `if (input.type === 'apiKey' && input.url) entry.apiKey =
// encrypt(input.url)`, so a credential stored as an API key read back with the URL in its apiKey
// field. Anything consuming credential.apiKey as a secret received https://host:port instead.
async function testApiKeyHoldsTheKeyNotTheUrl() {
  await withStore({ MCP_CREDS_KEY: GOOD_KEY }, async (store) => {
    await store.addCredential({
      id: 'k',
      type: 'apiKey',
      username: 'root@pam!tok',
      apiKey: 'token-secret-value',
      url: 'https://10.0.0.1:8006',
    });
    const got = await store.getCredential('k', true);
    assert.equal(got.apiKey, 'token-secret-value', 'apiKey must hold the key that was supplied');
    assert.notEqual(got.apiKey, got.url, 'apiKey must not be populated with the URL');
    assert.equal(got.url, 'https://10.0.0.1:8006', 'url must still be the url');
  });
  console.log('  ok apiKey stores the key rather than the URL');
}

// All five encrypted-at-rest fields were decrypted on read, but only password and the bogus
// apiKey-from-url were ever written — the input schema had no field for the other four, so no
// caller could populate them. Rotation must carry all of them too.
async function testEverySecretFieldPersistsAndRotates() {
  const fields = {
    password: 'p-value',
    apiKey: 'k-value',
    sshKey: 's-value',
    oauthToken: 'o-value',
    certificate: 'c-value',
  };
  // No MCP_CREDS_KEY: the key lives in the key file, which is the only mode where rotation can
  // actually take effect (see testRotateRefusesWhenTheKeyComesFromTheEnvironment).
  await withStore({}, async (store) => {
    await store.addCredential({ id: 'all', type: 'custom', ...fields });
    for (const [field, value] of Object.entries(fields)) {
      assert.equal((await store.getCredential('all', true))[field], value, `${field} must persist`);
    }

    await store.rotateKey();
    for (const [field, value] of Object.entries(fields)) {
      assert.equal((await store.getCredential('all', true))[field], value, `${field} must survive key rotation`);
    }
  });
  console.log('  ok every secret field persists and survives key rotation');
}

// Rotation re-encrypts under a new key and writes it to the key file, but getCredsKey prefers
// MCP_CREDS_KEY whenever it is set. Rotating in that mode re-encrypted every credential under a
// key the process would never read again and reported success — silently destroying the store.
async function testRotateRefusesWhenTheKeyComesFromTheEnvironment() {
  await withStore({ MCP_CREDS_KEY: GOOD_KEY }, async (store) => {
    await store.addCredential({ id: 'r', type: 'password', password: 'still-here' });

    await assert.rejects(
      () => store.rotateKey(),
      (err) => {
        assert.match(err.message, /MCP_CREDS_KEY/, 'must name the variable that takes precedence');
        assert.match(err.message, /Refusing to rotate/, 'must say it declined rather than half-acted');
        return true;
      },
      'rotating while the key is supplied by the environment must be refused, not performed',
    );

    assert.equal(
      (await store.getCredential('r', true)).password,
      'still-here',
      'the refused rotation must leave every credential readable',
    );
  });
  console.log('  ok rotate_key refuses when MCP_CREDS_KEY would make it destroy the store');
}

// A tool result is persisted into model context and the conversation transcript, so returning
// plaintext by default meant one diagnostic call permanently materialised a secret. Masked is
// the default; reveal is explicit and separately audited.
async function testSecretsAreMaskedUnlessRevealed() {
  await withStore({ MCP_CREDS_KEY: GOOD_KEY }, async (store, dir) => {
    const secret = 'super-secret-token-abcd';
    await store.addCredential({ id: 'm', type: 'password', password: secret });

    const masked = await store.getCredential('m');
    assert.notEqual(masked.password, secret, 'the default read must not return plaintext');
    assert.doesNotMatch(
      JSON.stringify(masked),
      /super-secret-token/,
      'no part of the plaintext may appear anywhere in the default response',
    );
    assert.doesNotMatch(JSON.stringify(masked), /abcd/, 'the mask must not show the last characters either');
    await store.addCredential({ id: 'other', type: 'password', password: 'x' });
    assert.equal(
      masked.password,
      (await store.getCredential('other')).password,
      'the mask must be the same for every secret, so that it tells nothing about one, its length included',
    );

    assert.equal((await store.getCredential('m', true)).password, secret, 'reveal=true must return the value');

    // The audit log has to distinguish them, or there is no record a secret ever left the store.
    const audit = fs.readFileSync(path.join(dir, 'mcp_creds_audit.log'), 'utf8');
    assert.match(audit, /"action":"get-reveal"/, 'a reveal must be audited distinctly');
    assert.doesNotMatch(audit, /super-secret-token/, 'the audit log must never contain the secret');
  });
  console.log('  ok secrets are masked by default, revealed only on request, and reveals are audited');
}

// An UNREADABLE store must never be mistaken for an EMPTY one.
//
// loadCredsStore used to `catch { return {}; }`, which made a truncated write, a permissions
// change or a half-synced file indistinguishable from a first run. That was a DATA-LOSS path, not
// merely a false report: addCredential got {} from a store that was actually full, the duplicate
// guard therefore saw no conflict, and saveCredsStore wrote {} plus one entry OVER the real file.
// Every credential gone, no error raised, success:true returned.
//
// The read-back verification inside addCredential could not catch it either — it re-reads through
// the same loadCredsStore, so it was checking the corrupted state against another copy of the same
// assumption and finding it perfectly consistent.
async function testCorruptStoreIsNotTreatedAsEmpty() {
  await withStore({}, async (store, dir) => {
    // A real store with a real credential in it.
    await store.addCredential({
      id: 'keep-me',
      type: 'password',
      password: 'original-secret',
      url: 'https://host:8006',
    });
    const storePath = path.join(dir, 'mcp_creds_store.json');
    const before = fs.readFileSync(storePath, 'utf8');
    assert.match(before, /keep-me/, 'fixture: the credential must be on disk');

    // Corrupt it the way a truncated write would.
    fs.writeFileSync(storePath, before.slice(0, Math.floor(before.length / 2)));

    await assert.rejects(
      () => store.addCredential({ id: 'new-one', type: 'password', password: 'x' }),
      /not valid JSON|could not be read/i,
      'adding to an unparseable store must REFUSE, not silently start a new one',
    );

    const after = fs.readFileSync(storePath, 'utf8');
    assert.equal(
      after.length,
      before.slice(0, Math.floor(before.length / 2)).length,
      'the corrupt file must be left exactly as found — never overwritten',
    );
    assert.doesNotMatch(after, /new-one/, 'the refused write must not have landed');

    await assert.rejects(
      () => store.listCredentials(),
      /not valid JSON|could not be read/i,
      'listing must not report an unreadable store as zero credentials',
    );
  });
  console.log('  ok a corrupt store is refused instead of being overwritten as if it were empty');

  await withStore({}, async (store, dir) => {
    // A JSON scalar parses fine and would index like an empty record — the same hole by another route.
    fs.writeFileSync(path.join(dir, 'mcp_creds_store.json'), '"not-an-object"');
    await assert.rejects(
      () => store.listCredentials(),
      /expected a JSON object/i,
      'valid JSON that is not an object must also be refused',
    );
  });
  console.log('  ok valid JSON of the wrong shape is refused too');

  await withStore({}, async (store) => {
    // The legitimate empty case must still work: no file at all is a first run, not an error.
    assert.deepEqual((await store.listCredentials()).credentials, [], 'a missing store is genuinely empty');
    await store.addCredential({ id: 'first', type: 'password', password: 'p' });
    assert.equal((await store.listCredentials()).credentials.length, 1, 'and a first write still works');
  });
  console.log('  ok an absent store is still treated as a legitimate first run');
}

// "The credential store is unreadable" names a SYMPTOM. Whether that was a permission denial, a
// directory sitting where the file should be, or a truncated write are three problems with three
// different fixes, and the errno that separates them exists only on the error Node threw. Rendering
// it into the message and dropping the object forces the operator to guess.
//
// Asserted on `cause.code`, not on message text — same rule describePermissionDenial follows in
// plugins/scripts/shared-canonical.ts: a message is free-form prose that any layer may reword, so
// classification that reads it manufactures answers. Only the code is load-bearing.
async function testUnreadableStorePreservesTheUnderlyingErrno() {
  // A DIRECTORY where the store file belongs. Not contrived: `docker run -v ...:/data/store.json`
  // creates a directory when the host path is absent, which is the usual way this is hit.
  await withStore({}, async (store, dir) => {
    fs.mkdirSync(path.join(dir, 'mcp_creds_store.json'));

    await assert.rejects(
      () => store.listCredentials(),
      (err) => {
        assert.match(err.message, /could not be read/, 'the operator-facing wording must not change');
        assert.ok(err.cause, 'the original error must be attached as cause, not discarded');
        assert.equal(err.cause.code, 'EISDIR', 'cause must carry the errno that names the actual problem');
        return true;
      },
    );
  });
  console.log('  ok a directory in place of the store surfaces EISDIR on cause');

  // A permission denial must be distinguishable from that directory case by code alone. Skipped as
  // root, where chmod cannot deny anything and the read would succeed — a test that quietly passes
  // because its fixture did not apply is worse than one that says it was skipped.
  if (process.getuid && process.getuid() === 0) {
    console.log('  skip EACCES case: running as root, chmod cannot deny a read');
  } else {
    await withStore({}, async (store, dir) => {
      await store.addCredential({ id: 'locked', type: 'password', password: 'p' });
      const file = path.join(dir, 'mcp_creds_store.json');
      fs.chmodSync(file, 0o000);
      try {
        await assert.rejects(
          () => store.listCredentials(),
          (err) => {
            assert.equal(
              err.cause && err.cause.code,
              'EACCES',
              'a permission denial must arrive as EACCES, distinguishable from EISDIR',
            );
            return true;
          },
        );
      } finally {
        fs.chmodSync(file, 0o600); // or the temp dir cannot be removed
      }
    });
    console.log('  ok a permissions denial surfaces EACCES on cause, distinct from EISDIR');
  }
}

// The parse failure has no errno, but the SyntaxError carries the byte offset that separates a
// truncated write from corruption in the middle of the file. Losing the object loses the offset.
async function testUnparseableStorePreservesTheSyntaxError() {
  await withStore({}, async (store, dir) => {
    await store.addCredential({ id: 'keep-me', type: 'password', password: 'original-secret' });
    const file = path.join(dir, 'mcp_creds_store.json');
    const before = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, before.slice(0, Math.floor(before.length / 2)));

    await assert.rejects(
      () => store.listCredentials(),
      (err) => {
        assert.match(err.message, /not valid JSON/, 'the operator-facing wording must not change');
        assert.ok(
          err.cause instanceof SyntaxError,
          'the parse failure itself must survive as cause, carrying its position',
        );
        return true;
      },
    );
  });
  console.log('  ok a truncated store keeps the SyntaxError as cause');

  // Valid JSON of the wrong shape goes through the SAME catch. Its cause is the shape complaint,
  // which is the only thing that says which type actually arrived.
  await withStore({}, async (store, dir) => {
    fs.writeFileSync(path.join(dir, 'mcp_creds_store.json'), '"not-an-object"');
    await assert.rejects(
      () => store.listCredentials(),
      (err) => {
        assert.ok(err.cause, 'the wrong-shape throw must also attach a cause');
        assert.match(err.cause.message, /got string/, 'cause must name the type that actually arrived');
        return true;
      },
    );
  });
  console.log('  ok a wrong-shape store names the received type on cause');
}

async function main() {
  if (!fs.existsSync(DIST)) {
    throw new Error(`build the credentials plugin first: ${DIST} is missing`);
  }
  await testUnreadableStorePreservesTheUnderlyingErrno();
  await testUnparseableStorePreservesTheSyntaxError();
  await testCorruptStoreIsNotTreatedAsEmpty();
  await testMalformedKeyIsNamed();
  await testUnrecognisedFormatIsNotReportedAsAnIvProblem();
  await testValueWithNoSeparatorIsNamed();
  await testAddVerifiesTheRoundTrip();
  await testApiKeyHoldsTheKeyNotTheUrl();
  await testEverySecretFieldPersistsAndRotates();
  await testRotateRefusesWhenTheKeyComesFromTheEnvironment();
  await testSecretsAreMaskedUnlessRevealed();
  console.log('PASS test_credentials_failure_modes');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
