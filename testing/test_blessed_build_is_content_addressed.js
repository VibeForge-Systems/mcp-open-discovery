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
//
// A BUILD THAT COULD NOT RUN IS NOT A CONTENT-ADDRESSING RESULT, and this suite used to say
// otherwise. runBlessedBuild was a bare execFileSync. Measured: a builder that exits 1 and a
// builder killed by SIGKILL both surface as the same sentence — `Command failed: node
// plugins/scripts/build-blessed-plugins.js` — and only the presence of stderr tells them apart.
// Worse, the first call sat outside check(), so a dead build produced an uncaught stack and no
// verdict line at all; run-suites.js reports a failed suite by NAME and exit code, so the whole
// event read off the merge bar as "blessed build is content addressed: FAILED". It went red that
// way inside the push gate on 2026-09-04 under CPU contention and passed standalone immediately
// after.
//
// So the build is now a PRECONDITION, classified with spawnSync — which reports the outcome as
// DATA (error / signal / status) rather than as an exception — and a failure to run is reported as
// itself, once, at the bottom of this file. The content-addressing assertions below are reached
// only when the build actually ran and packaged something.
//
// NOT A RETRY. A retry makes the gate slower and turns a reproducible build failure into an
// intermittent one, which is the opposite of a signal. The build runs exactly once per phase, as
// it always did.
//
//
// AND THE CLASSIFIER HAD THE SAME DEFECT IT WAS WRITTEN TO FIX. It tested `result.error` BEFORE
// `result.signal`, and node reports a maxBuffer overflow as error=ENOBUFS *with* signal=SIGTERM
// (measured, node v22.22) — so a build that started, ran, and printed more than 16 MiB was
// reported as "could not be STARTED … Nothing was built, so nothing below was measured". Both
// halves false. The ENOBUFS case is now named in its own words, and "could not be STARTED" is
// qualified by the absence of a signal, which is what actually distinguishes a failed spawn from
// a killed run.
// testing/test_blessed_manifests_stay_formatted.js drives the same builder and carries this same
// classifier, verbatim. Change one, change both.
//
// A BUNDLE THAT VENDORS A NATIVE ADDON CAN ONLY BE REPRODUCED ON THE ABI IT WAS BLESSED FOR. memory-cmdb
// ships better-sqlite3's .node, `npm ci` on Node 24 installs a different one than on Node 22, and CI
// is Node 24, so this suite failed on every CI run for a bundle nobody had touched. The builder now
// records the target (build.nativeAddons) and, on another target, proves everything but the binary
// unchanged instead of rewriting it. The last three checks pin that from both sides, on whatever
// Node runs this, by making the committed bundle claim an ABI no Node has.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const AdmZip = require('adm-zip');

const REPO = path.resolve(__dirname, '..');
const BUILTIN = path.join(REPO, 'plugins', 'builtin');
const SCRIPT = path.join(REPO, 'plugins', 'scripts', 'build-blessed-plugins.js');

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
    // build got reported as a content-addressing failure.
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

/** The builder run once, its outcome returned as data — for the runs that are EXPECTED to fail. */
function runBlessedBuildRaw(args = []) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: MAX_BUFFER_BYTES,
  });
}

/**
 * Run fn with a committed bundle temporarily rewritten by `mutate(zip, manifest)`, and put the
 * committed bytes back afterwards — on a throw, on exit, and on the signals a timeout sends, for the
 * reason spelled out in 'a CHANGED plugin is still rebuilt' below.
 */
function withTamperedBundle(zipName, mutate, fn) {
  const zipPath = path.join(BUILTIN, zipName);
  const saved = fs.readFileSync(zipPath);
  const restore = () => {
    try {
      if (!fs.readFileSync(zipPath).equals(saved)) fs.writeFileSync(zipPath, saved);
    } catch {
      fs.writeFileSync(zipPath, saved);
    }
  };
  process.once('exit', restore);
  const onSignal = () => {
    restore();
    process.exit(1);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, onSignal);
  try {
    const zip = new AdmZip(zipPath);
    const manifest = JSON.parse(zip.getEntry('mcp-plugin.json').getData().toString('utf8'));
    mutate(zip, manifest);
    zip.updateFile('mcp-plugin.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
    zip.writeZip(zipPath);
    const tampered = fs.readFileSync(zipPath);
    return fn({ zipPath, tampered });
  } finally {
    restore();
    process.removeListener('exit', restore);
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.removeListener(signal, onSignal);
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

function main() {
  assert.ok(fs.existsSync(BUILTIN), `no bundle directory at ${BUILTIN}`);

  const before = snapshotBundles();
  assert.ok(before.size >= 10, `expected the full builtin set, found ${before.size} bundles`);

  const output = runBlessedBuild('the plain rebuild of an unchanged tree');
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
    //
    // A THIRD meaning used to hide in here and no longer can: "the build did not run". That is
    // classified before this check is reached and reported in its own words — see runBlessedBuild
    // above, which checks the exit status the paragraph above complains about nobody checking.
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

  // On a Node whose ABI differs from a bundle's blessed one, the check above held for everything in
  // that bundle EXCEPT its native binary. Say so, so a green run here is not read as more than it is.
  for (const line of output.split('\n').filter((text) => /was not compared/.test(text))) {
    console.log(`  note ${line.replace(/^\[SAME\]\s*/, '')}`);
  }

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
      runBlessedBuild('the rebuild after corrupting a bundle');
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

  // ── A bundle blessed for another native target ─────────────────────────────────────
  const nativeBundle = [...before.keys()].find((name) => name.startsWith('memory-cmdb@'));
  const claimAbi = (abi) => (zip, manifest) => {
    assert.ok(manifest.build && manifest.build.nativeAddons, `${nativeBundle} records no native target`);
    manifest.build.nativeAddons.abi = abi;
  };

  check('the bundle that vendors a native addon records the target it was blessed for', () => {
    assert.ok(nativeBundle, 'fixture: the memory-cmdb bundle must exist');
    const manifest = JSON.parse(new AdmZip(path.join(BUILTIN, nativeBundle)).getEntry('mcp-plugin.json').getData());
    const record = manifest.build && manifest.build.nativeAddons;
    assert.ok(record, 'build.nativeAddons is missing');
    assert.match(String(record.abi), /^\d+$/);
    assert.ok(record.platform && record.arch, 'platform and arch must be recorded');
    assert.deepEqual(record.files, ['dist/node_modules/better-sqlite3/build/Release/better_sqlite3.node']);
    // And no bundle without one claims a target: the record means "this bundle is ABI-bound".
    for (const name of before.keys()) {
      if (name === nativeBundle) continue;
      const other = JSON.parse(new AdmZip(path.join(BUILTIN, name)).getEntry('mcp-plugin.json').getData());
      assert.equal(other.build && other.build.nativeAddons, undefined, `${name} claims a native target`);
    }
  });

  check('on another ABI, an unchanged native bundle is verified apart from its binary and NOT rewritten', () => {
    withTamperedBundle(nativeBundle, claimAbi('0'), ({ zipPath, tampered }) => {
      const result = runBlessedBuildRaw();
      assert.equal(result.status, 0, `the build failed:${transcript(result)}`);
      assert.ok(fs.readFileSync(zipPath).equals(tampered), `${nativeBundle} was rewritten for the wrong target`);
      assert.match(
        result.stdout,
        new RegExp(`\\[SAME\\] ${nativeBundle.replace('.', '\\.')}.*blessed for node ABI 0 .*was not compared`),
        `the build must say what it did not compare:${transcript(result)}`,
      );
    });
  });

  check('on another ABI, a native bundle that is stale in ANY other byte is refused, not rewritten', () => {
    const staleIndex = (zip, manifest) => {
      claimAbi('0')(zip, manifest);
      const entry = zip.getEntry('dist/index.js');
      zip.updateFile('dist/index.js', Buffer.concat([entry.getData(), Buffer.from('\n// stale\n')]));
    };
    withTamperedBundle(nativeBundle, staleIndex, ({ zipPath, tampered }) => {
      const result = runBlessedBuildRaw();
      assert.equal(result.status, 1, `a stale bundle on the wrong ABI must fail the build:${transcript(result)}`);
      assert.match(result.stderr, /\[FAIL\] memory-cmdb: .*dist\/index\.js.*blessed for node ABI 0 /);
      assert.match(result.stderr, /--rebless-native-abi/, 'the refusal must name the deliberate way out');
      assert.ok(fs.readFileSync(zipPath).equals(tampered), `${nativeBundle} was rewritten for the wrong target`);
    });
  });

  check('--rebless-native-abi moves a native bundle to this target deliberately', () => {
    withTamperedBundle(nativeBundle, claimAbi('0'), ({ zipPath }) => {
      const result = runBlessedBuildRaw(['--rebless-native-abi']);
      assert.equal(result.status, 0, `the deliberate re-bless failed:${transcript(result)}`);
      const manifest = JSON.parse(new AdmZip(zipPath).getEntry('mcp-plugin.json').getData());
      assert.equal(manifest.build.nativeAddons.abi, process.versions.modules);
    });
    assert.equal(
      crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(BUILTIN, nativeBundle)))
        .digest('hex'),
      before.get(nativeBundle),
      'the test must leave the tree exactly as it found it',
    );
  });

  if (failures > 0) {
    console.error(`FAIL test_blessed_build_is_content_addressed (${failures} assertion(s) failed)`);
    process.exit(1);
  }
  console.log(`PASS test_blessed_build_is_content_addressed (${before.size} bundles, rebuild is a no-op)`);
}

try {
  main();
} catch (error) {
  if (!(error instanceof BuildFailed)) throw error;
  console.error(`  BUILD FAILED: ${error.message}`);
  console.error(
    'FAIL test_blessed_build_is_content_addressed: THE BUILD DID NOT COMPLETE — content addressing ' +
      'was NOT assessed. This is a failure of `node plugins/scripts/build-blessed-plugins.js` to run ' +
      'to completion, not a verdict on the bundles. The BUILD FAILED line above says which of the ' +
      'five ways it failed: "did not complete" deliberately covers BOTH a build that never started ' +
      'and one that started and was cut off, because the summary line cannot tell them apart and ' +
      'must not pretend to.',
  );
  process.exit(1);
}
