'use strict';

// THE mcpod-dist-v2 PARITY SUITE: one shared fixture, every implementation in this repository.
//
// The plugin dist hash is computed in four places here and two more in the marketplace, and a
// signature over it is only worth something if all of them agree byte for byte. The v1 format
// had five implementations that did NOT agree: the core walk included dot-entries, the
// marketplace plugin's copy and the producer skipped them, the zip half matched dist/ at any
// depth, and the order came from an ICU collator that ties distinct names. Each disagreement was
// invisible until an install failed.
//
// So the definition is pinned OUTSIDE the code. testing/fixtures/dist-hash-v2-vectors.json holds
// 84 cases whose digests were computed by an independent reference and confirmed by a second,
// independent checker. It is committed byte-identical in the marketplace repository, and both
// suites pin it by its SHA-256 and by the headline tree-main value, so a one-sided edit to the
// fixture or to an encoder goes red in that repository. Re-pin FIXTURE_SHA256 only when the
// committed bytes change on purpose, in both repositories together.
//
// What is asserted, against every implementation that can take the input:
//   (a) the fixture digest and TREE_MAIN;
//   (b) the core's canonical layer for every tree case: exact M, value, fileCount, totalBytes;
//   (c) the core's on-disk walk over every accepted tree materialised under a temp dir, and again
//       with every file chmod 0755;
//   (d) extractArchiveWithDistHash and importPluginFromFile over every archive case (odOnly too),
//       built with the raw writer and, where adm-zip can express the case, with adm-zip 0.6;
//   (e) the marketplace plugin's copy (byte-identical source, then behaviour) and the producer;
//   (f) every refusal code, by the shared code string — never by message;
//   (g) DIST_HASH_V1 from install before anything is staged, from activation, and from
//       verifySignatures;
// plus the raw-zip cases (§13.3 of the spec), the disk-only cases (§13.4), the archives adm-zip
// will not list, and a signed install of archive-flat with a throwaway Ed25519 key over its v2
// value. The archives adm-zip will not list are the one place a message is asserted: each refusal
// must name its own archive's entry, because the text adm-zip formats once per process does not.
//
// Every key, name and file here is synthetic and generated per run.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The plugin database and the staging root read their paths at require() time, so the whole
// suite runs against throwaway roots set before anything below is loaded.
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-v2-parity-'));
process.env.DATA_DIR = path.join(WORK, 'data');
process.env.PLUGIN_DB_PATH = path.join(WORK, 'data', 'plugin_store.db');
process.env.PLUGINS_ROOT = path.join(WORK, 'plugins');
process.env.PLUGIN_STAGING_DIR = path.join(WORK, 'staging');
for (const dir of [process.env.DATA_DIR, process.env.PLUGINS_ROOT, process.env.PLUGIN_STAGING_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}
for (const name of ['REQUIRE_SIGNATURES', 'PLUGIN_REQUIRE_SIGNED', 'PLUGIN_ALLOW_UNSIGNED_NETWORK']) {
  delete process.env[name];
}

const AdmZip = require('adm-zip');
const REPO = path.join(__dirname, '..');
const core = require('./helpers/dist_hash_v2.js');
const { buildRawZip } = require('./helpers/raw-zip.js');
const { openArchiveBounded } = require(path.join(REPO, 'dist-ts/src/plugins/integrity/archive-limits.js'));
const hashUtils = require(path.join(REPO, 'dist-ts/src/plugins/integrity/hash-utils.js'));
const { importPluginFromFile } = require(path.join(REPO, 'dist-ts/src/plugins/marketplace/local-import.js'));
const { verifyPluginBundle } = require(path.join(REPO, 'dist-ts/src/plugins/plugin-loader.js'));
const { verifySignatures } = require(path.join(REPO, 'dist-ts/src/plugins/integrity/signature-verifier.js'));
const pluginDb = require(path.join(REPO, 'dist-ts/src/plugins/db/plugin-db.js'));
const pluginManager = require(path.join(REPO, 'dist-ts/src/plugins/plugin-manager.js'));
const MARKETPLACE_DIST = path.join(REPO, 'plugins/src/marketplace/dist');
const pluginCore = require(path.join(MARKETPLACE_DIST, 'dist-hash-v2.js'));
const pluginWalk = require(path.join(MARKETPLACE_DIST, 'hash-utils.js'));
const producer = require(path.join(REPO, 'plugins/scripts/build-blessed-plugins.js'));

const FIXTURE = path.join(__dirname, 'fixtures', 'dist-hash-v2-vectors.json');
// The drift locks. Both are hard-coded in the marketplace's parity suite too.
const FIXTURE_SHA256 = '654483b8d76b50d7ff8b3c00a5f48c71ea5cc402a59e52a62b05f27899ad8b97';
const TREE_MAIN = 'mcpod-dist-v2:4d78b3882f68f405100acd0756f56d1132f7bb28eed09d529f4a6067d0ce4759';

// The shared refusal codes, exactly as the spec lists them. A renamed or added code is a change
// to the contract between the two repositories, so it fails here first.
const SPEC_CODES = [
  'DIST_HASH_V1',
  'DIST_HASH_MALFORMED',
  'DIST_HASH_MISMATCH',
  'PATH_EMPTY_SEGMENT',
  'PATH_CHARSET',
  'PATH_DOT_SEGMENT',
  'PATH_TRAILING_DOT',
  'PATH_TOO_LONG',
  'PATH_TOO_DEEP',
  'DIST_EMPTY',
  'DUPLICATE_ENTRY',
  'FILE_DIR_CONFLICT',
  'CASE_COLLISION',
  'EMPTY_DIRECTORY',
  'NOT_REGULAR_FILE',
  'ENTRY_OUTSIDE_DIST',
  'MANIFEST_MISSING',
  'ENTRY_UNSUPPORTED',
  'ENTRY_CORRUPT',
  'FILE_CHANGED',
  'MANIFEST_ENTRY_INVALID',
];

let failures = 0;
function check(label, fn) {
  try {
    fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error && error.stack ? error.stack : error}`);
  }
}
async function checkAsync(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error && error.stack ? error.stack : error}`);
  }
}

/** Every code some assertion below actually observed, for (f). */
const observed = new Set();

/** The outcome of `fn`: { ok: value } or { code } for a DistTreeError from ANY copy, or { other }. */
function outcome(fn) {
  try {
    return { ok: fn() };
  } catch (error) {
    if (error && error.name === 'DistTreeError' && typeof error.code === 'string') return { code: error.code };
    return { other: error && error.message ? error.message : String(error) };
  }
}
async function outcomeAsync(fn) {
  try {
    return { ok: await fn() };
  } catch (error) {
    if (error && error.name === 'DistTreeError' && typeof error.code === 'string') return { code: error.code };
    return { other: error && error.message ? error.message : String(error) };
  }
}

/** Assert a refusal by code, and record the code as exercised. */
function assertCode(result, code, where) {
  assert.equal(
    result.code,
    code,
    `${where}: expected ${code}, got ${result.code ? result.code : result.other ? `a non-code error (${result.other})` : 'acceptance'}`,
  );
  observed.add(code);
}

function tmp(prefix) {
  return fs.mkdtempSync(path.join(WORK, prefix));
}

const decode = (file) => Buffer.from(file.contentBase64 || '', 'base64');

// ---------------------------------------------------------------------------------------------
// (a) the fixture itself
// ---------------------------------------------------------------------------------------------

const fixtureBytes = fs.readFileSync(FIXTURE);
const cases = JSON.parse(fixtureBytes.toString('utf8'));
const trees = cases.filter((c) => c.kind === 'tree');
const archives = cases.filter((c) => c.kind === 'archive');
const hashStrings = cases.filter((c) => c.kind === 'hash-string');

function testFixturePins() {
  check('the fixture is the pinned bytes (FIXTURE_SHA256)', () => {
    assert.equal(crypto.createHash('sha256').update(fixtureBytes).digest('hex'), FIXTURE_SHA256);
    assert.equal(fixtureBytes.length, 30706);
  });
  check('the fixture is pure ASCII with LF line ends, one case per line', () => {
    for (let i = 0; i < fixtureBytes.length; i += 1) {
      assert.ok(fixtureBytes[i] <= 0x7e && fixtureBytes[i] !== 0x0d, `byte ${i} is 0x${fixtureBytes[i].toString(16)}`);
    }
    assert.equal(cases.length, 84);
    assert.equal(fixtureBytes.toString('utf8').split('\n').length, 84 + 3);
  });
  check('the fixture holds 43 tree, 31 archive and 10 hash-string cases, uniquely named', () => {
    assert.deepEqual([trees.length, archives.length, hashStrings.length], [43, 31, 10]);
    assert.equal(new Set(cases.map((c) => c.name)).size, cases.length);
  });
  check('TREE_MAIN is tree-main, archive-flat and archive-wrapped', () => {
    for (const name of ['tree-main', 'archive-flat', 'archive-wrapped']) {
      assert.equal(cases.find((c) => c.name === name).expected, TREE_MAIN, name);
    }
    assert.equal(core.hashDistFiles(trees[0].files.map((f) => ({ path: f.path, content: decode(f) }))).hash, TREE_MAIN);
  });
  check('the shared refusal codes are exactly the spec list, in every copy', () => {
    assert.deepEqual([...core.DIST_TREE_ERROR_CODES].sort(), [...SPEC_CODES].sort());
    assert.deepEqual([...pluginCore.DIST_TREE_ERROR_CODES], [...core.DIST_TREE_ERROR_CODES]);
    assert.equal(core.DIST_HASH_TAG, 'mcpod-dist-v2');
    assert.equal(producer.DIST_HASH_TAG, core.DIST_HASH_TAG);
  });
}

// ---------------------------------------------------------------------------------------------
// (b) the canonical layer, in memory, for every tree case — core, plugin copy, producer
// ---------------------------------------------------------------------------------------------

const IN_MEMORY = [
  ['core', (files) => core.hashDistFiles(files)],
  ['marketplace plugin copy', (files) => pluginCore.hashDistFiles(files)],
  ['producer', (files) => producer.hashDistFiles(files)],
];

function testCanonicalLayer() {
  for (const [label, hashFiles] of IN_MEMORY) {
    check(`${label}: every tree case, in memory, gives the exact canonical manifest, value and counts`, () => {
      for (const c of trees) {
        const files = c.files.map((f) => ({ path: f.path, content: decode(f) }));
        const result = outcome(() => hashFiles(files));
        if (c.expected) {
          assert.ok(result.ok, `${c.name}: refused (${result.code || result.other})`);
          assert.equal(result.ok.hash, c.expected, c.name);
          assert.equal(result.ok.canonical, c.canonical, `${c.name}: canonical manifest`);
          assert.equal(result.ok.fileCount, c.fileCount, `${c.name}: fileCount`);
          assert.equal(result.ok.totalBytes, c.totalBytes, `${c.name}: totalBytes`);
          // The order is a property of the bytes, never of the order the files were listed in.
          assert.equal(hashFiles([...files].reverse()).hash, c.expected, `${c.name}: reversed input`);
        } else {
          assertCode(result, c.expectedError, `${label} ${c.name}`);
        }
      }
    });
  }

  check('core: canonicalFromRecords over per-file records equals hashDistFiles for every accepted tree', () => {
    for (const c of trees.filter((t) => t.expected)) {
      const records = c.files.map((f) => {
        const content = decode(f);
        return {
          path: f.path,
          size: content.length,
          sha256: crypto.createHash('sha256').update(content).digest('hex'),
        };
      });
      const built = core.canonicalFromRecords(records);
      assert.equal(built.canonical, c.canonical, c.name);
      assert.equal(built.hash, c.expected, c.name);
    }
  });

  check('tree-main is ordered by BYTES: neither the en-US collator order nor a per-directory walk', () => {
    const c = trees.find((t) => t.name === 'tree-main');
    const records = core.hashDistFiles(c.files.map((f) => ({ path: f.path, content: decode(f) }))).records;
    assert.deepEqual(
      records.map((record) => record.path),
      c.byteOrder,
    );
    assert.notDeepEqual(c.byteOrder, c.icuOrder, 'fixture problem: the two orders must differ');
    const sorted = [...c.icuOrder].sort(core.compareDistPathBytes);
    assert.deepEqual(sorted, c.byteOrder);
  });

  check('every hash-string case classifies identically in the core and the plugin copy; the producer agrees', () => {
    for (const c of hashStrings) {
      for (const [label, parse] of [
        ['core', core.parseDistHash],
        ['marketplace plugin copy', pluginCore.parseDistHash],
      ]) {
        const result = outcome(() => parse(c.value));
        if (c.expected) {
          assert.ok(result.ok, `${label} ${c.name}: refused (${result.code || result.other})`);
          assert.equal(result.ok.value, c.expected, `${label} ${c.name}`);
        } else {
          assertCode(result, c.expectedError, `${label} ${c.name}`);
        }
      }
      assert.equal(producer.V2_DIST_HASH.test(c.value), Boolean(c.expected), `producer V2 ${c.name}`);
      assert.equal(producer.V1_DIST_HASH.test(c.value), c.expectedError === 'DIST_HASH_V1', `producer V1 ${c.name}`);
    }
  });

  check('comparison is exact: verifyDistHashString refuses a different value as DIST_HASH_MISMATCH', () => {
    const other = core.v2Placeholder('not tree-main');
    core.verifyDistHashString(TREE_MAIN, TREE_MAIN);
    assertCode(
      outcome(() => core.verifyDistHashString(other, TREE_MAIN)),
      'DIST_HASH_MISMATCH',
      'core',
    );
    assertCode(
      outcome(() => pluginCore.verifyDistHashString(other, TREE_MAIN)),
      'DIST_HASH_MISMATCH',
      'plugin copy',
    );
    // Uppercase hex is not "the same value": it is refused before any comparison.
    assertCode(
      outcome(() => core.verifyDistHashString(TREE_MAIN.toUpperCase(), TREE_MAIN)),
      'DIST_HASH_MALFORMED',
      'core',
    );
  });

  check('manifest.entry must be "dist/" + a file of the hashed set (MANIFEST_ENTRY_INVALID)', () => {
    const files = new Set(['index.js', 'lib/a.js']);
    assert.equal(core.assertManifestEntryInDist('dist/index.js', files), 'index.js');
    for (const entry of ['index.js', 'dist/missing.js', 'dist/../index.js', 'dist/.env', '', 'DIST/index.js']) {
      assertCode(
        outcome(() => core.assertManifestEntryInDist(entry, files)),
        'MANIFEST_ENTRY_INVALID',
        entry,
      );
    }
    assertCode(
      outcome(() => producer.assertManifestPointsIntoDist({ entry: 'dist/missing.js' }, files)),
      'MANIFEST_ENTRY_INVALID',
      'producer',
    );
    assertCode(
      outcome(() =>
        producer.assertManifestPointsIntoDist({ entry: 'dist/index.js', sbom: { path: 'sbom.json' } }, files),
      ),
      'MANIFEST_ENTRY_INVALID',
      'producer sbom.path',
    );
  });
}

// ---------------------------------------------------------------------------------------------
// (c) + (e) on-disk walks: core, plugin copy, producer
// ---------------------------------------------------------------------------------------------

const DISK_WALKS = [
  ['core', (dist) => core.computeDistHashDetailed(dist)],
  ['marketplace plugin copy', (dist) => pluginWalk.computeDistHashDetailed(dist)],
  ['producer', (dist) => producer.computeDistHashDetailed(dist)],
];

/** Write a plugin root: mcp-plugin.json and dist/<files>. Returns the root. */
function materialise(name, files, manifest = '{}') {
  const root = tmp(`${name.slice(0, 40)}-`);
  const dist = path.join(root, 'dist');
  fs.mkdirSync(dist);
  fs.writeFileSync(path.join(root, 'mcp-plugin.json'), manifest);
  for (const file of files) {
    const target = path.join(dist, ...file.path.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, decode(file));
  }
  return root;
}

/**
 * Whether a refused tree case can exist on a POSIX filesystem at all. A duplicate, an empty
 * segment, a "." or ".." segment, a NUL, a file that is also a directory, or a 256-byte name
 * (NAME_MAX) cannot be written; the in-memory layer above covers those.
 */
function representableOnDisk(c) {
  const paths = c.files.map((f) => f.path);
  if (new Set(paths).size !== paths.length) return false;
  for (const p of paths) {
    const segments = p.split('/');
    if (segments.some((s) => s === '' || s === '.' || s === '..' || s.includes('\0') || Buffer.byteLength(s) > 255)) {
      return false;
    }
    for (let k = 1; k < segments.length; k += 1) {
      if (paths.includes(segments.slice(0, k).join('/'))) return false;
    }
  }
  return true;
}

/** Every regular file under `dir`, so a materialised tree can be checked against its case. */
function countFiles(dir) {
  let n = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    n += entry.isDirectory() ? countFiles(path.join(dir, entry.name)) : 1;
  }
  return n;
}

function testDiskWalks() {
  const accepted = trees.filter((c) => c.expected);
  const roots = accepted.map((c) => ({ c, root: materialise(c.name, c.files) }));

  for (const [label, walk] of DISK_WALKS) {
    check(`${label}: every accepted tree, materialised on disk, walks to its value, M and counts`, () => {
      for (const { c, root } of roots) {
        const result = outcome(() => walk(path.join(root, 'dist')));
        assert.ok(result.ok, `${c.name}: refused (${result.code || result.other})`);
        assert.equal(result.ok.hash, c.expected, c.name);
        assert.equal(result.ok.canonical, c.canonical, `${c.name}: canonical`);
        assert.equal(result.ok.fileCount, c.fileCount, `${c.name}: fileCount`);
        assert.equal(result.ok.totalBytes, c.totalBytes, `${c.name}: totalBytes`);
      }
    });
  }

  check('core: walkPluginRoot (root layout, then the walk) agrees for every accepted tree', () => {
    for (const { c, root } of roots) {
      assert.equal(core.walkPluginRoot(root).hash, c.expected, c.name);
    }
  });

  // File modes are not part of the value: chmod everything 0755 and nothing may move.
  for (const { root } of roots) {
    (function chmodAll(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) chmodAll(full);
        else fs.chmodSync(full, 0o755);
      }
    })(path.join(root, 'dist'));
  }
  for (const [label, walk] of DISK_WALKS) {
    check(`${label}: every accepted tree with every file chmod 0755 still walks to the same value`, () => {
      for (const { c, root } of roots) {
        assert.equal(walk(path.join(root, 'dist')).hash, c.expected, c.name);
      }
    });
  }

  const refusedOnDisk = trees.filter((c) => c.expectedError && representableOnDisk(c));
  let skippedForCase = 0;
  const refusedRoots = [];
  for (const c of refusedOnDisk) {
    const root = materialise(c.name, c.files);
    // A case-insensitive filesystem folds A.js and a.js into one file; such a run cannot hold the case.
    if (countFiles(path.join(root, 'dist')) !== c.files.length) {
      skippedForCase += 1;
      continue;
    }
    refusedRoots.push({ c, root });
  }
  for (const [label, walk] of DISK_WALKS) {
    check(`${label}: ${refusedRoots.length} refused tree cases written to disk are refused with their code`, () => {
      assert.ok(refusedRoots.length >= 20, `only ${refusedRoots.length} refused cases were representable`);
      for (const { c, root } of refusedRoots) {
        assertCode(
          outcome(() => walk(path.join(root, 'dist'))),
          c.expectedError,
          `${label} ${c.name}`,
        );
      }
    });
  }
  if (skippedForCase)
    console.log(`  note: ${skippedForCase} case-collision case(s) not representable on this filesystem`);
}

// ---------------------------------------------------------------------------------------------
// §13.4 the disk-only cases, built in-test
// ---------------------------------------------------------------------------------------------

function testDiskOnlyCases() {
  const base = trees.find((c) => c.name === 'tree-main').files;
  const fresh = (name) => materialise(name, base);
  const dist = (root) => path.join(root, 'dist');

  /** A case: build it, then every walk named must refuse it with `code`. `rootLevel` walks the root. */
  const disk = (label, code, build, { rootLevel = false } = {}) => {
    check(`disk-only: ${label} is ${code}`, () => {
      const root = fresh(label.replace(/[^a-z0-9]+/gi, '-'));
      build(root);
      if (rootLevel) {
        assertCode(
          outcome(() => core.walkPluginRoot(root)),
          code,
          `core walkPluginRoot ${label}`,
        );
        return;
      }
      for (const [walkLabel, walk] of DISK_WALKS) {
        assertCode(
          outcome(() => walk(dist(root))),
          code,
          `${walkLabel} ${label}`,
        );
      }
      assertCode(
        outcome(() => core.walkPluginRoot(root)),
        code,
        `core walkPluginRoot ${label}`,
      );
    });
  };

  disk('a symlink in dist', 'NOT_REGULAR_FILE', (root) => {
    fs.symlinkSync('index.js', path.join(dist(root), 'link.js'));
  });
  disk('a dangling symlink in dist', 'NOT_REGULAR_FILE', (root) => {
    fs.symlinkSync('nowhere.js', path.join(dist(root), 'dangling.js'));
  });
  disk(
    'dist itself a symlink',
    'NOT_REGULAR_FILE',
    (root) => {
      const real = path.join(root, '..', `${path.basename(root)}-realdist`);
      fs.renameSync(dist(root), real);
      fs.symlinkSync(real, dist(root));
    },
    { rootLevel: true },
  );
  let haveFifo = true;
  try {
    execFileSync('mkfifo', ['--help'], { stdio: 'ignore' });
  } catch {
    haveFifo = false;
  }
  if (haveFifo) {
    disk('a FIFO in dist', 'NOT_REGULAR_FILE', (root) => {
      execFileSync('mkfifo', [path.join(dist(root), 'pipe')]);
    });
  } else {
    console.log('  note: mkfifo is unavailable here; the FIFO case did not run');
  }
  disk(
    'mcp-plugin.json a symlink',
    'NOT_REGULAR_FILE',
    (root) => {
      const real = path.join(root, '..', `${path.basename(root)}-manifest.json`);
      fs.renameSync(path.join(root, 'mcp-plugin.json'), real);
      fs.symlinkSync(real, path.join(root, 'mcp-plugin.json'));
    },
    { rootLevel: true },
  );
  disk('an empty directory under dist', 'EMPTY_DIRECTORY', (root) => {
    fs.mkdirSync(path.join(dist(root), 'lib', 'empty'));
  });
  disk(
    'README.md beside dist',
    'ENTRY_OUTSIDE_DIST',
    (root) => {
      fs.writeFileSync(path.join(root, 'README.md'), '# beside\n');
    },
    { rootLevel: true },
  );
  disk(
    'an empty assets/ beside dist',
    'ENTRY_OUTSIDE_DIST',
    (root) => {
      fs.mkdirSync(path.join(root, 'assets'));
    },
    { rootLevel: true },
  );
  disk(
    'no mcp-plugin.json',
    'MANIFEST_MISSING',
    (root) => {
      fs.rmSync(path.join(root, 'mcp-plugin.json'));
    },
    { rootLevel: true },
  );
  check('disk-only: INDEX.js beside index.js is CASE_COLLISION (where the filesystem is case-sensitive)', () => {
    const root = fresh('case');
    fs.writeFileSync(path.join(dist(root), 'INDEX.js'), 'x');
    if (countFiles(dist(root)) === base.length) {
      console.log('  note: case-insensitive filesystem; INDEX.js folded onto index.js');
      return;
    }
    for (const [walkLabel, walk] of DISK_WALKS) {
      assertCode(
        outcome(() => walk(dist(root))),
        'CASE_COLLISION',
        walkLabel,
      );
    }
  });
  disk('dist/.env', 'PATH_DOT_SEGMENT', (root) => {
    fs.writeFileSync(path.join(dist(root), '.env'), 'SECRET=1\n');
  });
  disk('a file named lib\\x.js', 'PATH_CHARSET', (root) => {
    fs.writeFileSync(path.join(dist(root), 'lib\\x.js'), 'x');
  });
  check('disk-only: a file name holding the invalid UTF-8 byte 0xE9 (read back as U+FFFD) is PATH_CHARSET', () => {
    const root = fresh('invalid-utf8');
    // A Buffer path, because no JS string encodes to that byte. Removed by the same Buffer path:
    // a recursive delete would read the name back as U+FFFD and never find it again.
    const raw = Buffer.concat([Buffer.from(`${dist(root)}/a`), Buffer.from([0xe9]), Buffer.from('.js')]);
    fs.writeFileSync(raw, 'x');
    try {
      for (const [walkLabel, walk] of DISK_WALKS) {
        assertCode(
          outcome(() => walk(dist(root))),
          'PATH_CHARSET',
          walkLabel,
        );
      }
    } finally {
      fs.rmSync(raw, { force: true });
    }
  });
  // The root-layout check decides by NAME before it lstats anything. lstat-first could not find a
  // name that reads back as U+FFFD and failed with a raw ENOENT instead of the shared code. The
  // same function guards activation (below) and the copy into the install root.
  check('disk-only: a name beside dist/ holding the invalid UTF-8 byte 0xE9 is ENTRY_OUTSIDE_DIST', () => {
    const root = fresh('invalid-utf8-root');
    const raw = Buffer.concat([Buffer.from(`${root}/R`), Buffer.from([0xe9]), Buffer.from('AD')]);
    fs.writeFileSync(raw, 'x');
    try {
      assertCode(
        outcome(() => core.walkPluginRoot(root)),
        'ENTRY_OUTSIDE_DIST',
        'core walkPluginRoot',
      );
      const manifest = JSON.parse(installManifest({ name: 'invalid-utf8-root' }, 905, TREE_MAIN));
      assertCode(
        outcome(() => verifyPluginBundle(root, manifest)),
        'ENTRY_OUTSIDE_DIST',
        'activation',
      );
    } finally {
      fs.rmSync(raw, { force: true });
    }
  });

  // FILE_CHANGED: a file that grows after the walk took its lstat size and before it is read.
  // One-shot patch of openSync: the first open of the target appends a byte with the real
  // functions, then opens. Every copy reads through the shared `fs` module object.
  for (const [walkLabel, walk] of DISK_WALKS) {
    check(`disk-only: ${walkLabel}: a file that grows between lstat and read is FILE_CHANGED`, () => {
      const root = fresh('grows');
      const target = path.join(dist(root), 'index.js');
      const realOpen = fs.openSync;
      fs.openSync = function patchedOpen(file, ...rest) {
        if (file === target) {
          fs.openSync = realOpen;
          fs.appendFileSync(target, 'grown');
        }
        return realOpen.call(fs, file, ...rest);
      };
      try {
        assertCode(
          outcome(() => walk(dist(root))),
          'FILE_CHANGED',
          walkLabel,
        );
      } finally {
        fs.openSync = realOpen;
      }
    });
  }
}

// ---------------------------------------------------------------------------------------------
// (d) archives: the classifier, the single-pass extraction and importPluginFromFile
// ---------------------------------------------------------------------------------------------

const MANIFEST_NAME = /^(?:[^/]+\/)?mcp-plugin\.json$/;

function unixAttr(file) {
  const dirFlag = file.path.endsWith('/') ? 0x10 : 0;
  return ((((file.unixMode || 0) << 16) >>> 0) | dirFlag) >>> 0;
}

/** A case as raw-zip entries, names verbatim, with `manifest` replacing the placeholder bytes. */
function rawEntries(c, manifest) {
  return c.files.map((file) => {
    const isDir = file.path.endsWith('/');
    const content = manifest !== undefined && MANIFEST_NAME.test(file.path) ? Buffer.from(manifest) : decode(file);
    return {
      name: file.path,
      content,
      method: !isDir && content.length > 0 ? 'deflate' : 'store',
      flags: /[^\x20-\x7e]/.test(file.path) ? 0x800 : 0,
      externalAttr: unixAttr(file),
    };
  });
}

/**
 * The same case written by adm-zip 0.6 itself, or null when adm-zip cannot express it: addFile
 * normalises names (so ../, a backslash or a duplicate collapse) and always sets S_IFREG/S_IFDIR
 * (so a symlink or FIFO mode cannot be written). Re-read and compared entry by entry before use.
 * adm-zip SORTS entries when it writes, so the comparison is by name, not position; the raw writer
 * is what keeps each case's own central-directory order under test.
 */
function admZipBuild(c, manifest) {
  const zip = new AdmZip();
  for (const file of c.files) {
    const content = manifest !== undefined && MANIFEST_NAME.test(file.path) ? Buffer.from(manifest) : decode(file);
    zip.addFile(file.path, content, '', file.unixMode === undefined ? undefined : file.unixMode & 0o7777);
  }
  const buffer = zip.toBuffer();
  const reread = new AdmZip(buffer);
  let entries;
  try {
    entries = reread.getEntries();
  } catch {
    return null;
  }
  if (entries.length !== c.files.length) return null;
  const written = new Map(entries.map((entry) => [entry.rawEntryName.toString('utf8'), entry]));
  for (const file of c.files) {
    const entry = written.get(file.path);
    if (!entry) return null;
    const mode = (entry.header.attr >>> 16) & 0o177777;
    if (file.unixMode !== undefined && mode !== file.unixMode) return null;
  }
  return buffer;
}

function extractWithHash(buffer, allowWrapper = true) {
  const target = tmp('extract-');
  const zip = openArchiveBounded(buffer, 'Plugin archive');
  const result = hashUtils.extractArchiveWithDistHash(zip, target, 'Plugin archive', undefined, {
    archive: buffer,
    allowWrapper,
  });
  return { result, target };
}

/**
 * No staging directory may survive an import, refused or not. The root's `.claims` directory is
 * the staging sweep's own bookkeeping and is not a staging directory, but a claim left INSIDE it
 * would be, so its contents count.
 */
function stagingEntries() {
  const root = process.env.PLUGIN_STAGING_DIR;
  if (!fs.existsSync(root)) return [];
  const claims = path.join(root, '.claims');
  return [
    ...fs.readdirSync(root).filter((name) => name !== '.claims'),
    ...(fs.existsSync(claims) ? fs.readdirSync(claims).map((name) => `.claims/${name}`) : []),
  ];
}

function installManifest(c, index, hash) {
  return JSON.stringify({
    manifestVersion: '2',
    name: `parity-${index}`,
    version: '1.0.0',
    description: `mcpod-dist-v2 parity case ${c.name}`,
    entry: 'dist/index.js',
    dist: { hash },
    capabilities: { tools: [], resources: [], prompts: [] },
  });
}

async function testArchives() {
  let viaAdmZip = 0;
  for (const [writer, build] of [
    ['raw writer', (c, manifest) => buildRawZip(rawEntries(c, manifest))],
    ['adm-zip 0.6', admZipBuild],
  ]) {
    check(`${writer}: extractArchiveWithDistHash agrees with every archive case it can express`, () => {
      for (const c of archives) {
        const buffer = build(c);
        if (!buffer) continue;
        if (writer !== 'raw writer') viaAdmZip += 1;
        const result = outcome(() => extractWithHash(buffer));
        if (c.expected) {
          assert.ok(result.ok, `${c.name}: refused (${result.code || result.other})`);
          const { result: extracted, target } = result.ok;
          assert.equal(extracted.hash, c.expected, c.name);
          assert.equal(extracted.fileCount, c.fileCount, `${c.name}: fileCount`);
          assert.equal(extracted.totalBytes, c.totalBytes, `${c.name}: totalBytes`);
          // The extracted tree is a pure function of the dist set: it walks to the same value, holds
          // nothing beside dist/, and never materialises a directory entry.
          const root = extracted.root ? path.join(target, extracted.root) : target;
          assert.equal(core.walkPluginRoot(root).hash, c.expected, `${c.name}: extracted tree walk`);
          for (const entry of c.files.filter((f) => f.path.endsWith('/'))) {
            const holdsFile = c.files.some((f) => !f.path.endsWith('/') && f.path.startsWith(entry.path));
            if (!holdsFile) {
              assert.equal(
                fs.existsSync(path.join(target, entry.path)),
                false,
                `${c.name}: ${entry.path} materialised`,
              );
            }
          }
        } else {
          assertCode(result, c.expectedError, `${writer} ${c.name}`);
        }
      }
    });
  }
  check('adm-zip 0.6 could express at least the accepted archive cases', () => {
    assert.ok(viaAdmZip >= archives.filter((c) => c.expected).length, `only ${viaAdmZip} cases`);
    console.log(
      `    (${viaAdmZip} of ${archives.length} archive cases written by adm-zip as well as by the raw writer)`,
    );
  });

  check("the marketplace's posture (no wrapper) agrees on every non-odOnly archive case", () => {
    for (const c of archives.filter((a) => !a.odOnly)) {
      const buffer = buildRawZip(rawEntries(c));
      const result = outcome(() =>
        hashUtils.classifyArchive(openArchiveBounded(buffer, 'Plugin archive'), {
          archive: buffer,
          allowWrapper: false,
        }),
      );
      if (c.expected) assert.ok(result.ok, `${c.name}: refused (${result.code || result.other})`);
      else assertCode(result, c.expectedError, c.name);
    }
  });

  await checkAsync('importPluginFromFile agrees with every archive case, and strands nothing', async () => {
    for (const [index, c] of archives.entries()) {
      const file = path.join(tmp('import-'), 'plugin.zip');
      fs.writeFileSync(file, buildRawZip(rawEntries(c, installManifest(c, index, c.expected || TREE_MAIN))));
      const result = await outcomeAsync(() => importPluginFromFile(file));
      if (c.expected) {
        assert.ok(result.ok, `${c.name}: refused (${result.code || result.other})`);
        try {
          assert.equal(core.walkPluginRoot(result.ok.extractedPath).hash, c.expected, c.name);
        } finally {
          await result.ok.cleanup();
        }
      } else {
        assertCode(result, c.expectedError, `import ${c.name}`);
      }
      assert.deepEqual(stagingEntries(), [], `${c.name}: staging left behind`);
    }
  });

  await checkAsync(
    'importPluginFromFile: a declared value that differs from the archive is DIST_HASH_MISMATCH',
    async () => {
      const c = archives.find((a) => a.name === 'archive-flat');
      const file = path.join(tmp('mismatch-'), 'plugin.zip');
      fs.writeFileSync(file, buildRawZip(rawEntries(c, installManifest(c, 0, core.v2Placeholder('wrong')))));
      assertCode(await outcomeAsync(() => importPluginFromFile(file)), 'DIST_HASH_MISMATCH', 'import');
      assert.deepEqual(stagingEntries(), []);
    },
  );
}

// ---------------------------------------------------------------------------------------------
// §13.3 raw-zip cases, built in-test
// ---------------------------------------------------------------------------------------------

function testRawZipCases() {
  const manifest = { name: 'mcp-plugin.json', content: '{}' };
  const index = { name: 'dist/index.js', content: 'module.exports = 1;\n', method: 'deflate' };
  const zipCase = (label, code, entries) => {
    check(`raw zip: ${label} is ${code}`, () => {
      const buffer = buildRawZip(entries);
      assertCode(
        outcome(() => extractWithHash(buffer)),
        code,
        label,
      );
    });
  };
  // Unicode Path extra field: id 0x7075, size, version 1, CRC of the header name, then a name.
  const unicodePath = (headerName, otherName) => {
    const name = Buffer.from(otherName, 'utf8');
    const body = Buffer.alloc(5 + name.length);
    body.writeUInt8(1, 0);
    body.writeUInt32LE(require('node:zlib').crc32(Buffer.from(headerName)) >>> 0, 1);
    name.copy(body, 5);
    const head = Buffer.alloc(4);
    head.writeUInt16LE(0x7075, 0);
    head.writeUInt16LE(body.length, 2);
    return Buffer.concat([head, body]);
  };

  zipCase('a CP437 byte 0x82 in a name, no UTF-8 flag', 'PATH_CHARSET', [
    manifest,
    index,
    {
      name: 'dist/caf?.js',
      rawName: Buffer.concat([Buffer.from('dist/caf'), Buffer.from([0x82]), Buffer.from('.js')]),
    },
  ]);
  zipCase('a UTF-8-flagged NFD name', 'PATH_CHARSET', [
    manifest,
    index,
    { name: 'dist/café.js', content: 'x', flags: 0x800 },
  ]);
  zipCase('a 0x7075 Unicode Path extra field naming a different file (central)', 'ENTRY_UNSUPPORTED', [
    manifest,
    { ...index, centralExtra: unicodePath('dist/index.js', 'dist/evil.js') },
  ]);
  zipCase('a 0x7075 Unicode Path extra field in the LOCAL header only', 'ENTRY_UNSUPPORTED', [
    manifest,
    { ...index, localExtra: unicodePath('dist/index.js', 'dist/evil.js') },
  ]);
  zipCase('the encrypted flag (bit 0) set', 'ENTRY_UNSUPPORTED', [manifest, { ...index, flags: 0x1 }]);
  zipCase('compression method 12 (bzip2)', 'ENTRY_UNSUPPORTED', [manifest, { ...index, methodId: 12 }]);
  zipCase('stored bytes altered (CRC mismatch)', 'ENTRY_CORRUPT', [
    manifest,
    { name: 'dist/index.js', content: 'module.exports = 1;\n', method: 'store', forgedCrc: 0x12345678 },
  ]);
  zipCase('the central uncompressed size reduced by 1', 'ENTRY_CORRUPT', [
    manifest,
    { ...index, forgedUncompressedSize: Buffer.byteLength(index.content) - 1 },
  ]);
}

// ---------------------------------------------------------------------------------------------
// Archives adm-zip will not list
//
// adm-zip 0.6 refuses to materialise an entry list in which two records DECODE (as UTF-8) to one
// name, before any classifier sees the archive. The shared rules judge RAW names, so the refusal
// must carry the code those rules give and name this archive's own entry. adm-zip formats its
// duplicate message once per process and repeats that first name ever after, so its text must
// never be copied into a refusal.
// ---------------------------------------------------------------------------------------------

/** The DistTreeError `fn` threw, or a failed assertion when it threw something else or nothing. */
async function refusalOf(fn, where) {
  try {
    await fn();
  } catch (error) {
    assert.equal(error && error.name, 'DistTreeError', `${where}: not a DistTreeError: ${error && error.message}`);
    return error;
  }
  assert.fail(`${where}: accepted`);
}

async function testArchivesAdmZipWillNotList() {
  const manifest = { name: 'mcp-plugin.json', content: '{}' };
  const index = { name: 'dist/index.js', content: 'module.exports = 1;\n', method: 'deflate' };
  const raw = (name) => ({ name, rawName: Buffer.from(name, 'latin1'), content: name.endsWith('/') ? '' : 'x' });

  // Each refusal site: the classifier with and without the wrapper, the single-pass extraction,
  // and importPluginFromFile over a file on disk.
  const sites = [
    [
      'classifier (no wrapper)',
      (buffer) =>
        hashUtils.classifyArchive(openArchiveBounded(buffer, 'Plugin archive'), {
          archive: buffer,
          allowWrapper: false,
        }),
    ],
    ['extractArchiveWithDistHash', (buffer) => extractWithHash(buffer)],
    [
      'importPluginFromFile',
      async (buffer) => {
        const file = path.join(tmp('unlisted-'), 'plugin.zip');
        fs.writeFileSync(file, buffer);
        await importPluginFromFile(file);
      },
    ],
  ];
  const premise = (buffer, label) =>
    assert.throws(
      () => new AdmZip(buffer).getEntries(),
      /Duplicate entry name/,
      `fixture problem: adm-zip must refuse to list ${label}, or this case no longer reaches the refusal under test`,
    );

  await checkAsync('two different duplicate archives in one process: each refusal names its own entry', async () => {
    const long = `dist/${'a'.repeat(400)}.js`;
    const duplicated = ['dist/alpha-first.js', 'dist/beta-second.js', long];
    for (const [site, run] of sites) {
      for (const name of duplicated) {
        const buffer = buildRawZip([manifest, index, { name, content: '1' }, { name, content: '2' }]);
        premise(buffer, `a duplicate ${name.slice(0, 30)}`);
        const error = await refusalOf(() => run(buffer), `${site} ${name.slice(0, 30)}`);
        assert.equal(error.code, 'DUPLICATE_ENTRY', `${site}: ${error.message}`);
        observed.add('DUPLICATE_ENTRY');
        assert.ok(
          error.message.includes(name.slice(0, 120)),
          `${site}: the refusal must name its own entry: ${error.message}`,
        );
        for (const other of duplicated.filter((candidate) => candidate !== name)) {
          assert.ok(
            !error.message.includes(other.slice(0, 40)),
            `${site}: names another archive's entry: ${error.message}`,
          );
        }
        assert.doesNotMatch(error.message, /ADM-ZIP/, `${site}: adm-zip's own text was copied: ${error.message}`);
        assert.ok(
          error.message.length < 260,
          `${site}: an entry name in a refusal must be cut short: ${error.message.length}`,
        );
      }
    }
    assert.deepEqual(stagingEntries(), [], 'staging left behind');
  });

  for (const [label, code, entries] of [
    [
      'two dist/ directory names that differ only in a byte >= 0x80 (0xC9 and 0xE9)',
      'PATH_CHARSET',
      [manifest, index, raw('dist/\xc9/'), raw('dist/\xe9/')],
    ],
    [
      'two names beside dist/ that differ only in a byte >= 0x80 (0xC9 and 0xE9)',
      'ENTRY_OUTSIDE_DIST',
      [manifest, index, raw('\xc9.txt'), raw('\xe9.txt')],
    ],
  ]) {
    await checkAsync(`raw zip: ${label} is ${code}, not DUPLICATE_ENTRY`, async () => {
      const buffer = buildRawZip(entries);
      premise(buffer, label);
      for (const [site, run] of sites) {
        const error = await refusalOf(() => run(buffer), `${site} ${label}`);
        assert.equal(error.code, code, `${site}: ${error.message}`);
        observed.add(code);
      }
      assert.deepEqual(stagingEntries(), [], 'staging left behind');
    });
  }
}

// ---------------------------------------------------------------------------------------------
// (g) a retired v1 value: install, activation, verifySignatures
// ---------------------------------------------------------------------------------------------

async function testRetiredV1() {
  const c = archives.find((a) => a.name === 'archive-flat');
  const tree = trees.find((t) => t.name === 'tree-main');
  const v1 = tree.v1;
  assert.match(v1, /^sha256:[0-9a-f]{64}$/, 'fixture problem: tree-main must carry its v1 value');

  await checkAsync('install: an archive declaring a v1 value is DIST_HASH_V1, before anything is staged', async () => {
    const file = path.join(tmp('v1-'), 'plugin.zip');
    fs.writeFileSync(file, buildRawZip(rawEntries(c, installManifest(c, 900, v1))));
    // Watch the staging root itself, not only its contents afterwards: nothing may be created.
    const created = [];
    const watcher = fs.watch(process.env.PLUGIN_STAGING_DIR, (event, name) => {
      if (fs.existsSync(path.join(process.env.PLUGIN_STAGING_DIR, String(name)))) created.push(name);
    });
    let result;
    try {
      result = await outcomeAsync(() => importPluginFromFile(file));
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 50));
      watcher.close();
    }
    assertCode(result, 'DIST_HASH_V1', 'archive install');
    assert.deepEqual(created, [], 'a staging directory was created for a v1 archive');
    assert.deepEqual(stagingEntries(), []);
  });

  await checkAsync(
    'install: the refusal says what to do, and a v1 directory install is refused the same way',
    async () => {
      const file = path.join(tmp('v1msg-'), 'plugin.zip');
      fs.writeFileSync(file, buildRawZip(rawEntries(c, installManifest(c, 901, v1))));
      await assert.rejects(
        importPluginFromFile(file),
        /DIST_HASH_V1: parity-901@1\.0\.0 declares a retired v1 dist hash.*accepts only mcpod-dist-v2; install the re-signed release from the marketplace/,
      );
      const root = materialise('v1-dir', tree.files, installManifest(c, 902, v1));
      assertCode(await outcomeAsync(() => importPluginFromFile(root)), 'DIST_HASH_V1', 'directory install');
    },
  );

  check('activation: a stored v1 manifest is DIST_HASH_V1 before the root is even walked', () => {
    // The root breaks a walk rule too (a dot-entry). The format refusal must come first, or an
    // operator would be told to fix a tree when the record is what is retired.
    const root = materialise('v1-activate', tree.files);
    fs.writeFileSync(path.join(root, 'dist', '.env'), 'x');
    const manifest = JSON.parse(installManifest(c, 903, v1));
    assertCode(
      outcome(() => verifyPluginBundle(root, manifest)),
      'DIST_HASH_V1',
      'activation',
    );
    assert.throws(() => verifyPluginBundle(root, manifest), /uninstall it and install the re-signed release/);
    // And the same root with a v2 record reaches the walk, which refuses the dot-entry.
    const v2 = JSON.parse(installManifest(c, 903, TREE_MAIN));
    assertCode(
      outcome(() => verifyPluginBundle(root, v2)),
      'PATH_DOT_SEGMENT',
      'activation walk',
    );
  });

  check('activation: manifest.entry outside the hashed set is MANIFEST_ENTRY_INVALID', () => {
    const root = materialise('entry', tree.files);
    const manifest = { ...JSON.parse(installManifest(c, 904, TREE_MAIN)), entry: 'dist/missing.js' };
    assertCode(
      outcome(() => verifyPluginBundle(root, manifest)),
      'MANIFEST_ENTRY_INVALID',
      'activation entry',
    );
  });

  check('verifySignatures: a v1 value is verified:false with DIST_HASH_V1, and no key is consulted', () => {
    const result = verifySignatures({
      dist: { hash: v1 },
      signatures: [{ alg: 'Ed25519', keyId: 'never-looked-up', signature: 'AAAA' }],
    });
    assert.equal(result.verified, false);
    assert.equal(result.code, 'DIST_HASH_V1');
    observed.add('DIST_HASH_V1');
  });
}

// ---------------------------------------------------------------------------------------------
// a signed install of archive-flat, end to end
// ---------------------------------------------------------------------------------------------

async function testSignedInstall() {
  const c = archives.find((a) => a.name === 'archive-flat');
  const tree = trees.find((t) => t.name === 'tree-main');
  const keys = crypto.generateKeyPairSync('ed25519');
  const KEY_ID = 'parity-throwaway-key';
  pluginDb.insertTrustedKey({
    id: KEY_ID,
    key_type: 'enterprise',
    algorithm: 'Ed25519',
    public_key_pem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    owner: 'dist-hash-v2 parity suite',
    enterprise_id: null,
    added_at: new Date().toISOString(),
    added_by: 'suite',
  });
  const signed = (name, payload) => {
    const manifest = JSON.parse(installManifest(c, 0, TREE_MAIN));
    manifest.name = name;
    manifest.signatures = [
      {
        alg: 'Ed25519',
        keyId: KEY_ID,
        signature: crypto.sign(null, Buffer.from(payload, 'utf8'), keys.privateKey).toString('base64'),
      },
    ];
    const file = path.join(tmp('signed-'), 'plugin.zip');
    fs.writeFileSync(file, buildRawZip(rawEntries(c, JSON.stringify(manifest))));
    return file;
  };

  await checkAsync(
    'a signature over the v2 value installs archive-flat as a verified, non-built-in plugin',
    async () => {
      const result = await pluginManager.install(signed('parity-signed', TREE_MAIN), { actor: 'parity' });
      assert.equal(result.signatureVerified, true);
      const row = pluginDb.getPlugin(result.pluginId);
      assert.equal(row.dist_hash, TREE_MAIN);
      assert.equal(Boolean(row.signature_verified), true);
      assert.equal(row.signer_key_id, KEY_ID);
      assert.equal(Boolean(row.is_builtin), false);
      // The installed root is exactly the manifest and the hashed set.
      const extraction = pluginDb.getCurrentExtraction(result.pluginId);
      assert.equal(core.walkPluginRoot(extraction.extraction_path).hash, TREE_MAIN);
      assert.deepEqual(stagingEntries(), []);
    },
  );

  await checkAsync(
    "a signature over the SAME tree's v1 string verifies nothing under v2, so the install is refused",
    async () => {
      await assert.rejects(
        pluginManager.install(signed('parity-v1-signed', tree.v1), { actor: 'parity' }),
        /^Error: Signature verification failed for plugin parity-v1-signed@1\.0\.0:/,
      );
      assert.equal(pluginDb.getPlugin('parity-v1-signed@1.0.0'), undefined);
      assert.deepEqual(stagingEntries(), []);
    },
  );
}

// ---------------------------------------------------------------------------------------------
// (e) the marketplace plugin's copy is the core, byte for byte
// ---------------------------------------------------------------------------------------------

function testPluginCopyIsTheCore() {
  check(
    'plugins/src/marketplace/src/dist-hash-v2.ts is byte-identical to src/plugins/integrity/dist-hash-v2.ts',
    () => {
      const host = fs.readFileSync(path.join(REPO, 'src/plugins/integrity/dist-hash-v2.ts'));
      const copy = fs.readFileSync(path.join(REPO, 'plugins/src/marketplace/src/dist-hash-v2.ts'));
      assert.ok(
        host.equals(copy),
        'the marketplace plugin carries its own copy of the core (rootDir ./src); refresh it with ' +
          '`cp src/plugins/integrity/dist-hash-v2.ts plugins/src/marketplace/src/dist-hash-v2.ts`',
      );
    },
  );
  check('the compiled plugin copy is the one built from that source (build:plugins ran)', () => {
    const compiled = fs.readFileSync(path.join(MARKETPLACE_DIST, 'dist-hash-v2.js'), 'utf8');
    const host = fs.readFileSync(path.join(REPO, 'dist-ts/src/plugins/integrity/dist-hash-v2.js'), 'utf8');
    const strip = (text) => text.replace(/\/\/# sourceMappingURL=.*$/m, '');
    assert.equal(strip(compiled), strip(host));
  });
}

// ---------------------------------------------------------------------------------------------
// (f) every code was exercised
// ---------------------------------------------------------------------------------------------

function testEveryCodeExercised() {
  check('every shared refusal code was asserted by at least one case above', () => {
    const missing = SPEC_CODES.filter((code) => !observed.has(code));
    assert.deepEqual(missing, [], `never asserted: ${missing.join(', ')}`);
  });
}

async function main() {
  try {
    testFixturePins();
    testCanonicalLayer();
    testDiskWalks();
    testDiskOnlyCases();
    await testArchives();
    testRawZipCases();
    await testArchivesAdmZipWillNotList();
    await testRetiredV1();
    await testSignedInstall();
    testPluginCopyIsTheCore();
    testEveryCodeExercised();
  } finally {
    fs.rmSync(WORK, { recursive: true, force: true });
  }
  if (failures > 0) {
    console.error(`FAIL test_dist_hash_v2_parity (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_dist_hash_v2_parity');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
