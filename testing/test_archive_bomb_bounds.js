'use strict';

// Regression tests for the DECLARED-SIZE-0 decompression bomb, at every sink that expands a
// plugin archive: the dist-hash pass, the extraction pass, and the manifest read.
//
// WHY A SEPARATE FILE, AND WHY OUT OF PROCESS.
//
// The bound that used to be here was `entry.header.size` — the archive's own central-directory
// uncompressed-size field — checked cheaply before decompressing and re-checked after
// `getData()` returned. It rested on a premise stated in a code comment, a test log line and an
// audit finding: that adm-zip 0.6.0 caps inflate output at the declared size. It does not, at the
// one value an attacker would pick. node_modules/adm-zip/methods/inflater.js:5 reads
//
//     const option = version >= 15 && expectedLength > 0 ? { maxOutputLength: expectedLength } : {};
//
// so an entry declaring 0 gets `{}` and inflates UNBOUNDED. The post-hoc check then runs after the
// full payload is already a Buffer — and under real memory pressure it never runs at all, because
// the process is OOM-killed first. A check that needs the allocation to survive in order to fire
// is not a check.
//
// The existing suite could not see this for two reasons, both fixed here:
//   1. testGenuineDecompressionBombIsRejected only ever forged size 100 — a NONZERO value, which
//      adm-zip happens to cap. It passed green while the real bypass was live.
//   2. Its allocation watcher patches Buffer.alloc, and zlib allocates its output buffer inside
//      C++. An in-process watcher is structurally blind to this bug. So the memory assertions
//      below run in a CHILD process and read the child's own RSS, and where cgroups are available
//      one of them runs under a hard MemoryMax so the assertion is about SURVIVING the cap rather
//      than about a throw that a SIGKILL would have pre-empted.
//
// Every fixture here declares size 0. An honest bomb is caught by the cheap central-directory
// pass and proves nothing about the fix.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');

const {
  createArchiveBudget,
  extractArchiveBounded,
  readEntryBounded,
} = require('../dist-ts/src/plugins/integrity/archive-limits.js');
const { computeDistHashFromZip } = require('../dist-ts/src/plugins/integrity/hash-utils.js');
const { importPluginFromFile } = require('../dist-ts/src/plugins/marketplace/local-import.js');
const { buildRawZip } = require('./helpers/raw-zip.js');

const MIB = 1024 * 1024;
const REPO_ROOT = path.join(__dirname, '..');
const BUILTIN_DIR = path.join(REPO_ROOT, 'plugins', 'builtin');

const tempRoots = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}
function cleanup() {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFixture(name, bytes) {
  const dir = tempDir('mcpod-bomb-');
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return file;
}

function walkFiles(root) {
  const found = [];
  if (!fs.existsSync(root)) return found;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) found.push(full);
    }
  };
  walk(root);
  return found;
}

function bytesOnDisk(root) {
  return walkFiles(root).reduce((total, file) => total + fs.statSync(file).size, 0);
}

// ---------------------------------------------------------------------------------------------
// 1. Byte identity. The regression net for any future adm-zip bump.
// ---------------------------------------------------------------------------------------------

function testReaderIsByteIdenticalToAdmZip() {
  // readEntryBounded REPLACES entry.getData() on the integrity path, so the dist hash of every
  // already-signed plugin depends on the two agreeing byte for byte. Assert it directly over real
  // archives rather than reasoning about it: every non-directory entry of every committed builtin,
  // constructed BOTH ways, because the test suite uses `new AdmZip(path)` and local-import uses
  // `new AdmZip(buffer)` and only the second is guaranteed to hold a Buffer by construction.
  //
  // This fails the moment adm-zip's decode diverges from ours — which is the point. A bump that
  // changes decoded bytes changes the integrity hash of every published plugin.
  const LARGE = 1024 * MIB;
  const archives = fs.readdirSync(BUILTIN_DIR).filter((file) => file.endsWith('.zip'));
  assert.equal(archives.length, 11, 'expected 11 committed builtin archives');

  let comparisons = 0;
  let nonEmptyStored = 0;
  for (const file of archives) {
    const full = path.join(BUILTIN_DIR, file);
    for (const zip of [new AdmZip(full), new AdmZip(fs.readFileSync(full))]) {
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue;
        const mine = readEntryBounded(entry, LARGE, 'sweep');
        assert.ok(
          mine.equals(entry.getData()),
          `${file}: ${entry.entryName} decoded differently by readEntryBounded and getData()`,
        );
        if (entry.header.method === 0 && entry.header.compressedSize > 0) nonEmptyStored += 1;
        comparisons += 1;
      }
    }
  }
  const perStyle = comparisons / 2;

  // Pin the count so a sweep that quietly stops covering things fails loudly instead of passing
  // over an empty set.
  assert.equal(perStyle, 7077, `expected 7077 non-directory entries per construction style, saw ${perStyle}`);

  // WHAT THE BUILTINS DO NOT COVER, stated rather than assumed. All 7,070 non-empty entries are
  // DEFLATED; the 7 that declare STORED are all zero-length and therefore take the empty
  // short-circuit, never the STORED decode branch. Counting the method field and calling that
  // "both methods covered" is precisely the kind of indirect claim that let the original bug
  // through, so it is asserted as ZERO here and the branch is covered by fixtures below instead.
  assert.equal(nonEmptyStored, 0, 'builtins gained a non-empty STORED entry — the note below is now stale');

  // The branch matrix real archives cannot supply: non-empty STORED, and every combination with a
  // LYING declared size. getData() is safe to call on these because the payloads are small — which
  // is the only reason the two can be compared directly on the shape that used to be unbounded.
  const shapes = [];
  for (const method of ['store', 'deflate']) {
    for (const forged of [undefined, 0, 12345]) {
      for (const [label, content] of [
        ['nonempty', Buffer.from('const x = 1;\n'.repeat(64))],
        ['empty', Buffer.alloc(0)],
      ]) {
        shapes.push({ label: `${method}/${label}/declared=${forged ?? 'honest'}`, method, forged, content });
      }
    }
  }
  for (const shape of shapes) {
    const zip = new AdmZip(
      buildRawZip([
        { name: 'dist/a.js', content: shape.content, method: shape.method, forgedUncompressedSize: shape.forged },
      ]),
    );
    const entry = zip.getEntries()[0];
    const mine = readEntryBounded(entry, LARGE, 'sweep');
    assert.ok(mine.equals(entry.getData()), `${shape.label}: readEntryBounded diverged from getData()`);
    assert.ok(mine.equals(shape.content), `${shape.label}: decoded bytes are not the real payload`);
  }

  console.log(
    `  ok readEntryBounded == getData() over ${comparisons} builtin entry reads + ${shapes.length} branch-matrix fixtures`,
  );
}

// ---------------------------------------------------------------------------------------------
// 2. The HASH sink, out of process, with the memory assertion that matters.
// ---------------------------------------------------------------------------------------------

// One dist/ deflate entry declaring 0 and carrying a real 1 GiB. Buffer.alloc of zeros is
// lazily-mapped, so building this costs ~4 s of deflate and ~60 MB of RSS, not a gigabyte.
function buildDeclaredZeroHashBomb(payloadBytes) {
  return buildRawZip([
    { name: 'dist/a.bin', content: Buffer.alloc(payloadBytes), method: 'deflate', forgedUncompressedSize: 0 },
    { name: 'mcp-plugin.json', content: '{"manifestVersion":"2"}' },
  ]);
}

const HASH_CHILD = `
  const AdmZip = require(process.argv[1] + '/node_modules/adm-zip');
  const { computeDistHashFromZip } = require(process.argv[1] + '/dist-ts/src/plugins/integrity/hash-utils.js');
  let outcome;
  try {
    outcome = 'HASHED ' + computeDistHashFromZip(new AdmZip(process.argv[2]));
  } catch (error) {
    outcome = 'THREW ' + error.message;
  }
  console.log(JSON.stringify({ outcome, rssKb: Math.round(process.memoryUsage().rss / 1024) }));
`;

function testHashSinkIsBoundedOutOfProcess() {
  // Reference numbers on this branch's build before the fix, same 1 GiB declared-0 archive driven
  // through the same compiled computeDistHashFromZip:
  //     peak RSS 2,190,968 KB, and the "rejection" arrived only after the Buffer existed.
  // After: ~138,000 KB and a refusal in ~170 ms.
  const bombPath = writeFixture('hash-bomb.zip', buildDeclaredZeroHashBomb(1024 * MIB));
  const compressed = fs.statSync(bombPath).size;
  assert.ok(compressed < 2 * MIB, `the amplification IS the attack: ${compressed} bytes must stay tiny`);

  const stdout = execFileSync(process.execPath, ['-e', HASH_CHILD, REPO_ROOT, bombPath], {
    encoding: 'utf8',
    maxBuffer: 4 * MIB,
  });
  const { outcome, rssKb } = JSON.parse(stdout.trim().split('\n').pop());

  assert.match(outcome, /^THREW/, `a 1 GiB declared-0 entry must be refused, not hashed (got: ${outcome})`);
  assert.match(outcome, /decompression bomb/, `refusal must name the hazard (got: ${outcome})`);
  // THE ASSERTION THIS FILE EXISTS FOR. "It threw" was also true before the fix — it threw after
  // materialising the gigabyte. The bound is only real if the memory never appears.
  assert.ok(
    rssKb < 400 * 1024,
    `rejection must precede the allocation: child peak RSS was ${rssKb} KB for a ${compressed}-byte archive`,
  );

  console.log(
    `  ok hash sink: ${compressed}-byte declared-0 1 GiB bomb refused at ${rssKb} KB child RSS (was 2,190,968 KB)`,
  );
  return bombPath;
}

function testHashSinkSurvivesAHardMemoryCap(bombPath) {
  // The only test here that reproduces the ACTUAL failure mode. Under a cgroup cap the pre-fix
  // build never reached its own throw: the kernel killed it (exit 137) mid-inflate, so "it threw"
  // was a property of an unconstrained machine, not of the code. Measured both ways on this
  // fixture: before, SIGKILL with no output; after, exit 0 having refused.
  const probe = spawnSync(
    'systemd-run',
    ['--user', '--scope', '-q', '-p', 'MemoryMax=1200M', '-p', 'MemorySwapMax=0', 'true'],
    {
      stdio: 'ignore',
    },
  );
  if (probe.status !== 0) {
    // SKIP LOUDLY. A capability check that silently vanishes on the CI box is how this class of
    // bug survives — the previous round's mitigation was green everywhere while wide open.
    console.log(
      '  SKIP cgroup memory cap unavailable (systemd-run --user --scope failed);' +
        ' the OOM-kill regression did NOT run on this machine',
    );
    return;
  }

  const run = spawnSync(
    'systemd-run',
    [
      '--user',
      '--scope',
      '-q',
      '-p',
      'MemoryMax=1200M',
      '-p',
      'MemorySwapMax=0',
      process.execPath,
      '-e',
      HASH_CHILD,
      REPO_ROOT,
      bombPath,
    ],
    { encoding: 'utf8', maxBuffer: 4 * MIB },
  );

  assert.notEqual(run.status, 137, 'the child was OOM-killed under a 1200 MB cap — the bound did not hold');
  assert.equal(
    run.status,
    0,
    `child exited ${run.status} under a 1200 MB cap (stderr: ${String(run.stderr).slice(0, 400)})`,
  );
  const { outcome, rssKb } = JSON.parse(String(run.stdout).trim().split('\n').pop());
  assert.match(outcome, /decompression bomb/, `expected a bomb refusal under the cap, got: ${outcome}`);

  console.log(`  ok hash sink refuses inside a 1200 MB cgroup cap: exit 0 at ${rssKb} KB (was exit 137, SIGKILL)`);
}

// ---------------------------------------------------------------------------------------------
// 3. The EXTRACTION sink. A correctly-hashed archive carrying an un-hashed bomb.
// ---------------------------------------------------------------------------------------------

function buildHonestDistWithBombOutside(bombBytes) {
  // The dangerous shape is NOT a broken archive. dist/ is tiny and honest and its hash GENUINELY
  // matches the manifest, so every integrity check passes — and then extraction writes assets/,
  // which nothing hashes. Pre-fix this returned error=null from importPluginFromFile and wrote
  // 805,306,607 bytes from a 783,417-byte bundle.
  const distFiles = [
    { rel: 'index.js', content: Buffer.from('module.exports = {};\n') },
    { rel: 'sub/util.js', content: Buffer.from('module.exports = 1;\n') },
  ].sort((left, right) => left.rel.localeCompare(right.rel));

  const hash = crypto.createHash('sha256');
  for (const file of distFiles) {
    hash.update(file.rel);
    hash.update('\n');
    hash.update(file.content);
  }

  const manifest = {
    manifestVersion: '2',
    name: 'sink-two',
    version: '1.0.0',
    description: 'honest dist, hostile assets',
    entry: 'dist/index.js',
    dist: { hash: `sha256:${hash.digest('hex')}` },
  };

  return buildRawZip([
    ...distFiles.map((file) => ({ name: `dist/${file.rel}`, content: file.content })),
    { name: 'mcp-plugin.json', content: JSON.stringify(manifest) },
    { name: 'assets/payload.bin', content: Buffer.alloc(bombBytes), method: 'deflate', forgedUncompressedSize: 0 },
  ]);
}

async function testExtractionSinkWritesNothing() {
  const bundle = buildHonestDistWithBombOutside(768 * MIB);
  const bundlePath = writeFixture('extract-bomb.zip', bundle);
  assert.ok(bundle.length < 2 * MIB, `bundle must stay well inside PLUGIN_MAX_DOWNLOAD_BYTES: ${bundle.length}`);

  // The dist/ side really is self-consistent — otherwise this test would pass on a hash mismatch
  // and never reach extraction at all.
  const zip = new AdmZip(bundle);
  const declared = JSON.parse(zip.getEntry('mcp-plugin.json').getData().toString('utf8')).dist.hash;
  assert.equal(
    computeDistHashFromZip(zip),
    declared,
    'fixture must pass the dist-hash check to exercise the extraction sink',
  );

  const extractionRoot = tempDir('mcpod-extract-probe-');
  const previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = extractionRoot;
  let error = null;
  try {
    await importPluginFromFile(bundlePath);
  } catch (caught) {
    error = caught;
  } finally {
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
  }

  assert.ok(error, 'a bundle carrying a declared-0 768 MiB bomb in assets/ must be rejected (was: error=null)');
  assert.match(error.message, /decompression bomb/, `expected a bomb refusal, got: ${error.message}`);

  // THE ASSERTION THAT MATTERS. "It threw" would also have been satisfiable by a check placed
  // after the write. Before the fix this directory held 805,306,607 bytes.
  const written = bytesOnDisk(extractionRoot);
  assert.ok(written < MIB, `extraction must be refused BEFORE the write; ${written} bytes landed on disk`);

  console.log(
    `  ok extraction sink: ${bundle.length}-byte bundle with honest dist/ rejected, ${written} bytes on disk (was 805,306,607)`,
  );
}

// ---------------------------------------------------------------------------------------------
// 4. The cumulative budget, which has to fire MID-STREAM.
// ---------------------------------------------------------------------------------------------

function testCumulativeBudgetStopsMidStream() {
  // Six entries, each comfortably inside the per-entry cap, each declaring 0, together over the
  // total cap. The property under test is that the running total is pushed DOWN into the next
  // entry's inflate bound rather than summed afterwards: entry 6 is offered
  // min(perEntry, total - used) and zlib refuses at that number, so the budget fires before the
  // disk fills rather than after.
  //
  // With the shipped defaults the arithmetic is six 50 MiB entries against a 256 MiB total: five
  // land (250 MiB) and the sixth is offered 6,291,456 bytes. That is 250 MiB written to disk on
  // every run, so the caps are scaled down here through the documented env overrides — identical
  // arithmetic, 1/60th the cost, and it covers the overrides too.
  const previous = {
    entry: process.env.PLUGIN_MAX_ARCHIVE_ENTRY_BYTES,
    total: process.env.PLUGIN_MAX_ARCHIVE_TOTAL_BYTES,
  };
  process.env.PLUGIN_MAX_ARCHIVE_ENTRY_BYTES = String(8 * MIB);
  process.env.PLUGIN_MAX_ARCHIVE_TOTAL_BYTES = String(20 * MIB);

  const target = tempDir('mcpod-budget-');
  let error = null;
  try {
    const payload = Buffer.alloc(4 * MIB);
    const zip = new AdmZip(
      buildRawZip(
        Array.from({ length: 6 }, (_, index) => ({
          name: `assets/part${index}.bin`,
          content: payload,
          method: 'deflate',
          forgedUncompressedSize: 0,
        })),
      ),
    );
    try {
      extractArchiveBounded(zip, target, 'Plugin archive');
    } catch (caught) {
      error = caught;
    }
  } finally {
    if (previous.entry === undefined) delete process.env.PLUGIN_MAX_ARCHIVE_ENTRY_BYTES;
    else process.env.PLUGIN_MAX_ARCHIVE_ENTRY_BYTES = previous.entry;
    if (previous.total === undefined) delete process.env.PLUGIN_MAX_ARCHIVE_TOTAL_BYTES;
    else process.env.PLUGIN_MAX_ARCHIVE_TOTAL_BYTES = previous.total;
  }

  assert.ok(error, 'six 4 MiB entries against a 20 MiB total must be refused');
  assert.match(error.message, /decompression bomb/, `expected a bomb refusal, got: ${error.message}`);

  // Each entry is individually legal, so a per-entry-only bound would have written all six. Fewer
  // than six on disk is the proof that the CUMULATIVE bound fired, and that it fired mid-stream.
  const landed = walkFiles(target).length;
  assert.equal(landed, 5, `expected the budget to stop at entry 6 with 5 files landed, saw ${landed}`);

  console.log(`  ok cumulative budget stopped mid-stream: ${landed} of 6 individually-legal declared-0 entries landed`);
}

// ---------------------------------------------------------------------------------------------
// 5. The MANIFEST sink — read before identity validation and before every other limit.
// ---------------------------------------------------------------------------------------------

async function testManifestSinkIsBounded() {
  // local-import read the manifest with a plain getData() as the very first thing it did with
  // archive content. A declared-0 mcp-plugin.json carrying 640 MiB therefore expanded before
  // anything had a chance to object. The pre-fix failure was
  //     RangeError: Cannot create a string longer than 0x1fffffe8 characters
  // at peak RSS 1,935,892 KB (900 MiB variant) — that is V8's string limit firing AFTER the
  // Buffer already existed, i.e. the symptom, not the bound. The payload is kept above V8's
  // ~512 MiB string ceiling so that message would still be the outcome if the bound were lost.
  const bundle = buildRawZip([
    { name: 'dist/a.js', content: 'x' },
    { name: 'mcp-plugin.json', content: Buffer.alloc(640 * MIB, 0x20), method: 'deflate', forgedUncompressedSize: 0 },
  ]);
  const bundlePath = writeFixture('manifest-bomb.zip', bundle);

  let error = null;
  try {
    await importPluginFromFile(bundlePath);
  } catch (caught) {
    error = caught;
  }

  assert.ok(error, 'a declared-0 640 MiB mcp-plugin.json must be refused');
  assert.match(error.message, /manifest/i, `the refusal must come from the manifest bound, got: ${error.message}`);
  assert.doesNotMatch(
    error.message,
    /Cannot create a string longer/,
    "V8's string limit firing means the Buffer was already materialised — that is the bug, not the fix",
  );

  console.log(`  ok manifest sink: ${bundle.length}-byte bundle with a declared-0 640 MiB manifest refused by size`);
}

// ---------------------------------------------------------------------------------------------
// 6. Integrity checks the replacement must not have dropped.
// ---------------------------------------------------------------------------------------------

function centralDirectoryOffset(buffer) {
  return buffer.readUInt32LE(buffer.length - 22 + 16);
}

function testCrcAndMethodChecksSurvive() {
  // readEntryBounded reimplements adm-zip's decompress(), so it also has to reimplement its
  // integrity checks. Assert that by CORRUPTING a fixture and requiring BOTH readers to reject it
  // — comparing against adm-zip is what makes this a check rather than an assertion about our own
  // code. A single-entry archive keeps the header offsets trivial: local CRC at 14, central CRC
  // at centralStart + 16.
  const base = buildRawZip([{ name: 'dist/a.js', content: 'console.log(1);\n', method: 'deflate' }]);

  const badCrc = Buffer.from(base);
  const central = centralDirectoryOffset(badCrc);
  badCrc.writeUInt32LE(0xdeadbeef, 14);
  badCrc.writeUInt32LE(0xdeadbeef, central + 16);
  assert.throws(
    () => new AdmZip(badCrc).getEntries()[0].getData(),
    /CRC/i,
    'fixture is not corrupt unless adm-zip itself rejects it',
  );
  assert.throws(
    () => readEntryBounded(new AdmZip(badCrc).getEntries()[0], 64 * MIB, 'Plugin archive'),
    /CRC32 mismatch/,
    'the CRC check must not have been dropped along with getData()',
  );

  // ...and an unsupported method must be refused rather than silently returning raw bytes.
  const badMethod = Buffer.from(base);
  badMethod.writeUInt16LE(14, 8);
  badMethod.writeUInt16LE(14, centralDirectoryOffset(badMethod) + 10);
  assert.throws(
    () => readEntryBounded(new AdmZip(badMethod).getEntries()[0], 64 * MIB, 'Plugin archive'),
    /unsupported compression method 14/,
    'an unknown compression method must be rejected, never treated as STORED',
  );

  // The one shape where adm-zip deliberately does NOT check the CRC: a zero-length payload is
  // returned before the check is reached (zipEntry.js:65). readEntryBounded replicates that, and
  // it has to, because a reader that were stricter here would reject an archive adm-zip accepts —
  // a silent divergence in what counts as installable. Pinned with the only fixture that can show
  // it: compressedSize 0 with a NONZERO declared CRC. (The golden fixture's `dist/empty.js` cannot
  // show it — its declared CRC is 0, which matches crc32 of no bytes either way.)
  const emptyWithBadCrc = Buffer.from(buildRawZip([{ name: 'dist/empty.js', content: '' }]));
  assert.equal(
    new AdmZip(emptyWithBadCrc).getEntries()[0].header.compressedSize,
    0,
    'fixture must be a zero-length payload',
  );
  emptyWithBadCrc.writeUInt32LE(0x12345678, 14);
  emptyWithBadCrc.writeUInt32LE(0x12345678, centralDirectoryOffset(emptyWithBadCrc) + 16);
  assert.equal(
    new AdmZip(emptyWithBadCrc).getEntries()[0].getData().length,
    0,
    'adm-zip returns an empty payload without checking its CRC — this is the behaviour being matched',
  );
  assert.equal(
    readEntryBounded(new AdmZip(emptyWithBadCrc).getEntries()[0], 64 * MIB, 'Plugin archive').length,
    0,
    'a zero-length entry must short-circuit exactly as adm-zip does, CRC unchecked',
  );

  console.log(
    '  ok CRC32 and compression-method checks survive the getData() replacement, empty-entry parity included',
  );
}

function testBudgetRefusesAnExhaustedAllowance() {
  // The boundary case: once `total - used` reaches 0 there is no positive maxOutputLength left to
  // pass. Pinned as BEHAVIOUR, not as a claim about which line enforces it — deleting the explicit
  // `limit <= 0` guard in readEntryBounded does NOT make this fail, because zlib independently
  // rejects `maxOutputLength: 0` with ERR_OUT_OF_RANGE ("must be >= 1"), which the reader maps to
  // the same refusal. Verified by mutation, and stated here rather than assumed: the previous
  // round of this fix shipped on an unverified claim about what a dependency enforces.
  const zip = new AdmZip(
    buildRawZip([
      { name: 'a.bin', content: Buffer.alloc(2 * MIB), method: 'deflate', forgedUncompressedSize: 0 },
      { name: 'b.bin', content: Buffer.alloc(2 * MIB), method: 'deflate', forgedUncompressedSize: 0 },
    ]),
  );
  const previous = process.env.PLUGIN_MAX_ARCHIVE_TOTAL_BYTES;
  process.env.PLUGIN_MAX_ARCHIVE_TOTAL_BYTES = String(2 * MIB);
  try {
    const budget = createArchiveBudget('Plugin archive');
    const [first, second] = zip.getEntries();
    assert.equal(budget.read(first).length, 2 * MIB, 'the first entry exactly fills the budget');
    assert.equal(budget.used, 2 * MIB);
    assert.throws(
      () => budget.read(second),
      /decompression bomb/,
      'an exhausted budget must refuse the next entry outright',
    );
  } finally {
    if (previous === undefined) delete process.env.PLUGIN_MAX_ARCHIVE_TOTAL_BYTES;
    else process.env.PLUGIN_MAX_ARCHIVE_TOTAL_BYTES = previous;
  }

  console.log('  ok an exactly-exhausted budget refuses the next entry');
}

// ---------------------------------------------------------------------------------------------
// 7. Extraction parity. What stops the extractor rewrite changing install layout.
// ---------------------------------------------------------------------------------------------

function snapshotTree(root) {
  return walkFiles(root)
    .map((file) => {
      const stats = fs.statSync(file);
      return {
        rel: path.relative(root, file).split(path.sep).join('/'),
        sha: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
        mode: stats.mode & 0o777,
        mtime: Math.round(stats.mtimeMs),
      };
    })
    .sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
}

function testExtractionParityWithAdmZip() {
  // extractArchiveBounded replaces zip.extractAllTo(target, true) on the install path, so it has
  // to reproduce it exactly — including mode and mtime, which decide whether an installed plugin
  // is loadable and whether anything downstream sees a changed timestamp. Content equality alone
  // would miss both.
  const archives = fs.readdirSync(BUILTIN_DIR).filter((file) => file.endsWith('.zip'));
  let files = 0;
  for (const archive of archives) {
    const full = path.join(BUILTIN_DIR, archive);
    const viaAdmZip = tempDir('mcpod-parity-a-');
    const viaBounded = tempDir('mcpod-parity-b-');
    new AdmZip(full).extractAllTo(viaAdmZip, true);
    extractArchiveBounded(new AdmZip(full), viaBounded, 'Plugin archive');
    assert.deepEqual(
      snapshotTree(viaBounded),
      snapshotTree(viaAdmZip),
      `${archive}: bounded extraction diverged from extractAllTo (paths, bytes, mode or mtime)`,
    );
    files += snapshotTree(viaAdmZip).length;
  }
  assert.equal(files, 7077, `expected 7077 extracted files across the builtins, saw ${files}`);

  console.log(
    `  ok bounded extraction matches extractAllTo across ${archives.length} builtins, ${files} files (bytes, mode, mtime)`,
  );
}

// ---------------------------------------------------------------------------------------------

async function main() {
  testReaderIsByteIdenticalToAdmZip();
  const hashBomb = testHashSinkIsBoundedOutOfProcess();
  testHashSinkSurvivesAHardMemoryCap(hashBomb);
  await testExtractionSinkWritesNothing();
  testCumulativeBudgetStopsMidStream();
  await testManifestSinkIsBounded();
  testCrcAndMethodChecksSurvive();
  testBudgetRefusesAnExhaustedAllowance();
  testExtractionParityWithAdmZip();

  console.log('PASS test_archive_bomb_bounds');
}

main()
  .then(cleanup)
  .catch((error) => {
    cleanup();
    console.error(error);
    process.exit(1);
  });
