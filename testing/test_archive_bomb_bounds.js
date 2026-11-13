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
  ARCHIVE_LIMIT_CODE,
  assertArchiveWithinLimits,
  createArchiveBudget,
  extractArchiveBounded,
  maxEntryBytes,
  maxEntryCount,
  maxManifestBytes,
  maxTotalBytes,
  readEntryBounded,
} = require('../dist-ts/src/plugins/integrity/archive-limits.js');
const { openArchiveBounded } = require('../dist-ts/src/plugins/integrity/archive-limits.js');
const {
  computeDistHash,
  extractArchiveWithDistHash,
  walkPluginRoot,
} = require('../dist-ts/src/plugins/integrity/hash-utils.js');
const { importPluginFromFile } = require('../dist-ts/src/plugins/marketplace/local-import.js');
const { buildRawZip } = require('./helpers/raw-zip.js');
const { distHashOfArchive, distHashOfFiles, v2Placeholder } = require('./helpers/dist_hash_v2.js');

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

/**
 * What a refused import left in the staging root, excluding the claims bookkeeping directory.
 *
 * `<staging root>/.claims` holds the lock files that keep a BOOTING process's sweepStagingRoot()
 * out of a live import's staging directory (src/plugins/directory-claims.ts). It holds no archive
 * content, is created before any entry is read, and is not stranded by anything the import did.
 *
 * The bytes assertions beside every use of this are what keep it from becoming a hole: walkFiles
 * descends into `.claims` like any other directory, so a claim FILE that outlived its import still
 * shows up as stranded bytes.
 */
function strandedEntries(root) {
  return fs.existsSync(root) ? fs.readdirSync(root).filter((name) => name !== '.claims') : [];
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

  // The count is DERIVED, not pinned. It used to be the literal 7080, which made every legitimate
  // source change red for a reason unrelated to the property under test — adding one vendored
  // module to two plugins moved it by 6. The claim worth guarding is not the number: it is that
  // the sweep visited EVERY non-directory entry rather than quietly skipping some or passing over
  // an empty set. So measure the population independently and require the sweep to have covered
  // all of it, with a floor so a truncated or empty builtin set still fails loudly.
  const population = archives.reduce(
    (total, file) =>
      total + new AdmZip(path.join(BUILTIN_DIR, file)).getEntries().filter((entry) => !entry.isDirectory).length,
    0,
  );
  assert.ok(population > 1000, `the committed builtins hold only ${population} entries — the sweep is near-vacuous`);
  assert.equal(
    perStyle,
    population,
    `the sweep visited ${perStyle} of ${population} non-directory entries — it is skipping entries`,
  );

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
  // ADM-ZIP REFUSES ONE OF THESE TWELVE SHAPES SINCE 0.6.1, BY DESIGN, AND IT IS PINNED BY NAME
  // RATHER THAN SKIPPED.
  //
  // 0.6.1 carries the fix for a bypass of adm-zip's own decompression-bomb guard
  // (GHSA-rcw4-f5rp-g42v: the guard could be evaded by declaring the uncompressed size as 0), so it
  // now caps the inflate output buffer at the DECLARED size. A deflate entry declaring 0 while
  // carrying real bytes therefore throws ERR_BUFFER_TOO_LARGE out of getData(), where 0.6.0
  // returned the payload. The clamp is downward only — over-declaring (12345) is still read — and a
  // STORED entry never reaches the inflate path, so exactly one shape moved.
  //
  // readEntryBounded is UNAFFECTED and still returns the true payload for all twelve, which is the
  // entire reason it exists: it reads the entry instead of trusting the header. So the property that
  // matters is asserted unconditionally for every shape, byte-identity with getData() is asserted
  // wherever getData() still answers, and the single divergence is pinned WITH its error code — if a
  // later adm-zip widens or narrows that refusal, this goes red and names the shape.
  const refusedByAdmZip = [];
  for (const shape of shapes) {
    const zip = new AdmZip(
      buildRawZip([
        { name: 'dist/a.js', content: shape.content, method: shape.method, forgedUncompressedSize: shape.forged },
      ]),
    );
    const entry = zip.getEntries()[0];
    const mine = readEntryBounded(entry, LARGE, 'sweep');
    // Unconditional: our reader decodes the real bytes whatever the header declared.
    assert.ok(mine.equals(shape.content), `${shape.label}: decoded bytes are not the real payload`);
    let theirs = null;
    try {
      theirs = entry.getData();
    } catch (error) {
      refusedByAdmZip.push(shape.label);
      assert.equal(
        error.code,
        'ERR_BUFFER_TOO_LARGE',
        `${shape.label}: adm-zip refused the entry for an unexpected reason: ${error.code ?? error.message}`,
      );
      continue;
    }
    assert.ok(mine.equals(theirs), `${shape.label}: readEntryBounded diverged from getData()`);
  }
  assert.deepEqual(
    refusedByAdmZip,
    ['deflate/nonempty/declared=0'],
    'the set of shapes adm-zip refuses has moved — re-read its decompression-bomb guard before touching this',
  );

  console.log(
    `  ok readEntryBounded == getData() over ${comparisons} builtin entry reads + ${shapes.length - refusedByAdmZip.length} ` +
      `branch-matrix fixtures, and decodes the true payload for all ${shapes.length} including the ` +
      `${refusedByAdmZip.length} adm-zip now refuses`,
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

// The hash sink is the single pass install uses: classify, then extract with the dist hash, into a
// throwaway directory. (computeDistHashFromZip, which this used to drive, had no production caller
// and is gone; the bound it was measured on now lives in that single pass.)
const HASH_CHILD = `
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { openArchiveBounded } = require(process.argv[1] + '/dist-ts/src/plugins/integrity/archive-limits.js');
  const { extractArchiveWithDistHash } = require(process.argv[1] + '/dist-ts/src/plugins/integrity/hash-utils.js');
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-hash-child-'));
  let outcome;
  try {
    const bytes = fs.readFileSync(process.argv[2]);
    outcome = 'HASHED ' + extractArchiveWithDistHash(openArchiveBounded(bytes, 'Plugin archive'), target, 'Plugin archive').hash;
  } catch (error) {
    outcome = 'THREW ' + error.message;
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ outcome, rssKb: Math.round(process.memoryUsage().rss / 1024) }));
`;

function testHashSinkIsBoundedOutOfProcess() {
  // Reference numbers on this branch's build before the fix, same 1 GiB declared-0 archive driven
  // through the zip hash of the day (computeDistHashFromZip):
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
// 3. The EXTRACTION sink. A correctly-hashed archive carrying a bomb.
// ---------------------------------------------------------------------------------------------

/** The two honest dist/ files every extraction-sink fixture carries. */
const HONEST_DIST = [
  { rel: 'index.js', content: Buffer.from('module.exports = {};\n') },
  { rel: 'sub/util.js', content: Buffer.from('module.exports = 1;\n') },
];

function sinkManifest(name, distHash) {
  return {
    manifestVersion: '2',
    name,
    version: '1.0.0',
    description: 'honest dist, hostile payload',
    entry: 'dist/index.js',
    dist: { hash: distHash },
  };
}

async function testBombBesideDistIsRefusedBeforeAnythingIsWritten() {
  // THE ORIGINAL SHAPE, and why it no longer reaches extraction at all. dist/ is tiny and honest
  // and its hash GENUINELY matches the manifest, so every integrity check passed — and then
  // extraction wrote assets/, which nothing hashed. Pre-fix this returned error=null from
  // importPluginFromFile and wrote 805,306,607 bytes from a 783,417-byte bundle.
  //
  // Under mcpod-dist-v2 nothing but mcp-plugin.json may sit beside dist/. The classifier reads the
  // central directory and refuses assets/ as ENTRY_OUTSIDE_DIST before a single entry is inflated,
  // so the property is stronger than "nothing survives": nothing is written.
  const bundle = buildRawZip([
    ...HONEST_DIST.map((file) => ({ name: `dist/${file.rel}`, content: file.content })),
    { name: 'mcp-plugin.json', content: JSON.stringify(sinkManifest('sink-beside', distHashOfFiles(HONEST_DIST))) },
    ...Array.from({ length: 6 }, (_, index) => ({
      name: `assets/payload${index}.bin`,
      content: Buffer.alloc(4 * MIB),
      method: 'deflate',
      forgedUncompressedSize: 0,
    })),
  ]);
  const bundlePath = writeFixture('beside-bomb.zip', bundle);
  const stagingRoot = tempDir('mcpod-beside-probe-');
  await withImportEnv({ PLUGIN_STAGING_DIR: stagingRoot }, async () => {
    await assert.rejects(importPluginFromFile(bundlePath), (error) => error.code === 'ENTRY_OUTSIDE_DIST');
  });
  assert.equal(bytesOnDisk(stagingRoot), 0, 'a bundle refused by the classifier must not have written a byte');
  assert.deepEqual(strandedEntries(stagingRoot), []);

  console.log(
    `  ok extraction sink: a ${bundle.length}-byte bundle with bombs beside dist/ is ENTRY_OUTSIDE_DIST, 0 bytes written`,
  );
}

/**
 * The shape that still reaches extraction: the bomb INSIDE dist/. Five honest 3 MiB entries, then
 * one that declares 0 and carries 6 MiB — so the declared-size fast path sees 15 MiB and lets it
 * through, and only the running budget can stop it. The manifest carries the TRUE dist hash, so
 * nothing but the budget can.
 */
function buildDistWithBombInside() {
  const honest = Array.from({ length: 5 }, (_, index) => ({
    rel: `assets/part${index}.bin`,
    content: Buffer.alloc(3 * MIB, 0x30 + index),
  }));
  const bomb = { rel: 'assets/part5.bin', content: Buffer.alloc(6 * MIB) };
  const distFiles = [...HONEST_DIST, ...honest, bomb];
  return buildRawZip([
    { name: 'mcp-plugin.json', content: JSON.stringify(sinkManifest('sink-inside', distHashOfFiles(distFiles))) },
    ...HONEST_DIST.map((file) => ({ name: `dist/${file.rel}`, content: file.content })),
    ...honest.map((file) => ({ name: `dist/${file.rel}`, content: file.content, method: 'deflate' })),
    { name: `dist/${bomb.rel}`, content: bomb.content, method: 'deflate', forgedUncompressedSize: 0 },
  ]);
}

async function testExtractionSinkWritesNothing() {
  // `bombEntries` used to be a LIST outside dist/, and that mattered: a single oversized entry is
  // refused on its own first read before anything else has landed, so a one-entry fixture could
  // never show that a refusal mid-stream leaves everything already written behind. The list is
  // inside dist/ now (the classifier refuses it anywhere else, above), and the arithmetic is kept:
  // 15 MiB lands, the sixth entry is offered the remaining 5 MiB of a 20 MiB total and refused.
  // Caps are scaled down through the env overrides for cost; the arithmetic is the shipped
  // defaults' in miniature.
  const bundle = buildDistWithBombInside();
  const bundlePath = writeFixture('extract-bomb.zip', bundle);
  assert.ok(bundle.length < 2 * MIB, `bundle must stay well inside PLUGIN_MAX_DOWNLOAD_BYTES: ${bundle.length}`);

  const stagingRoot = tempDir('mcpod-extract-probe-');
  let error = null;
  await withImportEnv(
    {
      PLUGIN_STAGING_DIR: stagingRoot,
      PLUGIN_MAX_ARCHIVE_ENTRY_BYTES: 8 * MIB,
      PLUGIN_MAX_ARCHIVE_TOTAL_BYTES: 20 * MIB,
    },
    async () => {
      try {
        await importPluginFromFile(bundlePath);
      } catch (caught) {
        error = caught;
      }
    },
  );

  assert.ok(error, 'a bundle carrying a declared-0 bomb in dist/ must be rejected');
  assert.match(error.message, /decompression bomb/, `expected a bomb refusal, got: ${error.message}`);
  assert.match(error.message, /dist\/assets\/part5\.bin/, `the budget must fire AT the sixth entry: ${error.message}`);

  // THE ASSERTION THAT MATTERS, AND IT IS TWO ASSERTIONS.
  //
  // "Nothing was written" is not the property this code can offer for a bomb inside dist/ —
  // extraction streams, so a refusal at entry 6 necessarily happens with entries 1-5 on disk. The
  // property that IS available, and the one that matters operationally, is that none of it
  // SURVIVES: importPluginFromFile owns the staging directory and destroys it on any throw.
  //
  // Pre-fix, the equivalent staging root held 20,971,520 bytes in a surviving mcpod-plugin-* directory.
  const survivors = strandedEntries(stagingRoot);
  const written = bytesOnDisk(stagingRoot);
  assert.deepEqual(survivors, [], `the staging root must be empty after a refusal, found: ${survivors.join(', ')}`);
  assert.equal(written, 0, `a rejected import must strand nothing; ${written} bytes survived`);

  console.log(
    `  ok extraction sink: ${bundle.length}-byte bundle, bomb at dist entry 8, refused mid-stream, ${written} bytes survive (was 20,971,520)`,
  );
}

/** An archive with a valid v2 manifest and a CORRECT mcpod-dist-v2 hash over `distFiles`. */
function honestBundle(name, distFiles) {
  const manifest = {
    manifestVersion: '2',
    name,
    version: '1.0.0',
    entry: `dist/${distFiles[0].rel}`,
    dist: { hash: distHashOfFiles(distFiles) },
  };
  return buildRawZip([
    ...distFiles.map((file) => ({ name: `dist/${file.rel}`, content: file.content, method: 'deflate' })),
    { name: 'mcp-plugin.json', content: JSON.stringify(manifest) },
  ]);
}

async function withImportEnv(overrides, run) {
  const previous = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function testOneBudgetSpansTheImportAndChargesEachEntryOnce() {
  // PLUGIN_MAX_ARCHIVE_TOTAL_BYTES IS DOCUMENTED AS "largest total uncompressed payload per
  // import". Getting that true takes TWO properties, and an earlier round shipped only the first:
  //
  //   (a) ONE budget spans the whole import. With a budget per sink the real ceiling was 2x the
  //       documented number — 512 MiB at a stated 256 MiB.
  //   (b) EACH ENTRY IS CHARGED ONCE. Threading one budget through a hash pass and then an
  //       extraction pass that RE-INFLATES the same dist/ entries made the same limit bound
  //       2D + N rather than D + N — so the ceiling was under-stated instead of over-stated, and
  //       honest plugins were refused as attacks. Proven against the compiled build: a 1,125-byte
  //       archive with one 600,000-byte dist/index.js, a valid v2 manifest and a CORRECT dist hash
  //       was refused at PLUGIN_MAX_ARCHIVE_TOTAL_BYTES=1000000 — 40% under the limit — with
  //       `entry dist/index.js exceeds the 399531-byte budget (decompression bomb)`, where 399,531
  //       is the limit minus the already-charged payload.
  //
  // Both are asserted here, and the fixtures discriminate: a build with either defect fails one.
  const staging = tempDir('mcpod-one-budget-');

  // (b) THE REGRESSION. True payload 600,469 B against a 1,000,000 B total. A double-charging
  //     build refuses this; a correct one installs it.
  const honestPath = writeFixture(
    'one-budget-honest.zip',
    honestBundle('one-budget-honest', [{ rel: 'index.js', content: Buffer.alloc(600000, 0x61) }]),
  );
  await withImportEnv(
    {
      PLUGIN_STAGING_DIR: staging,
      PLUGIN_MAX_ARCHIVE_ENTRY_BYTES: 900000,
      PLUGIN_MAX_ARCHIVE_TOTAL_BYTES: 1000000,
    },
    async () => {
      const imported = await importPluginFromFile(honestPath);
      assert.equal(imported.manifest.name, 'one-budget-honest');
      await imported.cleanup();
    },
  );

  // (a) THE CUMULATIVE BOUND IS STILL CUMULATIVE. Two 7 MiB dist/ entries, each under an 8 MiB
  //     per-entry cap, against a 12 MiB total. Neither entry alone exceeds anything; only the
  //     running total does. (The second used to sit in assets/, to show a non-dist entry was charged
  //     by the same budget; under v2 nothing but the manifest may sit beside dist/, and the manifest
  //     is charged by the same budget too.)
  const spanPath = writeFixture(
    'one-budget-span.zip',
    honestBundle('one-budget-span', [
      { rel: 'big.bin', content: Buffer.alloc(7 * MIB, 0x41) },
      { rel: 'blob.bin', content: Buffer.alloc(7 * MIB, 0x42) },
    ]),
  );
  await withImportEnv(
    {
      PLUGIN_STAGING_DIR: staging,
      PLUGIN_MAX_ARCHIVE_ENTRY_BYTES: 8 * MIB,
      PLUGIN_MAX_ARCHIVE_TOTAL_BYTES: 12 * MIB,
    },
    async () => {
      let error = null;
      try {
        await importPluginFromFile(spanPath);
      } catch (caught) {
        error = caught;
      }
      assert.ok(error, 'two 7 MiB dist/ entries must exceed a 12 MiB TOTAL budget');
      assert.match(error.message, /decompression bomb/, `expected a budget refusal, got: ${error.message}`);
      assert.match(
        error.message,
        /PLUGIN_MAX_ARCHIVE_TOTAL_BYTES/,
        'the CUMULATIVE bound must be the one named as binding',
      );
    },
  );

  // ...and the same archive under a total that accommodates its TRUE payload installs, so the
  // refusal above is about the running total and not about the archive being over some other cap.
  await withImportEnv(
    {
      PLUGIN_STAGING_DIR: staging,
      PLUGIN_MAX_ARCHIVE_ENTRY_BYTES: 8 * MIB,
      PLUGIN_MAX_ARCHIVE_TOTAL_BYTES: 16 * MIB,
    },
    async () => {
      const imported = await importPluginFromFile(spanPath);
      assert.equal(imported.manifest.name, 'one-budget-span');
      await imported.cleanup();
    },
  );

  console.log(
    '  ok ONE budget, charged ONCE per entry: 600,469 B installs at a 1,000,000 B total (was refused as a bomb); ' +
      '2 x 7 MiB dist/ refused at 12 MiB and accepted at 16 MiB',
  );
}

async function testBudgetUsedEqualsTheTruePayload() {
  // The arithmetic behind the test above, stated directly against the extractor so a future
  // change cannot restore the doubling while still passing the end-to-end assertions by widening
  // a limit. Run on the largest committed builtin, CHOSEN BY SIZE rather than by name.
  //
  // The expected total is DERIVED from the archive, not pinned. It used to be the literal
  // 16,777,296, and that broke the moment memory-cmdb's source legitimately changed — a DATA_DIR
  // fix moved it by 106 bytes and this went red for a reason that had nothing to do with the
  // property under test. A magic number tied to one build of one plugin is a tripwire on every
  // future rebuild, and the interesting claim was never the number: it is that the extractor
  // charges the payload ONCE. The two-pass form charged exactly double.
  //
  // The same lesson applied to the NAME: this read memory-cmdb@1.0.0.zip because memory-cmdb was the
  // largest, and it stopped being the largest when better-sqlite3 became host-bound instead of
  // vendored (its bundle went from 4.6 MB to 0.8 MB). Picking the largest at run time keeps the
  // intent rather than the filename.
  const largest = fs
    .readdirSync(BUILTIN_DIR)
    .filter((name) => name.endsWith('.zip'))
    .map((name) => ({ name, size: fs.statSync(path.join(BUILTIN_DIR, name)).size }))
    .sort((left, right) => right.size - left.size)[0];
  assert.ok(largest, 'fixture problem: no committed builtin bundles');
  const buffer = fs.readFileSync(path.join(BUILTIN_DIR, largest.name));
  const zip = openArchiveBounded(buffer, 'Plugin archive');

  // Independent of the extractor: the real decompressed size of every entry it will write.
  const truePayload = new AdmZip(buffer)
    .getEntries()
    .filter((entry) => !entry.isDirectory)
    .reduce((total, entry) => total + entry.getData().length, 0);

  const target = tempDir('mcpod-budget-exact-');
  const budget = createArchiveBudget('Plugin archive');
  const { bytes } = extractArchiveWithDistHash(zip, target, 'Plugin archive', budget);

  let onDisk = 0;
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else onDisk += fs.statSync(full).size;
    }
  })(target);

  assert.equal(
    bytes,
    truePayload,
    `${largest.name} must charge its true payload once, saw ${bytes} against a real payload of ${truePayload}` +
      ` (the two-pass form charged ${truePayload * 2})`,
  );
  assert.equal(budget.used, bytes, 'the returned byte count must be the budget charge');
  assert.equal(onDisk, bytes, `every charged byte must be a byte written: ${onDisk} on disk vs ${bytes} charged`);

  // Belt and braces on the actual regression: doubling would satisfy all three assertions above
  // if the independent measurement were ever derived from the extractor itself. It is not — it
  // comes from adm-zip directly — but state the bound anyway so the intent survives a refactor.
  assert.ok(bytes < truePayload * 2, `the charge must not be the two-pass total: ${bytes} vs ${truePayload * 2}`);

  console.log(
    `  ok budget.used == true payload == bytes on disk (${largest.name}: ${bytes}, derived not pinned); ` +
      'the second inflate is gone',
  );
}

async function testSinglePassMatchesItsOwnTreeAndManifest() {
  // THE ONE THAT MUST NEVER GO RED. A wrong dist hash invalidates every signed plugin, so on all 11
  // committed builtins the single-pass extractor's value must equal (i) the archive's OWN embedded
  // manifest value, exactly, and (ii) the on-disk walk of the tree it just wrote, which is what
  // activation re-verifies on every boot; and the tree must be identical, path for path and byte for
  // byte, to the plain bounded extraction (extractArchiveBounded) of the same archive.
  //
  // It used to compare against a second, two-pass zip hash. That function had no production caller
  // and is gone; (ii) is the stronger check, because under mcpod-dist-v2 an archive and the tree
  // extracted from it hash to the same value by construction, and this is where that is measured.
  const archives = fs.readdirSync(BUILTIN_DIR).filter((file) => file.endsWith('.zip'));
  assert.equal(archives.length, 11, 'expected 11 committed builtin archives');

  function snapshot(root) {
    const out = [];
    (function walk(dir) {
      const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(root, full).replace(/\\/g, '/');
        if (entry.isDirectory()) {
          out.push(`D ${rel}`);
          walk(full);
          continue;
        }
        const stats = fs.statSync(full);
        out.push(
          `F ${rel} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')} ` +
            `${(stats.mode & 0o7777).toString(8)} ${Math.floor(stats.mtimeMs / 1000)}`,
        );
      }
    })(root);
    return out.join('\n');
  }

  for (const file of archives) {
    const buffer = fs.readFileSync(path.join(BUILTIN_DIR, file));

    const plainRoot = tempDir('mcpod-plain-');
    extractArchiveBounded(new AdmZip(buffer), plainRoot, 'Plugin archive');

    const onePassRoot = tempDir('mcpod-onepass-');
    const { hash: onePassHash } = extractArchiveWithDistHash(
      openArchiveBounded(buffer, 'Plugin archive'),
      onePassRoot,
      'Plugin archive',
    );

    const embedded = JSON.parse(new AdmZip(buffer).getEntry('mcp-plugin.json').getData().toString('utf8')).dist.hash;
    assert.equal(onePassHash, embedded, `${file}: must match its OWN manifest hash, exactly`);
    assert.equal(
      walkPluginRoot(onePassRoot).hash,
      onePassHash,
      `${file}: the extracted tree must walk to the same value`,
    );
    assert.equal(snapshot(onePassRoot), snapshot(plainRoot), `${file}: extracted tree must be identical`);
  }

  console.log(
    `  ok single-pass hash == own manifest == walk of the extracted tree, and the tree is identical, on ${archives.length} builtins`,
  );
}

async function testNestedDistIsRefusedNotHashedUnderAnotherName() {
  // The v1 zip marker /(?:^|\/)dist\// matched at ANY depth, so `vendor/dist/b.js` was hashed from
  // the archive as `b.js` — a name it does not have on disk — and was invisible to a walk of
  // `<root>/dist`. That disagreement is why hashing the EXTRACTED tree was once rejected. Under
  // mcpod-dist-v2 the marker is anchored at the plugin root, so a nested dist/ beside dist/ is
  // ENTRY_OUTSIDE_DIST, refused before anything is written.
  const buffer = buildRawZip([
    { name: 'dist/a.js', content: 'AAA' },
    { name: 'vendor/dist/b.js', content: 'BBB' },
    { name: 'mcp-plugin.json', content: '{}' },
  ]);
  const target = tempDir('mcpod-nested-dist-');
  assert.throws(
    () => extractArchiveWithDistHash(openArchiveBounded(buffer, 'Plugin archive'), target, 'Plugin archive'),
    (error) => error.code === 'ENTRY_OUTSIDE_DIST' && /vendor\/dist\/b\.js/.test(error.message),
  );
  assert.deepEqual(fs.readdirSync(target), [], 'nothing may be written for a refused archive');

  // A dist/ nested INSIDE dist/ (a vendored package's own dist/) is ordinary content: it is hashed
  // under its full path, and the archive and the extracted tree agree.
  const inside = buildRawZip([
    { name: 'dist/a.js', content: 'AAA' },
    { name: 'dist/node_modules/x/dist/b.js', content: 'BBB' },
    { name: 'mcp-plugin.json', content: '{}' },
  ]);
  const insideTarget = tempDir('mcpod-inner-dist-');
  const { hash: fromZip } = extractArchiveWithDistHash(
    openArchiveBounded(inside, 'Plugin archive'),
    insideTarget,
    'Plugin archive',
  );
  const fromDisk = computeDistHash(path.join(insideTarget, 'dist')).hash;
  assert.equal(fromDisk, fromZip, 'the archive and the tree extracted from it must hash to the same value');
  assert.equal(
    fromZip,
    distHashOfFiles([
      { path: 'a.js', content: 'AAA' },
      { path: 'node_modules/x/dist/b.js', content: 'BBB' },
    ]),
  );

  console.log(
    `  ok nested dist/ beside dist/ is ENTRY_OUTSIDE_DIST; inside dist/ it hashes under its full path, zip == disk`,
  );
}

async function testHashMismatchStagesNothing() {
  // The single pass writes dist/ bytes BEFORE the hash comparison, so the comparison now runs with
  // bytes on disk. That is safe only because the caller destroys the staging directory on any
  // throw. This is the tripwire for that coupling: without the cleanup, a hash-mismatch flood
  // would strand the payload on every attempt.
  //
  // The declared value is a WELL-FORMED mcpod-dist-v2 value that is simply wrong, so the import
  // stages, extracts and only then fails the comparison. (A retired sha256:<hex> value would be
  // refused as DIST_HASH_V1 before staging, and would test nothing here.)
  const distFiles = [
    { rel: 'index.js', content: Buffer.alloc(256 * 1024, 0x63) },
    { rel: 'assets/blob.bin', content: Buffer.alloc(64 * 1024, 0x64) },
  ];
  const manifest = {
    manifestVersion: '2',
    name: 'wrong-hash',
    version: '1.0.0',
    entry: 'dist/index.js',
    dist: { hash: v2Placeholder('not this archive') },
  };
  const bundlePath = writeFixture(
    'wrong-hash.zip',
    buildRawZip([
      ...distFiles.map((file) => ({ name: `dist/${file.rel}`, content: file.content, method: 'deflate' })),
      { name: 'mcp-plugin.json', content: JSON.stringify(manifest) },
    ]),
  );

  const staging = tempDir('mcpod-wrong-hash-');
  await withImportEnv({ PLUGIN_STAGING_DIR: staging }, async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await assert.rejects(
        () => importPluginFromFile(bundlePath),
        (error) => error.code === 'DIST_HASH_MISMATCH' && /dist hash mismatch/.test(error.message),
      );
    }
    const left = strandedEntries(staging);
    assert.deepEqual(left, [], `4 hash-mismatch imports must strand nothing, found: ${left.join(', ')}`);
    // Bytes, not just entries: this is what catches a claim file that outlived its import, since
    // walkFiles descends into the claims directory too.
    const written = bytesOnDisk(staging);
    assert.equal(written, 0, `4 hash-mismatch imports must strand 0 bytes, ${written} survived`);
  });

  console.log('  ok 4 rejected hash-mismatch imports leave the staging root empty (the single-pass coupling holds)');
}

async function testDeclaredSizeFastPathIsStillWired() {
  // The cheap pass has ZERO coverage otherwise: deleting assertArchiveWithinLimits from before
  // the extract left every suite green, because extractArchiveBounded independently refuses the
  // same archives. What the fast path uniquely does is refuse an HONESTLY-declared oversized
  // entry WITHOUT inflating it, and that is observable in the message — `declares N uncompressed
  // bytes, exceeding the per-entry limit` rather than `decompression bomb`. Removing the call
  // flips this assertion, which is what makes it a test of that line rather than of the file.
  const previous = process.env.PLUGIN_MAX_ARCHIVE_ENTRY_BYTES;
  process.env.PLUGIN_MAX_ARCHIVE_ENTRY_BYTES = String(2 * MIB);
  let error = null;
  try {
    // forgedUncompressedSize omitted -> the entry declares its REAL 4 MiB, honestly.
    const honest = buildRawZip([
      { name: 'dist/index.js', content: 'module.exports = {};\n' },
      { name: 'mcp-plugin.json', content: '{"manifestVersion":"2"}' },
      { name: 'dist/big.bin', content: Buffer.alloc(4 * MIB), method: 'deflate' },
    ]);
    try {
      assertArchiveWithinLimits(new AdmZip(honest), 'Plugin archive');
    } catch (caught) {
      error = caught;
    }
  } finally {
    if (previous === undefined) delete process.env.PLUGIN_MAX_ARCHIVE_ENTRY_BYTES;
    else process.env.PLUGIN_MAX_ARCHIVE_ENTRY_BYTES = previous;
  }

  assert.ok(error, 'an honestly-declared oversized entry must be refused by the declared-size pass');
  assert.match(
    error.message,
    /declares 4194304 uncompressed bytes, exceeding the per-entry limit of 2097152/,
    `the refusal must come from the DECLARED-size pass, not from an inflate; got: ${error.message}`,
  );
  // Every limit refusal must name the variable and say it is a byte count (see item 4 of the
  // close-out: `exceeds the 64-byte budget` named neither, after a `64MiB` misparse).
  assert.match(error.message, /PLUGIN_MAX_ARCHIVE_ENTRY_BYTES/, 'the refusal must name the variable');
  assert.match(error.message, /byte count/, 'the refusal must state the unit');

  console.log('  ok declared-size fast path refuses an honest oversized entry, naming the variable and the unit');
}

function testLimitEnvIsValidatedAndCapped() {
  // Two live escape hatches, both reproduced before this existed:
  //   PLUGIN_MAX_ARCHIVE_ENTRY_BYTES=8589934592 was ACCEPTED — an 8 GiB per-entry allowance,
  //     i.e. the unbounded inflate this whole file exists to prevent, restored by an env var.
  //   PLUGIN_MAX_ARCHIVE_ENTRY_BYTES=64MiB parsed to 64 (Number.parseInt stops at 'M') and
  //     bricked every install with `exceeds the 64-byte budget` — naming neither the variable
  //     the operator set nor the unit it wanted.
  const knobs = {
    PLUGIN_MAX_ARCHIVE_ENTRY_BYTES: { getter: maxEntryBytes, ceiling: 512 * MIB, def: 64 * MIB },
    PLUGIN_MAX_ARCHIVE_TOTAL_BYTES: { getter: maxTotalBytes, ceiling: 2048 * MIB, def: 256 * MIB },
    PLUGIN_MAX_ARCHIVE_ENTRIES: { getter: maxEntryCount, ceiling: 65535, def: 20000 },
    PLUGIN_MAX_MANIFEST_BYTES: { getter: maxManifestBytes, ceiling: 64 * MIB, def: 4 * MIB },
  };

  for (const [name, { getter, ceiling, def }] of Object.entries(knobs)) {
    const previous = process.env[name];
    try {
      delete process.env[name];
      assert.equal(getter(), def, `${name} must fall back to its default when unset`);
      process.env[name] = '';
      assert.equal(getter(), def, `${name} must fall back to its default when empty`);

      // Suffixed / non-decimal values are REFUSED, not silently misparsed.
      for (const bad of ['64MiB', '64 MB', '0x40', '6.4e7', '-1', 'Infinity', 'lots']) {
        process.env[name] = bad;
        assert.throws(
          getter,
          (error) =>
            error.message.includes(name) &&
            /plain decimal integer/.test(error.message) &&
            error.message.includes(JSON.stringify(bad)),
          `${name}=${bad} must be refused with a message naming the variable and the value`,
        );
      }

      // Zero and above-ceiling are refused rather than clamped: a clamp would let an operator
      // believe a limit is in force at a value it is not.
      process.env[name] = '0';
      assert.throws(getter, new RegExp(`${name} must be at least 1`), `${name}=0 must be refused`);
      process.env[name] = String(ceiling + 1);
      assert.throws(
        getter,
        new RegExp(`${name}=${ceiling + 1} exceeds the maximum accepted value of ${ceiling}`),
        `${name} above its ceiling must be refused, not accepted`,
      );

      // ...and the ceiling itself is accepted, so the bound is inclusive and tunable.
      process.env[name] = String(ceiling);
      assert.equal(getter(), ceiling, `${name} must accept exactly its ceiling`);
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  }

  // The specific regression: the value that used to restore an unbounded inflate.
  const previous = process.env.PLUGIN_MAX_ARCHIVE_ENTRY_BYTES;
  process.env.PLUGIN_MAX_ARCHIVE_ENTRY_BYTES = '8589934592';
  try {
    assert.throws(
      maxEntryBytes,
      /exceeds the maximum accepted value of 536870912/,
      'an 8 GiB per-entry allowance must be refused — it is the original CVE with extra steps',
    );
  } finally {
    if (previous === undefined) delete process.env.PLUGIN_MAX_ARCHIVE_ENTRY_BYTES;
    else process.env.PLUGIN_MAX_ARCHIVE_ENTRY_BYTES = previous;
  }

  console.log('  ok all four limit vars reject suffixes, zero and above-ceiling values, naming the variable');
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
  // every run, so the caps are scaled down here through the env overrides — identical arithmetic,
  // 1/60th the cost, and it covers the overrides too. Those overrides ARE documented, as of this
  // round, in docs/ENVIRONMENT_VARIABLES.md, scripts/server.env.template and .env.example; when
  // this comment first claimed they were, they appeared in none of the three.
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

  // MID-STREAM IS RE-WITNESSED THROUGH THE ERROR, NOT THROUGH SURVIVING BYTES.
  //
  // This assertion used to read `assert.equal(landed, 5)` — it REQUIRED five files (20 MiB) to
  // remain on disk, and its comment called that "the proof that the CUMULATIVE bound fired".
  // It was a green test asserting a bug: the litter it demanded is precisely the ~250 MiB per
  // rejected request that a hostile caller could accumulate without bound. A correct fix turns
  // that assertion red, which is why it is inverted here in the same commit rather than left to
  // fail later and be "fixed" by relaxing it.
  //
  // The property being tested is unchanged: the budget must fire at entry 6, not sum up
  // afterwards. That is witnessed by the entry NAMED IN THE ERROR — entry 5 (`part4`) fits
  // exactly at 20 MiB and entry 6 (`part5`) is offered min(8 MiB, 0) and refused. A
  // per-entry-only bound would have named nothing, because all six are individually legal.
  assert.match(
    error.message,
    /assets\/part5\.bin/,
    `the budget must fire AT entry 6, naming it; got: ${error.message}`,
  );
  assert.match(
    error.message,
    /PLUGIN_MAX_ARCHIVE_TOTAL_BYTES/,
    `the CUMULATIVE bound must be the one named as binding; got: ${error.message}`,
  );

  // extractArchiveBounded streams, so entries 1-5 are genuinely written before the refusal — it
  // does not and cannot promise otherwise, and it says so. What it DOES promise is stated in
  // testExtractionSinkWritesNothing: the only production caller owns the directory and destroys
  // it whole, so nothing survives. Here, one level below that, the partial write is the expected
  // observation and is asserted as such rather than being quietly relied upon.
  const landed = walkFiles(target).length;
  assert.equal(
    landed,
    5,
    `extractArchiveBounded streams: entries 1-5 are expected on disk at the throw, saw ${landed}`,
  );

  console.log(
    `  ok cumulative budget fired AT assets/part5.bin naming PLUGIN_MAX_ARCHIVE_TOTAL_BYTES (${landed} partial writes, released by the caller)`,
  );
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

/** A directory plugin root: mcp-plugin.json (padded by `padding` spaces) and a one-file dist/. */
function writeDirectoryPlugin(name, padding = 0) {
  const root = tempDir('mcpod-dir-manifest-');
  const files = [{ rel: 'index.js', content: 'module.exports = {};\n' }];
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'dist', 'index.js'), files[0].content);
  const manifest = {
    manifestVersion: '2',
    name,
    version: '1.0.0',
    description: 'directory manifest bound fixture',
    entry: 'dist/index.js',
    dist: { hash: distHashOfFiles(files) },
    capabilities: { tools: [], resources: [], prompts: [] },
  };
  const text = JSON.stringify(manifest) + ' '.repeat(padding);
  fs.writeFileSync(path.join(root, 'mcp-plugin.json'), text);
  return { root, manifestPath: path.join(root, 'mcp-plugin.json'), text };
}

async function testDirectoryManifestReadIsBounded() {
  // The DIRECTORY twin of the sink above. A directory install reads mcp-plugin.json before identity
  // validation too, from bytes nobody has vouched for, so it is held to the same
  // PLUGIN_MAX_MANIFEST_BYTES. It used to be a plain fs.readFile with no bound at all.
  const { root, text } = writeDirectoryPlugin('dir-manifest-bound', 256);
  const previous = process.env.PLUGIN_MAX_MANIFEST_BYTES;
  try {
    // The control: at exactly its own size the manifest is accepted, so the refusal below comes
    // from the bound and not from a broken fixture.
    process.env.PLUGIN_MAX_MANIFEST_BYTES = String(text.length);
    const accepted = await importPluginFromFile(root);
    assert.equal(accepted.manifest.name, 'dir-manifest-bound', 'the control fixture must import');

    process.env.PLUGIN_MAX_MANIFEST_BYTES = String(text.length - 1);
    await assert.rejects(
      importPluginFromFile(root),
      (error) => error.code === ARCHIVE_LIMIT_CODE && /PLUGIN_MAX_MANIFEST_BYTES/.test(error.message),
      'a directory manifest one byte over PLUGIN_MAX_MANIFEST_BYTES must be refused, naming the variable',
    );
  } finally {
    if (previous === undefined) delete process.env.PLUGIN_MAX_MANIFEST_BYTES;
    else process.env.PLUGIN_MAX_MANIFEST_BYTES = previous;
  }
  console.log(`  ok directory manifest sink: a ${text.length}-byte mcp-plugin.json is refused one byte under its size`);
}

async function testDirectoryManifestSwappedForASymlinkIsNotFollowed() {
  // The root layout check lstats mcp-plugin.json, and the read comes after it. A manifest replaced
  // by a symlink in between must be refused at the read, not followed. The swap is made inside the
  // layout check's own lstat, so it lands in that window every time rather than by timing.
  const { root, manifestPath, text } = writeDirectoryPlugin('dir-manifest-swap');
  const elsewhere = path.join(tempDir('mcpod-dir-manifest-target-'), 'mcp-plugin.json');
  fs.writeFileSync(elsewhere, text);
  const realLstatSync = fs.lstatSync;
  let swapped = false;
  fs.lstatSync = function lstatThenSwap(target, ...rest) {
    const stats = realLstatSync.call(this, target, ...rest);
    if (!swapped && path.resolve(String(target)) === manifestPath) {
      swapped = true;
      fs.rmSync(manifestPath);
      fs.symlinkSync(elsewhere, manifestPath);
    }
    return stats;
  };
  try {
    await assert.rejects(
      importPluginFromFile(root),
      (error) => error.code === 'NOT_REGULAR_FILE',
      'a manifest swapped for a symlink after the layout check must be refused, not followed',
    );
  } finally {
    fs.lstatSync = realLstatSync;
  }
  assert.ok(swapped, 'the swap must have happened inside the layout check, or this case proves nothing');
  console.log('  ok directory manifest sink: a manifest swapped for a symlink after the layout check is not followed');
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
  // to reproduce its LAYOUT exactly — paths, bytes and mtime, which decide whether an installed
  // plugin is loadable and whether anything downstream sees a changed timestamp.
  //
  // MODE IS THE ONE DELIBERATE DIFFERENCE. extractAllTo writes 0666 and chmods it there, which
  // ignores the umask and left every installed plugin file world-writable; the copy into the
  // install root kept that mode, so any local user could rewrite installed plugin code between
  // activation re-hashes. The bounded extractor writes 0644, and that is asserted per file.
  const archives = fs.readdirSync(BUILTIN_DIR).filter((file) => file.endsWith('.zip'));
  let files = 0;
  for (const archive of archives) {
    const full = path.join(BUILTIN_DIR, archive);
    const viaAdmZip = tempDir('mcpod-parity-a-');
    const viaBounded = tempDir('mcpod-parity-b-');
    new AdmZip(full).extractAllTo(viaAdmZip, true);
    extractArchiveBounded(new AdmZip(full), viaBounded, 'Plugin archive');
    const bounded = snapshotTree(viaBounded);
    const withoutMode = (tree) => tree.map(({ rel, sha, mtime }) => ({ rel, sha, mtime }));
    assert.deepEqual(
      withoutMode(bounded),
      withoutMode(snapshotTree(viaAdmZip)),
      `${archive}: bounded extraction diverged from extractAllTo (paths, bytes or mtime)`,
    );
    const umask = process.umask();
    for (const file of bounded) {
      assert.equal(
        file.mode,
        0o644 & ~umask,
        `${archive}: ${file.rel} must be written 0644, got ${file.mode.toString(8)}`,
      );
    }
    files += snapshotTree(viaAdmZip).length;
  }
  // Derived rather than pinned, for the same reason as the sweep above: the property is that
  // parity was checked against a real, non-trivial population, not that it equals a number
  // frozen at one build.
  const population = archives.reduce(
    (total, archive) =>
      total + new AdmZip(path.join(BUILTIN_DIR, archive)).getEntries().filter((entry) => !entry.isDirectory).length,
    0,
  );
  assert.ok(files > 1000, `only ${files} files extracted across the builtins — parity is near-vacuous`);
  assert.equal(files, population, `extracted ${files} files against a population of ${population}`);

  console.log(
    `  ok bounded extraction matches extractAllTo across ${archives.length} builtins, ${files} files (bytes, mtime; 0644, not 0666)`,
  );
}

// ---------------------------------------------------------------------------------------------

async function main() {
  testReaderIsByteIdenticalToAdmZip();
  const hashBomb = testHashSinkIsBoundedOutOfProcess();
  testHashSinkSurvivesAHardMemoryCap(hashBomb);
  await testBombBesideDistIsRefusedBeforeAnythingIsWritten();
  await testExtractionSinkWritesNothing();
  await testOneBudgetSpansTheImportAndChargesEachEntryOnce();
  await testBudgetUsedEqualsTheTruePayload();
  await testSinglePassMatchesItsOwnTreeAndManifest();
  await testNestedDistIsRefusedNotHashedUnderAnotherName();
  await testHashMismatchStagesNothing();
  await testDeclaredSizeFastPathIsStillWired();
  testLimitEnvIsValidatedAndCapped();
  testCumulativeBudgetStopsMidStream();
  await testManifestSinkIsBounded();
  await testDirectoryManifestReadIsBounded();
  await testDirectoryManifestSwappedForASymlinkIsNotFollowed();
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
