'use strict';

// Regression tests for the ORDER of the dist hash: unsigned byte order, at every site.
//
// THE ORIGINAL DEFECT. Every site that sorted dist-relative paths used `a.localeCompare(b)` with no
// locale argument, which resolves against the HOST's default locale. The v1 hash was a
// concatenation in sorted order, so two hosts computed different hashes for byte-identical
// content. Measured over the 11 committed builtin archives under LC_ALL in {en_US, cs_CZ, et_EE,
// tr_TR, lt_LT, lv_LV, sk_SK, th_TH, C}: bare localeCompare produced FIVE distinct digests for nine
// artifacts and SIX for memory-cmdb.
//
// THE FIRST FIX pinned an en-US collator at four sites, because byte order would have moved all
// eleven committed hashes, and moving them meant re-signing everything. It was still not a total
// order: NFC and NFD forms, control characters and zero-width joiners compare EQUAL under that
// collator, so for such names the hash depended on readdir or central-directory order. And no test
// could tell whether a newer Node's ICU tables had moved a committed value.
//
// mcpod-dist-v2 IS the re-hash and re-sign, so the order is now what it should always have been:
// ascending unsigned BYTE order of the UTF-8 path (Buffer.compare), with the shorter path first on
// a shared prefix. And the path rules refuse every non-ASCII name, so no two distinct accepted
// paths can ever compare equal. No ICU table, Node build or host locale can move a value.
//
// THERE ARE FOUR SITES in this repository: the core (src/plugins/integrity/dist-hash-v2.ts), the
// marketplace plugin's copy behind mcp_od_store_verify, the producer
// (plugins/scripts/build-blessed-plugins.js), and the archive half of the core, which shares the
// core's sort. testAllSitesOrderByBytes keeps them from forking; test_dist_hash_v2_parity.js holds
// all of them to the shared fixture, whose tree-main case is built so that byte order, the en-US
// collator order and a per-directory walk all differ.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');

const v2 = require('./helpers/dist_hash_v2.js');
const { buildRawZip } = require('./helpers/raw-zip.js');
const pluginCore = require('../plugins/src/marketplace/dist/dist-hash-v2.js');
const { computeDistHashDetailed: marketplaceHash } = require('../plugins/src/marketplace/dist/hash-utils.js');
const producer = require('../plugins/scripts/build-blessed-plugins.js');

const REPO_ROOT = path.join(__dirname, '..');
const BUILTIN_DIR = path.join(REPO_ROOT, 'plugins', 'builtin');
const SOURCE_DIR = path.join(REPO_ROOT, 'plugins', 'src');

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

/** Every distinct dist-relative path in every committed builtin: the real corpus, ~580 paths. */
function realPathCorpus() {
  const paths = new Set();
  for (const file of fs.readdirSync(BUILTIN_DIR).filter((name) => name.endsWith('.zip'))) {
    for (const entry of new AdmZip(path.join(BUILTIN_DIR, file)).getEntries()) {
      if (entry.isDirectory) continue;
      if (entry.entryName.startsWith('dist/')) paths.add(entry.entryName.slice('dist/'.length));
    }
  }
  return [...paths];
}

const byBytes = (left, right) => Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));

function codeOf(fn) {
  try {
    fn();
    return 'accepted';
  } catch (error) {
    return error && error.name === 'DistTreeError' ? error.code : `non-code error: ${error && error.message}`;
  }
}

// ---------------------------------------------------------------------------------------------
// 1. Every committed artifact hashes to its OWN manifest value.
// ---------------------------------------------------------------------------------------------

function testCommittedBuiltinsHashToTheirOwnManifest() {
  // The 11 shipped archives and their source trees are the real corpus: vendored node_modules
  // carries `LICENSE` beside `index.cjs` and `inherits.js` beside `inherits_browser.js`, the pairs
  // on which byte order and collator order disagree. Pinned against each artifact's own manifest,
  // never a shape regex, which passes on any drifted value.
  const archives = fs.readdirSync(BUILTIN_DIR).filter((file) => file.endsWith('.zip'));
  assert.equal(archives.length, 11, 'expected 11 committed builtin archives');

  for (const file of archives) {
    const bytes = fs.readFileSync(path.join(BUILTIN_DIR, file));
    const manifestEntry = new AdmZip(bytes).getEntry('mcp-plugin.json');
    assert.ok(manifestEntry, `${file}: missing mcp-plugin.json`);
    const declared = JSON.parse(manifestEntry.getData().toString('utf8')).dist.hash;
    assert.equal(
      v2.distHashOfArchive(bytes).hash,
      declared,
      `${file}: the archive's own embedded manifest hash must match what the verifier computes`,
    );
  }

  // The source trees too, which is what a directory/builtin install verifies against.
  let sources = 0;
  for (const dir of fs.readdirSync(SOURCE_DIR, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    const manifestPath = path.join(SOURCE_DIR, dir.name, 'mcp-plugin.json');
    const distDir = path.join(SOURCE_DIR, dir.name, 'dist');
    if (!fs.existsSync(manifestPath) || !fs.existsSync(distDir)) continue;
    const declared = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).dist.hash;
    assert.equal(
      v2.distHashOf(distDir),
      declared,
      `plugins/src/${dir.name}: on-disk hash must match its committed manifest`,
    );
    sources += 1;
  }
  assert.equal(sources, 11, `expected 11 committed source manifests, saw ${sources}`);

  console.log(`  ok all 11 committed archives and all ${sources} source trees hash to their own manifest values`);
}

// ---------------------------------------------------------------------------------------------
// 2. The locale matrix — the original bug's regression test, kept.
// ---------------------------------------------------------------------------------------------

const LOCALE_CHILD = `
  const path = require('node:path');
  const fs = require('node:fs');
  const repo = process.argv[1];
  const v2 = require(repo + '/testing/helpers/dist_hash_v2.js');
  const { computeDistHashDetailed } = require(repo + '/plugins/src/marketplace/dist/hash-utils.js');
  const producer = require(repo + '/plugins/scripts/build-blessed-plugins.js');
  const builtinDir = path.join(repo, 'plugins', 'builtin');
  const out = {};
  for (const file of fs.readdirSync(builtinDir).filter((f) => f.endsWith('.zip')).sort()) {
    out[file] = v2.distHashOfArchive(fs.readFileSync(path.join(builtinDir, file))).hash;
  }
  const srcDir = path.join(repo, 'plugins', 'src');
  for (const dir of fs.readdirSync(srcDir)) {
    const dist = path.join(srcDir, dir, 'dist');
    if (!fs.existsSync(dist)) continue;
    out['src:' + dir] = v2.distHashOf(dist);
    // The marketplace plugin's own copy and the producer, over the same tree.
    out['mkt:' + dir] = computeDistHashDetailed(dist).hash;
    out['prd:' + dir] = producer.computeDistHash(dist);
  }
  console.log(JSON.stringify({ locale: process.env.LC_ALL, resolved: new Intl.Collator().resolvedOptions().locale, out }));
`;

function testHashIsInvariantAcrossLocales() {
  // Byte order makes this invariant by construction. It is still measured, because "by
  // construction" is what the collator fix believed too, and because a copy that quietly went back
  // to a locale-sensitive sort would pass every single-locale test there is. lt_LT, lv_LV, sk_SK
  // and th_TH are here because they moved the v1 artifacts; th_TH moved all eleven.
  const locales = [
    'en_US.UTF-8',
    'cs_CZ.UTF-8',
    'et_EE.UTF-8',
    'tr_TR.UTF-8',
    'lt_LT.UTF-8',
    'lv_LV.UTF-8',
    'sk_SK.UTF-8',
    'th_TH.UTF-8',
    'C',
  ];

  const runs = locales.map((locale) => {
    const stdout = execFileSync(process.execPath, ['-e', LOCALE_CHILD, REPO_ROOT], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: locale, LANG: locale },
      maxBuffer: 8 * 1024 * 1024,
    });
    return JSON.parse(stdout.trim().split('\n').pop());
  });

  const keys = Object.keys(runs[0].out);
  assert.ok(keys.length >= 44, `expected at least 44 hashed artifacts, saw ${keys.length}`);

  const drifted = [];
  for (const key of keys) {
    const distinct = new Set(runs.map((run) => run.out[key]));
    if (distinct.size !== 1) {
      drifted.push(`${key}: ${distinct.size} distinct digests across ${locales.length} locales`);
    }
  }
  assert.deepEqual(drifted, [], `these hashes depend on the host locale:\n  ${drifted.join('\n  ')}`);

  // And the invariant value is the COMMITTED one, not merely a consistent one — an order that was
  // stable but wrong would satisfy the assertion above. Every site agrees on every source tree.
  for (const file of keys.filter((key) => key.endsWith('.zip'))) {
    const declared = JSON.parse(
      new AdmZip(path.join(BUILTIN_DIR, file)).getEntry('mcp-plugin.json').getData().toString('utf8'),
    ).dist.hash;
    assert.equal(runs[0].out[file], declared, `${file}: the locale-invariant value must be the COMMITTED value`);
  }
  for (const key of keys.filter((k) => k.startsWith('src:'))) {
    const dir = key.slice('src:'.length);
    assert.equal(runs[0].out[`mkt:${dir}`], runs[0].out[key], `${dir}: the marketplace copy must agree with the core`);
    assert.equal(runs[0].out[`prd:${dir}`], runs[0].out[key], `${dir}: the producer must agree with the core`);
  }

  console.log(`  ok ${keys.length} artifacts hash identically across ${locales.length} locales, at every site`);
}

function testTheCommittedValuesFollowByteOrderNotTheCollator() {
  // What used to be pinned here was the opposite claim: that byte order moved all eleven committed
  // v1 hashes, so it must not be adopted. Under v2 it has been adopted, and the committed values
  // were re-hashed with it. Pin the new fact the same way: on the real corpus the two orders really
  // do differ, and the committed values are the byte-ordered ones.
  const collator = new Intl.Collator('en-US');
  let ordersDiffer = 0;
  for (const file of fs.readdirSync(BUILTIN_DIR).filter((name) => name.endsWith('.zip'))) {
    const zip = new AdmZip(path.join(BUILTIN_DIR, file));
    const declared = JSON.parse(zip.getEntry('mcp-plugin.json').getData().toString('utf8')).dist.hash;
    const files = zip
      .getEntries()
      .filter((entry) => !entry.isDirectory && entry.entryName.startsWith('dist/'))
      .map((entry) => ({ path: entry.entryName.slice('dist/'.length), content: entry.getData() }));
    const names = files.map((file) => file.path);
    if (JSON.stringify([...names].sort(byBytes)) !== JSON.stringify([...names].sort(collator.compare)))
      ordersDiffer += 1;

    // Rebuild M by hand in COLLATOR order: it must NOT give the committed value. In byte order it must.
    const canonicalIn = (order) => {
      let text = `${v2.DIST_HASH_TAG}\n`;
      for (const file of [...files].sort(order)) {
        text += `${crypto.createHash('sha256').update(file.content).digest('hex')} ${file.content.length} ${file.path}\n`;
      }
      return `${v2.DIST_HASH_PREFIX}${crypto.createHash('sha256').update(text).digest('hex')}`;
    };
    assert.equal(
      canonicalIn((l, r) => byBytes(l.path, r.path)),
      declared,
      `${file}: byte order must give the committed value`,
    );
    assert.notEqual(
      canonicalIn((l, r) => collator.compare(l.path, r.path)),
      declared,
      `${file}: the en-US collator order must NOT give the committed value`,
    );
  }
  assert.equal(ordersDiffer, 11, `the two orders must differ on every real archive; they differed on ${ordersDiffer}`);
  console.log('  ok the committed values are byte-ordered; the en-US collator order gives none of them');
}

// ---------------------------------------------------------------------------------------------
// 3. Every site orders by bytes. This is what stops the producer/verifier split recurring.
// ---------------------------------------------------------------------------------------------

/** Source text with comments removed, so a sentence ABOUT a forbidden call is not mistaken for one. */
function codeOnly(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(?<!:)\/\/[^\n]*/g, ' ');
}

function testAllSitesOrderByBytes() {
  const corpus = realPathCorpus();
  assert.ok(corpus.length > 500, `the real corpus must be substantial, saw ${corpus.length}`);
  const expected = [...corpus].sort(byBytes);

  // Each implementation's OWN canonical order, read off the records it emits, over the real corpus.
  const empty = corpus.map((p) => ({ path: p, content: Buffer.alloc(0) }));
  for (const [label, hashFiles] of [
    ['core', v2.hashDistFiles],
    ['marketplace plugin copy', pluginCore.hashDistFiles],
    ['producer', producer.hashDistFiles],
  ]) {
    assert.deepEqual(
      hashFiles(empty).records.map((record) => record.path),
      expected,
      `${label} must order the real corpus by unsigned bytes`,
    );
  }
  assert.deepEqual([...corpus].sort(v2.compareDistPathBytes), expected, 'compareDistPathBytes is Buffer.compare');

  // No site may sort through a collator or normalise a name. This catches a future site added by
  // copy-paste from the old code, in the code rather than in its comments.
  for (const [label, file] of [
    ['core', 'src/plugins/integrity/dist-hash-v2.ts'],
    ['core collectors', 'src/plugins/integrity/hash-utils.ts'],
    ['producer', 'plugins/scripts/build-blessed-plugins.js'],
    ['marketplace copy', 'plugins/src/marketplace/src/dist-hash-v2.ts'],
    ['marketplace walk', 'plugins/src/marketplace/src/hash-utils.ts'],
  ]) {
    const code = codeOnly(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'));
    for (const forbidden of [/\.localeCompare\(/, /Intl\.Collator/, /\.normalize\(/, /\.toLowerCase\(/]) {
      assert.equal(forbidden.test(code), false, `${label} (${file}) uses ${forbidden}`);
    }
  }
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'src/plugins/integrity/path-order.ts')), false);

  console.log(
    `  ok every site orders the real ${corpus.length}-path corpus by bytes; no collator or normalize() remains`,
  );
}

function testEverySiteRefusesADotEntry() {
  // The marketplace copy and the producer used to SKIP dot-entries while the core INCLUDED them,
  // so the first plugin to ship a `.keep` would have hashed differently at different sites. Under
  // v2 no valid tree contains one: every site refuses it (PATH_DOT_SEGMENT), so skip-versus-include
  // can never diverge again. Refusing, not skipping, is load-bearing: a skipping verifier hashes a
  // tree that lacks `.keep` while `.keep` sits on disk, where require() can reach it.
  for (const dir of fs.readdirSync(SOURCE_DIR, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    const distDir = path.join(SOURCE_DIR, dir.name, 'dist');
    if (!fs.existsSync(distDir)) continue;
    assert.equal(
      marketplaceHash(distDir).hash,
      v2.distHashOf(distDir),
      `plugins/src/${dir.name}: mcp_od_store_verify must agree with the core hasher`,
    );
  }

  const fixture = tempDir('mcpod-dotfile-');
  const distDir = path.join(fixture, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(distDir, '.keep'), '');
  for (const [label, walk] of [
    ['core', () => v2.computeDistHash(distDir)],
    ['marketplace copy', () => marketplaceHash(distDir)],
    ['producer', () => producer.computeDistHashDetailed(distDir)],
    [
      'archive classifier',
      () =>
        v2.distHashOfArchive(
          buildRawZip([
            { name: 'mcp-plugin.json', content: '{}' },
            { name: 'dist/index.js', content: 'module.exports = 1;\n' },
            { name: 'dist/.keep', content: '' },
          ]),
        ),
    ],
  ]) {
    assert.equal(codeOf(walk), 'PATH_DOT_SEGMENT', `${label} must refuse dist/.keep`);
  }

  // Only a PRODUCER may prune, because it constructs the tree: pruneStagingTree removes the
  // dot-entry from a staging copy, logs it, and the refusing walk then accepts what is left.
  const log = console.log;
  const logged = [];
  console.log = (line) => logged.push(String(line));
  let removed;
  try {
    removed = producer.pruneStagingTree(distDir, 'fixture');
  } finally {
    console.log = log;
  }
  assert.deepEqual(removed, ['.keep']);
  assert.deepEqual(logged, ['[PRUNE] fixture: dist/.keep']);
  assert.equal(
    producer.computeDistHash(distDir),
    v2.distHashOfFiles([{ path: 'index.js', content: 'module.exports = 1;\n' }]),
  );

  console.log(
    '  ok every site agrees on every real dist and refuses dist/.keep; only the producer prunes it, and says so',
  );
}

// ---------------------------------------------------------------------------------------------
// 4. The comparator's ordering contract, and that it IS a total order.
// ---------------------------------------------------------------------------------------------

function testComparatorContract() {
  // The pairs on which byte order and the retired collator disagree, pinned in the new direction.
  assert.ok(v2.compareDistPathBytes('LICENSE', 'index.cjs') < 0, "case: 'L' (0x4C) sorts before 'i' (0x69)");
  assert.ok(v2.compareDistPathBytes('inherits.js', 'inherits_browser.js') < 0, "punctuation: '.' sorts before '_'");
  assert.ok(v2.compareDistPathBytes('a', 'a-b') < 0, 'the shorter path wins on a shared prefix');
  assert.ok(v2.compareDistPathBytes('lib/a.js', 'lib/a/index.js') < 0, "'.' (0x2E) sorts before '/' (0x2F)");
  assert.equal(v2.compareDistPathBytes('same.js', 'same.js'), 0, 'a path must compare equal to itself');

  // A total order over the real corpus, shuffled — a comparator that is not antisymmetric or not
  // transitive makes Array.sort's output depend on input order, which would make the hash depend on
  // filesystem enumeration order. And on DISTINCT accepted paths it never answers 0, which is what
  // the collator got wrong.
  const corpus = realPathCorpus();
  for (const [left, right] of corpus.slice(0, 400).flatMap((a, i) => corpus.slice(i + 1, i + 6).map((b) => [a, b]))) {
    const forward = Math.sign(v2.compareDistPathBytes(left, right));
    const backward = Math.sign(v2.compareDistPathBytes(right, left));
    assert.equal(forward, -backward, `antisymmetry violated for ${left} vs ${right}`);
    assert.notEqual(forward, 0, `distinct paths compared equal: ${left} vs ${right}`);
  }

  const shuffled = [...corpus];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  assert.deepEqual(
    [...shuffled].sort(v2.compareDistPathBytes),
    [...corpus].sort(v2.compareDistPathBytes),
    'sorting must not depend on input order — the hash would then depend on readdir order',
  );

  console.log(
    `  ok byte order pins case, punctuation and prefixes, and is a total order over ${corpus.length} real paths`,
  );
}

// ---------------------------------------------------------------------------------------------

function main() {
  testCommittedBuiltinsHashToTheirOwnManifest();
  testHashIsInvariantAcrossLocales();
  testTheCommittedValuesFollowByteOrderNotTheCollator();
  testAllSitesOrderByBytes();
  testEverySiteRefusesADotEntry();
  testComparatorContract();

  console.log('PASS test_dist_hash_path_order');
}

try {
  main();
  cleanup();
} catch (error) {
  cleanup();
  console.error(error);
  process.exit(1);
}
