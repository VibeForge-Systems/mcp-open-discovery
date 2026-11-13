'use strict';

// Regression tests for the plugin-integrity hash over ARCHIVES, under mcpod-dist-v2:
//   - a wrapped archive (one top-level folder holding mcp-plugin.json) hashes exactly like the
//     flat one, and a folder or file that merely happens to be alone at the top is no wrapper;
//   - an archive with no dist/ files is refused (DIST_EMPTY), never hashed to an empty-set value;
//   - the value is pinned to a GOLDEN CONSTANT through adm-zip's real read path.
//
// The adm-zip upgrade gate. The archive half reads its bytes through adm-zip, so an adm-zip change
// is a change to the integrity hash of every published plugin. Tests that build archives with
// AdmZip.addFile() cannot see that: for an added entry getData() short-circuits on
// `_centralHeader.changed` and hands back the in-memory buffer — adm-zip's central-directory
// parser, decompressor and CRC check are never entered. Every archive below that matters is
// therefore SERIALISED and RE-READ (buildRawZip, then openArchiveBounded), which is what puts the
// real read path under test, and the hash is pinned to a golden constant so a silent value drift
// fails loudly instead of satisfying a shape regex.
//
// computeDistHashFromZip, which these tests used to drive, had no production caller and is gone.
// Everything here goes through extractArchiveWithDistHash, the single pass install uses, via
// testing/helpers/dist_hash_v2.js (distHashOfArchive extracts into a throwaway directory).

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { distHashOfArchive, distHashOfFiles } = require('./helpers/dist_hash_v2.js');
const { buildRawZip } = require('./helpers/raw-zip.js');

// Golden dist hash for GOLDEN_BODY below. Recomputing this to make a failing test pass defeats its
// entire purpose: this constant IS the promise that an already-published, already-signed plugin
// still verifies. If it moves, every signed plugin in the wild is invalidated and the change needs
// a coordinated re-hash and re-sign, not an edit here.
//
// It moved once, on purpose: the mcpod-dist-v2 cutover, which re-hashes and re-signs every release.
// The value was computed OUTSIDE this repository's code, twice: by the spec's reference
// implementation, and by the coreutils one-liner in the spec (find | LC_ALL=C sort | sha256sum),
// and the two agree.
const GOLDEN_DIST_HASH = 'mcpod-dist-v2:eb858626aeeeace74bea70080beee8d8628405b365ba46d2935bc81c67e9d6b8';

// Byte order and every other order agree on these names, so the constant does not lean on the
// ordering rule; the parity suite (test_dist_hash_v2_parity.js, tree-main) pins that separately.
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
  return zip.toBuffer();
}

function withMethod(entries, method) {
  return entries.map((e) => ({ ...e, method }));
}

/** The refusal code of `fn`, or a description of what it did instead. */
function codeOf(fn) {
  try {
    const result = fn();
    return `accepted (${result && result.hash})`;
  } catch (error) {
    return error && error.name === 'DistTreeError' ? error.code : `non-code error: ${error && error.message}`;
  }
}

function hashOf(buffer) {
  return distHashOfArchive(buffer).hash;
}

function testWrappedAndEmpty() {
  // 1. Flat archive (dist/ at root) hashes its files.
  const flat = zipWith([
    ['dist/index.js', 'console.log("a");'],
    ['dist/sub/util.js', 'module.exports = 1;'],
    ['mcp-plugin.json', '{}'],
  ]);
  const flatHash = hashOf(flat);
  assert.equal(
    flatHash,
    distHashOfFiles([
      { path: 'index.js', content: 'console.log("a");' },
      { path: 'sub/util.js', content: 'module.exports = 1;' },
    ]),
    'flat archive should hash its dist/ files',
  );

  // 2. Wrapped archive (plugin@1.0.0/mcp-plugin.json + plugin@1.0.0/dist/...) must hash the SAME
  //    content identically, not fall through to the empty-set hash.
  const wrapped = zipWith([
    ['plugin@1.0.0/dist/index.js', 'console.log("a");'],
    ['plugin@1.0.0/dist/sub/util.js', 'module.exports = 1;'],
    ['plugin@1.0.0/mcp-plugin.json', '{}'],
  ]);
  assert.strictEqual(hashOf(wrapped), flatHash, 'wrapped archive must hash the same dist/ content as the flat one');

  // 3. A single top-level folder WITHOUT a manifest in it is not a wrapper. It used to be: any lone
  //    top-level name was stripped, even a file.
  const notAWrapper = zipWith([
    ['plugin@1.0.0/dist/index.js', 'console.log("a");'],
    ['plugin@1.0.0/README.md', 'no manifest here'],
  ]);
  assert.equal(
    codeOf(() => distHashOfArchive(notAWrapper)),
    'ENTRY_OUTSIDE_DIST',
  );

  // 4. An archive with no dist/ files is refused, never hashed to an "empty-set" value.
  assert.equal(
    codeOf(() => distHashOfArchive(zipWith([['mcp-plugin.json', '{}']]))),
    'DIST_EMPTY',
  );
  // ...and a README beside it is refused on its own account: nothing but the manifest sits beside dist/.
  assert.equal(
    codeOf(() =>
      distHashOfArchive(
        zipWith([
          ['README.md', 'nothing here'],
          ['mcp-plugin.json', '{}'],
        ]),
      ),
    ),
    'ENTRY_OUTSIDE_DIST',
  );

  console.log('  ok flat==wrapped, a manifest-less folder is no wrapper, empty dist and beside-dist refused');
}

function testGoldenHashOnRealArchive() {
  // The value pin. A parsed STORED archive must hash to the published constant.
  assert.strictEqual(
    hashOf(buildRawZip(withMethod(GOLDEN_BODY, 'store'))),
    GOLDEN_DIST_HASH,
    'dist hash of a parsed archive drifted — every already-signed plugin is invalidated',
  );

  // Compression must not be visible to the hash: getData() has to return the same bytes for a
  // DEFLATED entry as for a STORED one. This is the assertion that actually walks adm-zip's
  // inflater, which is the code the 0.5.18 -> 0.6.0 CVE fix rewrote.
  assert.strictEqual(
    hashOf(buildRawZip(withMethod(GOLDEN_BODY, 'deflate'))),
    GOLDEN_DIST_HASH,
    'DEFLATED archive must hash identically to the STORED one (compression-method independent)',
  );

  // Wrapped, parsed, deflated: the wrapper rule has to survive the real read path too.
  const wrapped = buildRawZip(
    withMethod(
      GOLDEN_BODY.map((e) => ({ ...e, name: `plugin@1.0.0/${e.name}` })),
      'deflate',
    ),
  );
  assert.strictEqual(hashOf(wrapped), GOLDEN_DIST_HASH, 'wrapped parsed archive must hash identically');

  // Every entry declaring uncompressed size 0 while carrying real bytes. This is the shape that
  // broke an earlier design — adm-zip disables its own inflate cap at declared 0
  // (methods/inflater.js: `expectedLength > 0`), so an archive of this form used to be read through
  // an unbounded getData(). The read is bounded by OUR budget regardless of the lie; what changed
  // under v2 is the verdict after the bounded read: the inflated length must equal the central
  // directory's size, so the lie is refused as ENTRY_CORRUPT rather than hashed. Both methods, since
  // STORED and DEFLATED take different branches of readEntryBounded.
  for (const method of ['store', 'deflate']) {
    const liesAboutZero = buildRawZip(
      withMethod(
        GOLDEN_BODY.map((e) => ({ ...e, forgedUncompressedSize: 0 })),
        method,
      ),
    );
    assert.equal(
      codeOf(() => distHashOfArchive(liesAboutZero)),
      'ENTRY_CORRUPT',
      `a ${method} archive declaring size 0 on every entry must be refused after the bounded read`,
    );
  }

  console.log(
    '  ok parsed STORED/DEFLATED/wrapped archives hash to the golden constant; all-declared-0 is ENTRY_CORRUPT',
  );
}

function testEntryOrderIndependence() {
  // adm-zip returns entries in central-directory order and does not sort on read; the hash is
  // order-independent only because the records are sorted by bytes after collection. Pin that,
  // so a change on either side is caught.
  const forward = buildRawZip(withMethod(GOLDEN_BODY, 'store'));
  const reversed = buildRawZip(withMethod([...GOLDEN_BODY].reverse(), 'store'));

  assert.notDeepStrictEqual(
    new AdmZip(forward).getEntries().map((e) => e.entryName),
    new AdmZip(reversed).getEntries().map((e) => e.entryName),
    'fixture is not exercising anything unless the two archives really differ in entry order',
  );
  assert.strictEqual(hashOf(reversed), GOLDEN_DIST_HASH, 'central-directory order must not change the dist hash');

  console.log('  ok central-directory order does not move the hash');
}

function testDecompressionBombDoesNotPreallocate() {
  // CVE-2026-39244 / GHSA-xcpc-8h2w-3j85. adm-zip < 0.6.0 did `Buffer.alloc(_centralHeader.size)`
  // BEFORE decompressing or checking the CRC, and `_centralHeader.size` is a 4-byte
  // attacker-declared field. A ~1 KB archive that declares 500 MB made the process allocate 500 MB.
  //
  // This is reachable pre-authentication in this repo: importPluginFromFile reads every dist/ entry
  // BEFORE the manifest-hash comparison and before verifySignatures.
  //
  // The forged size is deliberately kept just UNDER the archive-limits per-entry cap
  // (PLUGIN_MAX_ARCHIVE_ENTRY_BYTES, 64 MiB). A larger forgery is refused by the declared-size pass
  // before anything is read, which would make this test pass without exercising the code path it
  // exists to protect: that a declared size adm-zip is willing to PARSE still does not drive an
  // allocation.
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
  try {
    distHashOfArchive(bomb);
  } catch (error) {
    thrown = error;
  } finally {
    Buffer.alloc = realAlloc;
  }

  assert.ok(
    !(thrown && /EAGER_ALLOCATION_FROM_DECLARED_SIZE/.test(thrown.message)),
    `a ${bomb.length}-byte archive must not drive an allocation from its declared size (${thrown && thrown.message})`,
  );
  assert.ok(largest <= CAP, `largest observed Buffer.alloc was ${largest} bytes from a ${bomb.length}-byte archive`);

  // POSITIVE assertion — without it this test cannot fail for the right reason. Everything above
  // is a negative ("no oversized allocation happened"), which is also satisfied when the archive is
  // rejected for some UNRELATED reason before getData() is ever reached: a stricter name guard, a
  // classifier refusal, a size cap that fires on the declared size. Under v2 the honest outcome is
  // ENTRY_CORRUPT naming the TRUE inflated length: that proves the bounded read ran, decompressed,
  // returned the real 1,024 bytes, and only then compared them with the lie.
  assert.ok(thrown && thrown.code === 'ENTRY_CORRUPT', `expected ENTRY_CORRUPT, got ${thrown && thrown.message}`);
  assert.match(
    thrown.message,
    new RegExp(`inflated to 1024 bytes but the central directory declares ${FORGED}`),
    'the vulnerable path must actually have run and read the real payload',
  );

  console.log(
    `  ok forged uncompressed size does not pre-allocate (largest alloc ${largest} bytes); the real 1,024 bytes were read, then refused`,
  );
}

function testGenuineDecompressionBombIsRejected() {
  // The variant adm-zip 0.6.0 does NOT fix. The CVE above is about a FORGED declared size driving
  // an eager allocation; 0.6.0 stopped trusting that field. A GENUINE high-ratio bomb needs no
  // forgery at all — the entries decompress to exactly what they declare and carry correct CRCs —
  // and the old zip hash used to getData() every dist/ entry with no per-entry cap, no cumulative
  // cap and no streaming.
  //
  // Reproduced on 0.6.0 against this repo's own compiled build before the fix: a 1,223,482-byte
  // archive with four real zero-filled dist/ entries hashed successfully and drove peak RSS to
  // 1,623,108 KB — 1028:1 amplification.
  //
  // Each bomb carries a manifest, so the classifier accepts its layout and the refusal comes from
  // the BUDGET. Without one it would be MANIFEST_MISSING before a byte was read, and this would
  // pass while testing nothing.
  const ENTRY = 100 * 1024 * 1024;
  const zeros = Buffer.alloc(ENTRY);
  const manifest = { name: 'mcp-plugin.json', content: '{}' };
  const bomb = buildRawZip([
    manifest,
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
    () => distHashOfArchive(bomb),
    /decompression bomb|exceeding the per-entry limit|uncompressed bytes in total/,
    'a genuine high-ratio bomb must be refused, not hashed',
  );

  // ...and refused before expanding the payload. Asserted by watching what the call allocates:
  // rejecting only after expanding would still be an OOM, just a politer one.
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
    distHashOfArchive(bomb);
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

  // The LYING variant: understate the declared size, so the central-directory pass sees nothing to
  // object to. Nothing about adm-zip stops this — the bound is ours, applied in readEntryBounded as
  // zlib's maxOutputLength, and it does not read the declared size at all. (adm-zip applies its own
  // maxOutputLength only when `expectedLength > 0`, so an entry declaring 0 inflates unbounded
  // there; the declared-0 form is covered in testing/test_archive_bomb_bounds.js, out of process
  // and under a memory cap, because an in-process Buffer.alloc watcher cannot see a zlib
  // allocation.)
  //
  // Both methods stay asserted: they take different branches of readEntryBounded (STORED checks
  // raw.length directly, DEFLATED pushes the budget into zlib), and both must refuse.
  for (const method of ['deflate', 'store']) {
    const liar = buildRawZip([
      manifest,
      { name: 'dist/a.bin', content: zeros, method, forgedUncompressedSize: 100 },
      { name: 'dist/b.bin', content: zeros, method, forgedUncompressedSize: 100 },
    ]);
    assert.throws(
      () => distHashOfArchive(liar),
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
    hashOf(buildRawZip(GOLDEN_BODY)),
    GOLDEN_DIST_HASH,
    'the golden fixture must still hash to the same value under the limits',
  );

  const builtinDir = path.join(__dirname, '..', 'plugins', 'builtin');
  const archives = fs.readdirSync(builtinDir).filter((f) => f.endsWith('.zip'));
  assert.strictEqual(archives.length, 11, 'expected 11 committed builtin archives');
  for (const file of archives) {
    const bytes = fs.readFileSync(path.join(builtinDir, file));

    // NOT a shape regex, which passes on ANY value, including a drifted one: compare against the
    // dist.hash inside that archive's OWN mcp-plugin.json, which is the value a verifying host
    // checks — and which must be an mcpod-dist-v2 value, or every host refuses the bundle.
    const declared = JSON.parse(new AdmZip(bytes).getEntry('mcp-plugin.json').getData().toString('utf8')).dist.hash;
    assert.match(declared, /^mcpod-dist-v2:[0-9a-f]{64}$/, `${file}: the embedded manifest must declare a v2 value`);
    assert.strictEqual(hashOf(bytes), declared, `${file}: the archive must hash to its OWN embedded manifest value`);
  }

  console.log(
    `  ok golden fixture hashes unchanged, and all ${archives.length} builtins match their OWN embedded v2 manifest value`,
  );
}

function testDeclaredSizeIsCheckedNotHashed() {
  // header.size is the attacker-controlled field above. It is never a hash input: the SIZE field
  // of each canonical line is the count of bytes actually inflated. It is a CHECK: after the
  // bounded read, the inflated length must equal it, or the entry is ENTRY_CORRUPT. So a forged
  // size can neither move the hash nor slip past as a different tree.
  //
  // This is the second time a size forgery changed OUTCOME rather than value. adm-zip 0.5.18
  // padded/truncated the entry to the declared size and then CRC'd that buffer, so a size-forged
  // archive failed with BAD_CRC; 0.6.0 returned the real bytes and the v1 hash accepted them; v2
  // refuses them with a code that names the lie.
  const forged = buildRawZip(
    withMethod(
      GOLDEN_BODY.map((e) => ({ ...e, forgedUncompressedSize: 12345 })),
      'store',
    ),
  );
  assert.equal(
    codeOf(() => distHashOfArchive(forged)),
    'ENTRY_CORRUPT',
    'a forged declared size must be refused',
  );
  assert.equal(
    hashOf(buildRawZip(withMethod(GOLDEN_BODY, 'store'))),
    GOLDEN_DIST_HASH,
    'the honest form of the same archive still hashes to the golden value',
  );

  console.log('  ok declared uncompressed size is compared, never hashed: a lie is ENTRY_CORRUPT');
}

function testRetiredDefectsAreClosed() {
  // These four used to be listed here as NOT covered, because each needed a hash-format change.
  // mcpod-dist-v2 is that change, so each is now asserted rather than described.
  //
  // 1. No length framing: {a.js:'b.js\nY'} and {a.js:'', b.js:'Y'} produced the same v1 digest.
  assert.notEqual(
    distHashOfFiles([{ path: 'a.js', content: 'b.js\nY' }]),
    distHashOfFiles([
      { path: 'a.js', content: '' },
      { path: 'b.js', content: 'Y' },
    ]),
    'the test-note pair must not collide',
  );
  // 2. The dist marker matched `/dist/` at ANY depth, so a vendored `<x>/dist/` was hashed under a
  //    name it does not have on disk. Only the top-level dist/ is the dist set now.
  const nested = buildRawZip([
    { name: 'mcp-plugin.json', content: '{}' },
    { name: 'dist/index.js', content: 'x' },
    { name: 'vendor/dist/b.js', content: 'y' },
  ]);
  assert.equal(
    codeOf(() => distHashOfArchive(nested)),
    'ENTRY_OUTSIDE_DIST',
  );
  // 3. Nothing outside dist/ was hashed, yet everything was extracted onto require()'s path. Now
  //    nothing but the manifest may sit beside dist/.
  const beside = buildRawZip([
    { name: 'mcp-plugin.json', content: '{}' },
    { name: 'dist/index.js', content: 'x' },
    { name: 'package.json', content: '{"type":"module"}' },
  ]);
  assert.equal(
    codeOf(() => distHashOfArchive(beside)),
    'ENTRY_OUTSIDE_DIST',
  );
  // 4. The order came from an ICU collator. It is unsigned byte order now; tree-main in
  //    test_dist_hash_v2_parity.js pins a tree whose byte, collator and per-directory orders all
  //    differ. Here, the smallest such pair: 'Z.js' sorts before 'a.js' by bytes.
  const zFirst = distHashOfFiles([
    { path: 'a.js', content: '1' },
    { path: 'Z.js', content: '2' },
  ]);
  assert.equal(
    zFirst,
    distHashOfFiles([
      { path: 'Z.js', content: '2' },
      { path: 'a.js', content: '1' },
    ]),
  );

  console.log('  ok the four retired v1 defects are closed: framing, any-depth marker, beside-dist, locale order');
}

function main() {
  testWrappedAndEmpty();
  testGoldenHashOnRealArchive();
  testEntryOrderIndependence();
  testDecompressionBombDoesNotPreallocate();
  testGenuineDecompressionBombIsRejected();
  testLegitimateArchivesAreNotOverRejected();
  testDeclaredSizeIsCheckedNotHashed();
  testRetiredDefectsAreClosed();
  console.log('PASS test_integrity_dist_hash');
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
