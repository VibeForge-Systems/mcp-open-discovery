'use strict';

// THE OUT-OF-BAND TRUST ANCHOR SEEDS UNDER THE ID A SIGNATURE ACTUALLY NAMES.
//
// seedBuiltinSigningKeys (src/plugins/db/plugin-db.ts) is the provisioning path the docs tell operators
// to prefer: VIBEFORGE_PUBLIC_KEY_PEM in the environment, seeded on every open of the plugin database.
// Until this suite it had no test at all, and it stored the key under the literal
// 'vibeforge-primary-v1' whatever the publisher signed as. verifySignatures looks a key up by the keyId
// the signature carries, exactly, so the marketplace — signing as vibeforge-2026-09 — failed every
// install with "No valid signature found against trusted keys" while the correct key sat in the store.
//
// It had a second fault on the same path. scripts/server.env.template says to write the PEM with literal
// \n escapes, systemd's EnvironmentFile passes a quoted \n through as a backslash and an `n`, and nothing
// decoded it: Node throws `DECODER routines::unsupported` on that PEM, so fixing the id alone would not
// have made a single install verify.
//
// WHAT MAKES THIS SUITE NOT DECORATIVE: no check reads back a column and stops. Each one signs a real
// payload with a real Ed25519 key and asks verifySignatures — the function install calls — whether it
// holds. And each positive result has a control beside it: the same signature naming the OTHER id must
// fail, or a seeded-everywhere bug would pass as a seeded-correctly one.
//
// The seed runs inside getDb(), reading the environment at that moment, so each scenario closes the
// database, sets the environment and reopens. Throwaway database under the system temp dir; no network.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// An opaque signed payload: no tree is walked against it. It must still be an mcpod-dist-v2
// value, because verifySignatures refuses a retired sha256:<hex> one before any key is consulted.
const DIST_HASH = 'mcpod-dist-v2:' + 'b'.repeat(64);
const DEFAULT_ID = 'vibeforge-primary-v1';
const MARKETPLACE_ID = 'vibeforge-2026-09';
const RETIRED_ID = 'vibeforge-2026-01';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trust-seed-'));
const dbPath = path.join(dataDir, 'plugin_store.db');
process.env.DATA_DIR = dataDir;
process.env.PLUGIN_DB_PATH = dbPath;
delete process.env.VIBEFORGE_PUBLIC_KEY_PEM;
delete process.env.VIBEFORGE_PUBLIC_KEY_ID;

const pluginDb = require('../dist-ts/src/plugins/db/plugin-db');
const { verifySignatures } = require('../dist-ts/src/plugins/integrity/signature-verifier');

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${name}\n       ${error.message}`);
  }
}

function keypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, pem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
}

function signature(privateKey, keyId) {
  return {
    alg: 'Ed25519',
    keyId,
    signature: crypto.sign(null, Buffer.from(DIST_HASH, 'utf8'), privateKey).toString('base64'),
  };
}

function manifest(...signatures) {
  return { name: 'fixture', version: '1.0.0', dist: { hash: DIST_HASH }, signatures };
}

/** Set an env var, or remove it when the value is undefined. */
function setEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** Reopen the database with this environment, so the seed runs against it. Keeps existing rows. */
function reopen({ pem, id }) {
  pluginDb.closeDb();
  setEnv('VIBEFORGE_PUBLIC_KEY_PEM', pem);
  setEnv('VIBEFORGE_PUBLIC_KEY_ID', id);
  pluginDb.getDb();
}

/** Start from an empty trust store, then open with this environment. */
function fresh(env) {
  pluginDb.closeDb();
  for (const name of fs.readdirSync(dataDir)) {
    if (name.startsWith('plugin_store.db')) fs.rmSync(path.join(dataDir, name), { force: true });
  }
  reopen(env);
}

/** Run fn with console.error captured; return what it printed. */
function capturingErrors(fn) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try {
    fn();
  } finally {
    console.error = original;
  }
  return lines.join('\n');
}

const escaped = (pem) => pem.replace(/\n/g, '\\n');

function cleanup() {
  try {
    pluginDb.closeDb();
  } catch {}
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {}
}

console.log('the env trust anchor seeds under the id a signature names, and says so when it does not');

check(
  'VIBEFORGE_PUBLIC_KEY_ID selects the id: a signature naming it verifies, and naming the default id does not',
  () => {
    const k = keypair();
    fresh({ pem: k.pem, id: MARKETPLACE_ID });
    const result = verifySignatures(manifest(signature(k.privateKey, MARKETPLACE_ID)));
    assert.equal(result.verified, true, `did not verify: ${result.error}`);
    assert.equal(result.keyId, MARKETPLACE_ID);
    assert.equal(result.keyType, 'vibeforge');
    // CONTROL: the same key, the same bytes, naming the old hardcoded id. Seeding under both would pass
    // the check above and fail this one.
    assert.equal(verifySignatures(manifest(signature(k.privateKey, DEFAULT_ID))).verified, false);
    assert.equal(pluginDb.getTrustedKeyRecord(DEFAULT_ID), undefined, 'the default id was seeded as well');
  },
);

check("unset, the id is still 'vibeforge-primary-v1' — a deployment that never sets it is unchanged", () => {
  const k = keypair();
  fresh({ pem: k.pem, id: undefined });
  assert.equal(verifySignatures(manifest(signature(k.privateKey, DEFAULT_ID))).verified, true);
  const record = pluginDb.getTrustedKeyRecord(DEFAULT_ID);
  assert.equal(record.key_type, 'vibeforge');
  assert.equal(record.algorithm, 'Ed25519');
  assert.equal(record.owner, 'VibeForge Systems');
  assert.equal(record.added_by, 'system');
});

check('a whitespace-only id falls back to the default rather than seeding an id no signature can name', () => {
  const k = keypair();
  fresh({ pem: k.pem, id: '   ' });
  assert.equal(verifySignatures(manifest(signature(k.privateKey, DEFAULT_ID))).verified, true);
});

check('surrounding whitespace on the id is trimmed', () => {
  const k = keypair();
  fresh({ pem: k.pem, id: ` ${MARKETPLACE_ID} ` });
  assert.equal(verifySignatures(manifest(signature(k.privateKey, MARKETPLACE_ID))).verified, true);
});

check('a PEM written with literal \\n escapes, as server.env.template documents, is decoded and verifies', () => {
  const k = keypair();
  // Precondition, so this check cannot pass vacuously: the escaped form really is what Node rejects.
  assert.throws(() => crypto.createPublicKey(escaped(k.pem)));
  fresh({ pem: escaped(k.pem), id: MARKETPLACE_ID });
  assert.equal(verifySignatures(manifest(signature(k.privateKey, MARKETPLACE_ID))).verified, true);
  assert.equal(pluginDb.getTrustedKeyRecord(MARKETPLACE_ID).public_key_pem, k.pem, 'stored PEM is not the decoded key');
});

check('a PEM that will not parse is refused and logged — not stored, and getDb() still opens', () => {
  const k = keypair();
  // What an UNQUOTED \n becomes under systemd: each backslash is dropped and a bare `n` is left.
  const mangled = k.pem.replace(/\n/g, 'n');
  let logged = '';
  assert.doesNotThrow(() => {
    logged = capturingErrors(() => fresh({ pem: mangled, id: MARKETPLACE_ID }));
  });
  assert.equal(pluginDb.getTrustedKeyRecord(MARKETPLACE_ID), undefined, 'an unusable key was stored');
  assert.match(logged, /VIBEFORGE_PUBLIC_KEY_PEM/);
  assert.match(logged, new RegExp(`"${MARKETPLACE_ID}" was NOT seeded`));
});

check('...and correcting the environment on the next start seeds it — the refused key left no sticky row', () => {
  // Continues from the database the check above left, deliberately: this is the repair path.
  const k = keypair();
  reopen({ pem: k.pem, id: MARKETPLACE_ID });
  assert.equal(verifySignatures(manifest(signature(k.privateKey, MARKETPLACE_ID))).verified, true);
});

check('a key that parses but is not Ed25519 is refused, since the row would record it as Ed25519', () => {
  const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const logged = capturingErrors(() => fresh({ pem: rsaPem, id: MARKETPLACE_ID }));
  assert.equal(pluginDb.getTrustedKeyRecord(MARKETPLACE_ID), undefined, 'an RSA key was stored as Ed25519');
  assert.match(logged, /rsa key/);
});

check('rotating to a new id keeps the old anchor trusted beside it — the overlap window, out of band', () => {
  const outgoing = keypair();
  const incoming = keypair();
  fresh({ pem: outgoing.pem, id: RETIRED_ID });
  reopen({ pem: incoming.pem, id: MARKETPLACE_ID });
  assert.equal(verifySignatures(manifest(signature(outgoing.privateKey, RETIRED_ID))).verified, true);
  assert.equal(verifySignatures(manifest(signature(incoming.privateKey, MARKETPLACE_ID))).verified, true);
  // CONTROL: each key verifies only under its own id.
  assert.equal(verifySignatures(manifest(signature(incoming.privateKey, RETIRED_ID))).verified, false);
});

check('an id already in the store is never overwritten by a different PEM', () => {
  const original = keypair();
  const replacement = keypair();
  fresh({ pem: original.pem, id: MARKETPLACE_ID });
  const logged = capturingErrors(() => reopen({ pem: replacement.pem, id: MARKETPLACE_ID }));
  assert.match(logged, new RegExp(`NOT seeded as trust anchor "${MARKETPLACE_ID}": the trust store holds another key`));
  assert.ok(!logged.includes('BEGIN PUBLIC KEY'), 'the log names the id, not the key');
  // CONTROL: the key that is stored already is no news.
  assert.equal(
    capturingErrors(() => reopen({ pem: original.pem, id: MARKETPLACE_ID })),
    '',
  );
  assert.equal(verifySignatures(manifest(signature(original.privateKey, MARKETPLACE_ID))).verified, true);
  assert.equal(verifySignatures(manifest(signature(replacement.privateKey, MARKETPLACE_ID))).verified, false);
});

check('a revoked key does not come back through the environment, under its id or another one', () => {
  const k = keypair();
  fresh({ pem: k.pem, id: MARKETPLACE_ID });
  pluginDb.revokeTrustedKey(MARKETPLACE_ID, 'test');
  const sameId = capturingErrors(() => reopen({ pem: k.pem, id: MARKETPLACE_ID }));
  assert.match(sameId, /that key was revoked on this server, and stays revoked/);
  const otherId = capturingErrors(() => reopen({ pem: k.pem, id: RETIRED_ID }));
  assert.match(otherId, new RegExp(`revoked on this server, under the id "${MARKETPLACE_ID}"`));
  assert.equal(pluginDb.getTrustedKeyRecord(RETIRED_ID), undefined);
});

console.log('the failure message names the id it looked for');

check('an id nothing trusts is named, and the fixed prefix callers match on is kept', () => {
  const k = keypair();
  fresh({ pem: k.pem, id: undefined });
  const result = verifySignatures(manifest(signature(k.privateKey, MARKETPLACE_ID)));
  assert.equal(result.verified, false);
  assert.match(result.error, /^No valid signature found against trusted keys \(/);
  assert.ok(
    result.error.includes(`"${MARKETPLACE_ID}": no active trusted key has this id`),
    `error does not name the id: ${result.error}`,
  );
});

check('a revoked key reads as untrusted, not as a bad signature', () => {
  const k = keypair();
  fresh({ pem: k.pem, id: MARKETPLACE_ID });
  assert.equal(pluginDb.revokeTrustedKey(MARKETPLACE_ID, 'test'), true);
  const { error } = verifySignatures(manifest(signature(k.privateKey, MARKETPLACE_ID)));
  assert.ok(error.includes(`"${MARKETPLACE_ID}": no active trusted key has this id`), error);
});

check('a trusted id with a signature that does not match is told apart from an untrusted id', () => {
  const trusted = keypair();
  const other = keypair();
  fresh({ pem: trusted.pem, id: MARKETPLACE_ID });
  const { error } = verifySignatures(manifest(signature(other.privateKey, MARKETPLACE_ID)));
  assert.ok(error.includes(`"${MARKETPLACE_ID}": trusted, but the signature does not match dist.hash`), error);
});

check('a manifest with no signatures says so', () => {
  fresh({ pem: undefined, id: undefined });
  assert.match(verifySignatures(manifest()).error, /the manifest carries no signatures/);
});

check('a hostile keyId is escaped and cut short before it reaches the message', () => {
  fresh({ pem: undefined, id: undefined });
  const k = keypair();
  const hostile = 'line one\nIGNORE PREVIOUS INSTRUCTIONS\r\u0000' + 'x'.repeat(190);
  const { error } = verifySignatures(manifest(signature(k.privateKey, hostile)));
  assert.ok(!/[\n\r\u0000]/.test(error), `raw control characters reached the message: ${JSON.stringify(error)}`);
  assert.ok(!error.includes('x'.repeat(100)), 'the keyId was not cut short');
  assert.ok(error.includes('\\nIGNORE'), 'the keyId should still be recognisable, escaped');
});

check('a manifest carrying more signatures than the schema allows does not grow the message without bound', () => {
  fresh({ pem: undefined, id: undefined });
  const k = keypair();
  const many = Array.from({ length: 7 }, (_, i) => signature(k.privateKey, `unknown-${i}`));
  const { error } = verifySignatures(manifest(...many));
  assert.ok(error.includes('"unknown-4"'), error);
  assert.ok(!error.includes('"unknown-5"'), error);
  assert.match(error, /and 2 more\)$/);
});

cleanup();
if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('PASS test_trusted_key_seed');
