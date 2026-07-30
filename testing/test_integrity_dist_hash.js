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

  console.log('  ok parsed STORED/DEFLATED/wrapped archives all hash to the golden constant');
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
  const FORGED = 500 * 1000 * 1000;
  const bomb = buildRawZip([
    { name: 'dist/aaa.js', content: 'A'.repeat(1024), forgedUncompressedSize: FORGED },
    { name: 'mcp-plugin.json', content: '{}', forgedUncompressedSize: FORGED },
  ]);
  assert.ok(bomb.length < 4096, 'the bomb fixture must stay tiny — that is the amplification');

  const CAP = 64 * 1024 * 1024;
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
    computeDistHashFromZip(new AdmZip(bomb));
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

  console.log(`  ok forged uncompressed size does not pre-allocate (largest alloc ${largest} bytes)`);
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
  testDeclaredSizeIsNotHashed();

  // NOT covered here, and deliberately so — each needs a hash-format change, which would
  // invalidate every already-signed plugin and so cannot ride along with a dependency
  // bump. They are recorded in docs/LAUNCH_READINESS_AUDIT_2026-07.md:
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
