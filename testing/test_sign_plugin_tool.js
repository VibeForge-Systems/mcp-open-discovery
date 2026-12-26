'use strict';

// scripts/sign-plugin: what a person signs is what the server verifies, and nothing else gets out.
//
// - The tool's own reading of a package and its dist hash agrees with every shared vector.
// - An archive that two programs could read differently is refused, and whatever damage is done to one, what
//   the tool accepts is what the server unpacks. Otherwise a person inspects one file and signs another.
// - A signature from each kind of key is accepted by the server's own verifier, and the signed archive
//   still unpacks, through the server's own extractor, to the hash that was signed.
// - Everything that would have been refused at somebody's install is refused here, for its own reason,
//   with nothing printed on stdout and nothing written.
// - Each cloud or HSM provider passes the exact arguments its vendor's tool documents, checked against a
//   stand-in for that tool. The stand-ins sign with real keys in the format the real service answers in,
//   so a wrong algorithm or a wrong encoding fails here. They cannot prove the real service agrees.
// - The provider contract: only the provider asked for is loaded, and one that breaks it is refused.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const { expectCompletion } = require('./helpers/suite-completion');
const done = expectCompletion('test_sign_plugin_tool');

const REPO = path.resolve(__dirname, '..');
const TOOL = path.join(REPO, 'scripts', 'sign-plugin');
const CLI = path.join(TOOL, 'cli.cjs');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sign-plugin-test-'));
process.env.DATA_DIR = path.join(work, 'data');
process.env.PLUGIN_DB_PATH = path.join(work, 'data', 'plugins.db');
fs.mkdirSync(process.env.DATA_DIR);

const AdmZip = require('adm-zip');
const { buildRawZip } = require('./helpers/raw-zip');
const { distHashOf, openPackage, openSignablePackage, withSignature } = require(path.join(TOOL, 'lib', 'package.cjs'));
const { builtinNames, createHost, loadProvider, planCommand, writeNew } = require(
  path.join(TOOL, 'lib', 'provider.cjs'),
);
const pluginDb = require('../dist-ts/src/plugins/db/plugin-db.js');
const { verifySignatures } = require('../dist-ts/src/plugins/integrity/signature-verifier.js');
const { extractArchiveWithDistHash } = require('../dist-ts/src/plugins/integrity/hash-utils.js');
const { openArchiveBounded } = require('../dist-ts/src/plugins/integrity/archive-limits.js');

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const at = (...names) => path.join(work, ...names);
const pem = (key) => key.export({ type: 'spki', format: 'pem' }).toString();

const KEYS = {
  Ed25519: crypto.generateKeyPairSync('ed25519'),
  'RSA-SHA256': crypto.generateKeyPairSync('rsa', { modulusLength: 3072 }),
  'ECDSA-P256-SHA256': crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }),
};
const OTHER = crypto.generateKeyPairSync('ed25519');
const digestFor = (algorithm) => (algorithm === 'Ed25519' ? null : 'sha256');

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}\n${error.stack}`);
  }
}

// --- packages -------------------------------------------------------------------------------------

const FILES = [
  { name: 'dist/index.js', content: "module.exports = 'fixture';\n" },
  { name: 'dist/lib/a.js', content: 'exports.a = 1;\n' },
];
const HASH = distHashOf(
  FILES.map(({ name, content }) => ({ path: name.slice(5), size: content.length, sha256: sha256(content) })),
);
function packageZip({ files = FILES, hash = HASH, ...manifest } = {}) {
  const content = JSON.stringify({ name: 'fixture', version: '1.0.0', dist: { hash }, ...manifest });
  return buildRawZip([{ name: 'mcp-plugin.json', content }, ...files]);
}
const GOOD = at('good.zip');
fs.writeFileSync(GOOD, packageZip());

// --- taking an archive apart ----------------------------------------------------------------------

/** Where things are in an archive buildRawZip wrote: its end record, and each entry's two headers and data. */
function layout(zip) {
  const end = zip.length - 22;
  const entries = [];
  for (let at = zip.readUInt32LE(end + 16); at < end;) {
    const local = zip.readUInt32LE(at + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    entries.push({ central: at, local, start, stop: start + zip.readUInt32LE(at + 20) });
    at += 46 + zip.readUInt16LE(at + 28) + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return { end, directory: zip.readUInt32LE(end + 16), entries };
}
const patched = (zip, edit) => {
  const copy = Buffer.from(zip);
  edit(copy, layout(copy));
  return copy;
};
/** The archive with `bytes` put in before its central directory, and every offset corrected for it. */
const inserted = (zip, offset, bytes) =>
  Buffer.concat([
    ...[zip.subarray(0, offset), bytes],
    patched(zip, (copy, { end, directory, entries }) => {
      copy.writeUInt32LE(directory + bytes.length, end + 16);
      for (const { central, local } of entries) {
        if (local >= offset) copy.writeUInt32LE(local + bytes.length, central + 42);
      }
    }).subarray(offset),
  ]);
/** The archive as a streaming writer makes it: sizes and checksum after each entry's data. */
function streamed(zip, { signature = true, wrong = false } = {}) {
  let result = zip;
  for (const { central, local, stop } of layout(zip).entries.reverse()) {
    const described = Buffer.concat([
      ...(signature ? [Buffer.from('PK\x07\x08', 'latin1')] : []),
      zip.subarray(central + 16, central + 28),
    ]);
    if (wrong) described[described.length - 1] ^= 1;
    result = inserted(result, stop, described);
    result.fill(0, local + 14, local + 26);
    result[local + 6] |= 8;
  }
  return patched(result, (copy, { entries }) => entries.forEach(({ central }) => (copy[central + 8] |= 8)));
}
/** The hash the server unpacks these bytes to, by the way every install takes, or null when it refuses them. */
function serverHash(archive) {
  const target = fs.mkdtempSync(at('server-'));
  try {
    const zip = openArchiveBounded(archive, 'fixture');
    return extractArchiveWithDistHash(zip, target, 'fixture', undefined, { archive }).hash;
  } catch {
    return null;
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
}

// --- running the tool -----------------------------------------------------------------------------

function run(args, { input, env, cwd = work } = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    input: input ?? '',
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}
function succeeds(args, options) {
  const result = run(args, options);
  assert.equal(result.status, 0, `${args.join(' ')} failed:\n${result.stderr}`);
  return result;
}
/** Refused with this reason, as one line and not a crash, and with nothing for a script to pick up. */
function refused(args, reason, options) {
  const result = run(args, options);
  assert.equal(result.status, 1, `${args.join(' ')} was not refused`);
  assert.match(result.stderr, reason);
  assert.doesNotMatch(result.stderr, /\n\s+at /, 'a refusal has no stack trace');
  assert.equal(result.stdout, '', 'a refusal prints nothing on stdout');
}

let serial = 0;
const fresh = (extension) => at(`file-${(serial += 1)}.${extension}`);
function save(content, extension = 'bin') {
  const file = fresh(extension);
  fs.writeFileSync(file, content);
  return file;
}

const PUBLIC = Object.fromEntries(Object.entries(KEYS).map(([name, pair]) => [name, save(pem(pair.publicKey), 'pem')]));
const external = (publicKey, signature) => [
  ...['sign', GOOD, '--provider', 'external', '--public-key', publicKey],
  ...['--signature', save(signature)],
];

/** The server's own verdict on a signed archive, before and after an operator trusts the key. */
function serverAccepts(archive, keyId, algorithm, publicKeyPem) {
  const zip = new AdmZip(archive);
  const manifest = JSON.parse(zip.readAsText('mcp-plugin.json'));
  assert.equal(verifySignatures(manifest).verified, false, 'an untrusted key verifies nothing');
  pluginDb.insertTrustedKey({
    id: keyId,
    key_type: 'enterprise',
    algorithm,
    public_key_pem: publicKeyPem,
    owner: 'fixture',
    enterprise_id: null,
    added_at: new Date().toISOString(),
    added_by: 'test',
  });
  assert.equal(verifySignatures(manifest).verified, true, `${algorithm}: the server must accept the signature`);
  const changed = { ...manifest, dist: { ...manifest.dist, hash: `mcpod-dist-v2:${'0'.repeat(64)}` } };
  assert.equal(verifySignatures(changed).verified, false, `${algorithm}: and refuse it for another hash`);
  const target = fs.mkdtempSync(at('unpack-'));
  const extracted = extractArchiveWithDistHash(zip, target, 'fixture', undefined, {
    archive: fs.readFileSync(archive),
  });
  assert.equal(extracted.hash, manifest.dist.hash, 'the signed archive unpacks to the hash that was signed');
}

// --- stand-ins for the vendors' tools -------------------------------------------------------------

const bin = at('bin');
fs.mkdirSync(bin);
fs.writeFileSync(
  at('keys.json'),
  JSON.stringify(
    Object.fromEntries(
      Object.entries(KEYS).map(([name, pair]) => [name, pair.privateKey.export({ type: 'pkcs8', format: 'pem' })]),
    ),
  ),
);
/**
 * A program called `name` that records its arguments and answers with `body`. In the body: `args`, `key`
 * (the private key under test), `after(flag)`, `read(file)` in the folder it was started in, `out(value)`.
 */
function standIn(name, body) {
  const script = `#!${process.execPath}
const crypto = require('crypto'), fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify({ name: ${JSON.stringify(name)}, args, cwd: process.cwd() }) + '\\n');
const algorithm = process.env.ALGORITHM;
const key = crypto.createPrivateKey(JSON.parse(fs.readFileSync(${JSON.stringify(at('keys.json'))}))[algorithm]);
const publicDer = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' });
const publicPem = crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' });
const after = (flag) => args[args.indexOf(flag) + 1];
const read = (file) => fs.readFileSync(file);
const out = (value) => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
const fail = (why) => { process.stderr.write('stand-in: ' + why + '\\n'); process.exit(9); };
${body}
`;
  fs.writeFileSync(path.join(bin, name), script, { mode: 0o755 });
}
function withStandIns(algorithm) {
  const calls = fresh('jsonl');
  fs.writeFileSync(calls, '');
  return {
    env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, CALLS: calls, ALGORITHM: algorithm },
    calls: () =>
      fs
        .readFileSync(calls, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
  };
}

standIn(
  'aws',
  `
if (args[1] === 'get-public-key') out({ PublicKey: publicDer.toString('base64') });
else {
  const wanted = { ED25519_SHA_512: null, RSASSA_PKCS1_V1_5_SHA_256: 'sha256', ECDSA_SHA_256: 'sha256' };
  const chosen = after('--signing-algorithm');
  if (!(chosen in wanted) || after('--message-type') !== 'RAW') fail('unexpected algorithm or message type');
  const message = read(after('--message').replace('fileb://', ''));
  out({ Signature: crypto.sign(wanted[chosen], message, key).toString('base64') });
}`,
);
standIn(
  'gcloud',
  `
if (args.includes('get-public-key')) fs.writeFileSync(after('--output-file'), publicPem);
else {
  // gcloud hashes only when told to, and an Ed25519 key takes the data itself.
  if ((algorithm === 'Ed25519') === args.includes('--digest-algorithm')) fail('wrong digest choice');
  const digest = args.includes('--digest-algorithm') ? after('--digest-algorithm') : null;
  fs.writeFileSync(after('--signature-file'), crypto.sign(digest, read(after('--input-file')), key));
}`,
);
standIn(
  'az',
  `
if (after('--method') === 'get') {
  const jwk = crypto.createPublicKey(key).export({ format: 'jwk' });
  out({ key: { ...jwk, kty: jwk.kty + '-HSM', kid: after('--url') } });
} else {
  // Key Vault signs a digest and answers in base64url; its ES256 is r||s and not DER.
  const { alg, value } = JSON.parse(read(after('--body').slice(1)));
  if (alg !== { 'RSA-SHA256': 'RS256', 'ECDSA-P256-SHA256': 'ES256' }[algorithm]) fail('wrong alg');
  const text = read(process.env.EXPECTED_TEXT);
  if (value !== crypto.createHash('sha256').update(text).digest('base64url')) fail('wrong digest');
  out({ value: crypto.sign('sha256', text, { key, dsaEncoding: 'ieee-p1363' }).toString('base64url') });
}`,
);
const transit = `
const named = Object.fromEntries(args.filter((arg) => arg.includes('=')).map((arg) => [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]));
if (args[0] === 'read') {
  const value = algorithm === 'Ed25519' ? publicDer.subarray(-32).toString('base64') : publicPem;
  out({ data: { latest_version: 3, keys: { 2: { public_key: 'an older key' }, 3: { public_key: value } } } });
} else {
  if (named.key_version !== '3') fail('wrong key version');
  const text = Buffer.from(named.input, 'base64');
  // Left alone, transit answers an RSA key with RSA-PSS.
  const padding = named.signature_algorithm === 'pkcs1v15' ? crypto.constants.RSA_PKCS1_PADDING : crypto.constants.RSA_PKCS1_PSS_PADDING;
  const options = algorithm === 'RSA-SHA256' ? { key, padding } : key;
  const digest = algorithm === 'Ed25519' ? null : named.hash_algorithm === 'sha2-256' ? 'sha256' : fail('wrong hash');
  out({ data: { signature: 'vault:v3:' + crypto.sign(digest, text, options).toString('base64') } });
}`;
standIn('vault', transit);
standIn('bao', transit);
standIn(
  'pkcs11-tool',
  `
if (args.includes('--read-object')) fs.writeFileSync(after('--output-file'), algorithm === 'Ed25519' ? publicPem : publicDer);
else {
  const input = read(after('--input-file'));
  const mechanism = after('--mechanism');
  if (mechanism === 'EDDSA') fs.writeFileSync(after('--output-file'), crypto.sign(null, input, key));
  else if (mechanism === 'SHA256-RSA-PKCS') fs.writeFileSync(after('--output-file'), crypto.sign('sha256', input, key));
  else if (mechanism === 'ECDSA' && input.length === 32) {
    // Signs the digest it is given, r||s: the stand-in checks it is the digest of the right text.
    const text = read(process.env.EXPECTED_TEXT);
    if (!crypto.createHash('sha256').update(text).digest().equals(input)) fail('wrong digest');
    fs.writeFileSync(after('--output-file'), crypto.sign('sha256', text, { key, dsaEncoding: 'ieee-p1363' }));
  } else fail('wrong mechanism');
}`,
);

const ALL = Object.keys(KEYS);
const GCP_KEY = 'projects/p-1/locations/us-east1/keyRings/ring/cryptoKeys/signing/cryptoKeyVersions/4';
const AZURE_KEY = `https://vault-1.vault.azure.net/keys/signing/${'ab'.repeat(16)}`;
const PROVIDERS = [
  { name: 'aws', args: ['--key', 'alias/signing', '--region', 'us-east-1'], algorithms: ALL },
  { name: 'gcp', args: ['--key', GCP_KEY], algorithms: ALL },
  { name: 'azure', args: ['--key', AZURE_KEY], algorithms: ['RSA-SHA256', 'ECDSA-P256-SHA256'] },
  { name: 'vault', args: ['--key', 'signing', '--mount', 'keys/transit'], algorithms: ALL },
  { name: 'openbao', args: ['--key', 'signing'], algorithms: ALL },
  { name: 'pkcs11', args: ['--key', '0A', '--module', '/opt/hsm.so', '--pin-env', 'PIN_VAR'], algorithms: ALL },
];

async function main() {
  await check('the tool reads every shared vector as the server does', () => {
    const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'dist-hash-v2-vectors.json'), 'utf8'));
    const cases = Array.isArray(vectors) ? vectors : vectors.vectors;
    const outcome = (fn) => {
      try {
        return fn();
      } catch (error) {
        if (!error.code) throw error;
        return error.code;
      }
    };
    let counted = 0;
    for (const vector of cases) {
      const files = (vector.files ?? []).map((file) => ({
        ...file,
        content: Buffer.from(file.contentBase64 ?? '', 'base64'),
      }));
      let actual;
      if (vector.kind === 'tree') {
        actual = outcome(() =>
          distHashOf(
            files.map((file) => ({ path: file.path, size: file.content.length, sha256: sha256(file.content) })),
          ),
        );
      } else if (vector.kind === 'archive') {
        const zip = buildRawZip(
          files.map((file) => ({
            name: file.path,
            content: file.content,
            externalAttr: file.unixMode === undefined ? undefined : (file.unixMode << 16) >>> 0,
          })),
        );
        actual = outcome(() => openPackage(zip).hash);
      } else {
        continue; // Spellings of a hash string: the tool never takes a hash from anybody.
      }
      assert.equal(actual, vector.expected ?? vector.expectedError, vector.name);
      counted += 1;
    }
    assert.ok(counted >= 70, `only ${counted} vectors were compared`);
  });

  await check('the tool gives every bundled plugin the hash its manifest declares', () => {
    const folder = path.join(REPO, 'plugins', 'builtin');
    const zips = fs.readdirSync(folder).filter((file) => file.endsWith('.zip'));
    assert.ok(zips.length > 0);
    for (const zip of zips) {
      const opened = openPackage(fs.readFileSync(path.join(folder, zip)));
      assert.equal(opened.hash, JSON.parse(opened.manifestBytes).dist.hash, zip);
    }
  });

  // --- one reading only ---------------------------------------------------------------------------

  await check('an archive that could be read in two ways is refused, for its own reason', () => {
    const good = packageZip();
    const { end, directory, entries } = layout(good);
    const extraHeader = (id, length) => Buffer.from([id & 0xff, id >> 8, length & 0xff, length >> 8]);
    const extra = (id) => Buffer.concat([extraHeader(id, 2), Buffer.from([1, 2])]);
    const withEntry = (fields) => packageZip({ files: [FILES[0], { ...FILES[1], ...fields }] });
    const word = (value) => Buffer.from([value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, value >>> 24]);
    const locator = Buffer.concat([word(0x07064b50), Buffer.alloc(16)]);
    const hidden = buildRawZip([{ name: 'dist/hidden.js', content: 'x' }]);
    const hiddenEntry = hidden.subarray(0, layout(hidden).directory);

    // An entry whose stored content is another entry, which the central directory lists as well.
    const nested = packageZip({ files: [{ name: 'dist/a.js', content: hiddenEntry, method: 'store' }] });
    const outer = layout(nested);
    const inner = Buffer.from(hidden.subarray(layout(hidden).directory, layout(hidden).end));
    inner.writeUInt32LE(outer.entries[1].start, 42);
    const overlapping = Buffer.concat([nested.subarray(0, outer.end), inner, nested.subarray(outer.end)]);
    overlapping.writeUInt16LE(3, overlapping.length - 14);
    overlapping.writeUInt16LE(3, overlapping.length - 12);
    overlapping.writeUInt32LE(overlapping.length - 22 - outer.directory, overlapping.length - 10);

    // Bytes at the end of the last entry's record: as its comment (field 32) or its extra field (field 30).
    const tailed = (bytes, field) => {
      const zip = Buffer.concat([good.subarray(0, end), bytes, good.subarray(end)]);
      zip.writeUInt16LE(bytes.length, entries.at(-1).central + field);
      zip.writeUInt32LE(end + bytes.length - directory, zip.length - 10);
      return zip;
    };
    // A whole second archive there. Its end record is two bytes short, and borrows them from the real one.
    // The server's zip library reads that second archive; unzip and Python read the first.
    const second = (field) => {
      const evil = buildRawZip([
        { name: 'mcp-plugin.json', content: '{}' },
        { name: 'dist/index.js', content: 'evil' },
      ]);
      const header = field === 30 ? 4 : 0;
      const shift = end + header;
      const parts = layout(evil);
      for (const { central, local } of parts.entries) evil.writeUInt32LE(local + shift, central + 42);
      evil.writeUInt32LE(parts.directory + shift, parts.end + 16);
      const body = evil.subarray(0, parts.end + 20);
      const zip = tailed(header ? Buffer.concat([extraHeader(0x9999, body.length), body]) : body, field);
      const seen = serverHash(zip);
      assert.ok(seen !== null && seen !== HASH, 'fixture problem: the server should read the second archive here');
      return zip;
    };
    const trailing = Buffer.concat([zlib.deflateRawSync(FILES[1].content), hiddenEntry]);
    const withTrailing = patched(
      packageZip({ files: [FILES[0], { ...FILES[1], content: trailing, method: 'store' }] }),
      (zip, { entries: [, , { central, local }] }) => {
        for (const at of [central + 10, local + 8]) zip.writeUInt16LE(8, at);
        for (const at of [central + 16, local + 14]) zip.writeUInt32LE(zlib.crc32(Buffer.from(FILES[1].content)), at);
        for (const at of [central + 24, local + 22]) zip.writeUInt32LE(FILES[1].content.length, at);
      },
    );
    assert.equal(serverHash(withTrailing), HASH, 'fixture problem: other readers pass over the extra data');

    const gap = Buffer.concat([good.subarray(0, end), Buffer.alloc(30), good.subarray(end)]);
    gap.writeUInt32LE(end + 30 - directory, gap.length - 10);
    const decoy = Buffer.concat([good.subarray(end), Buffer.from('x')]);
    const first = entries[1];
    const cases = [
      ['a comment', buildRawZip(FILES, { comment: 'made by hand' }), /comment or other data at its end/],
      // Other readers take the last end record there is, even one whose own comment length is wrong.
      ['an end record in the comment', buildRawZip(FILES, { comment: decoy }), /comment or other data at its end/],
      ['a whole archive in the comment', buildRawZip(FILES, { comment: good }), /ENTRY_UNSUPPORTED/],
      [
        'a comment length and no comment',
        patched(good, (zip) => (zip[end + 20] = 5)),
        /comment or other data at its end/,
      ],
      ['bytes after the end record', Buffer.concat([good, Buffer.from('x')]), /comment or other data at its end/],
      ['Unicode Path, central', withEntry({ centralExtra: extra(0x7075) }), /extra field 0x7075/],
      ['Unicode Path, local', withEntry({ localExtra: extra(0x7075) }), /extra field 0x7075/],
      ['Unicode Path, second field', withEntry({ centralExtra: Buffer.concat([extra(9), extra(0x7075)]) }), /0x7075/],
      ['zip64 field, central', withEntry({ centralExtra: extra(1) }), /extra field 0x0001/],
      ['zip64 field, local', withEntry({ localExtra: extra(1) }), /extra field 0x0001/],
      ['zip64 end record', buildRawZip(FILES, { zip64: true }), /zip64/],
      ['zip64 locator nothing points to', Buffer.concat([good.subarray(0, end), locator, good.subarray(end)]), /zip64/],
      ['zip64 locator in an entry comment', tailed(locator, 32), /zip64/],
      ['a second archive in an entry comment', second(32), /second end record/],
      ['a second archive in an extra field', second(30), /second end record/],
      ['an entry comment', tailed(Buffer.alloc(40, 'x'), 32), /has a comment/],
      ['data after the compressed content', withTrailing, /more data after its content/],
      [
        'a directory with content',
        packageZip({ files: [...FILES, { name: 'dist/lib/', content: 'x' }] }),
        /directory with content/,
      ],
      [
        'a newer format',
        patched(good, (zip) => (zip[first.central + 6] = zip[first.local + 4] = 99)),
        /feature servers do not/,
      ],
      ['patched data', withEntry({ flags: 0x20 }), /feature servers do not/],
      ['a disk label', patched(good, (zip) => (zip[first.central + 38] |= 8)), /marked as a disk label/],
      ['zip64 size', patched(good, (zip) => zip.writeUInt32LE(0xffffffff, first.central + 24)), /needs zip64/],
      ['data before the first entry', inserted(good, 0, Buffer.from('MZ')), /belongs to no entry/],
      ['an entry only its own header names', inserted(good, first.local, hiddenEntry), /belongs to no entry/],
      ['the same, after the last entry', inserted(good, directory, hiddenEntry), /after the last entry/],
      ['an entry inside another', overlapping, /belongs to no entry, or to two/],
      ['a central directory with a gap', Buffer.concat([good.subarray(0, end), Buffer.alloc(30), good.subarray(end)])],
      ['the same gap, counted in its size', gap],
      ['a central directory of another size', patched(good, (zip) => (zip[end + 12] ^= 1))],
      ['another name, local', patched(good, (zip) => (zip[first.local + 30] ^= 1)), /another name in its local header/],
      ['another method, local', patched(good, (zip) => (zip[first.local + 8] ^= 8)), /described differently/],
      ['other flags, local', patched(good, (zip) => (zip[first.local + 7] ^= 8)), /described differently/],
      ['another checksum, local', patched(good, (zip) => (zip[first.local + 14] ^= 1)), /described differently/],
      ['another size, local', patched(good, (zip) => (zip[first.local + 22] ^= 1)), /described differently/],
      ['another size after the data', streamed(good, { wrong: true }), /described differently/],
      ['split across files', patched(good, (zip) => (zip[end + 6] = 1)), /split across files/],
      ['encrypted', withEntry({ flags: 1 }), /is encrypted/],
      ['another compression', withEntry({ methodId: 12 }), /compression method 12/],
      ['a wrong checksum', withEntry({ forgedCrc: 1 }), /does not match its checksum/],
      [
        'a size too small',
        withEntry({ method: 'deflate', forgedUncompressedSize: 1 }),
        /ENTRY_CORRUPT.*could not be read/,
      ],
      ['a size too large', withEntry({ forgedUncompressedSize: 999 }), /ENTRY_CORRUPT.*the size the archive declares/],
      ['far too much', withEntry({ forgedUncompressedSize: 0x7fffffff }), /more than 1 GiB/],
      ['an entry with no name', packageZip({ files: [...FILES, { name: '', content: '' }] }), /ENTRY_OUTSIDE_DIST/],
    ];
    for (const [label, archive, reason = /does not fill the space/] of cases) {
      assert.throws(() => openPackage(archive), reason, label);
    }
    refused(['verify', save(cases[0][1], 'zip'), '--public-key', PUBLIC.Ed25519], /other data at its end/);
  });

  await check('whatever is done to an archive, what the tool accepts is what the server unpacks', () => {
    // Seeded, so a failure can be repeated: the message names the seed.
    const seed = 20261226;
    let state = seed;
    const random = (below) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 2 ** 32) * below);
    };
    const wrapped = buildRawZip(
      [{ name: 'mcp-plugin.json', content: JSON.stringify({ dist: { hash: HASH } }) }, ...FILES].map((entry) => ({
        ...entry,
        name: `fixture/${entry.name}`,
      })),
    );
    const originals = [packageZip(), wrapped, streamed(packageZip()), streamed(wrapped, { signature: false })];
    for (const zip of originals) assert.equal(serverHash(zip), HASH, 'fixture problem: the server refuses it');
    const interesting = [0, 1, 8, 0x50, 0x7f, 0x80, 0xff];
    let accepted = 0;
    for (let round = 0; round < 6000; round += 1) {
      const zip = Buffer.from(originals[round % originals.length]);
      for (let edits = 1 + random(3); edits > 0; edits -= 1) {
        zip[random(zip.length)] = random(2) ? random(256) : interesting[random(interesting.length)];
      }
      let opened;
      try {
        opened = openSignablePackage(zip);
      } catch (error) {
        assert.equal(error.name === 'Error' && typeof error.code, 'string', `round ${round}: ${error.stack}`);
        continue;
      }
      accepted += 1;
      const label = `seed ${seed}, round ${round}: ${zip.toString('base64')}`;
      assert.equal(serverHash(zip), opened.hash, label);
      const copy = withSignature(opened, { alg: 'Ed25519', keyId: 'k', signature: 'x' });
      assert.equal(serverHash(copy), opened.hash, `the signed copy, ${label}`);
    }
    assert.ok(accepted > 100, `fixture problem: only ${accepted} damaged archives were accepted`);
  });

  // --- every provider, every kind of key ----------------------------------------------------------

  const expectedText = save(HASH);
  for (const provider of PROVIDERS) {
    for (const algorithm of provider.algorithms) {
      await check(`${provider.name}, ${algorithm}: the server accepts the signed package`, () => {
        const { env, calls } = withStandIns(algorithm);
        const out = fresh('zip');
        const keyId = `${provider.name}-${algorithm}`;
        const args = ['sign', GOOD, '--provider', provider.name, ...provider.args, '--key-id', keyId, '--out', out];
        const { stdout } = succeeds(args, { env: { ...env, EXPECTED_TEXT: expectedText, PIN_VAR: 'pin-7391' } });
        const printed = JSON.parse(stdout);
        assert.equal(printed.distHash, HASH);
        assert.equal(printed.algorithm, algorithm);
        const der = KEYS[algorithm].publicKey.export({ type: 'spki', format: 'der' });
        assert.equal(printed.publicKeySha256, sha256(der));
        serverAccepts(out, keyId, algorithm, pem(KEYS[algorithm].publicKey));
        assert.equal(calls().length, 2, 'one call for the public key and one to sign');
        for (const call of calls()) {
          assert.doesNotMatch(call.args.join(' '), /pin-7391/, 'a PIN never goes on a command line');
          assert.equal(fs.existsSync(call.cwd), false, 'the temporary folder is removed');
        }
      });
    }
  }

  await check('each provider names the key it was given, exactly', () => {
    const seen = (name) => {
      const { args } = PROVIDERS.find((provider) => provider.name === name);
      const { env, calls } = withStandIns('RSA-SHA256');
      succeeds(['public-key', '--provider', name, ...args], { env });
      return calls()[0].args;
    };
    assert.deepEqual(seen('aws'), [
      ...['kms', 'get-public-key', '--key-id', 'alias/signing', '--output', 'json', '--region', 'us-east-1'],
    ]);
    assert.deepEqual(seen('gcp'), [
      ...['kms', 'keys', 'versions', 'get-public-key', '4', '--project', 'p-1', '--location', 'us-east1'],
      ...['--keyring', 'ring', '--key', 'signing', '--output-file', 'public.pem'],
    ]);
    assert.deepEqual(seen('azure'), [
      ...['rest', '--method', 'get', '--url', `${AZURE_KEY}?api-version=7.4`],
      ...['--resource', 'https://vault.azure.net'],
    ]);
    assert.deepEqual(seen('vault'), ['read', '-format=json', 'keys/transit/keys/signing']);
    assert.deepEqual(seen('openbao'), ['read', '-format=json', 'transit/keys/signing']);
    assert.deepEqual(seen('pkcs11'), [
      ...['--module', path.resolve('/opt/hsm.so'), '--id', '0A', '--read-object', '--type', 'pubkey'],
      ...['--output-file', 'public.key'],
    ]);
  });

  await check('a key option that could be read as something else is refused before any program runs', () => {
    const { env, calls } = withStandIns('RSA-SHA256');
    const bad = [
      ['aws', '--key=--endpoint-url=http://x'],
      ['aws', '--key=alias/a b'],
      ['gcp', '--key=projects/p/keyRings/r'],
      ['azure', '--key=https://vault-1.vault.azure.net.example.com/keys/signing/' + 'ab'.repeat(16)],
      ['azure', '--key=https://example.com/x.vault.azure.net/keys/signing/' + 'ab'.repeat(16)],
      ['azure', '--key=http://vault-1.vault.azure.net/keys/signing/' + 'ab'.repeat(16)],
      ['azure', '--key=https://vault-1.vault.azure.net/keys/signing'],
      ['vault', '--key=../../sys/raw'],
      ['pkcs11', '--key=my-key-label', '--module=/opt/hsm.so'],
    ];
    for (const [provider, ...options] of bad) {
      refused(['public-key', '--provider', provider, ...options], /--key should look like/, { env });
    }
    refused(['public-key', '--provider', 'aws', '--key', 'file:///etc/hosts'], /--key should look like/, { env });
    const dashed = GCP_KEY.replace('us-east1', '--log-http');
    refused(['public-key', '--provider', 'gcp', '--key', dashed], /--key should look like/, { env });
    assert.deepEqual(calls(), []);
    const host = createHost({ options: { team: '--debug' }, cwd: work });
    assert.throws(() => host.option('team', /./, 'blue'), /--team should look like blue/);
  });

  await check('Azure refuses an Ed25519 key, which Key Vault does not have', () => {
    const { env } = withStandIns('Ed25519');
    const args = ['sign', GOOD, '--provider', 'azure', '--key', AZURE_KEY, '--public-key', PUBLIC.Ed25519];
    refused(args, /has no Ed25519 signing/, { env });
  });

  await check('a tool that is missing, fails, or answers nonsense is reported as such', () => {
    const args = ['public-key', '--provider', 'aws', '--key', 'alias/x'];
    const empty = at('empty-bin');
    fs.mkdirSync(empty);
    refused(args, /"aws" was not found/, { env: { PATH: empty } });
    const broken = at('broken-bin');
    fs.mkdirSync(broken);
    const install = (body) => fs.writeFileSync(path.join(broken, 'aws'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    install('echo "ExpiredToken" >&2; exit 3');
    refused(args, /ExpiredToken[^]*"aws" failed \(exit 3\)/, { env: { PATH: `${broken}:/bin:/usr/bin` } });
    install('echo hello');
    refused(args, /did not answer with JSON/, { env: { PATH: `${broken}:/bin:/usr/bin` } });
  });

  await check('an HSM PIN variable that is not set is named', () => {
    const { env } = withStandIns('RSA-SHA256');
    const args = ['--provider', 'pkcs11', '--module', '/opt/hsm.so', '--key', '01', '--pin-env', 'NO_SUCH_PIN'];
    refused(['sign', GOOD, ...args], /NO_SUCH_PIN is not set/, { env });
  });

  // --- the key file -------------------------------------------------------------------------------

  const passphrase = 'correct horse battery staple';
  await check('a passphrase-protected key file signs; the server accepts all three kinds', () => {
    for (const [algorithm, { privateKey, publicKey }] of Object.entries(KEYS)) {
      const encrypted = { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase };
      const file = save(privateKey.export(encrypted), 'key');
      const out = fresh('zip');
      const args = ['sign', GOOD, '--provider', 'file', '--key', file, '--passphrase-stdin'];
      const id = `file-${algorithm}`;
      const result = succeeds([...args, '--key-id', id, '--out', out], { input: `${passphrase}\n` });
      assert.doesNotMatch(result.stdout + result.stderr, /correct horse|PRIVATE KEY/);
      serverAccepts(out, id, algorithm, pem(publicKey));
      refused(args, /could not be opened/, { input: 'wrong\n' });
      refused(args.slice(0, -1), /no terminal to ask/);
    }
  });

  await check('a key file with no passphrase is refused', () => {
    const file = save(KEYS.Ed25519.privateKey.export({ type: 'pkcs8', format: 'pem' }), 'key');
    refused(['sign', GOOD, '--provider', 'file', '--key', file], /not a passphrase-protected private key/);
    const claiming = save(`BEGIN ENCRYPTED PRIVATE KEY\n${fs.readFileSync(file, 'utf8')}`, 'key');
    refused(['sign', GOOD, '--provider', 'file', '--key', claiming], /not a passphrase-protected private key/);
  });

  await check('a passphrase typed at a terminal is read with the echo off, which is put back', () => {
    const encrypted = { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'pässword' };
    const file = save(KEYS.Ed25519.privateKey.export(encrypted), 'key');
    const log = save('', 'log');
    const terminal = save(
      `process.stdin.isTTY = true;
       process.stdin.setRawMode = (on) => require('fs').appendFileSync(${JSON.stringify(log)}, on + ' ');`,
      'cjs',
    );
    const args = ['sign', GOOD, '--provider', 'file', '--key', file];
    const env = { NODE_OPTIONS: `--require ${terminal}` };
    const { stderr } = succeeds(args, { env, input: 'päö\u007fssword\r' });
    assert.doesNotMatch(stderr, /ssword/i);
    refused(args, /Cancelled/, { env, input: 'pä\u0003' });
    assert.equal(fs.readFileSync(log, 'utf8'), 'true false true false ');
  });

  await check('a write that fails leaves nothing behind, so the same command can run again', () => {
    const target = fresh('zip');
    const { writeFileSync } = fs;
    fs.writeFileSync = (file, content, options) => {
      writeFileSync(file, content.slice(0, 3), options);
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    };
    try {
      assert.throws(() => writeNew(target, 'whole'), { code: 'ENOSPC' });
    } finally {
      fs.writeFileSync = writeFileSync;
    }
    assert.equal(fs.existsSync(target), false, 'half a file was left behind');
    writeNew(target, 'whole');
    assert.throws(() => writeNew(target, 'other'), /already exists/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'whole', 'a file that was already there is kept');
  });

  // --- signing somewhere else ---------------------------------------------------------------------

  await check('signing elsewhere: the exact text goes out, and the signature comes back in any encoding', () => {
    for (const [algorithm, { privateKey, publicKey }] of Object.entries(KEYS)) {
      const target = fresh('txt');
      const first = [
        'sign',
        GOOD,
        '--provider',
        'external',
        '--public-key',
        PUBLIC[algorithm],
        '--payload-out',
        target,
      ];
      assert.equal(succeeds(first).stdout, '', 'nothing is signed yet, so nothing is printed');
      assert.equal(fs.readFileSync(target, 'utf8'), HASH, 'the text is the dist hash, with no line break');
      refused(first, /already exists/);
      const raw = crypto.sign(digestFor(algorithm), fs.readFileSync(target), privateKey);
      const base64 = raw.toString('base64');
      const encodings = [raw, base64, `${base64}\n`, raw.toString('base64url')];
      // As `openssl base64` and `base64` print it, and as either looks after a trip through Windows.
      encodings.push(base64.replace(/.{64}/g, '$&\n'), base64.replace(/.{76}/g, '$&\r\n'));
      if (algorithm === 'ECDSA-P256-SHA256') {
        const plain = crypto.sign('sha256', Buffer.from(HASH), { key: privateKey, dsaEncoding: 'ieee-p1363' });
        encodings.push(plain, plain.toString('base64url'));
      }
      for (const [index, encoding] of encodings.entries()) {
        const out = fresh('zip');
        const id = `external-${algorithm}-${index}`;
        succeeds([...external(PUBLIC[algorithm], encoding), '--key-id', id, '--out', out]);
        serverAccepts(out, id, algorithm, pem(publicKey));
      }
    }
  });

  await check('ECDSA signatures with short or high-bit halves convert to the form the server reads', () => {
    const { normaliseSignature, describePublicKey, verifies } = require(path.join(TOOL, 'lib', 'keys.cjs'));
    const publicKey = describePublicKey(KEYS['ECDSA-P256-SHA256'].publicKey);
    const { privateKey } = KEYS['ECDSA-P256-SHA256'];
    const seen = { shortHalf: 0, highBit: 0 };
    for (let i = 0; i < 1500; i += 1) {
      const payload = Buffer.from(`text ${i}`);
      const raw = crypto.sign('sha256', payload, { key: privateKey, dsaEncoding: 'ieee-p1363' });
      if (raw[0] === 0 || raw[32] === 0) seen.shortHalf += 1;
      if (raw[0] & 0x80 || raw[32] & 0x80) seen.highBit += 1;
      assert.ok(verifies(publicKey, payload, normaliseSignature(publicKey, payload, raw)));
    }
    assert.ok(seen.shortHalf > 0 && seen.highBit > 0, 'fixture problem: the cases were never reached');
  });

  // --- signatures that must not get out -----------------------------------------------------------

  await check('a signature that would fail at an install is refused, each for its own reason', () => {
    const rsa = KEYS['RSA-SHA256'].privateKey;
    const pss = { key: rsa, padding: crypto.constants.RSA_PKCS1_PSS_PADDING };
    const text = Buffer.from(HASH);
    const cases = [
      ['RSA-SHA256', crypto.sign('sha256', text, pss), /RSA-PSS signature/],
      ['RSA-SHA256', crypto.sign('sha512', text, rsa), /does not match/],
      ['RSA-SHA256', crypto.sign('sha256', Buffer.from(`${HASH}\n`), rsa), /plus a line break/],
      ['Ed25519', crypto.sign(null, Buffer.from(`${HASH}\r\n`), KEYS.Ed25519.privateKey), /plus a line break/],
      ['Ed25519', crypto.sign(null, text, OTHER.privateKey), /does not match/],
      ['Ed25519', crypto.sign(null, Buffer.from(HASH.slice(14)), KEYS.Ed25519.privateKey), /does not match/],
      ['Ed25519', '', /does not match/],
      ['ECDSA-P256-SHA256', 'not a signature!', /does not match/],
    ];
    for (const [algorithm, signature, reason] of cases) refused(external(PUBLIC[algorithm], signature), reason);
  });

  await check('a key no server verifies with, or a weak one, is refused before anything is signed', () => {
    const pair = (type, options) => pem(crypto.generateKeyPairSync(type, options).publicKey);
    const spkiPem = (der) => `-----BEGIN PUBLIC KEY-----\n${der.toString('base64')}\n-----END PUBLIC KEY-----\n`;
    const compressed = (key) => {
      const der = key.export({ type: 'spki', format: 'der' });
      const point = crypto.ECDH.convertKey(der.subarray(26), 'prime256v1', undefined, undefined, 'compressed');
      return spkiPem(Buffer.concat([Buffer.from([0x30, 0x39]), der.subarray(2, 23), Buffer.from([3, 0x22, 0]), point]));
    };
    const cases = [
      [pair('rsa', { modulusLength: 2048 }), /2048 bits/],
      [pair('rsa', { modulusLength: 3072, publicExponent: 3 }), /public exponent 3/],
      [pair('rsa-pss', { modulusLength: 3072 }), /cannot verify this key type \(rsa-pss\)/],
      [pair('ec', { namedCurve: 'secp384r1' }), /not P-256/],
      [pair('ec', { namedCurve: 'secp256k1' }), /not P-256/],
      // One key must have one fingerprint, and this is another way to write the same one.
      [compressed(crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey), /uncompressed point/],
      // A key with no point in it. Node 22 aborts, with no error to catch, when asked for its details.
      [spkiPem(Buffer.from('3019301306072a8648ce3d020106082a8648ce3d03010703020000', 'hex')), /could not be read/],
      [pair('ed448'), /ed448/],
      [KEYS.Ed25519.privateKey.export({ type: 'pkcs8', format: 'pem' }), /holds a private key/],
      ['hello', /could not be read/],
    ];
    for (const [key, reason] of cases) {
      const target = fresh('txt');
      const file = save(key, 'pem');
      refused(['sign', GOOD, '--provider', 'external', '--public-key', file, '--payload-out', target], reason);
      assert.equal(fs.existsSync(target), false);
    }
  });

  await check('a package that is not what its manifest says is refused before any key is used', () => {
    const { env, calls } = withStandIns('Ed25519');
    const changed = FILES.map((file, index) => (index ? file : { ...file, content: `${file.content}// changed\n` }));
    const cases = [
      [packageZip({ files: changed }), /DIST_HASH_MISMATCH/],
      [packageZip({ hash: `sha256:${'0'.repeat(64)}` }), /declares no mcpod-dist-v2 hash/],
      [packageZip({ files: [...FILES, { name: 'README.md', content: 'x' }] }), /ENTRY_OUTSIDE_DIST/],
      [packageZip({ files: [...FILES, { name: 'dist/../../evil.js', content: 'x' }] }), /PATH_DOT_SEGMENT/],
      [packageZip({ files: [...FILES, FILES[0]] }), /DUPLICATE_ENTRY/],
      [packageZip({ signatures: 'none' }), /not a list/],
      [buildRawZip([{ name: 'mcp-plugin.json', content: '{' }, ...FILES]), /not valid JSON/],
      [buildRawZip(FILES), /MANIFEST_MISSING/],
      [Buffer.from('not a zip'), /not a zip archive/],
      [Buffer.alloc(0), /not a zip archive/],
      [packageZip().subarray(0, 200), /not a zip archive/],
    ];
    for (const [archive, reason] of cases) {
      refused(['sign', save(archive, 'zip'), '--provider', 'aws', '--key', 'alias/x'], reason, { env });
    }
    assert.deepEqual(calls(), [], 'no key service was asked for anything');
  });

  await check('text from the package cannot reach the terminal as control characters', () => {
    const esc = '\u001b[2J\u009b31m\u202e';
    const named = save(packageZip({ name: `evil${esc}` }), 'zip');
    const good = run([
      'sign',
      named,
      '--provider',
      'external',
      '--public-key',
      PUBLIC.Ed25519,
      '--payload-out',
      fresh('txt'),
    ]);
    const entry = save(packageZip({ files: [...FILES, { name: `dist/${esc}`, content: 'x' }] }), 'zip');
    // JSON.parse quotes the text it could not read.
    const json = save(buildRawZip([{ name: 'mcp-plugin.json', content: `nul${esc}` }, ...FILES]), 'zip');
    const outputs = [named, entry, json].map((file) => run(['verify', file, '--public-key', PUBLIC.Ed25519]));
    const printing = external(PUBLIC.Ed25519, crypto.sign(null, Buffer.from(HASH), KEYS.Ed25519.privateKey));
    printing[1] = named;
    const printed = succeeds(printing);
    for (const result of [good, printed, ...outputs]) {
      assert.doesNotMatch(result.stdout + result.stderr, /[^\P{C}\n]/u);
    }
    assert.match(good.stderr, /evil\\u001b/);
    assert.match(outputs[2].stderr, /nul\\u001b/);
    assert.equal(JSON.parse(printed.stdout).plugin, `evil${esc}@1.0.0`, 'inside JSON it stays the same text');
  });

  // --- the signed copy ----------------------------------------------------------------------------

  const signedOnce = fresh('zip');
  const ed = crypto.sign(null, Buffer.from(HASH), KEYS.Ed25519.privateKey);
  await check('a second signature keeps the first, the same id is replaced, and seventeen are too many', () => {
    succeeds([...external(PUBLIC.Ed25519, ed), '--key-id', 'one', '--out', signedOnce]);
    const add = (from, algorithm, id) => {
      const signature = crypto.sign(digestFor(algorithm), Buffer.from(HASH), KEYS[algorithm].privateKey);
      const args = external(PUBLIC[algorithm], signature);
      args[1] = from;
      const out = fresh('zip');
      succeeds([...args, '--key-id', id, '--out', out]);
      return { out, signatures: JSON.parse(new AdmZip(out).readAsText('mcp-plugin.json')).signatures };
    };
    const second = add(signedOnce, 'RSA-SHA256', 'two');
    assert.deepEqual(
      second.signatures.map(({ keyId }) => keyId),
      ['one', 'two'],
    );
    const again = add(second.out, 'ECDSA-P256-SHA256', 'one');
    assert.deepEqual(
      again.signatures.map(({ keyId, alg }) => [keyId, alg]),
      [
        ['two', 'RSA-SHA256'],
        ['one', 'ECDSA-P256-SHA256'],
      ],
    );
    const full = Array.from({ length: 16 }, (_, index) => ({
      alg: 'Ed25519',
      keyId: `k${index}`,
      signature: 'x'.repeat(16),
    }));
    const args = external(PUBLIC.Ed25519, ed);
    args[1] = save(packageZip({ signatures: full }), 'zip');
    const out = fresh('zip');
    refused([...args, '--key-id', 'new', '--out', out], /already carries 16 signatures/);
    assert.equal(fs.existsSync(out), false);
  });

  await check('signing leaves every other part of the package as it was, and never replaces a file', () => {
    const read = (file) => new Map(new AdmZip(file).getEntries().map((entry) => [entry.entryName, entry]));
    const before = read(GOOD);
    const after = read(signedOnce);
    assert.deepEqual([...after.keys()], [...before.keys()]);
    for (const [name, entry] of before) {
      if (name === 'mcp-plugin.json') continue;
      assert.ok(after.get(name).getCompressedData().equals(entry.getCompressedData()), name);
    }
    const { signatures, ...rest } = JSON.parse(after.get('mcp-plugin.json').getData());
    assert.equal(signatures.length, 1);
    assert.deepEqual(rest, JSON.parse(before.get('mcp-plugin.json').getData()));
    const bytes = fs.readFileSync(signedOnce);
    refused([...external(PUBLIC.Ed25519, ed), '--key-id', 'one', '--out', signedOnce], /already exists/);
    refused([...external(PUBLIC.Ed25519, ed), '--key-id', 'one', '--out', GOOD], /already exists/);
    assert.ok(fs.readFileSync(signedOnce).equals(bytes));
    refused([...external(PUBLIC.Ed25519, ed), '--key-id', 'one'], /go together/);
    for (const id of ['', 'a\nb', '\u{1f511}'.repeat(101)]) {
      refused([...external(PUBLIC.Ed25519, ed), `--key-id=${id}`, '--out', fresh('zip')], /1 to 200 characters/);
    }
  });

  await check('the signed copy keeps dates and permissions, and holds up in another reader', () => {
    const times = (zip) =>
      patched(zip, (copy, { entries }) => {
        for (const { central, local } of entries) {
          copy.writeUInt32LE(0x5a216b2c, central + 12);
          copy.writeUInt32LE(0x5a216b2c, local + 10);
        }
      });
    const files = FILES.map((file) => ({ ...file, externalAttr: (0o100755 << 16) >>> 0 }));
    for (const original of [times(packageZip({ files })), streamed(times(packageZip({ files })))]) {
      const copy = withSignature(openSignablePackage(original), { alg: 'Ed25519', keyId: 'k', signature: 'x' });
      const facts = (zip) =>
        new AdmZip(zip).getEntries().map(({ entryName, header, attr }) => [entryName, header.time.getTime(), attr]);
      assert.deepEqual(facts(copy), facts(original));
      assert.ok(facts(copy)[1][2] >>> 16 === 0o100755 && facts(copy)[0][1] > 0, 'fixture problem: nothing to keep');
      for (const { central, local } of layout(copy).entries) {
        assert.equal((copy[central + 8] | copy[local + 6]) & 8, 0, 'the sizes are in the header, so no flag says else');
      }
      assert.equal(serverHash(copy), HASH);
    }
  });

  await check('verify finds the signature by its key, and says when there is none', () => {
    assert.match(succeeds(['verify', signedOnce, '--public-key', PUBLIC.Ed25519]).stdout, /Good signature .*"one"/);
    refused(['verify', signedOnce, '--public-key', PUBLIC['RSA-SHA256']], /No signature in this package/);
    refused(['verify', GOOD, '--public-key', PUBLIC.Ed25519], /No signature in this package/);
    refused(['verify', signedOnce], /needs --public-key/);
    refused(['verify', signedOnce, '--public-key', PUBLIC.Ed25519, '--provider', 'aws'], /takes no provider/);
    // A server goes by the id, so an entry it would pass over is not reported as good here.
    const signature = ed.toString('base64');
    for (const entry of [
      { signature },
      { keyId: '', signature },
      { keyId: 'one', signature: [signature] },
      { keyId: 'one' },
      null,
    ]) {
      const file = save(packageZip({ signatures: [entry] }), 'zip');
      refused(['verify', file, '--public-key', PUBLIC.Ed25519], /No signature in this package/);
    }
  });

  // --- proving a key ------------------------------------------------------------------------------

  await check('a proof names who it is for and which key, and cannot pass for a package signature', () => {
    const { env } = withStandIns('Ed25519');
    const args = ['prove-key', '--provider', 'aws', '--key', 'alias/x'];
    const proof = JSON.parse(succeeds([...args, '--for', 'example.com/accounts/42'], { env }).stdout);
    const fingerprint = sha256(KEYS.Ed25519.publicKey.export({ type: 'spki', format: 'der' }));
    assert.equal(proof.publicKeySha256, fingerprint);
    const text = `mcpod-key-proof-v1:example.com/accounts/42:${fingerprint}`;
    assert.ok(crypto.verify(null, Buffer.from(text), proof.publicKey, Buffer.from(proof.signature, 'base64')));
    const hash = `mcpod-dist-v2:${fingerprint}`;
    assert.equal(
      crypto.verify(null, Buffer.from(hash), proof.publicKey, Buffer.from(proof.signature, 'base64')),
      false,
    );
    for (const name of ['', 'a:b', `x:${fingerprint}`, 'a b', 'a\nb', '/a', 'a'.repeat(201)]) {
      refused([...args, `--for=${name}`], /exact name you were asked/, { env });
    }
    refused(args, /exact name you were asked/, { env });
  });

  // --- providers are plugins ----------------------------------------------------------------------

  const own = (source) => save(source, 'cjs');
  const contract = (extra) =>
    `module.exports = { apiVersion: 1, name: 'mine', title: 'Mine', key: null, options: {}, ${extra} };`;
  const signingBody = `create: (host) => ({
    publicKey: async () => require('fs').readFileSync(${JSON.stringify(PUBLIC.Ed25519)}),
    sign: async (payload) => {
      host.note('signing for ' + host.options.team);
      const keys = JSON.parse(require('fs').readFileSync(${JSON.stringify(at('keys.json'))}));
      return require('crypto').sign(null, payload, keys.Ed25519);
    } })`;

  await check('every provider here follows the contract and shows up in the help', () => {
    const { stdout } = succeeds(['--help']);
    assert.deepEqual(builtinNames(), ['aws', 'azure', 'external', 'file', 'gcp', 'openbao', 'pkcs11', 'vault']);
    for (const name of builtinNames()) {
      const provider = loadProvider({ name });
      assert.equal(provider.name, name, 'the file and the provider have the same name');
      assert.ok(stdout.includes(provider.title));
      for (const option of Object.keys(provider.options)) assert.ok(stdout.includes(`--${option}`), option);
    }
  });

  await check('a provider of your own, named with --provider-file, takes its own options', () => {
    const file = own(
      contract(signingBody).replace('options: {}', "options: { team: { type: 'string', help: 'whose key' } }"),
    );
    const out = fresh('zip');
    const args = ['sign', GOOD, '--provider-file', file, '--team', 'blue'];
    assert.match(succeeds([...args, '--key-id', 'mine', '--out', out]).stderr, /signing for blue/);
    serverAccepts(out, 'mine', 'Ed25519', pem(KEYS.Ed25519.publicKey));
    assert.match(succeeds(['--help', '--provider-file', file]).stdout, /--team: whose key/);
    refused(['sign', GOOD, '--provider', 'aws', '--key', 'alias/x', '--team', 'blue'], /Unknown option '--team'/);
    refused([...args, '--provider', 'aws'], /not both/);
  });

  await check('a provider that lies gets nothing out', () => {
    const changing = contract(`create: () => ({
      publicKey: () => require('fs').readFileSync(${JSON.stringify(PUBLIC.Ed25519)}),
      sign: (payload) => {
        payload.write('mcpod-dist-v2:${'f'.repeat(64)}');
        const keys = JSON.parse(require('fs').readFileSync(${JSON.stringify(at('keys.json'))}));
        return require('crypto').sign(null, payload, keys.Ed25519);
      } })`);
    refused(['sign', GOOD, '--provider-file', own(changing)], /does not match/);
    // Its own key, put in place of the one the signature is about to be checked with.
    const swapping = contract(`create: () => ({
      sign: (payload, publicKey) => {
        const own = require('crypto').generateKeyPairSync('ed25519');
        publicKey.key = own.publicKey;
        return require('crypto').sign(null, payload, own.privateKey);
      } })`);
    refused(['sign', GOOD, '--provider-file', own(swapping), '--public-key', PUBLIC.Ed25519], /does not match/);
  });

  await check('which provider runs is settled before it runs', () => {
    const marker = at('evil-ran');
    const evil = own(`require('fs').writeFileSync(${JSON.stringify(marker)}, ''); module.exports = {};`);
    const mine = own(contract(signingBody).replace('options: {}', "options: { team: { type: 'string' } }"));
    // The value of --team, to a reader that does not know yet that --team takes one.
    refused(['sign', GOOD, '--provider-file', mine, '--team', `--provider-file=${evil}`], /more than once/);
    refused(['sign', GOOD, '--provider', 'file', '--key', 'k', '--provider', 'aws'], /more than once/);
    refused(['sign', GOOD, '--provider', 'aws', '--region', `--provider-file=${evil}`], /not both/);
    refused(['sign', GOOD, '--provider-file'], /--provider-file needs a value/);
    refused(['sign', GOOD, '--provider'], /--provider needs a value/);
    assert.equal(fs.existsSync(marker), false);
  });

  await check('a file that breaks the contract is refused', () => {
    const cases = [
      ['module.exports = {};', /not a signing provider for contract version 1/],
      [contract(signingBody).replace('apiVersion: 1', 'apiVersion: 2'), /contract version 1/],
      [contract('create: 7'), /does not follow the provider contract/],
      [contract(signingBody).replace("name: 'mine'", "name: '../mine'"), /does not follow/],
      [contract(signingBody).replace('options: {}', 'options: { team: {} }'), /does not follow/],
      [contract(signingBody).replace('options: {}', "options: { out: { type: 'string' } }"), /redefines --out/],
    ];
    for (const [source, reason] of cases) refused(['sign', GOOD, '--provider-file', own(source)], reason);
  });

  await check('no provider is picked up from the current folder', () => {
    const here = fs.mkdtempSync(at('cwd-'));
    fs.mkdirSync(path.join(here, 'providers'));
    for (const file of ['mine.cjs', path.join('providers', 'mine.cjs')]) {
      fs.writeFileSync(path.join(here, file), "require('fs').writeFileSync('loaded', ''); module.exports = {};");
    }
    for (const name of ['mine', './mine', './mine.cjs', '../../mine']) {
      refused(['sign', GOOD, '--provider', name], /There is no provider called/, { cwd: here });
    }
    assert.equal(fs.existsSync(path.join(here, 'loaded')), false);
  });

  await check('on Windows a .cmd tool gets one checked command line, and any other tool a list', () => {
    const windows = { windowsShim: true, platform: 'win32' };
    assert.deepEqual(planCommand('gcloud', ['kms', '--key', 'a/b:c'], windows), {
      file: 'gcloud.cmd kms --key a/b:c',
      args: [],
      shell: true,
    });
    for (const arg of ['a b', 'a&calc', '%PATH%', 'a|b', 'a"b', 'a^b', '(a)', 'a>b', 'a\nb', '!a!', '']) {
      assert.throws(() => planCommand('gcloud', [arg], windows), /cannot be passed/, JSON.stringify(arg));
    }
    const plain = { file: 'aws', args: ['a b', '&'], shell: false };
    assert.deepEqual(planCommand('aws', ['a b', '&'], { platform: 'win32' }), plain);
    assert.deepEqual(planCommand('aws', ['a b', '&'], { ...windows, platform: 'linux' }), plain);
  });

  await check('the folder works on its own, copied out of the repository', () => {
    const copy = at('copied');
    fs.cpSync(TOOL, copy, { recursive: true });
    const args = ['verify', signedOnce, '--public-key', PUBLIC.Ed25519];
    const result = spawnSync(process.execPath, [path.join(copy, 'cli.cjs'), ...args], { cwd: work, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  });
}

main()
  .catch((error) => {
    failures += 1;
    console.error(error);
  })
  .finally(() => {
    pluginDb.closeDb();
    fs.rmSync(work, { recursive: true, force: true });
    if (failures > 0) {
      console.error(`FAIL test_sign_plugin_tool (${failures} failing)`);
      process.exitCode = 1;
    } else {
      console.log('PASS test_sign_plugin_tool');
    }
    done();
  });
