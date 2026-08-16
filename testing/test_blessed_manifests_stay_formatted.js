'use strict';

// The blessed builder must never un-format a manifest the format gate just required to be clean.
//
// Sibling suite test_blessed_build_is_content_addressed.js pins this property for the BUNDLES:
// a rebuild against an unchanged tree is a no-op. The manifests were not covered, and the gap
// bit the night the format gate was promoted to blocking: writeManifest rewrote all eleven
// plugins/src/*/mcp-plugin.json on EVERY build, in JSON.stringify's layout — no final newline,
// and short arrays always expanded — which is not prettier's layout. So a plain
// `npm run build:plugins:blessed`, or any test suite that invokes it, re-introduced prettier
// drift into a tree that had just been normalised, and the blocking format check went red over
// a build that changed nothing.
//
// Two properties, asserted separately:
//
//   1. A rebuild against an unchanged tree rewrites NO manifest — byte-for-byte, same bar the
//      bundles are held to.
//   2. When a manifest legitimately IS rewritten (its dist record moved), the bytes that land
//      are prettier-clean. Proven as a round trip: corrupt one committed record, rebuild, and
//      require the file to come back BYTE-IDENTICAL to the committed prettier-formatted form.
//      The builder achieves this by running prettier over what it writes, not by imitating
//      prettier's layout by hand — a hand imitation is a second implementation of the style,
//      and second implementations drift (see the four-sort-sites note in
//      src/plugins/integrity/path-order.ts for what that costs).
//
// The round-trip target is openapi-bridge, deliberately: its manifest holds a short array that
// prettier collapses onto one line and JSON.stringify never does, so the round trip FAILS on a
// builder that skips prettier. A fixture-premise guard below fails loudly if that manifest ever
// stops distinguishing the two layouts, because from that day this suite would pass against a
// broken builder — this repo has shipped tests that pass both ways before, and hunts them.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const SRC = path.join(REPO, 'plugins', 'src');
const BUILTIN = path.join(REPO, 'plugins', 'builtin');
const SCRIPT = path.join(REPO, 'plugins', 'scripts', 'build-blessed-plugins.js');
const TARGET = 'openapi-bridge';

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

function manifestPaths() {
  return fs
    .readdirSync(SRC)
    .filter((dir) => fs.existsSync(path.join(SRC, dir, 'mcp-plugin.json')))
    .map((dir) => path.join(SRC, dir, 'mcp-plugin.json'))
    .sort();
}

function snapshot(paths) {
  return new Map(paths.map((p) => [p, fs.readFileSync(p)]));
}

function snapshotBundles() {
  return new Map(
    fs
      .readdirSync(BUILTIN)
      .filter((entry) => entry.endsWith('.zip'))
      .map((entry) => [entry, fs.readFileSync(path.join(BUILTIN, entry))]),
  );
}

function runBlessedBuild() {
  return execFileSync('node', [SCRIPT], { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function main() {
  const paths = manifestPaths();
  assert.ok(paths.length >= 10, `expected the full builtin manifest set, found ${paths.length}`);

  const targetPath = path.join(SRC, TARGET, 'mcp-plugin.json');
  assert.ok(fs.existsSync(targetPath), `fixture: ${TARGET} manifest must exist`);
  assert.ok(
    fs.existsSync(path.join(SRC, TARGET, 'dist')),
    `fixture: ${TARGET} must be built (run npm run build:plugins) — without dist/ the builder skips it and this suite proves nothing`,
  );

  const before = snapshot(paths);
  const bundlesBefore = snapshotBundles();

  // Fixture premise: the target manifest must be a file where prettier's layout and bare
  // JSON.stringify's disagree. If they ever converge, the round trip below passes even against
  // a builder that writes bare JSON.stringify — pick a new target rather than keep a vacuous test.
  const parsedTarget = JSON.parse(before.get(targetPath).toString('utf8'));
  assert.notEqual(
    JSON.stringify(parsedTarget, null, 2) + '\n',
    before.get(targetPath).toString('utf8'),
    `fixture premise broken: ${TARGET}'s manifest no longer distinguishes prettier layout from JSON.stringify layout; retarget this suite`,
  );

  check('a rebuild against an unchanged tree rewrites NO manifest', () => {
    runBlessedBuild();
    const changed = paths.filter((p) => !fs.readFileSync(p).equals(before.get(p)));
    assert.deepEqual(
      changed.map((p) => path.relative(REPO, p)),
      [],
      'these manifests changed on a plain rebuild — the builder is fighting the format gate',
    );
  });

  check('a refreshed record comes back prettier-clean, byte-identical to the committed form', () => {
    // Deliberately corrupting a TRACKED file: restore on exit AND on the signals a timeout or
    // Ctrl-C actually sends, for the reason documented at the corrupt-bundle check in
    // test_blessed_build_is_content_addressed.js — a killed run once left a 16-byte tracked zip
    // behind and failed the push gate on an unrelated branch.
    const saved = before.get(targetPath);
    const restore = () => {
      try {
        if (!fs.readFileSync(targetPath).equals(saved)) fs.writeFileSync(targetPath, saved);
      } catch {
        fs.writeFileSync(targetPath, saved);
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
      const corrupted = {
        ...parsedTarget,
        dist: { ...(parsedTarget.dist || {}), hash: 'sha256:' + '0'.repeat(64) },
      };
      fs.writeFileSync(targetPath, JSON.stringify(corrupted, null, 2) + '\n');

      runBlessedBuild();

      const rebuilt = fs.readFileSync(targetPath);
      assert.ok(
        rebuilt.equals(saved),
        `the rewritten ${TARGET} manifest is not byte-identical to its committed prettier-clean form — ` +
          'the builder rewrote a stale record without producing prettier output',
      );
    } finally {
      restore();
    }
  });

  check('neither run rewrote any bundle', () => {
    // Both runs above must be bundle no-ops: the first tree is unchanged, and the corrupt-record
    // run recomputes the CORRECT manifest before packaging, so content-addressing must skip the
    // zip. A suite that dirties tracked binaries is this repo's documented nightmare.
    const bundlesAfter = snapshotBundles();
    const changed = [...bundlesBefore.keys()].filter(
      (name) => !bundlesAfter.has(name) || !bundlesAfter.get(name).equals(bundlesBefore.get(name)),
    );
    assert.deepEqual(changed, [], 'these bundles changed during a manifest-only exercise');
  });

  if (failures > 0) {
    console.error(`FAIL test_blessed_manifests_stay_formatted (${failures} assertion(s) failed)`);
    process.exit(1);
  }
  console.log(`PASS test_blessed_manifests_stay_formatted (${paths.length} manifests, rebuild preserves formatting)`);
}

main();
