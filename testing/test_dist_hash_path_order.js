'use strict';

// Regression tests for the LOCALE-DEPENDENT dist hash.
//
// THE DEFECT. Every site that sorts dist-relative paths used `a.localeCompare(b)` with no locale
// argument, which resolves against the HOST's default locale. The dist hash is a concatenation in
// sorted order, so two hosts computed different hashes for byte-identical content. Measured over
// the 11 committed builtin archives under LC_ALL in {en_US, cs_CZ, et_EE, tr_TR, lt_LT, lv_LV,
// sk_SK, th_TH, C}: bare localeCompare produced FIVE distinct digests for nine artifacts and SIX
// for memory-cmdb. A verifier on a Czech or Estonian host rejects a plugin an American host
// published, and mcp_od_store_verify reports an integrity failure on a plugin that is fine.
//
// WHY PINNING AND NOT BYTE-WISE. Byte-wise is the obvious dependency-free answer and is the one
// option that is NOT safe: it moves all 11 committed hashes. Not because of exotic scripts —
// because of CASE. Vendored node_modules carries `LICENSE` beside `index.cjs`; ICU collates
// case-insensitively at primary strength so `index.cjs` sorts first, byte-wise puts `LICENSE`
// first ('L' = 0x4C < 'i' = 0x69). testByteWiseWouldHaveBrokenEverything below pins that as a
// measured fact rather than a claim, so nobody "simplifies" this back.
//
// THERE ARE FOUR SORT SITES, not three. The fourth is a second, independent copy of the hashing
// code shipped inside the marketplace plugin, backing mcp_od_store_verify. Fixing three would have
// left that tool reporting false failures. testAllFourSitesAgree is what keeps them from forking.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');

const { comparePluginPaths } = require('../dist-ts/src/plugins/integrity/path-order.js');
const { computeDistHash, computeDistHashFromZip } = require('../dist-ts/src/plugins/integrity/hash-utils.js');
const { computeDistHashDetailed: marketplaceHash } = require('../plugins/src/marketplace/dist/hash-utils.js');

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

/** Every dist-relative path in every committed builtin: the real corpus, ~7,000 entries. */
function realPathCorpus() {
  const paths = new Set();
  for (const file of fs.readdirSync(BUILTIN_DIR).filter((name) => name.endsWith('.zip'))) {
    for (const entry of new AdmZip(path.join(BUILTIN_DIR, file)).getEntries()) {
      if (entry.isDirectory) continue;
      const match = entry.entryName.match(/(?:^|\/)dist\/(.*)$/);
      if (match) paths.add(match[1]);
    }
  }
  return [...paths];
}

// ---------------------------------------------------------------------------------------------
// 1. THE PROOF OF ZERO BLAST RADIUS: every committed artifact hashes to its OWN manifest value.
// ---------------------------------------------------------------------------------------------

function testCommittedBuiltinsHashToTheirOwnManifest() {
  // NOTHING PINNED THE REAL ARTIFACTS BEFORE THIS. test_integrity_dist_hash's GOLDEN_DIST_HASH
  // covers a 5-file synthetic fixture whose names were deliberately chosen so byte order and
  // locale order agree — i.e. chosen to dodge exactly this bug. The 11 shipped archives, whose
  // names include the `LICENSE`/`index.cjs` case pairs that actually diverge, were asserted only
  // against a shape regex (`/^sha256:[a-f0-9]{64}$/`), which passes on any drifted value.
  //
  // This is the test that makes "the comparator change is a no-op" provable instead of asserted.
  // It pins those digests on whatever node runs it, and that is only the local bar's 22 — so it is
  // NOT an ICU-drift detector for node 24; a collation-table change arriving with a newer Node is
  // measured by nothing. See the NOT COVERED block at the top of .vibeforge/gates.yaml.
  const archives = fs.readdirSync(BUILTIN_DIR).filter((file) => file.endsWith('.zip'));
  assert.equal(archives.length, 11, 'expected 11 committed builtin archives');

  for (const file of archives) {
    const zip = new AdmZip(path.join(BUILTIN_DIR, file));
    const manifestEntry = zip.getEntry('mcp-plugin.json');
    assert.ok(manifestEntry, `${file}: missing mcp-plugin.json`);
    const declared = JSON.parse(manifestEntry.getData().toString('utf8')).dist.hash;
    const computed = computeDistHashFromZip(zip);
    assert.equal(
      computed,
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
      computeDistHash(distDir).hash,
      declared,
      `plugins/src/${dir.name}: on-disk hash must match its committed manifest`,
    );
    sources += 1;
  }
  assert.equal(sources, 11, `expected 11 committed source manifests, saw ${sources}`);

  console.log(`  ok all 11 committed archives and all ${sources} source trees hash to their own manifest values`);
}

// ---------------------------------------------------------------------------------------------
// 2. The locale matrix — the actual bug's regression test.
// ---------------------------------------------------------------------------------------------

const LOCALE_CHILD = `
  const path = require('node:path');
  const fs = require('node:fs');
  const repo = process.argv[1];
  const AdmZip = require(repo + '/node_modules/adm-zip');
  const { computeDistHashFromZip, computeDistHash } = require(repo + '/dist-ts/src/plugins/integrity/hash-utils.js');
  const { computeDistHashDetailed } = require(repo + '/plugins/src/marketplace/dist/hash-utils.js');
  const builtinDir = path.join(repo, 'plugins', 'builtin');
  const out = {};
  for (const file of fs.readdirSync(builtinDir).filter((f) => f.endsWith('.zip')).sort()) {
    out[file] = computeDistHashFromZip(new AdmZip(path.join(builtinDir, file)));
  }
  const srcDir = path.join(repo, 'plugins', 'src');
  for (const dir of fs.readdirSync(srcDir)) {
    const dist = path.join(srcDir, dir, 'dist');
    if (!fs.existsSync(dist)) continue;
    out['src:' + dir] = computeDistHash(dist).hash;
    // The FOURTH site, the marketplace plugin's own copy, over the same tree.
    out['mkt:' + dir] = 'sha256:' + computeDistHashDetailed(dist).hashHex;
  }
  console.log(JSON.stringify({ locale: process.env.LC_ALL, resolved: new Intl.Collator().resolvedOptions().locale, out }));
`;

function testHashIsInvariantAcrossLocales() {
  // The brief named cs/et/tr. That under-tests: measured, lt_LT, lv_LV, sk_SK and th_TH move the
  // artifacts too, and th_TH moved all eleven.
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
  assert.ok(keys.length >= 33, `expected at least 33 hashed artifacts, saw ${keys.length}`);

  const drifted = [];
  for (const key of keys) {
    const distinct = new Set(runs.map((run) => run.out[key]));
    if (distinct.size !== 1) {
      drifted.push(`${key}: ${distinct.size} distinct digests across ${locales.length} locales`);
    }
  }
  assert.deepEqual(drifted, [], `these hashes still depend on the host locale:\n  ${drifted.join('\n  ')}`);

  // And the invariant value is the COMMITTED one, not merely a consistent one — a comparator that
  // was stable but wrong would satisfy the assertion above.
  for (const file of Object.keys(runs[0].out).filter((key) => key.endsWith('.zip'))) {
    const declared = JSON.parse(
      new AdmZip(path.join(BUILTIN_DIR, file)).getEntry('mcp-plugin.json').getData().toString('utf8'),
    ).dist.hash;
    assert.equal(runs[0].out[file], declared, `${file}: the locale-invariant value must be the COMMITTED value`);
  }

  console.log(
    `  ok ${keys.length} artifacts hash identically across ${locales.length} locales (was 5-6 distinct digests each)`,
  );
}

function testByteWiseWouldHaveBrokenEverything() {
  // Pinned as a measured fact so the "obvious simplification" cannot be made silently. Byte-wise
  // moves ALL ELEVEN committed archives; the pinned collator moves none.
  const byteWise = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
  const distMarker = /(?:^|\/)dist\//;

  let moved = 0;
  for (const file of fs.readdirSync(BUILTIN_DIR).filter((name) => name.endsWith('.zip'))) {
    const zip = new AdmZip(path.join(BUILTIN_DIR, file));
    const declared = JSON.parse(zip.getEntry('mcp-plugin.json').getData().toString('utf8')).dist.hash;
    const files = zip
      .getEntries()
      .filter((entry) => !entry.isDirectory && distMarker.test(entry.entryName))
      .map((entry) => ({ rel: entry.entryName.match(/(?:^|\/)dist\/(.*)$/)[1], entry }))
      .sort((l, r) => byteWise(l.rel, r.rel));
    const hash = crypto.createHash('sha256');
    for (const item of files) {
      hash.update(item.rel);
      hash.update('\n');
      hash.update(item.entry.getData());
    }
    if (`sha256:${hash.digest('hex')}` !== declared) moved += 1;
  }

  assert.equal(moved, 11, `byte-wise ordering must move all 11 committed hashes; it moved ${moved}`);
  console.log(
    '  ok byte-wise ordering is confirmed to move ALL 11 committed hashes — it is not the safe option it looks like',
  );
}

// ---------------------------------------------------------------------------------------------
// 3. All FOUR sort sites agree. This is what stops the producer/verifier split recurring.
// ---------------------------------------------------------------------------------------------

function testAllFourSitesAgree() {
  const corpus = realPathCorpus();
  assert.ok(corpus.length > 500, `the real corpus must be substantial, saw ${corpus.length}`);

  // Site 1+2: src/plugins/integrity/path-order.ts (backs both hash-utils sort sites).
  const canonical = [...corpus].sort(comparePluginPaths);

  // Site 3: the PRODUCER, plugins/scripts/build-blessed-plugins.js. Read the collator out of the
  // real file rather than restating it, so a change there is what this test sees.
  const producerSource = fs.readFileSync(
    path.join(REPO_ROOT, 'plugins', 'scripts', 'build-blessed-plugins.js'),
    'utf8',
  );
  const producerTag = producerSource.match(/const PATH_COLLATOR = new Intl\.Collator\('([^']+)'\)/);
  assert.ok(producerTag, 'the producer must construct an explicitly-tagged collator');
  const producerSorted = [...corpus].sort(new Intl.Collator(producerTag[1]).compare);

  // Site 4: the marketplace plugin's own copy, which backs mcp_od_store_verify.
  const marketplaceSource = fs.readFileSync(
    path.join(REPO_ROOT, 'plugins', 'src', 'marketplace', 'src', 'hash-utils.ts'),
    'utf8',
  );
  const marketplaceTag = marketplaceSource.match(/const PATH_COLLATOR = new Intl\.Collator\('([^']+)'\)/);
  assert.ok(marketplaceTag, 'the marketplace plugin must construct an explicitly-tagged collator');
  const marketplaceSorted = [...corpus].sort(new Intl.Collator(marketplaceTag[1]).compare);

  assert.deepEqual(producerSorted, canonical, 'the PRODUCER must order real paths exactly as the verifier does');
  assert.deepEqual(
    marketplaceSorted,
    canonical,
    'mcp_od_store_verify must order real paths exactly as the verifier does',
  );

  // No site may use a bare, host-dependent localeCompare. This is the assertion that catches a
  // future site added by copy-paste from the old code.
  for (const [label, file] of [
    ['core hash-utils', 'src/plugins/integrity/hash-utils.ts'],
    ['producer', 'plugins/scripts/build-blessed-plugins.js'],
    ['marketplace hash-utils', 'plugins/src/marketplace/src/hash-utils.ts'],
  ]) {
    const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    const bare = text.match(/\.localeCompare\(/g);
    assert.equal(bare, null, `${label} (${file}) still contains a host-locale-dependent localeCompare()`);
  }

  console.log(
    `  ok all four sort sites order the real ${corpus.length}-path corpus identically; no bare localeCompare remains`,
  );
}

function testMarketplaceCopyMatchesTheCore() {
  // The two implementations must produce the same DIGEST, not merely the same order — the
  // marketplace copy also skips dotfiles where the core does not, which is a separate recorded
  // defect (`producer-verifier-dotfile-divergence`). Assert equality on trees WITHOUT dotfiles,
  // which is every real dist, and assert the divergence explicitly so it cannot be forgotten.
  for (const dir of fs.readdirSync(SOURCE_DIR, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    const distDir = path.join(SOURCE_DIR, dir.name, 'dist');
    if (!fs.existsSync(distDir)) continue;
    assert.equal(
      `sha256:${marketplaceHash(distDir).hashHex}`,
      computeDistHash(distDir).hash,
      `plugins/src/${dir.name}: mcp_od_store_verify must agree with the core hasher`,
    );
  }

  // The KNOWN divergence, pinned rather than left latent: a dist containing a dotfile hashes
  // differently in the two implementations, so the first plugin to ship a `.keep` fails import
  // with no useful message. Recorded as `producer-verifier-dotfile-divergence` in
  // docs/archive/LAUNCH_READINESS_AUDIT_2026-07.md, and the "Bundle Layout" rules in
  // docs/PLUGIN_AUTHORING.md tell authors not to ship a dotfile; asserted here so closing it turns
  // this red and forces that rule to be updated.
  const fixture = tempDir('mcpod-dotfile-');
  fs.mkdirSync(path.join(fixture, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(fixture, 'dist', 'index.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(fixture, 'dist', '.keep'), '');
  const core = computeDistHash(path.join(fixture, 'dist')).hash;
  const marketplace = `sha256:${marketplaceHash(path.join(fixture, 'dist')).hashHex}`;
  assert.notEqual(
    core,
    marketplace,
    'the dotfile divergence appears to be CLOSED — update the dotfile rule under "Bundle Layout" in docs/PLUGIN_AUTHORING.md and delete this assertion',
  );

  console.log(
    '  ok marketplace copy agrees with the core on every real dist; the dotfile divergence is pinned as still open',
  );
}

// ---------------------------------------------------------------------------------------------
// 4. The comparator's ordering contract, and that it IS an ordering.
// ---------------------------------------------------------------------------------------------

function testComparatorContract() {
  // The two pairs that decide the committed hashes. If either flips, all 11 move.
  assert.ok(comparePluginPaths('index.cjs', 'LICENSE') < 0, 'case: index.cjs must sort before LICENSE');
  assert.ok(comparePluginPaths('inherits_browser.js', 'inherits.js') < 0, "punctuation: '_' must sort before '.'");
  assert.equal(comparePluginPaths('same.js', 'same.js'), 0, 'a path must compare equal to itself');

  // A total order, over the real corpus, shuffled — because a comparator that is not
  // antisymmetric or not transitive makes Array.sort's output depend on input order, which would
  // make the hash depend on filesystem enumeration order.
  const corpus = realPathCorpus();
  for (const [left, right] of corpus.slice(0, 400).flatMap((a, i) => corpus.slice(i + 1, i + 6).map((b) => [a, b]))) {
    const forward = Math.sign(comparePluginPaths(left, right));
    const backward = Math.sign(comparePluginPaths(right, left));
    assert.equal(forward, -backward, `antisymmetry violated for ${left} vs ${right}`);
  }

  const shuffled = [...corpus];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  assert.deepEqual(
    [...shuffled].sort(comparePluginPaths),
    [...corpus].sort(comparePluginPaths),
    'sorting must not depend on input order — the hash would then depend on readdir order',
  );

  console.log(`  ok comparator pins case + punctuation and is a total order over ${corpus.length} real paths`);
}

// ---------------------------------------------------------------------------------------------

function main() {
  testCommittedBuiltinsHashToTheirOwnManifest();
  testHashIsInvariantAcrossLocales();
  testByteWiseWouldHaveBrokenEverything();
  testAllFourSitesAgree();
  testMarketplaceCopyMatchesTheCore();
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
