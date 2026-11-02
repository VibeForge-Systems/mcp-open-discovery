'use strict';

// A `mirrors:` VALUE NAMES A CI JOB, AND NOTHING CHECKED THAT THE JOB EXISTS.
//
// `.vibeforge/gates.yaml` annotates checks with `mirrors: .github/workflows/ci.yml — <job> job`,
// and `.vibeforge/gate.sh` prints that string to an operator as `provenance:` under `--explain`.
// It is the answer to "what else verifies this?", which makes it exactly the kind of string a
// person acts on.
//
// Two of them named `build-test`. That job was renamed to `merge-bar` on 2026-07-29 (4408410) and
// the annotations were never updated, so the bar cited a nonexistent job for a blocking check for
// 68 commits. Nothing caught it because nothing looked: a grep of testing/ for `mirrors` before
// this file returned nothing.
//
// WHAT THIS PINS, AND DELIBERATELY NOTHING MORE: that a job named in an annotation is a real key
// under `jobs:` in ci.yml. It asserts nothing about whether GitHub Actions is enabled, whether the
// job ever ran, or what any `why:` prose says. Those are all true-today/false-tomorrow facts and
// pinning them is how a check becomes the next thing to rot. This one stays green when Actions
// comes back and red the moment an annotation points at a job that is not there — which is the
// only failure it exists to catch.
//
// It weakens no existing check and reads two files.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const MANIFEST = path.join(REPO_ROOT, '.vibeforge', 'gates.yaml');
const WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml');

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${name}\n       ${error.message}`);
  }
}

/** Every job key declared under `jobs:` in ci.yml. */
function declaredJobs(workflowText) {
  const lines = workflowText.split('\n');
  const start = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  if (start === -1) return [];
  const names = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break; // dedented out of the jobs block
    const match = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (match) names.push(match[1]);
  }
  return names;
}

/** Every ci.yml job name cited by a `mirrors:` annotation, with the line it sits on. */
function citedJobs(manifestText) {
  const cited = [];
  manifestText.split('\n').forEach((line, index) => {
    if (!/mirrors:/.test(line)) return;
    if (!line.includes('.github/workflows/ci.yml')) return;
    const match = /[—-]\s*([A-Za-z0-9_-]+)\s+job\b/.exec(line);
    if (match) cited.push({ job: match[1], line: index + 1, text: line.trim() });
  });
  return cited;
}

console.log('gate annotations name CI jobs that exist');

const manifestText = fs.readFileSync(MANIFEST, 'utf8');
const workflowText = fs.readFileSync(WORKFLOW, 'utf8');
const jobs = declaredJobs(workflowText);
const cited = citedJobs(manifestText);

// CONTROLS FIRST. Both parsers can return an empty list, and an empty list makes the real
// assertion below pass while measuring nothing — the decorative version of this file. If either
// of these fires, the parser broke, not the annotations.
check('CONTROL: ci.yml declares at least one job, so the job set is not vacuously empty', () => {
  assert.ok(
    jobs.length > 0,
    `parsed no job keys out of ${WORKFLOW} — the jobs: block parser is broken, not the manifest`,
  );
});

check('CONTROL: the manifest cites at least one ci.yml job, so there is something to check', () => {
  assert.ok(
    cited.length > 0,
    'parsed no ci.yml job citations out of gates.yaml. Either every `mirrors:` annotation was ' +
      'removed, or the annotation wording changed and this parser no longer recognises it — ' +
      'both mean this suite has silently stopped checking anything.',
  );
});

check('CONTROL: a name that is not a job is not reported as one', () => {
  // Proves membership actually discriminates. Without it, a jobs list containing every string
  // would satisfy the real assertion.
  assert.ok(!jobs.includes('build-test'), 'ci.yml unexpectedly declares a job named build-test');
});

check('every ci.yml job named by a gates.yaml annotation exists in ci.yml', () => {
  const wrong = cited.filter((entry) => !jobs.includes(entry.job));
  assert.deepEqual(
    wrong.map((entry) => `gates.yaml:${entry.line} names "${entry.job}"`),
    [],
    `gates.yaml annotates a check with a CI job that does not exist. ` +
      `ci.yml declares: ${jobs.join(', ')}. gate.sh prints these to an operator as provenance, ` +
      `so a wrong name is a wrong answer to "what else verifies this?".\n` +
      wrong.map((entry) => `  gates.yaml:${entry.line}  ${entry.text}`).join('\n'),
  );
});

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall checks passed');
