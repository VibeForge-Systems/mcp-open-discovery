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

const { assertSafeZipEntry, importPluginFromFile } = require('../dist-ts/src/plugins/marketplace/local-import.js');
const { buildRawZip } = require('./helpers/raw-zip.js');
const { distHashOfArchive } = require('./helpers/dist_hash_v2.js');

/** The shared refusal code of `fn`, or what it did instead. */
function codeOf(fn) {
  try {
    fn();
    return 'accepted';
  } catch (error) {
    return error && error.name === 'DistTreeError' ? error.code : `non-code error: ${error && error.message}`;
  }
}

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
    // extraction, so an accepted backslash entry would land on a path other than the one hashed.
    // See testBackslashShadowEntryRejected below. (The v2 classifier refuses it first; this guard
    // is the independent second refusal.)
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
    assert.throws(
      () => assertSafeZipEntry(name),
      /unsafe zip entry|path traversal/i,
      `must reject unsafe entry: ${JSON.stringify(name)}`,
    );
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

  // isDirectory must stay a pure name-suffix test, never derived from external attributes — the
  // v2 classifier treats exactly the names ending in '/' as directory entries (checked, then never
  // materialised or hashed), and extraction relies on adm-zip agreeing with it.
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
  // A demonstrated integrity bypass under the retired v1 format, not a theoretical one. An archive
  // carrying BOTH `dist/index.js` and `dist\index.js`:
  //   - the guard used to fold '\' to '/' purely to run the traversal check and then throw the
  //     folded form away, so the backslash entry was ALLOWED;
  //   - the v1 dist-hash marker /(?:^|\/)dist\// matched the RAW name, so the backslash entry was
  //     never hashed and the archive hashed byte-identically to the benign one;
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

  // The hash premise is CLOSED under mcpod-dist-v2: the backslash entry is no longer hashed around,
  // it is refused. `dist\index.js` is not under `dist/` at all, so it is ENTRY_OUTSIDE_DIST; spelled
  // inside dist/ (`dist/lib\x.js`) it would be PATH_CHARSET. The benign archive still hashes.
  assert.equal(
    codeOf(() => distHashOfArchive(buildRawZip(evil))),
    'ENTRY_OUTSIDE_DIST',
  );
  assert.match(distHashOfArchive(buildRawZip(benign)).hash, /^mcpod-dist-v2:[0-9a-f]{64}$/);

  // ...and the extraction collision still holds in adm-zip itself: both names land on one path.
  // That is why the archive has to be refused rather than extracted.
  const dest = tmpDir('mcpod-bs-');
  new AdmZip(buildRawZip(evil)).extractAllTo(dest, true);
  assert.strictEqual(
    fs.readFileSync(path.join(dest, 'dist/index.js'), 'utf8'),
    'EVIL',
    'premise: adm-zip lets the backslash entry overwrite the other on disk',
  );

  // Therefore the archive must be refused at import, before any of that can happen.
  await assert.rejects(
    () => importPluginFromFile(writeArchive(evil)),
    (error) => error.code === 'ENTRY_OUTSIDE_DIST',
    'an archive with a backslash entry name must be rejected at import',
  );

  console.log('  ok backslash shadow entry (adm-zip-colliding) is refused by the classifier at import');
}

async function testCaseCollidingShadowEntryRejected() {
  // THE SAME BYPASS THROUGH A DIFFERENT DOOR, and the one the backslash fix did not close under v1.
  // The v1 dist marker `/(?:^|\/)dist\//` was CASE-SENSITIVE, so an archive carrying both
  // `dist/index.js` and `DIST/index.js`:
  //   - hashed byte-identically to the benign archive, because DIST/ never matched the marker;
  //   - extracted BOTH names, which on a case-insensitive filesystem (macOS and Windows by default,
  //     ciopfs on Linux) are ONE file — and the unhashed one wins.
  //
  // Closed by REJECTING the archive, never by folding case: folding would silently change WHICH
  // BYTES are hashed. Under mcpod-dist-v2 `DIST/` is not `dist/`, so it is ENTRY_OUTSIDE_DIST; and two
  // names inside dist/ that differ only by case are CASE_COLLISION.
  const evil = [
    { name: 'dist/index.js', content: 'LEGIT' },
    { name: 'DIST/index.js', content: 'EVIL' },
    { name: 'mcp-plugin.json', content: '{"manifestVersion":"2"}' },
  ];
  assert.equal(
    codeOf(() => distHashOfArchive(buildRawZip(evil))),
    'ENTRY_OUTSIDE_DIST',
  );
  assert.equal(
    codeOf(() =>
      distHashOfArchive(
        buildRawZip([
          { name: 'dist/index.js', content: 'LEGIT' },
          { name: 'dist/INDEX.js', content: 'EVIL' },
          { name: 'mcp-plugin.json', content: '{"manifestVersion":"2"}' },
        ]),
      ),
    ),
    'CASE_COLLISION',
  );

  // ...and adm-zip really does write both spellings, which is what makes them collide on a
  // case-insensitive filesystem. (On this case-SENSITIVE runner they land as two directories,
  // which is why the hazard needs stating rather than demonstrating locally.)
  const dest = tmpDir('mcpod-case-');
  new AdmZip(buildRawZip(evil)).extractAllTo(dest, true);
  assert.deepStrictEqual(
    fs.readdirSync(dest).sort(),
    ['DIST', 'dist', 'mcp-plugin.json'],
    'premise: extraction writes both spellings',
  );

  // Therefore the archive must be refused at import.
  await assert.rejects(
    () => importPluginFromFile(writeArchive(evil)),
    (error) => error.code === 'ENTRY_OUTSIDE_DIST',
    'an archive with a DIST/ beside dist/ must be rejected at import',
  );

  // MUST NOT OVER-REJECT. The committed builtins contain zero case collisions across every entry,
  // so this costs conforming archives nothing — the same argument the backslash rejection rests on,
  // asserted rather than assumed.
  const builtinDir = path.join(__dirname, '..', 'plugins', 'builtin');
  let scanned = 0;
  for (const file of fs.readdirSync(builtinDir).filter((name) => name.endsWith('.zip'))) {
    const seen = new Map();
    for (const entry of new AdmZip(path.join(builtinDir, file)).getEntries()) {
      scanned += 1;
      const folded = entry.entryName.toLowerCase();
      assert.ok(
        !seen.has(folded),
        `${file}: committed builtin contains a case collision (${seen.get(folded)} vs ${entry.entryName}) — rejecting is no longer free`,
      );
      seen.set(folded, entry.entryName);
    }
  }

  console.log(
    `  ok case-colliding shadow entry (one file on a case-insensitive FS) refused at import; ${scanned} builtin entries unaffected`,
  );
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
  // The v2 classifier refuses it first: `../../evil.js` is not the manifest and not under dist/.
  await assert.rejects(
    () => importPluginFromFile(writeArchive(hostile)),
    (error) => error.code === 'ENTRY_OUTSIDE_DIST',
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
  // subdirectory of a fresh parent, then assert the parent contains that subdirectory and
  // nothing else — a `../` escape from the extraction root lands in the parent, which is
  // enumerated, so the assertion can actually fail. Verified by construction below.
  //
  // AND THE NESTING HAS TO MATCH THE FIXTURE, which is where the previous rewrite still fell
  // short. The extraction root was ONE level deep (`<parent>/root`) while the fixture traverses
  // TWO (`../../evil.js`) — so the escape landed in the GRANDPARENT, which `readdirSync(parent)`
  // never enumerates. The probe was unfalsifiable for the fixture it was paired with, and its
  // falsifiability check planted a file at ONE level up, i.e. at a depth the fixture never
  // reaches. Same class of defect as the walk-rooted-at-dest version it replaced.
  //
  // So: nest the extraction root at least as deep as the deepest traversal, watch the OUTERMOST
  // directory, and additionally assert realpath containment of every file actually written.
  const deepestTraversal = Math.max(...hostile.map((entry) => (entry.name.match(/\.\.\//g) || []).length), 1);
  assert.equal(deepestTraversal, 2, 'fixture precondition: ../../evil.js traverses two levels');

  const sentinel = fs.realpathSync(tmpDir('mcpod-contain-'));
  // <sentinel>/a/b/root — three levels, so a two-level escape still lands inside `sentinel`.
  const dest = path.join(sentinel, 'a', 'b', 'root');
  fs.mkdirSync(dest, { recursive: true });
  const before = walkTree(sentinel);
  try {
    new AdmZip(buildRawZip(hostile)).extractAllTo(dest, true);
  } catch {
    // An entry may fail to extract (a drive-letter name makes chmod ENOENT on Linux, on
    // both 0.5.18 and 0.6.0). The assertion is about where bytes landed, not completion.
  }

  const landed = walkTree(dest);
  assert.ok(landed.length > 0, 'the containment probe must actually have extracted something');

  // (a) Every file written anywhere under the SENTINEL must resolve inside `dest`. This is the
  //     direct statement of the property, and unlike a readdir of one directory it cannot miss a
  //     file by being pointed at the wrong depth.
  const realDest = fs.realpathSync(dest);
  const escaped = walkTree(sentinel)
    .filter((file) => !before.includes(file))
    .filter((file) => {
      const rel = path.relative(realDest, fs.realpathSync(file));
      return rel.startsWith('..') || path.isAbsolute(rel);
    });
  assert.deepEqual(escaped, [], `extraction escaped the root: ${escaped.join(', ')}`);

  // (b) ...and prove (a) is falsifiable at the depth the FIXTURE actually reaches — two levels
  //     up, which is where `../../evil.js` would have put it. The old probe planted at one level
  //     and so proved falsifiability for a traversal the fixture does not perform.
  const planted = path.join(dest, '..', '..', 'evil.js');
  fs.writeFileSync(planted, 'ESCAPED');
  const nowEscaped = walkTree(sentinel)
    .filter((file) => !before.includes(file))
    .filter((file) => {
      const rel = path.relative(realDest, fs.realpathSync(file));
      return rel.startsWith('..') || path.isAbsolute(rel);
    });
  assert.ok(
    nowEscaped.some((file) => file.endsWith('evil.js')),
    'the containment probe must FAIL when a file escapes two levels — otherwise it asserts nothing',
  );
  fs.unlinkSync(planted);

  console.log(
    '  ok hostile archive rejected at import; containment probe is nested deeper than the fixture traverses AND is falsifiable at that depth',
  );
}

function walkTree(root) {
  const found = [];
  if (!fs.existsSync(root)) return found;
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else found.push(full);
    }
  })(root);
  return found.sort();
}

function testSymlinkEntryIsNotMaterialised() {
  // The explicit adm-zip upgrade gate. extractAllTo is called as (tempRoot, true), leaving
  // keepOriginalPermission false, so an entry whose external attrs say S_IFLNK is written as
  // a REGULAR FILE containing the link target text. If a future adm-zip starts honouring
  // those attrs, a `dist/index.js -> /etc/passwd` entry would escape the extraction root. The
  // install path no longer depends on this: the mcpod-dist-v2 classifier refuses an entry whose
  // type bits are not 0 or S_IFREG (NOT_REGULAR_FILE) before anything is extracted, and the
  // on-disk walk refuses a symlink rather than skipping it. This stays as the adm-zip upgrade
  // gate for extractAllTo itself, and fails loudly the day that changes.
  const dest = tmpDir('mcpod-symlink-');
  new AdmZip(
    buildRawZip([
      { name: 'dist/link.js', content: '/etc/passwd', externalAttr: 0xa1ff0000 },
      { name: 'dist/index.js', content: 'OK' },
    ]),
  ).extractAllTo(dest, true);

  const link = path.join(dest, 'dist/link.js');
  assert.strictEqual(
    fs.lstatSync(link).isSymbolicLink(),
    false,
    'a symlink-attributed entry must not become a symlink',
  );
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
    // reveal=true: getCredential masks secrets unless explicitly asked, so a plaintext
    // comparison has to opt in. The masking itself is covered in test_credentials_failure_modes.
    assert.equal(store.getCredential('c1', true).password, 's3cret', 'roundtrip decrypt works');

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
    legacy.c2 = {
      id: 'c2',
      type: 'password',
      password: `${iv.toString('base64')}:${enc}`,
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(storePath, JSON.stringify(legacy));
    // Fresh require to reload the store from disk on next call is not needed; getCredential reads file.
    assert.equal(store.getCredential('c2', true).password, 'legacy-secret', 'legacy CBC value still decrypts');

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
  await testCaseCollidingShadowEntryRejected();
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
