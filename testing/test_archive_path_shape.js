'use strict';

// Regression tests for the ENTRY-NAME SHAPE flood: an archive that costs nothing in bytes, and
// nothing in the entry COUNT the previous round bounded, and everything in objects anyway.
//
// THE DEFECT. adm-zip's readEntries() (node_modules/adm-zip/zipFile.js:85) calls
// makeTemporaryFolders() AFTER its bounded loop. That walks every entry name, accumulates every
// distinct directory PREFIX into a Set, allocates one ZipEntry per prefix, pushes them onto
// entryList/entryTable — and then hides them again, because `get entries()` returns
// `entryList.filter((e) => !temporary.has(e))` (zipFile.js:157).
//
// So EVERY count adm-zip will report is blind to the allocation. Measured on this build
// (node v22.22.1, adm-zip 0.6.0) with 62 declared records each carrying a distinct 194-segment
// path — a 270,322-byte archive declaring 372 uncompressed bytes:
//
//     openArchiveBounded            accepted in 1.6 ms   <- getEntryCount() === 62
//     getEntries().length           62                   <- still 62, AFTER materialisation
//     getEntryCount() after         12090                <- the objects that actually exist
//     RSS delta                     +158.8 MB
//
// openArchiveBounded bounded getEntryCount(); assertArchiveWithinLimits and extractArchiveBounded
// bounded getEntries().length. Both numbers are invariant under the free variable, which is name
// SHAPE. Scaling the same shape to 500 records x 200 segments — 2,246,802 bytes, 3,000 declared
// uncompressed bytes, still 500 records — ABORTS the process on a V8 heap OOM (exit 134) under
// `systemd-run --user --scope -p MemoryMax=1200M -p MemorySwapMax=0`.
//
// THREE BOUNDS, BECAUSE ONE IS NOT ENOUGH, and each of the three catches something the others do
// not. That is asserted below rather than argued: testEachLimitIsLoadBearing drives one fixture
// per limit and requires the named variable in the refusal.
//
//   DEPTH     ONE record, 29,000 segments, 116,112 bytes, 6 uncompressed bytes, and a central
//             directory SMALLER than every builtin's. Refutes bounding by entry count, by
//             central-directory bytes and by archive size in a single fixture.
//   PREFIXES  10,000 records at depth 4 is an ordinary-looking archive and 40,000 synthesised
//             objects. Depth never fires.
//   WORK      makeTemporaryFolders pays a slice().join() per (entry, segment) pair REGARDLESS of
//             dedup, so many entries sharing one chain keep the prefix set tiny while the cost
//             stays quadratic in depth. A prefix-only bound ships that DoS.
//
// AND THE PRE-FLIGHT MUST NOT BECOME THE BOMB. Its phase 2 replicates makeTemporaryFolders, so it
// is bounded by PLUGIN_MAX_ARCHIVE_PATH_WORK, which is computed allocation-free in phase 1.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');

const {
  maxArchivePathDepth,
  maxArchivePathPrefixes,
  maxArchivePathWork,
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

// --- fixture builders -------------------------------------------------------------------------
//
// Deliberately parameterised over (records, depth, segment length, shared-or-unique chain): the
// four attack shapes below differ ONLY in those numbers, and writing them as one builder is what
// makes "each limit catches a shape the others miss" checkable rather than asserted.

function pad(text, length) {
  return (text + 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa').slice(0, length);
}

/** `records` entries at `depth` segments each. shared=true puts them all under ONE chain. */
function shapedArchive({ records, depth, segmentLength = 10, shared = false }) {
  const entries = [];
  for (let record = 0; record < records; record += 1) {
    const segments = [];
    for (let level = 0; level < depth; level += 1) {
      segments.push(shared ? pad(`s${level}`, segmentLength) : pad(`r${record}x${level}`, segmentLength));
    }
    entries.push({ name: `${segments.join('/')}/f${record}.t`, content: 'xxxxxx' });
  }
  return buildRawZip(entries);
}

/** A large but entirely ORDINARY source tree: many files, a few per directory. */
function honestTree({ files, perDirectory, treeDepth }) {
  const entries = [];
  const directories = Math.ceil(files / perDirectory);
  for (let d = 0; d < directories; d += 1) {
    const segments = ['pkg'];
    let rest = d;
    for (let k = 0; k < treeDepth; k += 1) {
      segments.push(`d${rest % 12}`);
      rest = Math.floor(rest / 12);
    }
    segments.push(`m${d}`);
    for (let f = 0; f < perDirectory && entries.length < files; f += 1) {
      entries.push({ name: `${segments.join('/')}/file${f}.js`, content: 'module.exports = {};' });
    }
  }
  return buildRawZip(entries);
}

/** What adm-zip will actually do: distinct prefixes, max depth, prefix-building work. */
function measureShape(entryNames) {
  const prefixes = new Set();
  let depth = 0;
  let work = 0;
  for (const name of entryNames) {
    const slashes = (name.match(/\//g) || []).length;
    depth = Math.max(depth, slashes);
    work += slashes * Buffer.byteLength(name, 'utf8');
    const elements = name.split('/');
    elements.pop();
    for (let i = 0; i < elements.length; i += 1) {
      prefixes.add(`${elements.slice(0, i + 1).join('/')}/`);
    }
  }
  return { depth, prefixes: prefixes.size, work };
}

// ---------------------------------------------------------------------------------------------
// 1. Every committed builtin still opens, and its measured shape is PINNED so drift is visible.
// ---------------------------------------------------------------------------------------------

function testBuiltinsPassWithHeadroom() {
  const archives = fs.readdirSync(BUILTIN_DIR).filter((file) => file.endsWith('.zip'));
  assert.equal(archives.length, 11, 'expected 11 committed builtin archives');

  let worst = { depth: 0, prefixes: 0, work: 0, nameLength: 0 };
  for (const file of archives) {
    const buffer = fs.readFileSync(path.join(BUILTIN_DIR, file));
    const zip = openArchiveBounded(buffer, 'Plugin archive');
    const names = zip.getEntries().map((entry) => entry.entryName);
    const shape = measureShape(names);
    worst = {
      depth: Math.max(worst.depth, shape.depth),
      prefixes: Math.max(worst.prefixes, shape.prefixes),
      work: Math.max(worst.work, shape.work),
      nameLength: Math.max(worst.nameLength, ...names.map((name) => Buffer.byteLength(name, 'utf8'))),
    };
  }

  // Pinned, not merely bounded. These are the numbers the three defaults were sized against; if a
  // builtin's layout changes the margin changes with it, and that should be a visible decision.
  //
  // Depth was 8, set by zod's own test suite (zod/src/v4/core/tests/locales/*.test.ts), which every
  // bundle vendored until VENDORED_NON_RUNTIME_PATHS in build-blessed-plugins.js stopped copying
  // zod's src/ when zod went 3.25.76 -> 4.6.7. It is now 5, set by zod/v4/mini/*.js, in every bundle.
  assert.equal(worst.depth, 5, `builtin max path depth moved: ${worst.depth}`);
  // memory-cmdb sets every other maximum below. It stopped vendoring better-sqlite3's install-time
  // toolchain (prebuild-install and its closure; INSTALL_TIME_ONLY_DEPENDENCIES in
  // build-blessed-plugins.js), so its tree shrank: prefixes 105 -> 42, work 207996 -> 162778,
  // longest name 72 -> 71. Every bound below gained headroom.
  //
  // zod 4.6.7 without its src/ then shrank it again: prefixes 42 -> 28, work 162778 -> 115605,
  // longest name 71 -> 67 (better-sqlite3/src/objects/statement-iterator.{cpp,hpp}).
  //
  // And then memory-cmdb stopped vendoring better-sqlite3 at all — it is declared in
  // hostDependencies and bound to the host's copy (src/plugins/host-dependencies.ts), because the
  // vendored compiled addon pinned the bundle to one Node ABI and one libc. memory-cmdb no longer
  // sets any maximum. zod's own tree, vendored by every bundle, now sets three of them:
  // prefixes 28 -> 14, longest name 67 -> 58 (zod/v4/core/json-schema-processors.d.cts). The fourth
  // is set by openapi-bridge: work 115605 -> 101859, then 101991 when the bridge gained two source
  // files (spec-config and bounded-fetch), then 102060 when it gained a third (markdown-text).
  assert.equal(worst.prefixes, 14, `builtin max distinct prefixes moved: ${worst.prefixes}`);
  // Before that, 207812 -> 207996 when better-sqlite3 went 12.8.0 -> 12.11.1 inside the same bundle.
  // A bundled dependency gaining files moves this; the headroom assertion below is what decides
  // whether that matters.
  assert.equal(worst.work, 102060, `builtin max prefix-building work moved: ${worst.work}`);
  assert.equal(worst.nameLength, 58, `builtin max entry-name length moved: ${worst.nameLength}`);

  assert.ok(maxArchivePathDepth() / worst.depth >= 8, 'depth default must keep at least 8x headroom over builtins');
  assert.ok(maxArchivePathPrefixes() / worst.prefixes >= 100, 'prefix default must keep 100x headroom');
  assert.ok(maxArchivePathWork() / worst.work >= 100, 'work default must keep 100x headroom');

  console.log(
    `  ok all 11 builtins open; worst shape depth=${worst.depth} prefixes=${worst.prefixes} ` +
      `work=${worst.work} nameLen=${worst.nameLength} (limits ${maxArchivePathDepth()}/` +
      `${maxArchivePathPrefixes()}/${maxArchivePathWork()})`,
  );
}

// ---------------------------------------------------------------------------------------------
// 2. Each attack shape is refused, by the limit that is supposed to catch it.
// ---------------------------------------------------------------------------------------------

// HOW A REFUSAL IS PROVED CHEAP, and why it is no longer proved with a stopwatch.
//
// "The refusal must be cheap" is one sentence covering two different claims, and only one of them
// is a duration:
//
//   IT MUST NOT MATERIALISE.  Asserted on RSS (`deltaMb` below). Memory is the right instrument
//                             for the shapes whose pre-fix cost IS memory: the 62x194 shape costs
//                             +158.8 MB and the wide flood makes adm-zip build 40,000 ZipEntry
//                             objects. A loaded machine does not make a refusal allocate. It is
//                             NOT an instrument for the pre-flight's own cost — see below.
//   IT MUST DO BOUNDED WORK.  This is what the wall clock was standing in for, and the wall clock
//                             was measuring the machine as much as the code. Asserted directly
//                             below as `stopsAtRecord` and `stopsAtPrefixes`: how many of the
//                             archive's central-directory records the pre-flight examined, and how
//                             many prefix strings it built, before it could refuse. Those numbers
//                             are properties of the algorithm, are identical on an idle box and a
//                             thrashing one, and CANNOT go flaky. The suite already uses this
//                             idiom — testBuiltinsPassWithHeadroom PINs depth/prefixes/work with
//                             assert.equal rather than bounding them — so the stopwatch was the
//                             odd one out, not the work count.
//
// AND RSS CANNOT STAND IN FOR THE WORK COUNT ON THE WIDE FLOOD, which is what an earlier round of
// this file assumed when it left that case with a clock and a memory probe and nothing else. The
// "~340 MB for 40,000 prefixes" figure is what ADM-ZIP pays for 40,000 ZipEntry objects; the
// pre-flight builds 40,000 SHORT STRINGS in a Set, and that is 9.1 MB at its worst — measured, and
// 4.4x INSIDE the 40 MB assertion. So hoisting the size test out of phase 2's add loop (build every
// prefix, then check once) sailed through both instruments: it still throws, still names
// PLUGIN_MAX_ARCHIVE_PATH_PREFIXES, costs 9.1 MB against a 40 MB bound and 421,000 us against a
// 3,000,000 us backstop, while doing 3.7x the work (median 111 ms vs 30 ms over 9 runs). The whole
// suite passed it, three runs out of three. `stopsAtPrefixes` is the assertion that does not.
//
// THE STOPWATCH WAS ALSO SET FROM THE WRONG MEASUREMENT, and it failed 10 runs out of 10. One
// shared 200 ms budget covered all five shapes on the theory that the file header's "1.6 ms"
// applied to each. It does not: that figure is the 62x194 DEPTH refusal, which fires on record 0
// after scanning ONE entry name. The wide flood is a different algorithm entirely — nothing is
// over-deep and nothing is over-work, so PREFIXES cannot fire until phase 1 has walked all 10,000
// records and phase 2 has built 16,385 prefix strings. That is real, necessary work.
//
// Measured on this build (node v22.22.1, 2 cores), worst case over ~50 runs, at ambient load and
// again under 6/12/16 spinning CPU burners (load average 5 -> 17, i.e. up to ~9x oversubscribed):
//
//     shape                            ambient max   loaded max   old budget   new backstop
//     62 x 194            DEPTH           5,242 us     15,635 us    200,000 us     400 ms
//     2,000 x 500 shared  DEPTH             579 us     25,500 us    200,000 us     400 ms
//     1 x 29,000          DEPTH           5,064 us     31,767 us    200,000 us     400 ms
//     500 x 64 shared     WORK           21,907 us     32,960 us    200,000 us     400 ms
//     10,000 x 4          PREFIXES       74,972 us    317,874 us    200,000 us   3,000 ms  <-- FAILED
//
// So the backstops below are per-shape and are ~8x the worst figure measured under load, rather
// than one number that was 12x too generous for four shapes and too tight for the fifth. They are
// backstops against the pre-flight ITSELF becoming the bomb (the header records a 10.2 s prototype
// on the shared-prefix shape), not the cost assertion; the cost assertions are stopsAtRecord and
// stopsAtPrefixes, and every case now carries at least one of them.
function testEachLimitIsLoadBearing() {
  const cases = [
    {
      label: 'the reported attack: 62 records x depth 194',
      buffer: () => shapedArchive({ records: 62, depth: 194 }),
      variable: 'PLUGIN_MAX_ARCHIVE_PATH_DEPTH',
      records: 62,
      recordPhase: 'phase 1 (the allocation-free byte scan)',
      stopsAtRecord: 0,
      stopsAtPrefixes: null,
      backstopMs: 400,
    },
    {
      label: 'shared-prefix CPU flood: 2,000 records under one depth-500 chain',
      buffer: () => shapedArchive({ records: 2000, depth: 500, shared: true }),
      variable: 'PLUGIN_MAX_ARCHIVE_PATH_DEPTH',
      records: 2000,
      recordPhase: 'phase 1 (the allocation-free byte scan)',
      stopsAtRecord: 0,
      stopsAtPrefixes: null,
      backstopMs: 400,
    },
    {
      label: 'single-entry amplification: 1 record at depth 29,000',
      buffer: () => shapedArchive({ records: 1, depth: 29000, segmentLength: 1 }),
      variable: 'PLUGIN_MAX_ARCHIVE_PATH_DEPTH',
      records: 1,
      recordPhase: 'phase 1 (the allocation-free byte scan)',
      stopsAtRecord: 0,
      stopsAtPrefixes: null,
      backstopMs: 400,
    },
    {
      // The one shape whose refusal cost is NOT a small constant, and the reason each case carries
      // its own backstop. Nothing here is over-deep or over-work, so the prefix bound cannot fire
      // until phase 1 has walked all 10,000 records and phase 2 has built 16,385 prefix strings —
      // inherent work, and 4x-16x every other case on this list.
      //
      // WHICH IS EXACTLY WHY IT NEEDS THE TIGHTEST WORK PIN OF THE FIVE, not the loosest. Its
      // clock is the one that had to be widened (200 ms -> 3,000 ms) to stop being flaky, and RSS
      // does not bind it either (9.1 MB worst against a 40 MB assertion), so between them they
      // leave a ~30x hole that a hoisted size test walks straight through. `stopsAtPrefixes` closes
      // it: the check lives inside phase 2's add loop, so the refusal fires on the FIRST prefix past
      // the limit and the count is exactly maxArchivePathPrefixes() + 1. Hoist it one level and the
      // count is 16,388; hoist it out of the record loop entirely and it is 40,000.
      //
      // Both numbers are read out of the refusal an operator would also see — archive-limits.ts
      // reports "refused after building N prefixes, at central-directory record R of D", the same
      // detail the depth and work refusals have always carried. Phase 1 does read all 10,000
      // records here (it must, to compute depth and work), so `stopsAtRecord` is where PHASE 2 got
      // to, not where the byte scan stopped; `recordPhase` keeps the two claims distinguishable.
      label: 'wide flood: 10,000 records x depth 4 = 40,000 prefixes',
      buffer: () => shapedArchive({ records: 10000, depth: 4 }),
      variable: 'PLUGIN_MAX_ARCHIVE_PATH_PREFIXES',
      records: 10000,
      recordPhase: 'phase 2 (the prefix build)',
      stopsAtRecord: 4096,
      stopsAtPrefixes: 16385,
      backstopMs: 3000,
    },
    {
      // depth 64 is exactly ON the depth limit, so DEPTH cannot fire; the chain is shared, so
      // there are only 64 distinct prefixes and PREFIXES cannot fire either. Only WORK sees it.
      // Each record adds depth(64) x nameLength(1990) = 127,360 segment-bytes, so the 33,554,432
      // budget is spent partway through — at record 263, having read 264 of the 500 records.
      label: 'under-the-depth-limit shared flood: 500 records x depth 64, long segments',
      buffer: () => shapedArchive({ records: 500, depth: 64, segmentLength: 30, shared: true }),
      variable: 'PLUGIN_MAX_ARCHIVE_PATH_WORK',
      records: 500,
      recordPhase: 'phase 1 (the allocation-free byte scan)',
      stopsAtRecord: 263,
      stopsAtPrefixes: null,
      backstopMs: 400,
    },
  ];

  for (const testCase of cases) {
    const buffer = testCase.buffer();
    let error;
    // Sampled BEFORE the clock starts: the memory probe is instrumentation, not refusal work, and
    // charging it to the duration is exactly the kind of noise this block is being cured of.
    const baseline = process.memoryUsage().rss;
    const started = process.hrtime.bigint();
    try {
      openArchiveBounded(buffer, 'Plugin archive');
    } catch (thrown) {
      error = thrown;
    }
    const micros = Number(process.hrtime.bigint() - started) / 1000;
    const deltaMb = (process.memoryUsage().rss - baseline) / MIB;

    assert.ok(error, `${testCase.label} must be refused`);
    assert.match(
      error.message,
      new RegExp(testCase.variable),
      `${testCase.label} must be refused by ${testCase.variable}; got: ${error.message}`,
    );
    // The refusal has to be CHEAP, or it is the same non-check this file exists to replace: a
    // bound that only fires after the allocation it was meant to prevent.
    assert.ok(deltaMb < 40, `${testCase.label}: refusal cost ${deltaMb.toFixed(1)} MB, it must not materialise`);

    // WORK DONE, PINNED. All three shape refusals report the record they stopped on, so this reads
    // straight out of the message the operator would also see. It is a stronger claim than any
    // duration: a pre-flight that walked all 62 records before refusing would still be "fast" on an
    // idle box and would still throw the right variable, and only this assertion notices.
    let examined = null;
    if (testCase.stopsAtRecord !== null) {
      const reported = /\brecord (\d+)\b/.exec(error.message);
      assert.ok(reported, `${testCase.label}: refusal must name the record it stopped at; got: ${error.message}`);
      examined = Number(reported[1]) + 1;
      assert.equal(
        examined,
        testCase.stopsAtRecord + 1,
        `${testCase.label}: ${testCase.recordPhase} reached ${examined} of ${testCase.records} ` +
          `central-directory records before refusing, expected ${testCase.stopsAtRecord + 1}`,
      );
    }

    // AND THE SAME PIN ON PHASE 2, for the one shape whose refusal is not a small constant. The
    // clock here had to be widened to 3,000 ms to stop being flaky and RSS never gets near its
    // 40 MB bound (9.1 MB at worst), so this is the only assertion standing between the wide flood
    // and a check that builds every prefix in the archive before testing the size even once.
    let built = null;
    if (testCase.stopsAtPrefixes !== null) {
      const reported = /refused after building (\d+) prefixes\b/.exec(error.message);
      assert.ok(
        reported,
        `${testCase.label}: the PREFIXES refusal must report how many prefixes it built; got: ${error.message}`,
      );
      built = Number(reported[1]);
      assert.equal(
        built,
        testCase.stopsAtPrefixes,
        `${testCase.label}: the pre-flight built ${built} prefix strings before refusing, expected ` +
          `${testCase.stopsAtPrefixes} — one past the limit of ${maxArchivePathPrefixes()}. A size test ` +
          `hoisted out of the add loop builds every prefix in the archive first, and neither the ` +
          `clock nor RSS sees the difference.`,
      );
    }

    // Backstop only — see the block comment above for the measured distribution these come from.
    assert.ok(
      micros < testCase.backstopMs * 1000,
      `${testCase.label}: refusal took ${micros.toFixed(0)} us against a ${testCase.backstopMs} ms backstop`,
    );
    const cost = [
      examined === null ? null : `after ${examined}/${testCase.records} records`,
      built === null ? null : `${built} prefixes built`,
    ]
      .filter(Boolean)
      .join(', ');
    console.log(`  ok REFUSE ${testCase.label} -> ${testCase.variable} ${cost}, ${micros.toFixed(0)} us`);
  }
}

// ---------------------------------------------------------------------------------------------
// 3. Large-but-HONEST archives are still accepted. The anti-false-positive half.
// ---------------------------------------------------------------------------------------------

function testHonestlyLargeArchivesAreAccepted() {
  // These exist because the failure mode a limit introduces is symmetrical with the one it
  // closes: a bound tuned to the builtins alone (42 prefixes) would refuse any real-world plugin
  // with a few thousand files. Both fixtures below are ordinary source trees.
  const cases = [
    { label: '5,000 files, 10 per directory', spec: { files: 5000, perDirectory: 10, treeDepth: 3 } },
    { label: '19,999 files, 9 per directory', spec: { files: 19999, perDirectory: 9, treeDepth: 4 } },
  ];

  for (const testCase of cases) {
    const buffer = honestTree(testCase.spec);
    const zip = openArchiveBounded(buffer, 'Plugin archive');
    const shape = measureShape(zip.getEntries().map((entry) => entry.entryName));
    assert.ok(shape.prefixes > 1000, `${testCase.label} should genuinely stress the prefix bound`);
    assert.ok(shape.prefixes < maxArchivePathPrefixes(), `${testCase.label} must fit the default`);
    console.log(`  ok ACCEPT ${testCase.label} (prefixes=${shape.prefixes} work=${shape.work} depth=${shape.depth})`);
  }

  // ...and the default is not simply "large enough for anything". An archive dense enough to cost
  // adm-zip ~420 MB of hidden objects IS refused, and the operator can raise the knob to its
  // ceiling if they really have one. This is the boundary the default sits at, stated out loud.
  const dense = honestTree({ files: 19999, perDirectory: 2, treeDepth: 4 });
  assert.throws(
    () => openArchiveBounded(dense, 'Plugin archive'),
    /PLUGIN_MAX_ARCHIVE_PATH_PREFIXES/,
    'a 21,885-prefix archive must be refused at the default; the knob is what an operator raises',
  );
  withEnv({ PLUGIN_MAX_ARCHIVE_PATH_PREFIXES: 32768 }, () => {
    assert.ok(openArchiveBounded(dense, 'Plugin archive'), 'raising the knob to its ceiling must accept it');
  });
  console.log('  ok a 21,885-prefix archive is refused at the default and accepted at the ceiling');
}

// ---------------------------------------------------------------------------------------------
// 4. COUNTER-BLINDNESS: why neither existing bound could have caught this.
// ---------------------------------------------------------------------------------------------

const BLIND_CHILD = `
  const fs = require('node:fs');
  const repo = process.argv[1];
  const AdmZip = require(repo + '/node_modules/adm-zip');
  const buffer = fs.readFileSync(process.argv[2]);
  const baseline = process.memoryUsage().rss;
  const started = Date.now();
  const zip = new AdmZip(buffer);
  const declaredBefore = zip.getEntryCount();
  const visible = zip.getEntries().length;
  const declaredAfter = zip.getEntryCount();
  console.log(JSON.stringify({
    declaredBefore,
    visible,
    declaredAfter,
    deltaKb: Math.round((process.memoryUsage().rss - baseline) / 1024),
    ms: Date.now() - started,
  }));
`;

function testBothCountersAreBlindToTheAllocation() {
  // Run in a CHILD, under a heap cap, because the whole point is that this allocates. Guarding it
  // keeps a future adm-zip that amplifies harder from wedging the local bar instead of failing it.
  const buffer = shapedArchive({ records: 62, depth: 194 });
  const dir = tempDir('mcpod-shape-blind-');
  const archivePath = path.join(dir, 'shape.zip');
  fs.writeFileSync(archivePath, buffer);

  const run = spawnSync(process.execPath, ['--max-old-space-size=512', '-e', BLIND_CHILD, REPO_ROOT, archivePath], {
    encoding: 'utf8',
    maxBuffer: 8 * MIB,
  });
  assert.equal(run.status, 0, `blindness probe exited ${run.status}: ${String(run.stderr).slice(0, 300)}`);
  const seen = JSON.parse(String(run.stdout).trim().split('\n').pop());

  assert.equal(seen.declaredBefore, 62, 'getEntryCount() before materialisation reports the DECLARED record count');
  assert.equal(seen.visible, 62, 'getEntries().length hides the synthesised objects');
  assert.ok(
    seen.declaredAfter > 12000,
    `getEntryCount() AFTER materialisation must expose the real object count, saw ${seen.declaredAfter}`,
  );
  assert.ok(seen.deltaKb > 50 * 1024, `the archive must genuinely cost memory, saw +${seen.deltaKb} KB`);

  console.log(
    `  ok both counters are blind: declared ${seen.declaredBefore}, getEntries() ${seen.visible}, ` +
      `real objects ${seen.declaredAfter}, +${seen.deltaKb} KB for a ${buffer.length}-byte archive`,
  );
  return archivePath;
}

// ---------------------------------------------------------------------------------------------
// 5. The pre-flight runs BEFORE materialisation, and holds under a hard cgroup cap.
// ---------------------------------------------------------------------------------------------

const PREFLIGHT_CHILD = `
  const fs = require('node:fs');
  const repo = process.argv[1];
  const { openArchiveBounded } = require(repo + '/dist-ts/src/plugins/integrity/archive-limits.js');
  const buffer = fs.readFileSync(process.argv[2]);
  const baseline = process.memoryUsage().rss;
  const started = Date.now();
  let outcome;
  try {
    const zip = openArchiveBounded(buffer, 'Plugin archive');
    outcome = 'OPENED ' + zip.getEntries().length;
  } catch (error) {
    outcome = 'THREW ' + error.message;
  }
  console.log(JSON.stringify({
    outcome,
    deltaKb: Math.round((process.memoryUsage().rss - baseline) / 1024),
    ms: Date.now() - started,
  }));
`;

function testPreflightRunsBeforeMaterialisation(archivePath) {
  const run = spawnSync(process.execPath, ['-e', PREFLIGHT_CHILD, REPO_ROOT, archivePath], {
    encoding: 'utf8',
    maxBuffer: 8 * MIB,
  });
  assert.equal(run.status, 0, `pre-flight child exited ${run.status}: ${String(run.stderr).slice(0, 300)}`);
  const seen = JSON.parse(String(run.stdout).trim().split('\n').pop());

  assert.match(seen.outcome, /^THREW/, `the shape flood must be refused (got: ${seen.outcome})`);
  assert.match(seen.outcome, /PLUGIN_MAX_ARCHIVE_PATH_DEPTH/, seen.outcome);
  // THE ASSERTION THIS TEST EXISTS FOR. "It throws" was also true of a check placed after the
  // allocation. Only the cost proves the refusal preceded it. Pre-fix: +158.8 MB / 836 ms.
  assert.ok(seen.deltaKb < 20 * 1024, `refusal must precede the allocation: child RSS grew ${seen.deltaKb} KB`);
  // ...and the same cost stated as WORK, which is the half that cannot go flaky: the refusal named
  // record 0, so the child read ONE of the 62 central-directory records and built zero prefixes.
  assert.match(
    seen.outcome,
    /central-directory record 0 names a path 194 segments deep/,
    `the refusal must fire on the FIRST record, before phase 1 finishes and before any prefix is ` +
      `built; got: ${seen.outcome}`,
  );
  // Kept, and kept at 500 ms, on measurement rather than on feel. `started` in PREFLIGHT_CHILD is
  // set AFTER the require and the readFileSync, so the spawn — the load-sensitive part, measured
  // at 203 ms idle and 2,361 ms under 16 burners — is outside this window; what is inside is a
  // one-record byte scan. Observed over 85 child runs on this build: min 2 ms, median 4 ms, max 17
  // ms at ambient load; min 8 ms, median 12 ms, max 49 ms under 6-16 spinning CPU burners on 2
  // cores. 500 ms is 10.2x the worst figure under load, and still rejects the 836 ms pre-fix
  // baseline above by a factor of 1.7 — which is the only reason to keep a clock here at all.
  assert.ok(seen.ms < 500, `refusal must be cheap in time too: ${seen.ms} ms`);

  console.log(`  ok shape flood refused before materialisation: +${seen.deltaKb} KB / ${seen.ms} ms (was +158.8 MB)`);
}

function testShapeFloodUnderAHardMemoryCap() {
  // The lethal scale, and the only assertion an in-process test cannot fake. Pre-fix this child
  // exits 134 (SIGABRT, V8 heap OOM) before printing anything.
  const buffer = shapedArchive({ records: 500, depth: 200 });
  const dir = tempDir('mcpod-shape-cap-');
  const archivePath = path.join(dir, 'lethal.zip');
  fs.writeFileSync(archivePath, buffer);
  assert.ok(buffer.length < 5 * MIB, `the amplification IS the attack: ${buffer.length} bytes must stay small`);

  const probe = spawnSync(
    'systemd-run',
    ['--user', '--scope', '-q', '-p', 'MemoryMax=1200M', '-p', 'MemorySwapMax=0', 'true'],
    { stdio: 'ignore' },
  );
  if (probe.status !== 0) {
    // SKIP LOUDLY. A silently-skipped memory test is exactly the coverage gap that let this land.
    console.log(
      '  SKIP cgroup memory cap unavailable (systemd-run --user --scope failed);' +
        ' the path-shape OOM regression did NOT run on this machine',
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
      PREFLIGHT_CHILD,
      REPO_ROOT,
      archivePath,
    ],
    { encoding: 'utf8', maxBuffer: 8 * MIB },
  );

  assert.notEqual(run.status, 137, 'the child was OOM-killed under a 1200 MB cap — the bound did not hold');
  assert.notEqual(run.status, 134, 'the child aborted on a V8 heap OOM — the prefix table was materialised');
  assert.equal(run.status, 0, `child exited ${run.status} (stderr: ${String(run.stderr).slice(0, 400)})`);
  const { outcome, deltaKb } = JSON.parse(String(run.stdout).trim().split('\n').pop());
  assert.match(outcome, /PLUGIN_MAX_ARCHIVE_PATH_DEPTH/, `expected a shape refusal under the cap, got: ${outcome}`);

  console.log(
    `  ok 500x200 shape flood (${buffer.length} B, 3,000 declared uncompressed bytes) refused inside a ` +
      `1200 MB cgroup cap: exit 0 at +${deltaKb} KB (was exit 134, V8 OOM)`,
  );
}

// ---------------------------------------------------------------------------------------------
// 6. Structural parsing: the pre-flight fails CLOSED and does not change ZIP64 behaviour.
// ---------------------------------------------------------------------------------------------

const SMALL_BODY = [
  { name: 'mcp-plugin.json', content: '{}' },
  { name: 'dist/index.js', content: 'x' },
  { name: 'dist/lib/a.js', content: 'y' },
];

function testStructuralParsingFailsClosed() {
  const good = buildRawZip(SMALL_BODY);
  const cdOffset = good.readUInt32LE(good.length - 22 + 16);

  // Accepted shapes. ZIP64 is the important one: these archives parse today, and a pre-flight
  // that quietly started refusing them would be an unannounced behaviour change.
  const accepted = [
    ['classic', buildRawZip(SMALL_BODY)],
    ['classic + 40 KB archive comment', buildRawZip(SMALL_BODY, { comment: Buffer.alloc(40000, 0x20) })],
    ['zip64', buildRawZip(SMALL_BODY, { zip64: true })],
    ['zip64 + comment', buildRawZip(SMALL_BODY, { zip64: true, comment: 'hello' })],
    // vol=1 makes adm-zip parse exactly one record; the pre-flight must walk exactly one too,
    // or it would disagree with adm-zip about where the central directory ends.
    ['forged vol=1 over 3 records', buildRawZip(SMALL_BODY, { forgedVolumeEntries: 1 })],
    ['forged tot=1, vol=3', buildRawZip(SMALL_BODY, { forgedTotalEntries: 1 })],
  ];
  for (const [label, buffer] of accepted) {
    const zip = openArchiveBounded(buffer, 'Plugin archive');
    assert.ok(zip.getEntries().length >= 1, `${label} must still open`);
  }

  // A corrupt ZIP64 locator makes adm-zip read the classic 0xFFFF sentinel literally as 65535
  // entries — caught by the pre-existing COUNT bound, which runs first. Asserted so the ordering
  // is a decision rather than an accident.
  assert.throws(
    () => openArchiveBounded(buildRawZip(SMALL_BODY, { zip64: true, breakZip64Locator: true }), 'Plugin archive'),
    /PLUGIN_MAX_ARCHIVE_ENTRIES/,
    'a masked ZIP64 sentinel must be caught by the count bound before the shape parser sees it',
  );

  const badEocd = Buffer.from(good);
  badEocd.writeUInt32LE(0xdeadbeef, badEocd.length - 22);
  const badCen = Buffer.from(good);
  badCen.writeUInt32LE(0xdeadbeef, cdOffset);
  const truncatedCd = Buffer.concat([good.subarray(0, cdOffset + 20), good.subarray(good.length - 22)]);
  truncatedCd.writeUInt32LE(cdOffset, truncatedCd.length - 22 + 16);
  const truncatedName = Buffer.concat([good.subarray(0, cdOffset + 46 + 3), good.subarray(good.length - 22)]);
  truncatedName.writeUInt32LE(cdOffset, truncatedName.length - 22 + 16);

  const refused = [
    ['empty buffer', Buffer.alloc(0)],
    ['16 bytes of junk', Buffer.from('0123456789abcdef')],
    ['EOCD truncated off', good.subarray(0, good.length - 22)],
    ['EOCD signature corrupted', badEocd],
    ['first CEN signature corrupted', badCen],
    ['CD truncated mid-record', truncatedCd],
    ['entry name truncated past buffer end', truncatedName],
  ];
  for (const [label, buffer] of refused) {
    assert.throws(() => openArchiveBounded(buffer, 'Plugin archive'), undefined, `${label} must not fall through`);
  }

  console.log(
    `  ok ${accepted.length} structural shapes still open (ZIP64 included) and ${refused.length} malformed ones fail closed`,
  );
}

// ---------------------------------------------------------------------------------------------
// 7. The three knobs obey the same parse contract as the four that came before.
// ---------------------------------------------------------------------------------------------

function testEnvKnobContract() {
  const knobs = {
    PLUGIN_MAX_ARCHIVE_PATH_DEPTH: { getter: maxArchivePathDepth, ceiling: 256, def: 64 },
    PLUGIN_MAX_ARCHIVE_PATH_PREFIXES: { getter: maxArchivePathPrefixes, ceiling: 32768, def: 16384 },
    PLUGIN_MAX_ARCHIVE_PATH_WORK: { getter: maxArchivePathWork, ceiling: 268435456, def: 33554432 },
  };

  for (const [name, { getter, ceiling, def }] of Object.entries(knobs)) {
    withEnv({ [name]: undefined }, () => {
      assert.equal(getter(), def, `${name} must fall back to its default when unset`);
    });
    withEnv({ [name]: '' }, () => {
      assert.equal(getter(), def, `${name} must fall back to its default when empty`);
    });
    for (const bad of ['64MiB', '64 MB', '0x40', '6.4e7', '-1', 'Infinity', 'lots']) {
      withEnv({ [name]: bad }, () => {
        assert.throws(
          getter,
          (error) =>
            error.message.includes(name) &&
            /plain decimal integer/.test(error.message) &&
            error.message.includes(JSON.stringify(bad)),
          `${name}=${bad} must be refused with a message naming the variable and the value`,
        );
      });
    }
    withEnv({ [name]: '0' }, () => {
      assert.throws(getter, new RegExp(`${name} must be at least 1`), `${name}=0 must be refused`);
    });
    withEnv({ [name]: String(ceiling + 1) }, () => {
      assert.throws(
        getter,
        new RegExp(`${name}=${ceiling + 1} exceeds the maximum accepted value of ${ceiling}`),
        `${name} above its ceiling must be refused, not accepted`,
      );
      assert.throws(getter, /may be tuned, not removed/, `${name} must say why it cannot be removed`);
    });
    withEnv({ [name]: String(ceiling) }, () => {
      assert.equal(getter(), ceiling, `${name} must accept exactly its ceiling`);
    });
  }

  console.log('  ok all three path-shape knobs refuse suffixes, 0 and above-ceiling values, and accept the ceiling');
}

// ---------------------------------------------------------------------------------------------
// 8. Sanity: the pre-flight's own counts agree with what adm-zip actually builds.
// ---------------------------------------------------------------------------------------------

function testPreflightAgreesWithAdmZip() {
  // The pre-flight's whole claim is that it predicts adm-zip. Check it against the real thing on
  // shapes small enough to materialise safely: the prefix count it would compute must equal the
  // number of hidden objects adm-zip creates, plus the prefixes that are themselves real entries.
  const cases = [
    shapedArchive({ records: 20, depth: 6 }),
    shapedArchive({ records: 40, depth: 3, shared: true }),
    honestTree({ files: 300, perDirectory: 5, treeDepth: 2 }),
    buildRawZip([...SMALL_BODY, { name: 'dist/lib/', content: '' }]),
  ];
  for (const buffer of cases) {
    const zip = new AdmZip(buffer);
    const names = zip.getEntries().map((entry) => entry.entryName);
    const predicted = measureShape(names).prefixes;
    const declaredDirs = new Set(names);
    const synthesised = zip.getEntryCount() - names.length;
    const alreadyPresent = [
      ...new Set(
        names.flatMap((name) => {
          const elements = name.split('/');
          elements.pop();
          return elements.map((_, i) => `${elements.slice(0, i + 1).join('/')}/`);
        }),
      ),
    ].filter((prefix) => declaredDirs.has(prefix)).length;
    assert.equal(
      predicted,
      synthesised + alreadyPresent,
      `predicted ${predicted} prefixes but adm-zip synthesised ${synthesised} (+${alreadyPresent} already declared)`,
    );
  }
  console.log('  ok the pre-flight prefix count equals what adm-zip actually allocates, on 4 shapes');
}

// ---------------------------------------------------------------------------------------------

function main() {
  testBuiltinsPassWithHeadroom();
  testEachLimitIsLoadBearing();
  testHonestlyLargeArchivesAreAccepted();
  const blindPath = testBothCountersAreBlindToTheAllocation();
  testPreflightRunsBeforeMaterialisation(blindPath);
  testShapeFloodUnderAHardMemoryCap();
  testStructuralParsingFailsClosed();
  testEnvKnobContract();
  testPreflightAgreesWithAdmZip();

  console.log('PASS test_archive_path_shape');
}

try {
  main();
  cleanup();
} catch (error) {
  cleanup();
  console.error(error);
  process.exit(1);
}
