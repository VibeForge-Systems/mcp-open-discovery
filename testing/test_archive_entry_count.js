'use strict';

// Regression tests for the ENTRY-COUNT flood: an archive that costs nothing in bytes and
// everything in objects.
//
// THE DEFECT. `assertArchiveWithinLimits` carried the only entry-count bound in the codebase, and
// its own FIRST STATEMENT was `zip.getEntries()`. adm-zip 0.6.0 is lazy by default
// (`readEntries: false`, adm-zip.js:14), so `new AdmZip(buffer)` parses only the 22-byte EOCD
// trailer — but getEntries() materialises the whole central directory. Measured here on a
// 60,000-entry archive of 5,797,802 bytes:
//
//     RSS after ctor           150,352 KB   (+1 ms)     <- constructor is free
//     getEntryCount()          60000        (+0 ms)     <- declared count, ZERO allocation
//     RSS after getEntries()   657,544 KB   (+2,080 ms) <- the check detonates the bomb
//
// At 150,000 entries that is ~1.29 GB and an OOM abort under a 1200 MB cap. The check needed the
// allocation to survive in order to fire, which is the same shape of non-check this repo has now
// found four times.
//
// THE FIX IS A FACTORY, NOT AN ASSERT. `openArchiveBounded` owns construction and applies the
// bound through `getEntryCount()` — the sole accessor that does not call readEntries(). A
// free-standing assert can always be skipped by a future caller; a factory that is the only way to
// parse an untrusted archive cannot.
//
// AND IT READS THE RIGHT FIELD. adm-zip allocates on the EOCD's THIS-VOLUME entry count, not the
// total-entries field beside it. testVolumeCountIsWhatDrivesAllocation below builds the fixture
// that discriminates them; a hand-rolled parser reading total-entries returns 1 for it and waves
// a 20,000-entry parse straight through.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');

const {
  assertArchiveWithinLimits,
  extractArchiveBounded,
  openArchiveBounded,
} = require('../dist-ts/src/plugins/integrity/archive-limits.js');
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

function withEnv(overrides, run) {
  const previous = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** N tiny STORED entries. The payload is one byte; the cost is entirely in the central directory. */
function floodEntries(count, options = {}) {
  const entries = Array.from({ length: count }, (_, index) => ({
    name: `f${index}.txt`,
    content: 'x',
  }));
  return buildRawZip(entries, options);
}

// ---------------------------------------------------------------------------------------------
// 1. The flood is refused, and refused CHEAPLY. The memory assertion is the test.
// ---------------------------------------------------------------------------------------------

const FLOOD_CHILD = `
  const fs = require('node:fs');
  const repo = process.argv[1];
  const { openArchiveBounded } = require(repo + '/dist-ts/src/plugins/integrity/archive-limits.js');
  const buffer = fs.readFileSync(process.argv[2]);
  const mode = process.argv[3];
  const baseline = process.memoryUsage().rss;
  const started = Date.now();
  let outcome;
  try {
    if (mode === 'preflight') {
      const zip = openArchiveBounded(buffer, 'Plugin archive');
      outcome = 'OPENED ' + zip.getEntries().length;
    } else if (mode === 'open-only') {
      // The pre-flight alone, for an archive it accepts: nothing after it may materialise.
      openArchiveBounded(buffer, 'Plugin archive');
      outcome = 'OPENED';
    } else if (mode === 'materialise') {
      // The pre-fix shape, reproduced verbatim: construct, then materialise as the old
      // assertArchiveWithinLimits did on its first statement. Also the CEILING the open-only
      // measurement is compared against, on the same runtime.
      const AdmZip = require(repo + '/node_modules/adm-zip');
      outcome = 'OPENED ' + new AdmZip(buffer).getEntries().length;
    } else {
      throw new Error('unknown flood-child mode ' + mode);
    }
  } catch (error) {
    outcome = 'THREW ' + error.message;
  }
  console.log(JSON.stringify({
    outcome,
    deltaKb: Math.round((process.memoryUsage().rss - baseline) / 1024),
    ms: Date.now() - started,
  }));
`;

function runFloodChild(archivePath, mode, extraArgs = []) {
  const result = spawnSync(process.execPath, [...extraArgs, '-e', FLOOD_CHILD, REPO_ROOT, archivePath, mode], {
    encoding: 'utf8',
    maxBuffer: 8 * MIB,
  });
  return result;
}

function testFloodIsRefusedWithoutMaterialising() {
  // 150,000 entries needs ZIP64: a classic EOCD's count field is 16 bits, so the fixture was
  // literally unconstructible with the old helper. That gap is why the existing suite could not
  // see this bug — not an oversight in the assertions, an absent capability in the fixture writer.
  const buffer = floodEntries(150000, { zip64: true });
  const dir = tempDir('mcpod-flood-');
  const archivePath = path.join(dir, 'flood.zip');
  fs.writeFileSync(archivePath, buffer);
  assert.ok(buffer.length < 20 * MIB, `the amplification IS the attack: ${buffer.length} bytes must stay small`);

  const preflight = runFloodChild(archivePath, 'preflight');
  assert.equal(preflight.status, 0, `pre-flight child exited ${preflight.status}: ${preflight.stderr}`);
  const pre = JSON.parse(String(preflight.stdout).trim().split('\n').pop());

  assert.match(pre.outcome, /^THREW/, `a 150,000-entry archive must be refused (got: ${pre.outcome})`);
  assert.match(pre.outcome, /declares 150000 entries, exceeding the limit of 20000/, pre.outcome);
  assert.match(pre.outcome, /PLUGIN_MAX_ARCHIVE_ENTRIES/, 'the refusal must name the variable');

  // THE ASSERTION THIS TEST EXISTS FOR. "It throws" was also true of a check placed AFTER the
  // allocation — that is exactly what the old code did. Only the cost proves the check ran first.
  // Baselines measured on this build: unbounded getEntries() = +1,289,568 KB / 6,670 ms;
  // pre-flight = +172 KB / 4 ms.
  assert.ok(
    pre.deltaKb < 50 * 1024,
    `the refusal must precede the allocation: child RSS grew ${pre.deltaKb} KB for a ${buffer.length}-byte archive`,
  );
  assert.ok(pre.ms < 2000, `the refusal must be cheap in time too: took ${pre.ms} ms`);

  console.log(`  ok 150,000-entry ZIP64 flood (${buffer.length} B) refused at +${pre.deltaKb} KB / ${pre.ms} ms`);
  return archivePath;
}

function testFloodUnderAHardMemoryCap(archivePath) {
  // The only assertion an in-process test cannot fake. Pre-fix the child exits 134 (SIGABRT, V8
  // heap OOM) before printing anything; the pre-flight must exit 0 having refused.
  const probe = spawnSync(
    'systemd-run',
    ['--user', '--scope', '-q', '-p', 'MemoryMax=1200M', '-p', 'MemorySwapMax=0', 'true'],
    { stdio: 'ignore' },
  );
  if (probe.status !== 0) {
    // SKIP LOUDLY. A silently-skipped memory test is exactly the coverage gap that let this land.
    console.log(
      '  SKIP cgroup memory cap unavailable (systemd-run --user --scope failed);' +
        ' the entry-flood OOM regression did NOT run on this machine',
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
      FLOOD_CHILD,
      REPO_ROOT,
      archivePath,
      'preflight',
    ],
    { encoding: 'utf8', maxBuffer: 8 * MIB },
  );

  assert.notEqual(run.status, 137, 'the child was OOM-killed under a 1200 MB cap — the bound did not hold');
  assert.notEqual(run.status, 134, 'the child aborted on a V8 heap OOM — the entry list was materialised');
  assert.equal(
    run.status,
    0,
    `child exited ${run.status} under a 1200 MB cap (stderr: ${String(run.stderr).slice(0, 400)})`,
  );
  const { outcome, deltaKb } = JSON.parse(String(run.stdout).trim().split('\n').pop());
  assert.match(outcome, /exceeding the limit of 20000/, `expected a count refusal under the cap, got: ${outcome}`);

  console.log(`  ok entry flood refused inside a 1200 MB cgroup cap: exit 0 at +${deltaKb} KB (was exit 134, V8 OOM)`);
}

// ---------------------------------------------------------------------------------------------
// 2. The vol/tot discrimination — the test that catches reading the WRONG EOCD field.
// ---------------------------------------------------------------------------------------------

function testVolumeCountIsWhatDrivesAllocation() {
  // 20,000 real central-directory records, with the two EOCD counts forged independently.
  //
  // A pre-flight reading TOTAL entries sees 1 for the middle row and passes an archive that then
  // allocates 20,000 entries. That is not a hypothetical: it is the natural reading of "the
  // total-entries field is readable without parsing any header", and implementing it would have
  // produced a check that is confidently wrong on exactly the attack it was written for.
  const cases = [
    { label: 'honest vol=20000 tot=20000', options: {}, count: 20000, parsed: 20000, refused: true },
    { label: 'vol=20000 tot=1', options: { forgedTotalEntries: 1 }, count: 20000, parsed: 20000, refused: true },
    { label: 'vol=1 tot=20000', options: { forgedVolumeEntries: 1 }, count: 1, parsed: 1, refused: false },
  ];

  // The limit is dropped to 5000 so all three rows are decided by the FIELD READ rather than by
  // sitting on the boundary — 20000 entries against a limit of 20000 is not over it.
  withEnv({ PLUGIN_MAX_ARCHIVE_ENTRIES: 5000 }, () => {
    for (const testCase of cases) {
      const buffer = floodEntries(20000, testCase.options);
      const zip = new AdmZip(buffer);
      assert.equal(
        zip.getEntryCount(),
        testCase.count,
        `${testCase.label}: getEntryCount() must read the VOLUME count, not the total`,
      );
      assert.equal(
        zip.getEntries().length,
        testCase.parsed,
        `${testCase.label}: adm-zip must parse exactly what getEntryCount() predicted`,
      );

      if (testCase.refused) {
        assert.throws(
          () => openArchiveBounded(buffer, 'Plugin archive'),
          /declares 20000 entries, exceeding the limit of 5000/,
          `${testCase.label} must be refused`,
        );
      } else {
        // A SMALL LIE IS SELF-LIMITING, and this is the assertion that pins it rather than
        // asserting it in a comment. readEntries() bounds its own loop by the same field, so the
        // 19,999 records physically present beyond the declared count are never read, never
        // allocated, never returned — and therefore never hashed and never extracted. The declared
        // count is a sound upper bound on WORK, which is the only property a pre-flight needs.
        const accepted = openArchiveBounded(buffer, 'Plugin archive');
        assert.equal(accepted.getEntries().length, 1, 'an under-declared archive truncates the ATTACKER, not us');
      }
    }
  });

  console.log(
    '  ok the pre-flight reads this-volume entries (vol=20000/tot=1 refused; vol=1/tot=20000 yields 1 entry)',
  );
}

// ---------------------------------------------------------------------------------------------
// 3. EOCD shape matrix: every form a legitimate archive takes, and every malformed one.
// ---------------------------------------------------------------------------------------------

function testEocdShapeMatrix() {
  const shapes = [
    ['classic 22-byte EOCD', {}],
    ['classic + 40 KB comment', { comment: Buffer.alloc(40 * 1024, 0x20) }],
    // 65,535 is the largest a 16-bit comment length can express, i.e. the far end of the
    // backwards scan adm-zip performs to find the EOCD.
    ['classic + 65535-byte comment', { comment: Buffer.alloc(65535, 0x20) }],
    ['zip64 EOCD + locator', { zip64: true }],
    ['zip64 + comment', { zip64: true, comment: Buffer.from('zip64 with a comment') }],
  ];
  for (const [label, options] of shapes) {
    const buffer = floodEntries(37, options);
    const zip = openArchiveBounded(buffer, 'Plugin archive');
    assert.equal(zip.getEntryCount(), 37, `${label}: the pre-flight must read the correct count`);
    assert.equal(zip.getEntries().length, 37, `${label}: and the archive must still parse`);
  }

  // Malformed or absent EOCD must REFUSE, and must refuse at CONSTRUCTION — the failure POINT is
  // the assertion, not merely that an error occurred. A reader that fell through to getEntries()
  // to discover the problem would be allocating on unvalidated input, which is the bug.
  const good = floodEntries(3);
  const broken = [
    ['EOCD truncated off', good.subarray(0, good.length - 22)],
    [
      'EOCD signature corrupted',
      (() => {
        const c = Buffer.from(good);
        c.writeUInt32LE(0xdeadbeef, c.length - 22);
        return c;
      })(),
    ],
    ['empty buffer', Buffer.alloc(0)],
    ['non-zip junk', Buffer.from('junkjunkjunkjunk')],
  ];
  for (const [label, buffer] of broken) {
    assert.throws(
      () => openArchiveBounded(buffer, 'Plugin archive'),
      /Invalid or unsupported zip format/,
      `${label}: a malformed archive must be refused, not parsed`,
    );
  }

  console.log(
    `  ok EOCD matrix: ${shapes.length} valid shapes read correctly, ${broken.length} malformed refused at construction`,
  );
}

function testMaskedZip64Sentinel() {
  // When the classic EOCD holds 0xFFFF (the ZIP64 escape) but the ZIP64 locator is unreadable,
  // adm-zip returns the literal 65535 rather than a true count. Documented rather than left
  // latent: at the shipped limit of 20,000 this refuses correctly, but it is precisely why
  // PLUGIN_MAX_ARCHIVE_ENTRIES is capped at 65535 — a limit above the sentinel would let it
  // through the pre-flight as though it were a real count.
  const buffer = floodEntries(9, { zip64: true, breakZip64Locator: true });
  assert.equal(new AdmZip(buffer).getEntryCount(), 65535, 'a masked ZIP64 sentinel reads as the literal 65535');
  assert.throws(
    () => openArchiveBounded(buffer, 'Plugin archive'),
    /declares 65535 entries, exceeding the limit of 20000/,
    'the masked sentinel must be refused at the default limit',
  );
  // And the ceiling on the env var is exactly the sentinel, so it can never be raised past it.
  withEnv({ PLUGIN_MAX_ARCHIVE_ENTRIES: 65536 }, () => {
    assert.throws(
      () => openArchiveBounded(buffer, 'Plugin archive'),
      /exceeds the maximum accepted value of 65535/,
      'PLUGIN_MAX_ARCHIVE_ENTRIES must not be settable above the ZIP64 escape sentinel',
    );
  });

  console.log('  ok masked ZIP64 sentinel reads as 65535 and is refused; the env ceiling is pinned at the sentinel');
}

function testCountIsReadBeforeMaterialisation() {
  // ORDERING IS THE PROPERTY, and it has no visible symptom when it breaks.
  //
  // adm-zip's getEntryCount() (zipFile.js:172) reads:
  //     if (!loadedEntries) return mainHeader.diskEntries;
  //     return entryList.length;
  // so called AFTER any materialising accessor it returns the length of a list that has already
  // been allocated — the pre-flight silently degrades into a tautology. The check still "passes".
  // It simply stops checking anything, and the archive is parsed before the bound is applied.
  //
  // No fixture can catch this by outcome: whenever parsing succeeds the two values are equal, and
  // an over-declared count makes adm-zip refuse outright. So the assertion has to be about the
  // CALL, which is what the spy below does — it fails the moment openArchiveBounded acquires an
  // entry-materialising step, whether before the count check or as part of it.
  const materialising = [];
  const originals = {};
  for (const name of ['getEntries', 'getEntry', 'forEach']) {
    originals[name] = AdmZip.prototype[name];
    AdmZip.prototype[name] = function spy(...args) {
      materialising.push(name);
      return originals[name].apply(this, args);
    };
  }

  let opened;
  const big = floodEntries(20000);
  try {
    opened = openArchiveBounded(big, 'Plugin archive');
  } finally {
    for (const [name, fn] of Object.entries(originals)) {
      AdmZip.prototype[name] = fn;
    }
  }

  assert.deepEqual(
    materialising,
    [],
    `openArchiveBounded must not call any entry-materialising accessor; it called: ${materialising.join(', ')}`,
  );
  // One-sided cost check to back the spy up: a 20,000-entry central directory costs hundreds of
  // MB to materialise, so an RSS far below that across the pre-flight independently confirms it did
  // not.
  //
  // MEASURED IN A FRESH CHILD, like every other memory figure in this suite. In this process the heap
  // already carries every earlier check, and RSS across the same pre-flight read 9-11 MB on
  // 2026-10-27, over the old 8 MiB line in 6 of 10 runs, on main's tree as much as on a branch.
  //
  // THE BOUND IS RELATIVE TO MATERIALISING, MEASURED IN THE SAME RUN, and it used to be a constant.
  // `deltaKb < 8 MiB` was calibrated to one runtime's allocator, and the first Node 24 CI run broke
  // it without any change to the code under test: the spy was clean, and RSS read 12,368 KB and
  // 12,680 KB on the runner. The pre-flight is not free. It retains a (start, length) pair per
  // record and decodes every name (assertArchivePathShapeBounded), so it is O(declared) — bounded
  // by the 20,000-entry limit, but real — and how much RSS that shows depends on V8's heap sizing,
  // which moved between majors. Measured 2026-11-02, fresh child, this fixture, six runs each:
  //
  //                          open-only (this path)   materialise (pre-fix shape)   ratio
  //     node v22.23.4        4,836 - 5,568 KB        211,464 - 214,008 KB          ~39x
  //     node v24.22.1        12,464 - 13,120 KB      280,940 - 287,264 KB          ~22x
  //
  // (The earlier comment's "1.2-1.7 MB" was one machine's reading; this sandbox reads ~5 MB on 22.)
  // Any constant tight enough to mean something on 22 is a coin-flip on the next major. Measuring
  // the ceiling on the same runtime cancels the allocator out of the comparison: both sides move
  // with it. ONE EIGHTH leaves headroom of 2.8 times on Node 24 and nearly 5 times on Node 22, and still fails a
  // pre-flight that has quietly started materialising, which costs the full ceiling by definition.
  const dir = tempDir('mcpod-preflight-rss-');
  const archivePath = path.join(dir, 'twenty-thousand.zip');
  fs.writeFileSync(archivePath, big);
  const child = runFloodChild(archivePath, 'open-only');
  assert.equal(child.status, 0, `open-only child exited ${child.status}: ${child.stderr}`);
  const measured = JSON.parse(String(child.stdout).trim().split('\n').pop());
  assert.equal(measured.outcome, 'OPENED');

  const ceilingChild = runFloodChild(archivePath, 'materialise');
  assert.equal(ceilingChild.status, 0, `materialise child exited ${ceilingChild.status}: ${ceilingChild.stderr}`);
  const ceiling = JSON.parse(String(ceilingChild.stdout).trim().split('\n').pop());
  assert.equal(ceiling.outcome, 'OPENED 20000', 'CONTROL: the ceiling child must really materialise the archive');
  // CONTROL. A ratio against a ceiling that costs nothing discriminates nothing: if materialising
  // ever becomes cheap on some runtime, this says so instead of passing on a meaningless comparison.
  assert.ok(
    ceiling.deltaKb > 64 * 1024,
    `CONTROL: materialising 20,000 entries cost only ${ceiling.deltaKb} KB here, so RSS can no longer ` +
      'tell a pre-flight that materialises from one that does not; the spy above is the only evidence',
  );
  assert.ok(
    measured.deltaKb * 8 < ceiling.deltaKb,
    `openArchiveBounded must not materialise: RSS grew ${measured.deltaKb} KB across the pre-flight, ` +
      `against ${ceiling.deltaKb} KB to materialise the same archive on this runtime (bound: one eighth)`,
  );

  // ...and the archive really was parseable, so the pre-flight is not passing by being broken.
  assert.equal(opened.getEntries().length, 20000);

  console.log(
    `  ok the entry-count pre-flight calls NO materialising accessor (spy clean; RSS +${measured.deltaKb} KB ` +
      `vs +${ceiling.deltaKb} KB to materialise)`,
  );
}

// ---------------------------------------------------------------------------------------------
// 4. Directory entries count. Reproduced, then closed.
// ---------------------------------------------------------------------------------------------

function testDirectoryEntriesCountTowardTheBound() {
  // THE REPRODUCTION, pinned as the regression baseline. Before this fix:
  //   total entries 6001 (6000 directories + 1 file), limit 2000
  //   assertArchiveWithinLimits -> PASSED, because it filtered !entry.isDirectory
  //   extractArchiveBounded     -> budget.used = 1 byte, 6002 filesystem objects created
  // A directory costs zero budget bytes and one inode, so filtering them out made the count bound
  // free to bypass. The central directory does not distinguish files from directories, and neither
  // may we.
  const entries = Array.from({ length: 6000 }, (_, index) => ({ name: `d${index}/`, content: '' }));
  entries.push({ name: 'dist/index.js', content: 'x' });
  const buffer = buildRawZip(entries);
  const zip = new AdmZip(buffer);
  assert.equal(
    zip.getEntries().filter((entry) => entry.isDirectory).length,
    6000,
    'fixture must be mostly directories',
  );

  withEnv({ PLUGIN_MAX_ARCHIVE_ENTRIES: 2000 }, () => {
    // Closed at THREE places, each asserted, because each is separately reachable.
    assert.throws(
      () => openArchiveBounded(buffer, 'Plugin archive'),
      /declares 6001 entries, exceeding the limit of 2000/,
      'the factory must count directories',
    );
    assert.throws(
      () => assertArchiveWithinLimits(zip, 'Plugin archive'),
      /declares 6001 entries, exceeding the limit of 2000/,
      'the declared-size pass must count directories (it stays exported and callable with any zip)',
    );
    const target = tempDir('mcpod-dirs-');
    assert.throws(
      () => extractArchiveBounded(zip, target, 'Plugin archive'),
      /declares 6001 entries, exceeding the limit of 2000/,
      'the extraction sink must count directories — it is what creates the inodes',
    );
    let created = 0;
    (function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        created += 1;
        if (entry.isDirectory()) walk(path.join(dir, entry.name));
      }
    })(target);
    assert.equal(created, 0, `no inode may be created for a refused archive; ${created} were (was 6002)`);
  });

  console.log(
    '  ok 6,000 directory entries + 1 file are refused at all three sites (was: PASSED, 6002 inodes, 1 byte of budget)',
  );
}

// ---------------------------------------------------------------------------------------------
// 5. No behaviour change on good input.
// ---------------------------------------------------------------------------------------------

function testLegitimateArchivesHaveHeadroom() {
  const archives = fs.readdirSync(BUILTIN_DIR).filter((file) => file.endsWith('.zip'));
  assert.equal(archives.length, 11, 'expected 11 committed builtin archives');

  let worst = 0;
  let worstName = '';
  let directoryRecords = 0;
  for (const file of archives) {
    const buffer = fs.readFileSync(path.join(BUILTIN_DIR, file));
    const zip = openArchiveBounded(buffer, 'Plugin archive');
    const declared = zip.getEntryCount();
    assert.equal(declared, zip.getEntries().length, `${file}: declared count must match what parses`);
    directoryRecords += zip.getEntries().filter((entry) => entry.isDirectory).length;
    if (declared > worst) {
      worst = declared;
      worstName = file;
    }
  }

  assert.ok(worst < 20000, `the worst builtin must sit far under the limit, saw ${worst}`);
  // The producer uses zip.addLocalFile(), which never emits a directory record — so tightening the
  // count to include directories costs first-party archives exactly nothing. Asserted rather than
  // assumed, because it is the entire compatibility argument for that change.
  assert.equal(directoryRecords, 0, 'builtins must carry zero directory records, or the directory change has a cost');

  console.log(
    `  ok all 11 builtins pass the pre-flight; worst count ${worst} (${worstName}), ${(20000 / worst).toFixed(1)}x headroom, 0 directory records`,
  );
}

// ---------------------------------------------------------------------------------------------

function main() {
  const floodPath = testFloodIsRefusedWithoutMaterialising();
  testFloodUnderAHardMemoryCap(floodPath);
  testVolumeCountIsWhatDrivesAllocation();
  testEocdShapeMatrix();
  testMaskedZip64Sentinel();
  testCountIsReadBeforeMaterialisation();
  testDirectoryEntriesCountTowardTheBound();
  testLegitimateArchivesHaveHeadroom();

  console.log('PASS test_archive_entry_count');
}

try {
  main();
  cleanup();
} catch (error) {
  cleanup();
  console.error(error);
  process.exit(1);
}
