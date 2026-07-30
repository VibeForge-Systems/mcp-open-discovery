'use strict';

// Regression tests for the plugin/tool-surface security hardening (launch-readiness audit):
// zip-slip extraction guard, memory-cmdb regex-injection/ReDoS safety + confined migrate path,
// and credentials AES-256-GCM (auth tag, tamper detection, legacy-CBC back-compat).
//
// The zip-slip half used to be a pure string-predicate test: it called assertSafeZipEntry on
// literal strings and never built an archive, never called importPluginFromFile, never called
// extractAllTo. It therefore asserted nothing about where bytes actually land, and it could not
// notice the assumption the guard is entirely built on — that adm-zip surfaces entry names raw.
// The archive-backed tests below close that, using testing/helpers/raw-zip.js because
// AdmZip.addFile normalises every hostile name away before it reaches the archive.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const AdmZip = require('adm-zip');

const {
  assertSafeZipEntry,
  importPluginFromFile,
} = require('../dist-ts/src/plugins/marketplace/local-import.js');
const { computeDistHashFromZip } = require('../dist-ts/src/plugins/integrity/hash-utils.js');
const { buildRawZip } = require('./helpers/raw-zip.js');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeArchive(entries) {
  const file = path.join(tmpDir('mcpod-zipfix-'), 'plugin.zip');
  fs.writeFileSync(file, buildRawZip(entries));
  return file;
}

function testZipSlipRejected() {
  // The extraction guard must reject traversal / absolute / drive-letter entry names. (adm-zip's
  // addFile normalizes traversal out on write, so a genuine zip-slip archive comes from an
  // external crafting tool; the guard is what protects extractAllTo, tested directly here.)
  const malicious = [
    '../../evil.js',
    '..\\..\\evil.js',
    '/etc/passwd',
    'C:/Windows/win.ini',
    'dist/../../escape.js',
    // Any literal backslash. Not merely a traversal spelling: adm-zip folds '\' to '/' at
    // extraction while the dist-hash marker matches the raw name, so an accepted backslash
    // entry is extracted but never hashed. See testBackslashShadowEntryRejected below.
    'dist\\index.js',
    'dist\\sub\\util.js',
    // Drive-RELATIVE, no separator. On Windows path.resolve reads `C:evil.js` against that
    // drive's working directory, which is not the extraction root.
    'C:evil.js',
    'c:evil.js',
    '\\\\server\\share\\evil.js',
    'a/../../x.js',
    '',
  ];
  for (const name of malicious) {
    assert.throws(() => assertSafeZipEntry(name), /unsafe zip entry|path traversal/i,
      `must reject unsafe entry: ${JSON.stringify(name)}`);
  }

  // Legitimate relative entries must pass.
  for (const name of [
    'dist/index.js',
    'dist/sub/util.js',
    'mcp-plugin.json',
    'plugin@1.0.0/dist/index.js',
    'dist/',
    'dist/sub/',
  ]) {
    assert.doesNotThrow(() => assertSafeZipEntry(name), `must allow safe entry: ${name}`);
  }

  console.log('  ok zip-slip guard rejects traversal/absolute/drive/backslash entries, allows safe ones');
}

function testAdmZipSurfacesRawEntryNames() {
  // THE load-bearing assumption behind the whole guard: adm-zip hands back the entry name
  // exactly as it appears in the central directory, un-normalised. The guard runs BEFORE
  // adm-zip's own canonical()/sanitize(), which is why it can reject rather than silently
  // rewrite. If a future adm-zip ever normalised entryName in the getter, the guard would
  // become a no-op and every string-predicate test above would still pass, green.
  //
  // Fixtures must come from outside adm-zip: AdmZip.addFile runs Utils.zipnamefix, which
  // strips exactly these forms before they reach the archive.
  const hostile = [
    '../../evil.js',
    '/etc/passwd',
    'C:/Windows/win.ini',
    '..\\..\\evilbs.js',
    'dist/../../escape.js',
    'dist\\index.js',
    'dist/ok.js',
  ];
  const zip = new AdmZip(buildRawZip(hostile.map((name) => ({ name, content: 'x' }))));
  assert.deepStrictEqual(
    zip.getEntries().map((entry) => entry.entryName),
    hostile,
    'adm-zip must surface raw central-directory names; if it normalises them the guard is dead code',
  );

  // isDirectory must stay a pure name-suffix test, never derived from external attributes —
  // computeDistHashFromZip's `!entry.isDirectory` filter decides what the integrity hash covers.
  const dirProbe = new AdmZip(
    buildRawZip([
      { name: 'dist/', content: '' },
      // A file whose external attrs claim "directory", but whose name has no trailing slash.
      { name: 'dist/looks-like-dir', content: 'FILE', externalAttr: (0o40755 << 16) | 0x10 },
      { name: 'dist/plain.js', content: 'x' },
    ]),
  );
  assert.deepStrictEqual(
    dirProbe.getEntries().map((entry) => entry.isDirectory),
    [true, false, false],
    'isDirectory must follow the trailing separator only, not external file attributes',
  );

  console.log('  ok adm-zip surfaces raw entry names and derives isDirectory from the name alone');
}

async function testBackslashShadowEntryRejected() {
  // A demonstrated integrity bypass, not a theoretical one. An archive carrying BOTH
  // `dist/index.js` and `dist\index.js`:
  //   - the guard used to fold '\' to '/' purely to run the traversal check and then throw
  //     the folded form away, so the backslash entry was ALLOWED;
  //   - the dist-hash marker /(?:^|\/)dist\// matches the RAW name, so the backslash entry
  //     was never hashed and the archive hashed byte-identically to the benign one;
  //   - adm-zip's Utils.canonical folds '\' to '/' at extraction, so both entries resolve to
  //     <root>/dist/index.js and extractAllTo(overwrite=true) lets the LAST one win.
  // Net: manifest.dist.hash matched, the signature over it verified, and the extracted
  // dist/index.js was attacker-controlled.
  const evil = [
    { name: 'dist/index.js', content: 'LEGIT' },
    { name: 'dist\\index.js', content: 'EVIL' },
    { name: 'mcp-plugin.json', content: '{"manifestVersion":"2"}' },
  ];
  const benign = [evil[0], evil[2]];

  // The bypass premise still holds — this is why rejecting the entry is the fix, and it is
  // asserted so that a future hash change that closes the gap differently is noticed here.
  assert.strictEqual(
    computeDistHashFromZip(new AdmZip(buildRawZip(evil))),
    computeDistHashFromZip(new AdmZip(buildRawZip(benign))),
    'premise: the backslash entry is invisible to the dist hash',
  );

  // ...and the extraction collision still holds: both names land on one path.
  const dest = tmpDir('mcpod-bs-');
  new AdmZip(buildRawZip(evil)).extractAllTo(dest, true);
  assert.strictEqual(
    fs.readFileSync(path.join(dest, 'dist/index.js'), 'utf8'),
    'EVIL',
    'premise: the unhashed backslash entry overwrites the hashed one on disk',
  );

  // Therefore the archive must be refused at import, before any of that can happen.
  await assert.rejects(
    () => importPluginFromFile(writeArchive(evil)),
    /unsafe zip entry/i,
    'an archive with a backslash entry name must be rejected at import',
  );

  console.log('  ok backslash shadow entry (hash-invisible, extraction-colliding) is rejected at import');
}

async function testHostileArchiveRejectedEndToEnd() {
  // The string-predicate test above never builds an archive. This one does, and drives the
  // real entry point, so it also covers the ordering that makes the guard meaningful: the
  // rejection has to happen before extraction, not after.
  const hostile = [
    { name: 'dist/ok.js', content: 'OK' },
    { name: '../../evil.js', content: 'EVIL' },
    { name: 'mcp-plugin.json', content: '{"manifestVersion":"2"}' },
  ];
  await assert.rejects(
    () => importPluginFromFile(writeArchive(hostile)),
    /unsafe zip entry|path traversal/i,
    'a traversal entry must be rejected at import',
  );

  // Defence in depth: even with the guard bypassed, nothing may land outside the root.
  //
  // This probe used to walk `dest` and assert every file it found started with `dest + sep`.
  // That is true BY CONSTRUCTION — a walk rooted at dest can only ever yield paths under dest,
  // so a file written outside was simply never enumerated and the assertion could not fail.
  // It is the same class of defect as the one this whole file is about: a check that looks
  // like a check and enforces nothing.
  //
  // The fix is to give the escape somewhere to land that we also look at. Extract into a
  // SUBDIRECTORY of a fresh parent, then assert the parent contains that subdirectory and
  // nothing else — a `../` escape from the extraction root lands in the parent, which is
  // enumerated, so the assertion can actually fail. Verified by construction below.
  const parent = fs.realpathSync(tmpDir('mcpod-contain-'));
  const dest = path.join(parent, 'root');
  fs.mkdirSync(dest);
  try {
    new AdmZip(buildRawZip(hostile)).extractAllTo(dest, true);
  } catch {
    // An entry may fail to extract (a drive-letter name makes chmod ENOENT on Linux, on
    // both 0.5.18 and 0.6.0). The assertion is about where bytes landed, not completion.
  }

  const landed = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else landed.push(full);
    }
  })(dest);
  assert.ok(landed.length > 0, 'the containment probe must actually have extracted something');

  assert.deepEqual(
    fs.readdirSync(parent).sort(),
    ['root'],
    'extraction escaped the root: something landed beside it in the parent',
  );

  // And prove the probe above is falsifiable, rather than trusting that it is. Drop a file
  // where a `../` escape would put it and confirm the same assertion now fails. Without this,
  // the rewrite would be just as unfalsifiable as what it replaced — only less obviously so.
  const planted = path.join(parent, 'escaped.js');
  fs.writeFileSync(planted, 'ESCAPED');
  assert.throws(
    () => assert.deepEqual(fs.readdirSync(parent).sort(), ['root']),
    'the containment probe must fail when a file escapes — otherwise it asserts nothing',
  );
  fs.unlinkSync(planted);

  console.log('  ok hostile archive rejected at import; extraction containment probe holds AND is falsifiable');
}

function testSymlinkEntryIsNotMaterialised() {
  // The explicit adm-zip upgrade gate. extractAllTo is called as (tempRoot, true), leaving
  // keepOriginalPermission false, so an entry whose external attrs say S_IFLNK is written as
  // a REGULAR FILE containing the link target text. If a future adm-zip starts honouring
  // those attrs, a `dist/index.js -> /etc/passwd` entry would escape the extraction root AND
  // be invisible to the on-disk hash, because collectOrderedFiles skips anything that is not
  // entry.isFile(). This test fails loudly the day that changes.
  const dest = tmpDir('mcpod-symlink-');
  new AdmZip(
    buildRawZip([
      { name: 'dist/link.js', content: '/etc/passwd', externalAttr: 0xa1ff0000 },
      { name: 'dist/index.js', content: 'OK' },
    ]),
  ).extractAllTo(dest, true);

  const link = path.join(dest, 'dist/link.js');
  assert.strictEqual(fs.lstatSync(link).isSymbolicLink(), false, 'a symlink-attributed entry must not become a symlink');
  assert.strictEqual(fs.readFileSync(link, 'utf8'), '/etc/passwd', 'it must be a regular file holding the target text');

  console.log('  ok symlink-attributed entry is extracted as a regular file, not a symlink');
}

async function testMemoryCmdbRegexSafety() {
  // Isolate the memory store to a temp data dir.
  const dir = tmpDir('mcpod-mem-');
  process.env.DATA_DIR = dir;
  process.env.MEMORY_DB_PATH = path.join(dir, 'mem.db');
  process.env.MEMORY_AUTO_SAVE = 'false';
  const store = require('../dist-ts/plugins/src/memory-cmdb/src/store.js');

  store.setMemoryValue('ci:host:1', { name: 'h1' });
  store.setMemoryValue('ci:host:2', { name: 'h2' });
  store.setMemoryValue('ci:switch:1', { name: 's1' });

  // Wildcard semantics preserved.
  assert.equal(store.queryMemory('ci:host:*').count, 2, 'ci:host:* matches both hosts');
  // Unanchored partial match preserved.
  assert.equal(store.queryMemory('host').count, 2, 'partial match preserved');

  // ReDoS / injection payload is treated as literal (parens/plus escaped) → no hang, no match.
  const start = Date.now();
  const res = store.queryMemory('(a+)+$');
  assert.ok(Date.now() - start < 500, 'ReDoS payload must not hang');
  assert.equal(res.count, 0, 'regex metacharacters treated as literals → no match');

  // Over-length pattern rejected.
  assert.throws(() => store.queryMemory('x'.repeat(600)), /too long/i, 'over-length pattern rejected');

  // Arbitrary-file-read confinement: an escaping migrate path is rejected.
  assert.throws(
    () => store.migrateMemoryFromFilesystem('../../package.json'),
    /within the data directory/i,
    'migrate path escaping the data dir must be rejected',
  );

  console.log('  ok memory-cmdb regex safety + confined migrate path');
}

function testCredentialsCrypto() {
  const dir = tmpDir('mcpod-creds-');
  const key = crypto.randomBytes(32).toString('base64');
  process.env.MCP_CREDS_KEY = key;
  const prevCwd = process.cwd();
  const prevDataDir = process.env.DATA_DIR;
  process.chdir(dir);
  // The store resolves DATA_DIR first and only falls back to cwd/data, so set it
  // explicitly. Relying on cwd alone silently picked up the value an earlier
  // test in this process left behind, and wrote the store somewhere else.
  process.env.DATA_DIR = path.join(dir, 'data');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });

  try {
    const store = require('../dist-ts/plugins/src/credentials/src/store.js');
    const storePath = path.join(dir, 'data', 'mcp_creds_store.json');

    store.addCredential({ id: 'c1', type: 'password', password: 's3cret' });
    assert.equal(store.getCredential('c1').password, 's3cret', 'roundtrip decrypt works');

    const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    assert.ok(raw.c1.password.startsWith('gcm:'), 'stored value uses authenticated gcm: format');

    // Tamper the ciphertext → auth tag must reject.
    const parts = raw.c1.password.split(':');
    const ct = Buffer.from(parts[3], 'base64');
    ct[0] ^= 0xff;
    parts[3] = ct.toString('base64');
    raw.c1.password = parts.join(':');
    fs.writeFileSync(storePath, JSON.stringify(raw));
    assert.throws(() => store.getCredential('c1'), 'tampered ciphertext must fail auth');

    // Legacy CBC back-compat: hand-write a CBC value with the same key and assert it still reads.
    const rawKey = Buffer.from(key, 'base64');
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-cbc', rawKey, iv);
    let enc = cipher.update('legacy-secret', 'utf8', 'base64');
    enc += cipher.final('base64');
    const legacy = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    legacy.c2 = { id: 'c2', type: 'password', password: `${iv.toString('base64')}:${enc}`, createdAt: new Date().toISOString() };
    fs.writeFileSync(storePath, JSON.stringify(legacy));
    // Fresh require to reload the store from disk on next call is not needed; getCredential reads file.
    assert.equal(store.getCredential('c2').password, 'legacy-secret', 'legacy CBC value still decrypts');

    console.log('  ok credentials GCM + tamper-detection + legacy-CBC back-compat');
  } finally {
    process.chdir(prevCwd);
    if (prevDataDir === undefined) {
      delete process.env.DATA_DIR;
    } else {
      process.env.DATA_DIR = prevDataDir;
    }
    delete process.env.MCP_CREDS_KEY;
  }
}

async function main() {
  testZipSlipRejected();
  testAdmZipSurfacesRawEntryNames();
  await testBackslashShadowEntryRejected();
  await testHostileArchiveRejectedEndToEnd();
  testSymlinkEntryIsNotMaterialised();
  await testMemoryCmdbRegexSafety();
  testCredentialsCrypto();
  console.log('PASS test_plugin_security');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
