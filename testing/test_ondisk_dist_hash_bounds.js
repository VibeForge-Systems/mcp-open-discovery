'use strict';

// The ON-DISK half of the dist hash, bounded — the half that was not.
//
// THE ASYMMETRY THIS CLOSES. The archive half of the dist hash has taken an ArchiveBudget since the
// decompression-bomb work: every entry is inflated against an allowance that is pushed down into
// zlib, so an oversized archive is refused before the bytes exist (testing/test_archive_bomb_bounds.js).
// computeDistHashDetailed — the same digest computed over a DIRECTORY — walked the tree and
// fs.readFileSync'd every file with no bound of any kind. Two live paths reached it:
//
//   importPluginFromDirectory (src/plugins/marketplace/local-import.ts) hashes an operator-supplied
//   directory through it, so a DIRECTORY install got none of the protection an ARCHIVE install has;
//
//   plugin-loader re-verifies the EXTRACTED tree through it on every load, so an archive got the
//   protection only until its bytes landed on disk.
//
// WHAT THESE TESTS ASSERT, AND WHY "IT THREW" IS NOT ENOUGH. A bound that fires after the whole
// tree has been read is not a bound; it is a report. So every refusal case here also asserts that
// the walk stopped EARLY — zero files opened, zero bytes read, and fewer stat() calls than the
// fixture has files — by counting the real fs calls the compiled module makes. Pre-fix those
// counters read "every file statted, every file opened, every byte read, and no refusal at all".
//
// Under mcpod-dist-v2 the walk lstats each entry (never stat, which follows a link) and reads each
// file through an O_NOFOLLOW descriptor (openSync + readSync) rather than readFileSync, so those are
// the calls counted; the old ones are still counted too, so a regression back to them shows.
//
// THE MARKETPLACE PLUGIN'S COPY OF THE WALK, behind mcp_od_store_verify and mcp_od_store_rescan, is
// held to the same bounds by tests 1 to 4: it reads the same variables, charges before it reads,
// and refuses with the same code and the same message as the core. It once charged nothing, on the
// argument that the host had already walked the tree under its budget; but a tree can grow on disk
// after that, and the cutover spec asks every on-disk collector to charge the budget.
//
// Fixtures are synthetic zero-filled files written to a temp directory. Nothing here touches the
// network, binds a port, or reads anything outside its own mkdtemp.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.join(__dirname, '..');
const HASH_UTILS = path.join(REPO_ROOT, 'dist-ts', 'src', 'plugins', 'integrity', 'hash-utils.js');
const { computeDistHash, computeDistHashDetailed } = require(HASH_UTILS);
const { ARCHIVE_LIMIT_CODE, createArchiveBudget } = require(
  path.join(REPO_ROOT, 'dist-ts', 'src', 'plugins', 'integrity', 'archive-limits.js'),
);
// Built by `npm run build:plugins`, which test:policy runs before this suite.
const pluginWalk = require(path.join(REPO_ROOT, 'plugins', 'src', 'marketplace', 'dist', 'hash-utils.js'));

/** Every on-disk walk held to the bounds below: the core, and the marketplace plugin's copy. */
const WALKS = [
  ['core', (root) => computeDistHashDetailed(root)],
  ['marketplace plugin copy', (root) => pluginWalk.computeDistHashDetailed(root)],
];

const KIB = 1024;
const MIB = 1024 * KIB;

const tempRoots = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}
function cleanupTempDirs() {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A synthetic dist/ tree: `files` is [relativePath, byteLength] pairs. Zero-filled content. */
function writeTree(files) {
  const root = tempDir('mcpod-ondisk-hash-');
  for (const [relativePath, bytes] of files) {
    const absolute = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, Buffer.alloc(bytes, 0x61));
  }
  return root;
}

/**
 * Count the filesystem work the module under test actually performs, inside `root` only.
 *
 * THE POINT OF THE WHOLE FILE. `assert.throws` alone is satisfied by a check bolted on after the
 * tree has been read into memory, which is precisely the failure mode the archive-limits work
 * exists to prevent. Patching the fs module object works because the compiled module calls
 * `fs_1.default.readFileSync(...)` — a property lookup on the same object require('fs') returns —
 * so the counters see the real calls rather than a stand-in.
 */
function withFsCounters(root, run) {
  const real = {
    readFileSync: fs.readFileSync,
    statSync: fs.statSync,
    lstatSync: fs.lstatSync,
    openSync: fs.openSync,
    readSync: fs.readSync,
  };
  const counters = { reads: 0, bytesRead: 0, stats: 0 };
  // Strictly INSIDE the tree: the walk's own lstat of the root is not a per-file cost.
  const base = path.resolve(root);
  const inside = (target) =>
    typeof target === 'string' && path.resolve(target) !== base && path.resolve(target).startsWith(base + path.sep);
  const openedInside = new Set();

  fs.readFileSync = function countingReadFileSync(target, ...rest) {
    const data = real.readFileSync.call(fs, target, ...rest);
    if (inside(target)) {
      counters.reads += 1;
      counters.bytesRead += data.length ?? 0;
    }
    return data;
  };
  for (const name of ['statSync', 'lstatSync']) {
    fs[name] = function countingStat(target, ...rest) {
      if (inside(target)) {
        counters.stats += 1;
      }
      return real[name].call(fs, target, ...rest);
    };
  }
  fs.openSync = function countingOpenSync(target, ...rest) {
    const fd = real.openSync.call(fs, target, ...rest);
    if (inside(target)) {
      counters.reads += 1;
      openedInside.add(fd);
    }
    return fd;
  };
  fs.readSync = function countingReadSync(fd, ...rest) {
    const read = real.readSync.call(fs, fd, ...rest);
    if (openedInside.has(fd)) {
      counters.bytesRead += read;
    }
    return read;
  };

  try {
    counters.outcome = run();
  } catch (error) {
    counters.error = error;
  } finally {
    Object.assign(fs, real);
  }
  return counters;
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

const { distHashOfFiles } = require('./helpers/dist_hash_v2.js');

/**
 * The digest, from the core's IN-MEMORY layer: the same bytes, never read off disk, so it does not
 * share the walk under test here. The core itself is held to the shared fixture by
 * testing/test_dist_hash_v2_parity.js.
 */
function expectedHash(files) {
  return distHashOfFiles(files.map(([rel, bytes]) => ({ rel, content: Buffer.alloc(bytes, 0x61) })));
}

// ---------------------------------------------------------------------------------------------
// 1. The TOTAL budget refuses an oversized tree, and refuses it MID-WALK.
// ---------------------------------------------------------------------------------------------

function testTotalBudgetRefusesMidWalk(label, walk) {
  const files = [
    ['a.js', MIB],
    ['b.js', MIB],
    ['c.js', MIB],
    ['d.js', MIB],
    ['e.js', MIB],
  ];
  const root = writeTree(files);

  // 5 MiB on disk, a 2 MiB allowance, and a per-entry cap comfortably above any single file — so
  // the only thing that can refuse this is the CUMULATIVE bound, and it must do so on the third
  // file walked rather than after all five have been read.
  const counters = withEnv({ PLUGIN_MAX_ARCHIVE_TOTAL_BYTES: 2 * MIB, PLUGIN_MAX_ARCHIVE_ENTRY_BYTES: 4 * MIB }, () =>
    withFsCounters(root, () => walk(root)),
  );

  assert.ok(counters.error, `a 5 MiB tree under a 2 MiB budget must be refused (got ${counters.outcome?.hash})`);
  assert.equal(
    counters.error.code,
    ARCHIVE_LIMIT_CODE,
    `refusal must carry the shared budget code, got ${counters.error.code}: ${counters.error.message}`,
  );
  assert.match(
    counters.error.message,
    /exceeds the \d+-byte budget/,
    `refusal must use the same shape as the zip path: ${counters.error.message}`,
  );
  assert.match(
    counters.error.message,
    /PLUGIN_MAX_ARCHIVE_TOTAL_BYTES/,
    `refusal must name the knob that is actually binding: ${counters.error.message}`,
  );

  // THE ASSERTIONS THIS FILE EXISTS FOR. Pre-fix: reads=5, bytesRead=5242880, stats=5, no error.
  assert.equal(counters.reads, 0, `no file may be opened once the walk is over budget; opened ${counters.reads}`);
  assert.equal(
    counters.bytesRead,
    0,
    `no content may be read once the walk is over budget; read ${counters.bytesRead}`,
  );
  assert.ok(
    counters.stats < files.length,
    `the walk must stop at the offending file, not finish the tree: statted ${counters.stats} of ${files.length}`,
  );
  assert.equal(
    counters.stats,
    3,
    `2 MiB of allowance admits two 1 MiB files and refuses the third; got ${counters.stats}`,
  );

  console.log(
    `  ok ${label}: on-disk walk refused a 5 MiB tree at 2 MiB: ${counters.stats} stat(s), ` +
      `${counters.reads} file(s) opened, ${counters.bytesRead} bytes read (was 5/5/5242880 and no refusal)`,
  );
  return counters.error.message;
}

// ---------------------------------------------------------------------------------------------
// 2. The PER-ENTRY cap refuses one oversized file, and names the other knob.
// ---------------------------------------------------------------------------------------------

function testPerEntryCapRefusesBeforeTheRead(label, walk) {
  const root = writeTree([
    ['small.js', 32 * KIB],
    ['huge.bin', 3 * MIB],
  ]);

  const counters = withEnv({ PLUGIN_MAX_ARCHIVE_ENTRY_BYTES: MIB, PLUGIN_MAX_ARCHIVE_TOTAL_BYTES: 64 * MIB }, () =>
    withFsCounters(root, () => walk(root)),
  );

  assert.ok(counters.error, 'a 3 MiB file under a 1 MiB per-entry cap must be refused');
  assert.equal(counters.error.code, ARCHIVE_LIMIT_CODE, `unexpected error: ${counters.error.message}`);
  assert.match(
    counters.error.message,
    /PLUGIN_MAX_ARCHIVE_ENTRY_BYTES/,
    `the per-entry cap is the binding one here: ${counters.error.message}`,
  );
  assert.match(
    counters.error.message,
    /huge\.bin/,
    `the refusal must name the offending file: ${counters.error.message}`,
  );
  assert.equal(counters.reads, 0, `the oversized file must never be opened; opened ${counters.reads}`);
  assert.equal(counters.bytesRead, 0, `nothing may be read; read ${counters.bytesRead} bytes`);

  console.log(`  ok ${label}: on-disk walk refuses an oversized single file before opening it`);
  return counters.error.message;
}

// ---------------------------------------------------------------------------------------------
// 3. The COUNT bound. A million empty files spend zero budget bytes.
// ---------------------------------------------------------------------------------------------

function testFileCountIsBounded(label, walk) {
  const files = Array.from({ length: 9 }, (_, index) => [`f${index}.js`, 0]);
  const root = writeTree(files);

  // Zero-length files: the BYTE budget can never fire, however large the tree gets. Only a count
  // bound sees this shape, which is the same argument the archive path makes for
  // PLUGIN_MAX_ARCHIVE_ENTRIES counting directories.
  const counters = withEnv({ PLUGIN_MAX_ARCHIVE_ENTRIES: 8 }, () => withFsCounters(root, () => walk(root)));

  assert.ok(counters.error, `9 files under a limit of 8 must be refused (got ${counters.outcome?.hash})`);
  assert.match(
    counters.error.message,
    /PLUGIN_MAX_ARCHIVE_ENTRIES/,
    `refusal must name the count knob: ${counters.error.message}`,
  );
  assert.equal(counters.reads, 0, `no file may be opened after the count bound fires; opened ${counters.reads}`);
  assert.ok(
    counters.stats <= files.length,
    `the count must be enforced during the walk, not after it: statted ${counters.stats}`,
  );

  console.log(`  ok ${label}: on-disk walk refuses a file count no byte budget could ever catch`);
  return counters.error.message;
}

// ---------------------------------------------------------------------------------------------
// 4. THE DIGEST IS UNCHANGED. A bound that alters a published hash invalidates every signature.
// ---------------------------------------------------------------------------------------------

function testHonestTreeStillHashesIdentically(label, walk) {
  const files = [
    ['index.js', 2048],
    ['sub/util.js', 4096],
    ['sub/deep/other.js', 128],
    ['empty.js', 0],
  ];
  const root = writeTree(files);

  const counters = withFsCounters(root, () => walk(root));
  assert.equal(counters.error, undefined, `an honest tree must hash at shipped defaults: ${counters.error?.message}`);

  const result = counters.outcome;
  assert.equal(result.hash, expectedHash(files), 'the bound must not change the digest of an accepted tree');
  assert.equal(result.fileCount, files.length, `fileCount must be ${files.length}, got ${result.fileCount}`);
  assert.equal(result.totalBytes, 2048 + 4096 + 128, `totalBytes wrong: ${result.totalBytes}`);
  const order = result.records.map((record) => record.path);
  assert.deepEqual(
    order,
    ['empty.js', 'index.js', 'sub/deep/other.js', 'sub/util.js'],
    `byte-ordered relative paths changed: ${order.join(', ')}`,
  );
  assert.equal(counters.bytesRead, 2048 + 4096 + 128, `every byte must be read once; read ${counters.bytesRead}`);
  // Every file is still read exactly once. A "bound" that skipped content would also change the
  // digest, so this pins the cost as well as the value.
  assert.equal(counters.reads, files.length, `each file must be read exactly once; reads=${counters.reads}`);

  console.log(
    `  ok ${label}: an honest tree hashes unchanged (${result.hash.slice(0, 23)}...) and is read once per file`,
  );
}

// ---------------------------------------------------------------------------------------------
// 4b. A malformed limit is refused by every walk, never read as the default.
// ---------------------------------------------------------------------------------------------

function testMalformedLimitIsRefused(label, walk) {
  const root = writeTree([['index.js', 16]]);
  for (const [name, value] of [
    ['PLUGIN_MAX_ARCHIVE_TOTAL_BYTES', '64MiB'],
    ['PLUGIN_MAX_ARCHIVE_ENTRY_BYTES', '0'],
    ['PLUGIN_MAX_ARCHIVE_ENTRIES', '65536'],
  ]) {
    assert.throws(
      () => withEnv({ [name]: value }, () => walk(root)),
      (error) => error instanceof Error && error.message.includes(name),
      `${label}: ${name}=${value} must be refused, naming the variable`,
    );
  }
  console.log(`  ok ${label}: a malformed or out-of-range limit is refused, naming the variable`);
}

// ---------------------------------------------------------------------------------------------
// 5. A CALLER-SUPPLIED budget is honoured and SHARED, exactly as the zip path shares one.
// ---------------------------------------------------------------------------------------------

function testSuppliedBudgetIsSharedAcrossCalls() {
  const root = writeTree([['a.js', 700 * KIB]]);

  withEnv({ PLUGIN_MAX_ARCHIVE_TOTAL_BYTES: MIB, PLUGIN_MAX_ARCHIVE_ENTRY_BYTES: MIB }, () => {
    const budget = createArchiveBudget('Plugin dist directory');
    const first = computeDistHash(root, budget);
    assert.equal(first.hash, expectedHash([['a.js', 700 * KIB]]), `first hash must succeed: ${first.hash}`);
    assert.equal(budget.used, 700 * KIB, `the walk must charge the shared budget; used=${budget.used}`);

    // The SAME allowance, already 700 KiB down. A second pass over the same tree must not fit.
    assert.throws(
      () => computeDistHash(root, budget),
      (error) => error.code === ARCHIVE_LIMIT_CODE && /PLUGIN_MAX_ARCHIVE_TOTAL_BYTES/.test(error.message),
      'a shared budget must not reset between calls',
    );

    // And a fresh budget still admits the same tree, so the refusal above was the allowance
    // running out rather than the tree being rejected on its own merits.
    const again = computeDistHash(root);
    assert.equal(again.hash, first.hash, 'a fresh budget must admit the same tree to the same digest');
  });

  console.log('  ok a supplied budget is charged, shared across calls, and does not leak into a fresh one');
}

function main() {
  try {
    const messages = WALKS.map(([label, walk]) => {
      const refusals = [
        testTotalBudgetRefusesMidWalk(label, walk),
        testPerEntryCapRefusesBeforeTheRead(label, walk),
        testFileCountIsBounded(label, walk),
      ];
      testHonestTreeStillHashesIdentically(label, walk);
      testMalformedLimitIsRefused(label, walk);
      // Each refusal names a temp file, so compare its shape with that one path taken out.
      return refusals.map((message) => message.replace(/ entry \S+ exceeds/, ' entry <file> exceeds'));
    });
    assert.deepEqual(messages[1], messages[0], "the plugin copy must refuse with the core's exact messages");
    console.log('  ok the marketplace plugin copy refuses with the same messages as the core');
    testSuppliedBudgetIsSharedAcrossCalls();
    console.log('PASS test_ondisk_dist_hash_bounds');
  } finally {
    cleanupTempDirs();
  }
}

try {
  main();
} catch (error) {
  console.error('FAIL test_ondisk_dist_hash_bounds');
  console.error(error);
  process.exit(1);
}
