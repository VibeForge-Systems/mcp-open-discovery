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
//      and second implementations drift (the four dist-hash sort sites did: see "the integrity
//      hash depended on the host's locale, at four sites including the producer" in
//      docs/archive/LAUNCH_READINESS_AUDIT_2026-07.md for what that cost).
//
// The round-trip target is openapi-bridge, deliberately: its manifest holds a short array that
// prettier collapses onto one line and JSON.stringify never does, so the round trip FAILS on a
// builder that skips prettier. A fixture-premise guard below fails loudly if that manifest ever
// stops distinguishing the two layouts, because from that day this suite would pass against a
// broken builder — this repo has shipped tests that pass both ways before, and hunts them.
//
// A BUILD THAT COULD NOT RUN IS NOT A FORMATTING RESULT, and this suite used to say otherwise.
// runBlessedBuild was a bare execFileSync, byte-identical to the one in
// test_blessed_build_is_content_addressed.js, and both calls here sit inside check() — so a build
// that died was caught and printed under a label about manifests ("a rebuild against an unchanged
// tree rewrites NO manifest: Command failed: node …"), which is a verdict on the builder's output
// about a run that produced none. Measured: an exit-1 build and a SIGKILLed build produce the same
// leading sentence, and only the presence of stderr tells them apart.
//
// The build is now a PRECONDITION, classified with spawnSync — which reports the outcome as DATA
// (error / signal / status) rather than as an exception — and a failure to run is reported as
// itself, once, at the bottom of this file, naming WHICH of the two builds died. The formatting
// assertions are reached only when the build actually ran and packaged something. NOT a retry: a
// retry makes the gate slower and turns a reproducible build failure into an intermittent one. The
// build runs exactly once per phase, as it always did.
//
//
// AND THE CLASSIFIER HAD THE SAME DEFECT IT WAS WRITTEN TO FIX. It tested `result.error` BEFORE
// `result.signal`, and node reports a maxBuffer overflow as error=ENOBUFS *with* signal=SIGTERM
// (measured, node v22.22) — so a build that started, ran, and printed more than 16 MiB was
// reported as "could not be STARTED … Nothing was built, so nothing below was measured". Both
// halves false. The ENOBUFS case is now named in its own words, and "could not be STARTED" is
// qualified by the absence of a signal, which is what actually distinguishes a failed spawn from
// a killed run.
// The classifier below is verbatim the one in test_blessed_build_is_content_addressed.js. Change
// one, change both.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const SRC = path.join(REPO, 'plugins', 'src');
const BUILTIN = path.join(REPO, 'plugins', 'builtin');
const SCRIPT = path.join(REPO, 'plugins', 'scripts', 'build-blessed-plugins.js');
const TARGET = 'openapi-bridge';

let failures = 0;
// ── The blessed build is a PRECONDITION, not an assertion ──────────────────────────────
//
// BuildFailed carries the one fact the old code could not express: the build did not run, so
// nothing below was measured. check() lets it through instead of swallowing it, and the single
// handler at the bottom of this file reports it. That is the whole fix — no retry, no second
// invocation, no timeout.
class BuildFailed extends Error {
  constructor(message) {
    super(message);
    this.name = 'BuildFailed';
  }
}

function check(label, fn) {
  try {
    fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    // A build that never ran is not a verdict on THIS property. Let it out to the handler at the
    // bottom, which names it as the build failure it is. Swallowing it here is exactly how a dead
    // build got reported as a formatting failure.
    if (error instanceof BuildFailed) throw error;
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

/**
 * Last `lines` lines of a captured stream, and at most `maxChars` characters of them, so a
 * transcript stays readable in a gate log.
 *
 * THE CHARACTER CAP IS NOT COSMETIC. The one failure that reliably produces a transcript is the
 * ENOBUFS case below, where the captured stream is the full 16 MiB — and a line-only cap keeps
 * twenty lines that may be a megabyte each. A "transcript" that buries the verdict under 16 MiB of
 * stdout is the same defect as a message that names the wrong cause: the reader cannot see what
 * happened.
 */
function tail(text, lines = 20, maxChars = 4000) {
  const trimmed = (text || '').trimEnd();
  if (!trimmed) return '(nothing)';
  const parts = trimmed.split('\n');
  const kept = parts.length <= lines ? trimmed : `…\n${parts.slice(-lines).join('\n')}`;
  return kept.length <= maxChars ? kept : `…${kept.slice(-maxChars)}`;
}

function transcript(result) {
  return `\n--- build stderr (last 20 lines) ---\n${tail(result.stderr)}\n--- build stdout (last 20 lines) ---\n${tail(result.stdout)}`;
}

// The capture limit, named so the ENOBUFS message can quote the number it actually tripped over
// instead of describing it in the abstract.
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/**
 * Runs the blessed builder once and returns its stdout.
 *
 * Throws BuildFailed — never an assertion error — when the build could not be started, ran but was
 * cut off for printing too much, was killed, exited non-zero, or exited zero having packaged
 * nothing. `phase` names WHICH build died, which is what the check label used to carry, wrongly.
 *
 * WHICH BRANCH FIRES IS THE MESSAGE, so the order below is load-bearing. MEASURED on node v22.22:
 * a maxBuffer overflow comes back as `error.code === 'ENOBUFS'` AND `signal === 'SIGTERM'` AND
 * `status === null`, with stdout truncated at exactly the limit. A bare `if (result.error)` first
 * — which is what this was — therefore reported a build that started, ran, and printed 20 MB as
 * "could not be STARTED … Nothing was built, so nothing below was measured", which is false twice
 * over: it started, and it may well have rewritten bundles before it was cut off. A genuine spawn
 * failure (ENOENT, EACCES, EAGAIN) carries NO signal and no captured output; that is the
 * discriminator, and it is applied BEFORE the generic error branch rather than after it. This is
 * the same wrong-reason class the classifier itself exists to fix.
 */
function runBlessedBuild(phase) {
  const result = spawnSync(process.execPath, [SCRIPT], {
    cwd: REPO,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    // The 1 MiB default surfaces as result.error, which would read as "could not start" for a
    // build that ran and merely printed a lot. A failing build can print a stack per plugin.
    maxBuffer: MAX_BUFFER_BYTES,
  });
  if (result.error && result.error.code === 'ENOBUFS') {
    // It started, it ran, and it was killed for being loud. Saying so is the entire point.
    throw new BuildFailed(
      `the blessed build RAN during ${phase} and was then CUT OFF for printing more than ` +
        `${MAX_BUFFER_BYTES} bytes, its output capture limit — it did start, so this is NOT a failure ` +
        'to launch, but it was killed before it could finish. Nothing below was measured, and the ' +
        'bundles on disk may be half-rewritten. Find what is printing that much, or raise ' +
        `MAX_BUFFER_BYTES. The transcript below is truncated at the limit.${transcript(result)}`,
    );
  }
  if (result.error && !result.signal) {
    // Never started: ENOENT, EACCES, or EAGAIN when the box is out of process slots — which is the
    // contention shape this suite went red on. No signal and no output is what "never started"
    // looks like; an error WITH a signal is a build that ran, and falls through to the next branch.
    throw new BuildFailed(
      `the blessed build could not be STARTED for ${phase}: ${result.error.code || result.error.message}. ` +
        'Nothing was built, so nothing below was measured.',
    );
  }
  if (result.signal) {
    throw new BuildFailed(
      `the blessed build was KILLED by ${result.signal} during ${phase} — it never finished, so it ` +
        `reported nothing about any bundle.${
          result.error ? ` The runner also reported ${result.error.code || result.error.message}.` : ''
        }${transcript(result)}`,
    );
  }
  if (result.status !== 0) {
    throw new BuildFailed(
      `the blessed build EXITED ${result.status} during ${phase} — the build itself failed, and its ` +
        `own [FAIL] line below is the diagnosis.${transcript(result)}`,
    );
  }
  // [SKIP] goes to stderr (console.warn), so the scan spans both streams — but only [OK] and
  // [SAME] count as evidence that a bundle was written or content-address-skipped.
  const outcomes = `${result.stdout || ''}\n${result.stderr || ''}`;
  if (!/^\[(OK|SAME)\]/m.test(outcomes)) {
    throw new BuildFailed(
      `the blessed build exited 0 during ${phase} but PACKAGED NOTHING — not one [OK] or [SAME] line, ` +
        'so no bundle was written or content-address-skipped and there is nothing to assess. A tree ' +
        'whose plugins have not been compiled looks exactly like this: run `npm run build:plugins` ' +
        `first.${transcript(result)}`,
    );
  }
  return result.stdout;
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
    runBlessedBuild('the plain rebuild of an unchanged tree');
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

      runBlessedBuild(`the rebuild after corrupting ${TARGET}'s dist record`);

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

try {
  main();
} catch (error) {
  if (!(error instanceof BuildFailed)) throw error;
  console.error(`  BUILD FAILED: ${error.message}`);
  console.error(
    'FAIL test_blessed_manifests_stay_formatted: THE BUILD DID NOT COMPLETE — manifest formatting ' +
      'was NOT assessed. This is a failure of `node plugins/scripts/build-blessed-plugins.js` to run ' +
      'to completion, not a verdict on the manifests. The BUILD FAILED line above says which of the ' +
      'five ways it failed: "did not complete" deliberately covers BOTH a build that never started ' +
      'and one that started and was cut off, because the summary line cannot tell them apart and ' +
      'must not pretend to.',
  );
  process.exit(1);
}
