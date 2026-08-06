'use strict';

// Rebuilding an unchanged plugin must leave its bundle byte-for-byte alone.
//
// It did not. AdmZip stamps each entry with the staged file's mtime, and staging copies the tree
// fresh on every run, so an untouched plugin still produced a DIFFERENT zip every build. All
// eleven bundles then showed up modified in `git status` whenever anyone rebuilt one, and the
// habit was to revert the ten you did not mean to touch.
//
// Miss one and it rides along in a PR. Two PRs carrying the same untouched binary cannot be
// merged — git has no three-way merge for a zip. That is exactly what happened: a stray
// zabbix@1.0.0.zip in two unrelated PRs put a credential data-loss fix into CONFLICTING/DIRTY
// over a plugin it never touched.
//
// The property asserted here is the one that would have prevented it: a build against an
// already-current tree is a NO-OP. That also makes the suite a freshness check — if the committed
// bundles do not match the committed source, this fails, which is the correct answer.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const BUILTIN = path.join(REPO, 'plugins', 'builtin');
const SCRIPT = path.join(REPO, 'plugins', 'scripts', 'build-blessed-plugins.js');

let failures = 0;
function check(label, fn) {
  try {
    fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

function snapshotBundles() {
  const snapshot = new Map();
  for (const entry of fs.readdirSync(BUILTIN)) {
    if (!entry.endsWith('.zip')) continue;
    const full = path.join(BUILTIN, entry);
    snapshot.set(entry, crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
  }
  return snapshot;
}

function runBlessedBuild() {
  return execFileSync('node', [SCRIPT], { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function main() {
  assert.ok(fs.existsSync(BUILTIN), `no bundle directory at ${BUILTIN}`);

  const before = snapshotBundles();
  assert.ok(before.size >= 10, `expected the full builtin set, found ${before.size} bundles`);

  const output = runBlessedBuild();
  const after = snapshotBundles();

  check('a rebuild against an unchanged tree rewrites NOTHING', () => {
    // This assertion has TWO meanings, and both are worth failing on:
    //
    //   1. Content-addressing is broken — a bundle was rewritten with identical content. That
    //      churn is what put an unrelated binary into two PRs and made them unmergeable.
    //   2. A committed bundle is STALE — the source moved and the bundle was never rebuilt, so
    //      the build legitimately rewrites it here.
    //
    // The second is not hypothetical. `npm run build:plugins:blessed >/dev/null 2>&1` hid a
    // [FAIL] on one plugin while writeManifest had ALREADY stamped the new hash into
    // mcp-plugin.json — so a PR merged with correct source, a correct manifest, and a bundle that
    // predated the fix. Suppressing a build's output and not checking its exit code is its own
    // instance of reporting success for work that did not happen.
    const changed = [...before.keys()].filter((name) => before.get(name) !== after.get(name));
    assert.deepEqual(
      changed,
      [],
      `these bundles changed on a plain rebuild: ${changed.join(', ')}. ` +
        `Either content-addressing regressed, or these bundles are STALE and were never rebuilt ` +
        `after their source changed — run: npm run build && npm run build:plugins:blessed`,
    );
  });

  check('and it says so, rather than reporting work it did not do', () => {
    // A silent no-op is indistinguishable from a broken build. This repo has been bitten by steps
    // that reported success while doing nothing, so the skip has to be visible.
    assert.match(output, /\[SAME\]/, `expected [SAME] lines, got:\n${output}`);
    assert.match(output, /unchanged/, 'the summary must count the skips');
  });

  check('no bundle vanished or appeared', () => {
    assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort());
  });

  check('a CHANGED plugin is still rebuilt', () => {
    // The guard must not be so eager that a real change is skipped — that would ship a stale
    // bundle, which is worse than the churn this fixes.
    const target = [...before.keys()].find((name) => name.startsWith('net-utils@'));
    assert.ok(target, 'fixture: net-utils bundle must exist');
    const zipPath = path.join(BUILTIN, target);
    const saved = fs.readFileSync(zipPath);

    // A `finally` is not enough protection for deliberately corrupting a TRACKED file.
    //
    // This test writes 16 bytes of garbage over a real bundle to prove an unreadable one is
    // rebuilt rather than trusted. A finally covers a thrown error — it does NOT cover the process
    // being killed, and a timeout killed this run once already, leaving net-utils@1.0.0.zip at 16
    // bytes in the working tree. That then failed the push gate on an unrelated branch, which is a
    // confusing way to learn your test is destructive.
    //
    // Restore on exit AND on the signals a timeout or Ctrl-C actually sends. Writing the same
    // bytes twice is harmless; not writing them at all corrupts the repository.
    const restore = () => {
      try {
        if (!fs.readFileSync(zipPath).equals(saved)) fs.writeFileSync(zipPath, saved);
      } catch {
        fs.writeFileSync(zipPath, saved);
      }
    };
    process.once('exit', restore);
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.once(signal, () => {
        restore();
        process.exit(1);
      });
    }

    try {
      // Corrupt the bundle so its embedded manifest cannot be read. An unreadable bundle must be
      // REBUILT, never trusted — refusing to rebuild on the strength of something unparseable is
      // the same mistake as treating an unreadable credential store as empty.
      fs.writeFileSync(zipPath, Buffer.from('not a zip at all'));
      runBlessedBuild();
      const rebuilt = fs.readFileSync(zipPath);
      assert.notEqual(rebuilt.length, 16, 'the corrupt bundle must have been replaced');
      assert.ok(rebuilt.length > 1000, `expected a real bundle, got ${rebuilt.length} bytes`);
    } finally {
      // Restore the committed bytes exactly, so this test never dirties the working tree.
      fs.writeFileSync(zipPath, saved);
    }

    const restored = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
    assert.equal(restored, before.get(target), 'the test must leave the tree exactly as it found it');
  });

  if (failures > 0) {
    console.error(`FAIL test_blessed_build_is_content_addressed (${failures} assertion(s) failed)`);
    process.exit(1);
  }
  console.log(`PASS test_blessed_build_is_content_addressed (${before.size} bundles, rebuild is a no-op)`);
}

main();
