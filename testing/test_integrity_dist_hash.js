'use strict';

// Regression tests for the plugin-integrity hash fixes (launch-readiness audit):
//   - computeDistHashFromZip must handle a wrapped archive (top-level dir prefix), not
//     silently produce the empty-set hash.
//   - An archive with no dist/ files must throw, never return a "valid" empty hash.
//
// Plus the adm-zip upgrade gate. computeDistHashFromZip reads its bytes through adm-zip,
// so an adm-zip change is a change to the integrity hash of every published plugin. The
// original tests could not see that: they build archives with AdmZip.addFile(), and for
// an added entry getData() short-circuits on `_centralHeader.changed` and hands back the
// in-memory buffer — adm-zip's central-directory parser, decompressor and CRC check are
// never entered. Every archive below that matters is therefore SERIALISED and RE-READ
// (`new AdmZip(buildRawZip(...))`), which is what puts the real read path under test, and
// the hash is pinned to a GOLDEN CONSTANT so a silent value drift fails loudly instead of
// satisfying a shape regex.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { computeDistHashFromZip } = require('../dist-ts/src/plugins/integrity/hash-utils.js');
const { buildRawZip } = require('./helpers/raw-zip.js');

// Golden dist hash for GOLDEN_BODY below. Recomputing this to make a failing test pass
// defeats its entire purpose: this constant IS the promise that an already-published,
// already-signed plugin still verifies. If it moves, every signed plugin in the wild is
// invalidated and the change needs a coordinated republish, not an edit here.
// Verified identical under adm-zip 0.5.18 and 0.6.0 against the same fixture bytes.
const GOLDEN_DIST_HASH = 'sha256:aec3665d888f3978ca38a6e0e12d74283c8f13b3b0f36e29a3b38b63d0b0f039';

// Names chosen so byte order and localeCompare order agree. computeDistHashFromZip sorts
// with localeCompare, which is ICU/locale-sensitive; a fixture whose two orderings differ
// would make this constant depend on the runner's LANG. (The sensitivity itself is real
// and unfixed — see the note at the bottom of this file.)
const GOLDEN_BODY = [
  { name: 'dist/aaa.js', content: 'console.log("a");\n' },
  { name: 'dist/bbb.js', content: 'module.exports = 1;\n' },
  { name: 'dist/ccc.js', content: Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251)) },
  { name: 'dist/empty.js', content: '' },
  { name: 'dist/sub/ddd.js', content: 'export const d = 4;\n' },
  { name: 'mcp-plugin.json', content: '{"manifestVersion":"2"}' },
];

function zipWith(entries) {
  const zip = new AdmZip();
  for (const [name, content] of entries) {
    zip.addFile(name, Buffer.from(content));
  }
  return zip;
}

// Serialise, then re-read. This is the difference between exercising adm-zip and not.
function parsedZip(entries) {
  return new AdmZip(buildRawZip(entries));
}

function withMethod(entries, method) {
  return entries.map((e) => ({ ...e, method }));
}

function testWrappedAndEmpty() {
  // 1. Flat archive (dist/ at root) hashes its files.
  const flat = zipWith([
    ['dist/index.js', 'console.log("a");'],
    ['dist/sub/util.js', 'module.exports = 1;'],
    ['mcp-plugin.json', '{}'],
  ]);
  const flatHash = computeDistHashFromZip(flat);
  assert.ok(/^sha256:[0-9a-f]{64}$/.test(flatHash), 'flat archive should produce a sha256 hash');

  // 2. Wrapped archive (plugin@1.0.0/dist/...) must hash the SAME content identically,
  //    not fall through to the empty-set hash.
  const wrapped = zipWith([
    ['plugin@1.0.0/dist/index.js', 'console.log("a");'],
    ['plugin@1.0.0/dist/sub/util.js', 'module.exports = 1;'],
    ['plugin@1.0.0/mcp-plugin.json', '{}'],
  ]);
  const wrappedHash = computeDistHashFromZip(wrapped);
  assert.strictEqual(
    wrappedHash,
    flatHash,
    'wrapped archive must hash the same dist/ content as the flat archive (prefix-aware)',
  );

  // 3. An archive with no dist/ files must throw, not return an empty-set hash.
  const noDist = zipWith([
    ['README.md', 'nothing here'],
    ['mcp-plugin.json', '{}'],
  ]);
  assert.throws(
    () => computeDistHashFromZip(noDist),
    /no dist\/ files/i,
    'archive with no dist/ files must throw, never compute an empty-set integrity hash',
  );

  console.log('  ok flat==wrapped, empty-dist throws');
}

function testGoldenHashOnRealArchive() {
  // The value pin. A parsed STORED archive must hash to the published constant.
  const stored = parsedZip(withMethod(GOLDEN_BODY, 'store'));
  assert.strictEqual(
    computeDistHashFromZip(stored),
    GOLDEN_DIST_HASH,
    'dist hash of a parsed archive drifted — every already-signed plugin is invalidated',
  );

  // Compression must not be visible to the hash: getData() has to return the same bytes
  // for a DEFLATED entry as for a STORED one. This is the assertion that actually walks
  // adm-zip's inflater, which is the code the 0.5.18 -> 0.6.0 CVE fix rewrote.
  const deflated = parsedZip(withMethod(GOLDEN_BODY, 'deflate'));
  assert.strictEqual(
    computeDistHashFromZip(deflated),
    GOLDEN_DIST_HASH,
    'DEFLATED archive must hash identically to the STORED one (compression-method independent)',
  );

  // Wrapped, parsed, deflated: prefix-awareness has to survive the real read path too.
  const wrapped = parsedZip(
    withMethod(
      GOLDEN_BODY.map((e) => ({ ...e, name: `plugin@1.0.0/${e.name}` })),
      'deflate',
    ),
  );
  assert.strictEqual(computeDistHashFromZip(wrapped), GOLDEN_DIST_HASH, 'wrapped parsed archive must hash identically');

  // Every entry declaring uncompressed size 0 while carrying real bytes. This is the shape that
  // broke the previous design — adm-zip disables its own inflate cap at declared 0
  // (methods/inflater.js: `expectedLength > 0`), so an archive of this form used to be read
  // through an unbounded getData(). It is pinned HERE, at the golden value, because the fix
  // replaced the reader: the hash has to come out identical whether the archive tells the truth
  // about its sizes or lies, and 0 is the lie that mattered. Both methods, since STORED and
  // DEFLATED take different branches of readEntryBounded.
  for (const method of ['store', 'deflate']) {
    const liesAboutZero = parsedZip(
      withMethod(
        GOLDEN_BODY.map((e) => ({ ...e, forgedUncompressedSize: 0 })),
        method,
      ),
    );
    assert.strictEqual(
      computeDistHashFromZip(liesAboutZero),
      GOLDEN_DIST_HASH,
      `a ${method} archive declaring size 0 on every entry must hash to the same value as an honest one`,
    );
  }

  console.log('  ok parsed STORED/DEFLATED/wrapped/all-declared-0 archives all hash to the golden constant');
}

function testEntryOrderIndependence() {
  // adm-zip returns entries in central-directory order and does not sort on read; the
  // hash is order-independent only because computeDistHashFromZip sorts explicitly. Pin
  // that, so a change on either side is caught.
  const forward = parsedZip(withMethod(GOLDEN_BODY, 'store'));
  const reversed = parsedZip(withMethod([...GOLDEN_BODY].reverse(), 'store'));

  assert.notDeepStrictEqual(
    forward.getEntries().map((e) => e.entryName),
    reversed.getEntries().map((e) => e.entryName),
    'fixture is not exercising anything unless the two archives really differ in entry order',
  );
  assert.strictEqual(
    computeDistHashFromZip(reversed),
    GOLDEN_DIST_HASH,
    'central-directory order must not change the dist hash',
  );

  console.log('  ok central-directory order does not move the hash');
}

function testDecompressionBombDoesNotPreallocate() {
  // CVE-2026-39244 / GHSA-xcpc-8h2w-3j85. adm-zip < 0.6.0 did
  // `Buffer.alloc(_centralHeader.size)` BEFORE decompressing or checking the CRC, and
  // `_centralHeader.size` is a 4-byte attacker-declared field. A ~1 KB archive that
  // declares 500 MB made the process allocate 500 MB.
  //
  // This is reachable pre-authentication in this repo: importPluginFromFile calls
  // computeDistHashFromZip -> entry.getData() on every dist/ entry BEFORE the
  // manifest-hash comparison and before verifySignatures, and the guard loop that runs
  // first validates entry NAMES only, imposing no size bound.
  //
  // The forged size is deliberately kept just UNDER the archive-limits per-entry cap
  // (PLUGIN_MAX_ARCHIVE_ENTRY_BYTES, 64 MiB). A larger forgery — the original 500 MB — is now
  // refused by the declared-size pass before getData() is ever called, which would make this
  // test pass without exercising the code path it exists to protect. The two guards cover
  // different things and this one must keep testing its own: that a declared size adm-zip is
  // willing to PARSE still does not drive an allocation.
  const FORGED = 60 * 1024 * 1024;
  const bomb = buildRawZip([
    { name: 'dist/aaa.js', content: 'A'.repeat(1024), forgedUncompressedSize: FORGED },
    { name: 'mcp-plugin.json', content: '{}', forgedUncompressedSize: FORGED },
  ]);
  assert.ok(bomb.length < 4096, 'the bomb fixture must stay tiny — that is the amplification');

  const CAP = 16 * 1024 * 1024;
  assert.ok(CAP < FORGED, 'the watcher cap must be below the forged size or it watches nothing');
  const realAlloc = Buffer.alloc;
  let largest = 0;
  Buffer.alloc = function patchedAlloc(size, ...rest) {
    if (typeof size === 'number') {
      if (size > largest) largest = size;
      if (size > CAP) {
        throw new Error(`EAGER_ALLOCATION_FROM_DECLARED_SIZE:${size}`);
      }
    }
    return realAlloc.call(Buffer, size, ...rest);
  };
  let thrown = null;
  let hash = null;
  try {
    hash = computeDistHashFromZip(new AdmZip(bomb));
  } catch (error) {
    thrown = error;
  } finally {
    Buffer.alloc = realAlloc;
  }

  assert.strictEqual(
    thrown && /EAGER_ALLOCATION_FROM_DECLARED_SIZE/.test(thrown.message) ? thrown.message : null,
    null,
    `a ${bomb.length}-byte archive must not drive an allocation from its declared size (${thrown && thrown.message})`,
  );
  assert.ok(largest <= CAP, `largest observed Buffer.alloc was ${largest} bytes from a ${bomb.length}-byte archive`);

  // POSITIVE assertion — without it this test cannot fail for the right reason. Everything
  // above is a negative ("no oversized allocation happened"), which is also satisfied when the
  // archive is rejected for some UNRELATED reason before getData() is ever reached: a stricter
  // entry-name guard, a changed dist marker, a size cap that fires on the declared size. In
  // every one of those cases the vulnerable path never runs and the test still passes green
  // while proving nothing. Pinning the returned hash to the value computed from the REAL 1 KB
  // payload proves getData() ran, decompressed, and returned the true bytes.
  const expected = crypto.createHash('sha256');
  expected.update('aaa.js');
  expected.update('\n');
  expected.update(Buffer.from('A'.repeat(1024)));
  assert.strictEqual(
    hash,
    `sha256:${expected.digest('hex')}`,
    'the vulnerable path must actually have run and hashed the real payload',
  );
  assert.ok(largest > 0, 'at least one allocation must have been observed — otherwise nothing ran');

  console.log(
    `  ok forged uncompressed size does not pre-allocate (largest alloc ${largest} bytes, real payload hashed)`,
  );
}

function testGenuineDecompressionBombIsRejected() {
  // The variant adm-zip 0.6.0 does NOT fix. The CVE above is about a FORGED declared size
  // driving an eager allocation; 0.6.0 stopped trusting that field. A GENUINE high-ratio bomb
  // needs no forgery at all — the entries decompress to exactly what they declare and carry
  // correct CRCs — and computeDistHashFromZip used to call getData() on every dist/ entry and
  // materialise them ALL into an array before hashing: no per-entry cap, no cumulative cap, no
  // streaming.
  //
  // Reproduced on 0.6.0 against this repo's own compiled build before the fix: a 1,223,482-byte
  // archive with four real zero-filled dist/ entries hashed successfully, returned a hash, threw
  // nothing, and drove peak RSS to 1,623,108 KB — 1028:1 amplification.
  //
  // Pre-AUTHENTICATION: for an http(s) source, loadInstallArtifact writes the download to a temp
  // file and calls importPluginFromFile, which reaches here — all strictly BEFORE
  // verifySignatures(manifest) in install(). The only other bound on that path is
  // PLUGIN_MAX_DOWNLOAD_BYTES (50 MiB), which is on the COMPRESSED bundle.
  const ENTRY = 100 * 1024 * 1024;
  const zeros = Buffer.alloc(ENTRY);
  const bomb = buildRawZip([
    { name: 'dist/a.bin', content: zeros, method: 'deflate' },
    { name: 'dist/b.bin', content: zeros, method: 'deflate' },
  ]);
  // The amplification IS the attack: this must stay small enough to sail through every
  // compressed-size bound on the path to here.
  assert.ok(
    bomb.length < 2 * 1024 * 1024,
    `the bomb fixture must stay small (${bomb.length} bytes for ${2 * ENTRY} uncompressed)`,
  );

  assert.throws(
    () => computeDistHashFromZip(new AdmZip(bomb)),
    /decompression bomb|exceeding the per-entry limit|uncompressed bytes in total/,
    'a genuine high-ratio bomb must be refused, not hashed',
  );

  // ...and refused from the CENTRAL DIRECTORY, before decompressing anything. Asserted by
  // watching what the call allocates: rejecting only after expanding the payload would still
  // be an OOM, just a politer one.
  const realAlloc = Buffer.alloc;
  const realAllocUnsafe = Buffer.allocUnsafe;
  let largest = 0;
  const watch = (fn) =>
    function watched(size, ...rest) {
      if (typeof size === 'number' && size > largest) largest = size;
      return fn.call(Buffer, size, ...rest);
    };
  Buffer.alloc = watch(realAlloc);
  Buffer.allocUnsafe = watch(realAllocUnsafe);
  try {
    computeDistHashFromZip(new AdmZip(bomb));
  } catch {
    // expected
  } finally {
    Buffer.alloc = realAlloc;
    Buffer.allocUnsafe = realAllocUnsafe;
  }
  assert.ok(
    largest < ENTRY,
    `rejection must precede expansion; largest allocation was ${largest} for a ${ENTRY}-byte entry`,
  );

  // The LYING variant: understate the declared size, so the central-directory pass sees nothing
  // to object to. Nothing about adm-zip stops this — the bound is ours, applied in
  // readEntryBounded as zlib's maxOutputLength, and it does not read the declared size at all.
  //
  // An earlier version of this comment claimed adm-zip 0.6.0 bounds the inflate output to the
  // declared size, "which is what makes the cheap central-directory pass sufficient rather than
  // merely indicative". That was FALSE, and the mitigation built on it had a complete bypass:
  // methods/inflater.js applies maxOutputLength only when `expectedLength > 0`, so an entry
  // declaring 0 inflates unbounded. The nonzero 100 below is exactly the value that concealed it
  // — adm-zip happens to cap at 100, so this loop passed while the real hole was live. The
  // declared-0 form is covered in testing/test_archive_bomb_bounds.js, out of process and under
  // a memory cap, because an in-process Buffer.alloc watcher cannot see a zlib allocation.
  //
  // Both methods stay asserted: they take different branches of readEntryBounded (STORED checks
  // raw.length directly, DEFLATED pushes the budget into zlib), and both must refuse.
  for (const method of ['deflate', 'store']) {
    const liar = buildRawZip([
      { name: 'dist/a.bin', content: zeros, method, forgedUncompressedSize: 100 },
      { name: 'dist/b.bin', content: zeros, method, forgedUncompressedSize: 100 },
    ]);
    assert.throws(
      () => computeDistHashFromZip(new AdmZip(liar)),
      /decompression bomb|exceeding the per-entry limit|expanded to|larger than/,
      `a ${method} bomb that understates its declared size must not be hashed`,
    );
  }

  console.log(
    `  ok genuine ${Math.round((2 * ENTRY) / bomb.length)}:1 bomb refused before expansion; honest form, and the nonzero-understated form in both methods`,
  );
}

function testLegitimateArchivesAreNotOverRejected() {
  // The limits must be far above real plugin content. The golden fixture and every committed
  // built-in archive have to keep hashing, or this "fix" is an outage.
  assert.strictEqual(
    computeDistHashFromZip(parsedZip(GOLDEN_BODY)),
    GOLDEN_DIST_HASH,
    'the golden fixture must still hash to the same value under the new limits',
  );

  const builtinDir = path.join(__dirname, '..', 'plugins', 'builtin');
  const archives = fs.readdirSync(builtinDir).filter((f) => f.endsWith('.zip'));
  assert.strictEqual(archives.length, 11, 'expected 11 committed builtin archives');
  for (const file of archives) {
    const zip = new AdmZip(path.join(builtinDir, file));
    const hash = computeDistHashFromZip(zip);

    // THIS USED TO BE A SHAPE REGEX — `/^sha256:[a-f0-9]{64}$/` — which passes on ANY value,
    // including a drifted one. It asserted that hashing produced a hash, not that it produced the
    // RIGHT hash, so the branch's central claim ("no committed artifact moves") had no standing
    // guard at all. Two lines turn it into one: compare against the dist.hash inside that
    // archive's OWN mcp-plugin.json, which is the value a verifying host checks.
    const declared = JSON.parse(zip.getEntry('mcp-plugin.json').getData().toString('utf8')).dist.hash;
    assert.match(hash, /^sha256:[a-f0-9]{64}$/, `${file} must still hash`);
    assert.strictEqual(
      hash,
      declared,
      `${file}: computeDistHashFromZip must equal the archive's own embedded manifest hash`,
    );
  }

  console.log(
    `  ok golden fixture hashes unchanged, and all ${archives.length} builtins match their OWN embedded manifest hash`,
  );
}

function testDeclaredSizeIsNotHashed() {
  // header.size is the attacker-controlled field above. It is read into `bytes` and
  // discarded — buildHashHex consumes only relativePath + '\n' + content. Pin that, so
  // the declared size can never become a hash input by accident.
  //
  // This is also the one place the 0.5.18 -> 0.6.0 upgrade changed an OUTCOME rather than
  // a value: 0.5.18 padded/truncated the entry to the declared size and then CRC'd that
  // buffer, so a size-forged archive failed with BAD_CRC; 0.6.0 returns the real bytes and
  // hashes them. Nothing that previously verified changed value — 0.5.18 could not pass a
  // padded buffer's CRC — but the set of archives that PARSE is now wider. That widening
  // is safe here only because integrity rests on this SHA-256 plus the manifest signature,
  // never on the zip CRC: a size-forged archive now reaches the manifest-hash comparison
  // and is rejected there instead.
  const honest = parsedZip(withMethod(GOLDEN_BODY, 'store'));
  const forged = parsedZip(
    withMethod(
      GOLDEN_BODY.map((e) => ({ ...e, forgedUncompressedSize: 12345 })),
      'store',
    ),
  );
  assert.strictEqual(
    computeDistHashFromZip(forged),
    computeDistHashFromZip(honest),
    'the CEN-declared uncompressed size must not influence the integrity hash',
  );

  console.log('  ok declared uncompressed size is not a hash input');
}

function main() {
  testWrappedAndEmpty();
  testGoldenHashOnRealArchive();
  testEntryOrderIndependence();
  testDecompressionBombDoesNotPreallocate();
  testGenuineDecompressionBombIsRejected();
  testLegitimateArchivesAreNotOverRejected();
  testDeclaredSizeIsNotHashed();

  // NOT covered here, and deliberately so — each needs a hash-format change, which would
  // invalidate every already-signed plugin and so cannot ride along with a dependency bump.
  // All four are now written up in docs/archive/LAUNCH_READINESS_AUDIT_2026-07.md under
  // `dist-hash-format-defects`, with their reproductions; a code comment is not a backlog:
  //   - buildHashHex concatenates relativePath + '\n' + content with no length framing,
  //     so it is not injective: {a.js:'b.js\nY'} and {a.js:'', b.js:'Y'} collide.
  //   - the dist marker matches `/dist/` at ANY depth, so a vendored `<x>/dist/` is
  //     folded into the zip hash but not into the on-disk hash.
  //   - nothing outside dist/ is hashed, yet everything in the archive is extracted onto
  //     Node's require() resolution path.
  //   - both sort orders use localeCompare, which is ICU/locale-sensitive.
  console.log('PASS test_integrity_dist_hash');
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
