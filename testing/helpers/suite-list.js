'use strict';

// The policy suite lists, as data.
//
// WHY THIS EXISTS. Each `test:policy:<group>` script used to be one enormous
// single-line `&&` chain in package.json, so EVERY branch that added a suite
// edited the SAME line. Git merges line by line: N branches touching one line
// produce N-1 conflicts, always, whatever the merge order. Measured on the
// night of 2026-08-11 — #67/#70/#73 all landed on `test:policy:contract` and
// #68/#71 both on `test:policy:integrity`: four manual resolutions, each one a
// chance to silently drop a suite, because a shorter command string is still a
// valid one. PR #65 split one line into five, which divided the collision rate
// and did not change its nature.
//
// The lists now live in testing/suites/<group>.txt, one suite per line, and
// .gitattributes marks those files `merge=union` so git takes BOTH sides of a
// conflicting hunk instead of writing markers. Two branches appending different
// suites therefore merge clean, with both suites kept. Measured, because
// one-suite-per-line ALONE does not fix it: two branches appending different
// lines to the end of an ordinary text file still conflict.
//
// The union driver has two consequences worth knowing:
//   * A removal on one side, inside a hunk the other side also touched, comes
//     back. That is fail-safe here — the suite keeps running — but it means a
//     deliberate removal must be re-checked after a merge.
//   * Both sides adding the SAME suite can leave it listed twice. readSuiteList
//     rejects duplicates loudly rather than running a suite twice.
//
// This module is the single reader. Both the runner (testing/run-suites.js) and
// the `security-suites-wired` gate check in .vibeforge/gates.yaml go through it,
// so what the gate believes will run is what actually runs.

const fs = require('node:fs');
const path = require('node:path');

// testing/ — helpers/ lives one level down. The "root" everywhere below is this
// directory: suite lists are at <root>/suites/<group>.txt and the suites they
// name are at <root>/<suite>.
const TESTING_DIR = path.dirname(__dirname);

// A list entry is a bare filename in <root>. No directory separators: a list is
// not a place to reach out of the test directory from.
const SUITE_NAME = /^[A-Za-z0-9._-]+\.js$/;

const SUITE_LIST_DIR = 'suites';

function suiteListPath(group, root = TESTING_DIR) {
  return path.join(root, SUITE_LIST_DIR, `${group}.txt`);
}

// Returns the suite filenames for one group, in the order they are listed.
// Throws — with the offending file and line — rather than returning something
// partial, because a quietly shortened list is the failure this whole shape
// exists to prevent.
function readSuiteList(group, root = TESTING_DIR) {
  const file = suiteListPath(group, root);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new Error(`no suite list for group "${group}": expected ${file}`, { cause: error });
    }
    throw error;
  }

  const suites = [];
  const firstSeenAt = new Map();
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i].trim();
    const lineno = i + 1;
    if (text === '' || text.startsWith('#')) {
      continue;
    }
    if (!SUITE_NAME.test(text)) {
      throw new Error(
        `${file}:${lineno}: "${text}" is not a suite filename. A line is blank, a whole-line ` +
          '# comment, or exactly one filename like test_thing.js — no path, no trailing comment.',
      );
    }
    if (firstSeenAt.has(text)) {
      throw new Error(
        `${file}:${lineno}: ${text} is listed twice (first at line ${firstSeenAt.get(text)}). ` +
          'A union merge can duplicate a line when two branches add the same suite — delete one.',
      );
    }
    firstSeenAt.set(text, lineno);
    suites.push(text);
  }

  if (suites.length === 0) {
    throw new Error(`${file} lists no suites; a group that runs nothing should be deleted, not emptied`);
  }
  return suites;
}

// Every group that has a list file, sorted. Used by the tests to check that the
// files on disk and the scripts in package.json agree.
function suiteGroups(root = TESTING_DIR) {
  const dir = path.join(root, SUITE_LIST_DIR);
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.txt'))
    .map((name) => name.slice(0, -'.txt'.length))
    .sort();
}

// What an npm script actually runs, as a Set of suite filenames.
//
// Follows three things, transitively: `npm run <other-script>` references, suite
// names written inline in a script body (`node testing/test_x.js`, the old
// shape — still resolved so a partial migration cannot read as missing), and
// `run-suites.js <group>`, which is expanded through readSuiteList above.
function resolveSuitesForScript(pkg, scriptName, root = TESTING_DIR) {
  const scripts = (pkg && pkg.scripts) || {};
  const found = new Set();
  const visited = new Set();

  // Cycles cannot happen in practice, but a self-referential script would
  // otherwise hang the commit gate.
  const walk = (name) => {
    if (visited.has(name)) {
      return;
    }
    visited.add(name);
    const body = scripts[name] || '';

    for (const match of body.matchAll(/run-suites\.js\s+([\w:-]+)/g)) {
      for (const suite of readSuiteList(match[1], root)) {
        found.add(suite);
      }
    }
    for (const match of body.matchAll(/testing\/([A-Za-z0-9._-]+\.js)/g)) {
      // The runner itself is not a suite.
      if (match[1] !== 'run-suites.js') {
        found.add(match[1]);
      }
    }
    for (const match of body.matchAll(/npm run ([\w:-]+)/g)) {
      walk(match[1]);
    }
  };

  walk(scriptName);
  return found;
}

module.exports = {
  SUITE_LIST_DIR,
  SUITE_NAME,
  TESTING_DIR,
  readSuiteList,
  resolveSuitesForScript,
  suiteGroups,
  suiteListPath,
};
