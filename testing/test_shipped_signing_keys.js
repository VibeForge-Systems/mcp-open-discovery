'use strict';

// THE KEYS THIS SERVER TRUSTS WITHOUT BEING TOLD TO (src/plugins/integrity/shipped-signing-keys.ts).
//
// Trusting a key by default is only safe if that key can vouch for nothing it did not sign, so the
// questions here are: does a server nobody configured install what the key signed and refuse the same
// bundle with one field changed; does the key's signature count when it covers only the code; does a
// revocation last through a restart and an upgrade; does the opt-out hold; and does any of it change
// what an operator's own key does.
//
// The keys are generated here and put in the list in place of the shipped ones, which the server reads
// from the module at each use. No check depends on which key a release ships.
//
// The manifest hash is held to testing/fixtures/manifest-hash-vectors.json. Its texts were written by
// hand and its digests computed outside JavaScript, and the publisher tests its own code against the
// same file, so the two sides cannot drift apart together.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const distHashV2 = require('./helpers/dist_hash_v2.js');

const REPO_ROOT = path.join(__dirname, '..');
const DIST = path.join(REPO_ROOT, 'dist-ts', 'src', 'plugins');
const SHIPPED = path.join(DIST, 'integrity', 'shipped-signing-keys.js');
const SHIPPED_ID = 'suite-shipped-key';
const OPERATOR_ID = 'suite-operator-key';
const DIST_HASH = 'mcpod-dist-v2:' + 'c'.repeat(64);

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipped-keys-'));
process.env.DATA_DIR = dataDir;
process.env.PLUGIN_DB_PATH = path.join(dataDir, 'plugin_store.db');
for (const name of ['VIBEFORGE_PUBLIC_KEY_PEM', 'VIBEFORGE_PUBLIC_KEY_ID', 'PLUGIN_TRUST_SHIPPED_KEYS']) {
  delete process.env[name];
}

const shippedModule = require(SHIPPED);
const REAL_LIST = shippedModule.SHIPPED_SIGNING_KEYS;
const pluginDb = require(path.join(DIST, 'db', 'plugin-db.js'));
const { manifestHash } = require(path.join(DIST, 'integrity', 'manifest-hash.js'));
const { verifySignatures } = require(path.join(DIST, 'integrity', 'signature-verifier.js'));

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
const ours = keypair();
const operators = keypair();
const shippedKey = (pair, id = SHIPPED_ID) => ({
  id,
  owner: 'suite',
  public_key_pem: pair.pem,
  shipped_since: '2026-01-02',
});

/** An empty database, and this list of shipped keys. */
function fresh(list = [shippedKey(ours)]) {
  pluginDb.closeDb();
  for (const name of fs.readdirSync(dataDir)) fs.rmSync(path.join(dataDir, name), { recursive: true, force: true });
  delete process.env.PLUGIN_TRUST_SHIPPED_KEYS;
  shippedModule.SHIPPED_SIGNING_KEYS = list;
}
const restart = () => pluginDb.closeDb();
const storedRows = () => pluginDb.getDb().prepare('SELECT id, is_active FROM trusted_signing_keys').all();
function trust(id, pair) {
  pluginDb.insertTrustedKey({
    id,
    key_type: 'enterprise',
    algorithm: 'Ed25519',
    public_key_pem: pair.pem,
    owner: 'suite',
    enterprise_id: null,
    added_at: new Date().toISOString(),
    added_by: 'suite',
  });
}

const sign = (text, pair, keyId) => ({
  alg: 'Ed25519',
  keyId,
  signature: crypto.sign(null, Buffer.from(text, 'utf8'), pair.privateKey).toString('base64'),
});
const base = (changes = {}) => ({
  manifestVersion: '2',
  name: 'fixture',
  version: '1.1.0',
  entry: 'dist/index.js',
  permissions: { network: true, exec: false },
  capabilities: { tools: ['fixture_tool'] },
  dist: { hash: DIST_HASH },
  ...changes,
});
/** The manifest with a signature by `pair` over the whole of it. */
const signedWhole = (manifest, pair = ours, keyId = SHIPPED_ID) => ({
  ...manifest,
  signatures: [...(manifest.signatures ?? []), sign(manifestHash(manifest), pair, keyId)],
});

console.log('the keys the server ships with');

const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'manifest-hash-vectors.json'), 'utf8'));
for (const vector of vectors.vectors) {
  check(`manifest hash, ${vector.name}: ${vector.why}`, () => {
    assert.equal(manifestHash(JSON.parse(vector.manifest)), vector.hash);
    const byHand = crypto.createHash('sha256').update(vector.canonical, 'utf8').digest('hex');
    assert.equal(`mcpod-manifest-v1:${byHand}`, vector.hash, 'the fixture disagrees with itself');
  });
}
for (const vector of vectors.refused) {
  check(`manifest hash, ${vector.name} is refused: ${vector.why}`, () => {
    assert.throws(() => manifestHash(JSON.parse(vector.manifest)));
  });
}

check('every key in the shipped list is a usable Ed25519 key under an id of its own', () => {
  assert.ok(Array.isArray(REAL_LIST));
  assert.equal(new Set(REAL_LIST.map((key) => key.id)).size, REAL_LIST.length, 'an id is listed twice');
  for (const key of REAL_LIST) {
    assert.match(key.id, /^[a-z0-9][a-z0-9-]{2,63}$/);
    assert.match(key.shipped_since, /^\d{4}-\d\d-\d\d$/);
    assert.equal(crypto.createPublicKey(key.public_key_pem).asymmetricKeyType, 'ed25519', key.id);
    assert.doesNotMatch(key.public_key_pem, /PRIVATE/);
    // The marketplace's key for every approved release, other authors' included. Trusting it is a
    // decision for the operator, so neither the key nor its id may ever be shipped.
    assert.doesNotMatch(key.id, /^vibeforge-\d{4}-\d\d$/, `${key.id} is an id of the marketplace's general key`);
  }
});

check('a server nobody configured accepts what the key signed, and stores nothing to do it', () => {
  fresh();
  assert.deepEqual(verifySignatures(signedWhole(base())), { verified: true, keyId: SHIPPED_ID, keyType: 'vibeforge' });
  assert.deepEqual(storedRows(), [], 'a shipped key was written to the database');
});

check('the signature holds for no other manifest', () => {
  fresh();
  const signed = signedWhole(base());
  const changes = {
    name: 'other',
    version: '9.9.9',
    entry: 'dist/other.js',
    permissions: { network: true, exec: true },
    capabilities: { tools: ['fixture_tool', 'another'] },
    dist: { hash: 'mcpod-dist-v2:' + 'd'.repeat(64) },
    hostDependencies: [{ name: 'better-sqlite3' }],
  };
  for (const [field, value] of Object.entries(changes)) {
    const result = verifySignatures({ ...signed, [field]: value });
    assert.equal(result.verified, false, `the signature survived a changed ${field}`);
    assert.match(result.error, /does not match this manifest/);
  }
  const reordered = Object.fromEntries(Object.entries(signed).reverse());
  assert.equal(verifySignatures(reordered).verified, true, 'CONTROL: the order of the fields is not a change');
});

check('the key counts for nothing when it signed only the code hash, which is all an operator key signs', () => {
  fresh();
  trust(OPERATOR_ID, operators);
  const manifest = base();
  const byOurs = verifySignatures({ ...manifest, signatures: [sign(DIST_HASH, ours, SHIPPED_ID)] });
  assert.equal(byOurs.verified, false, 'the shipped key was accepted over dist.hash alone');
  const byOperator = verifySignatures({ ...manifest, signatures: [sign(DIST_HASH, operators, OPERATOR_ID)] });
  assert.deepEqual([byOperator.verified, byOperator.keyId], [true, OPERATOR_ID], 'an operator key stopped working');
  const operatorOverManifest = verifySignatures(signedWhole(manifest, operators, OPERATOR_ID));
  assert.equal(operatorOverManifest.verified, false, 'an operator key was accepted over the manifest hash');
});

check('another author is refused, whatever id the signature claims', () => {
  fresh();
  const stranger = keypair();
  assert.equal(verifySignatures(signedWhole(base(), stranger, SHIPPED_ID)).verified, false);
  assert.equal(verifySignatures(signedWhole(base(), stranger, 'some-author')).verified, false);
  assert.equal(verifySignatures(base()).verified, false);
});

check('with both signatures present the one over the whole manifest is recorded, in either order', () => {
  fresh();
  trust(OPERATOR_ID, operators);
  const code = sign(DIST_HASH, operators, OPERATOR_ID);
  const whole = sign(manifestHash(base()), ours, SHIPPED_ID);
  for (const signatures of [
    [code, whole],
    [whole, code],
  ]) {
    assert.equal(verifySignatures(base({ signatures })).keyId, SHIPPED_ID);
  }
  // The operator chose to trust the other key, which vouches for the code alone. That is unchanged.
  assert.equal(verifySignatures(base({ version: '9.9.9', signatures: [code, whole] })).keyId, OPERATOR_ID);
});

check('a stored key that no longer parses does not stop the other signature, and is still the error alone', () => {
  fresh();
  trust(OPERATOR_ID, operators);
  pluginDb.getDb().prepare('UPDATE trusted_signing_keys SET public_key_pem = ?').run('not a key');
  const code = sign(DIST_HASH, operators, OPERATOR_ID);
  assert.equal(verifySignatures(signedWhole(base({ signatures: [code] }))).keyId, SHIPPED_ID);
  const alone = verifySignatures(base({ signatures: [code] }));
  assert.deepEqual([alone.verified, alone.keyId], [false, OPERATOR_ID]);
});

check('a revoked key stays revoked through a restart, and through a release that still ships it', () => {
  fresh();
  const signed = signedWhole(base());
  assert.equal(pluginDb.revokeTrustedKey(SHIPPED_ID, 'suite', 'suite'), true);
  for (const when of ['at once', 'after a restart']) {
    assert.equal(verifySignatures(signed).verified, false, `trusted ${when}`);
    const record = pluginDb.getTrustedKeyRecord(SHIPPED_ID);
    assert.deepEqual([record.is_active, record.revoke_reason, record.signature_covers], [0, 'suite', 'manifest'], when);
    assert.equal(pluginDb.listTrustedKeyRecords().length, 1, when);
    restart();
  }
  assert.equal(pluginDb.revokeTrustedKey(SHIPPED_ID, 'again', 'suite'), false, 'revoked twice');

  // The next release ships its replacement beside it.
  const next = keypair();
  shippedModule.SHIPPED_SIGNING_KEYS = [shippedKey(ours), shippedKey(next, 'suite-next-key')];
  restart();
  assert.equal(verifySignatures(signed).verified, false, 'an upgrade brought the revoked key back');
  assert.equal(verifySignatures(signedWhole(base(), next, 'suite-next-key')).verified, true);
});

check('a key that a later release no longer ships is no longer trusted', () => {
  fresh();
  const signed = signedWhole(base());
  assert.equal(verifySignatures(signed).verified, true);
  shippedModule.SHIPPED_SIGNING_KEYS = [];
  restart();
  assert.equal(verifySignatures(signed).verified, false);
});

check('PLUGIN_TRUST_SHIPPED_KEYS=false: no key is trusted that the operator did not add', () => {
  fresh();
  const signed = signedWhole(base());
  process.env.PLUGIN_TRUST_SHIPPED_KEYS = 'false';
  assert.equal(verifySignatures(signed).verified, false);
  assert.deepEqual(pluginDb.listTrustedKeyRecords(), []);
  assert.deepEqual(pluginDb.getAllTrustedKeys(), []);
  assert.equal(pluginDb.getTrustedKeyRecord(SHIPPED_ID), undefined);
  // Something else opens the same database without the setting, as a script on the host would.
  delete process.env.PLUGIN_TRUST_SHIPPED_KEYS;
  restart();
  assert.equal(pluginDb.listTrustedKeyRecords().length, 1);
  process.env.PLUGIN_TRUST_SHIPPED_KEYS = 'false';
  restart();
  assert.equal(verifySignatures(signed).verified, false, 'another process undid the setting');

  // An operator can still add that key by hand, and it keeps its rule: the whole manifest or nothing.
  trust(SHIPPED_ID, ours);
  assert.equal(verifySignatures(signed).verified, true);
  assert.equal(verifySignatures({ ...signed, version: '9.9.9' }).verified, false);
  assert.equal(verifySignatures(base({ signatures: [sign(DIST_HASH, ours, SHIPPED_ID)] })).verified, false);
});

check('an unreadable PLUGIN_TRUST_SHIPPED_KEYS is refused, not guessed', () => {
  fresh();
  process.env.PLUGIN_TRUST_SHIPPED_KEYS = 'flase';
  assert.throws(() => verifySignatures(signedWhole(base())), /PLUGIN_TRUST_SHIPPED_KEYS/);
});

check("no other key can be stored under a shipped key's id, by the tools or by the environment", () => {
  fresh();
  assert.throws(() => trust(SHIPPED_ID, operators), /is the id of a key this server ships with/);
  assert.deepEqual(storedRows(), []);
  pluginDb.closeDb();
  process.env.VIBEFORGE_PUBLIC_KEY_PEM = operators.pem;
  process.env.VIBEFORGE_PUBLIC_KEY_ID = SHIPPED_ID;
  const said = [];
  const original = console.error;
  console.error = (...args) => said.push(args.join(' '));
  try {
    assert.deepEqual(storedRows(), []);
  } finally {
    console.error = original;
    delete process.env.VIBEFORGE_PUBLIC_KEY_PEM;
    delete process.env.VIBEFORGE_PUBLIC_KEY_ID;
  }
  assert.match(said.join('\n'), /is the id of a key this server ships with/);
  assert.equal(verifySignatures(signedWhole(base())).verified, true);
});

check('the listing names the shipped key, says what each key covers, and puts active keys first', () => {
  fresh();
  trust(OPERATOR_ID, operators);
  const listed = pluginDb.listTrustedKeyRecords();
  assert.deepEqual(
    listed.map((key) => [key.id, key.signature_covers, key.is_active]),
    [
      [SHIPPED_ID, 'manifest', 1],
      [OPERATOR_ID, 'dist', 1],
    ],
  );
  assert.equal(listed[0].added_by, 'shipped with the server');
  pluginDb.revokeTrustedKey(SHIPPED_ID, 'suite', 'suite');
  assert.deepEqual(
    pluginDb.listTrustedKeyRecords().map((key) => key.id),
    [OPERATOR_ID, SHIPPED_ID],
  );
  assert.deepEqual(
    pluginDb.getAllTrustedKeys().map((key) => key.id),
    [OPERATOR_ID],
  );
});

// ---- A real install, in a process of its own, on a server nobody configured ----

function writeBundle(changes, signatures) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipped-keys-bundle-'));
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'dist', 'index.js'), 'module.exports.createPlugin = async () => {};\n');
  const manifest = base({
    name: 'shipped-key-fixture',
    capabilities: { tools: [], resources: [], prompts: [] },
    dist: { hash: distHashV2.distHashOf(path.join(root, 'dist')) },
  });
  const signed = { ...manifest, signatures: signatures(manifest), ...changes };
  fs.writeFileSync(path.join(root, 'mcp-plugin.json'), JSON.stringify(signed, null, 2));
  return root;
}

function install(source, env = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'shipped-keys-run-'));
  const childEnv = {
    ...process.env,
    DATA_DIR: workspace,
    PLUGIN_DB_PATH: path.join(workspace, 'plugin_store.db'),
    PLUGINS_ROOT: path.join(workspace, 'plugins'),
    ...env,
  };
  fs.mkdirSync(childEnv.PLUGINS_ROOT);
  const script = `
    require(${JSON.stringify(SHIPPED)}).SHIPPED_SIGNING_KEYS = ${JSON.stringify([shippedKey(ours)])};
    const pm = require(${JSON.stringify(path.join(DIST, 'plugin-manager.js'))});
    const db = require(${JSON.stringify(path.join(DIST, 'db', 'plugin-db.js'))});
    pm.install(${JSON.stringify(source)}, {})
      .then((r) => { const row = db.getPlugin(r.pluginId); return { id: r.pluginId, verified: row.signature_verified, signer: row.signer_key_id }; })
      .catch((e) => ({ error: e.message }))
      .then((out) => console.log('RESULT' + JSON.stringify({ ...out, rows: db.getAllPlugins().length })));
  `;
  try {
    const out = execFileSync(process.execPath, ['-e', script], {
      cwd: REPO_ROOT,
      env: childEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return JSON.parse(
      out
        .split('\n')
        .find((line) => line.startsWith('RESULT'))
        .slice('RESULT'.length),
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(source, { recursive: true, force: true });
  }
}
const whole = (manifest) => [sign(manifestHash(manifest), ours, SHIPPED_ID)];

check('a real install on a fresh server: verified, with the shipped key as its signer', () => {
  fresh();
  assert.deepEqual(install(writeBundle({}, whole)), {
    id: 'shipped-key-fixture@1.1.0',
    verified: 1,
    signer: SHIPPED_ID,
    rows: 1,
  });
});

check('the same bundle is refused with another version, by another key, or under the opt-out', () => {
  const stranger = keypair();
  const refusals = {
    'relabelled as another version': install(writeBundle({ version: '2.0.0' }, whole)),
    "signed by another author's key": install(
      writeBundle({}, (manifest) => [sign(manifest.dist.hash, stranger, 'vibeforge-2026-09')]),
    ),
    'signed over the code alone': install(writeBundle({}, (manifest) => [sign(manifest.dist.hash, ours, SHIPPED_ID)])),
    'under PLUGIN_TRUST_SHIPPED_KEYS=false': install(writeBundle({}, whole), { PLUGIN_TRUST_SHIPPED_KEYS: 'false' }),
  };
  for (const [what, result] of Object.entries(refusals)) {
    assert.match(result.error ?? '', /No valid signature found/, `${what}: ${JSON.stringify(result)}`);
    assert.equal(result.rows, 0, `${what}: a refused install left a row`);
  }
});

pluginDb.closeDb();
fs.rmSync(dataDir, { recursive: true, force: true });
if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall checks passed');
