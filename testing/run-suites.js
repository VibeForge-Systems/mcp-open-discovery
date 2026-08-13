#!/usr/bin/env node
'use strict';

// Runs one group of the policy suite.
//
//   node testing/run-suites.js <group> [--root <dir>]
//
// The group's suites are listed one per line in testing/suites/<group>.txt.
// See testing/helpers/suite-list.js for why they live in a file instead of on a
// single package.json line.
//
// THIS REPLACES AN `&&` CHAIN AND MUST BEHAVE LIKE ONE. `sh -c 'a && b && c'`
// runs the suites in order, stops at the first failure, and exits with the
// status of the command that failed — including 128+N when a child is killed by
// signal N. npm reports that number as its own exit code, and .vibeforge/gate.sh
// keys off it. All three properties are preserved here and asserted by
// testing/test_policy_suite_lists.js; changing any of them changes what a red
// gate means.
//
// --root is for that test: it points the runner at a throwaway tree laid out
// like testing/ (suites/<group>.txt beside the suite files), so the ordering,
// stop-at-first-failure and exit-code behaviour can be driven end to end with
// fixtures instead of the real 52 suites.

const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { readSuiteList, TESTING_DIR } = require('./helpers/suite-list.js');

// `sh` reports a signal-killed child as 128 + the signal number, and so must we.
function statusForSignal(signal) {
  const number = os.constants.signals[signal];
  return typeof number === 'number' ? 128 + number : 1;
}

function parseArgs(argv) {
  let group = null;
  let root = TESTING_DIR;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      root = argv[i + 1];
      if (!root) {
        throw new Error('--root needs a directory');
      }
      i += 1;
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown option ${arg}`);
    } else if (group === null) {
      group = arg;
    } else {
      throw new Error(`unexpected argument ${arg} (one group at a time)`);
    }
  }
  if (group === null) {
    throw new Error('usage: node testing/run-suites.js <group> [--root <dir>]');
  }
  return { group, root };
}

// Runs suites in order, stopping at the first failure.
// Returns { status, ran, failed } — `ran` is what was actually started, which is
// how the stop-at-first-failure behaviour is asserted.
function runSuites(suites, root) {
  const ran = [];
  for (const suite of suites) {
    ran.push(suite);
    const result = spawnSync(process.execPath, [path.join(root, suite)], { stdio: 'inherit' });
    if (result.error) {
      console.error(`could not start ${suite}: ${result.error.message}`);
      return { status: 1, ran, failed: suite };
    }
    if (result.signal) {
      return { status: statusForSignal(result.signal), ran, failed: suite };
    }
    if (result.status !== 0) {
      return { status: result.status, ran, failed: suite };
    }
  }
  return { status: 0, ran, failed: null };
}

function main(argv) {
  let group;
  let root;
  let suites;
  try {
    ({ group, root } = parseArgs(argv));
    suites = readSuiteList(group, root);
  } catch (error) {
    console.error(`run-suites: ${error instanceof Error ? error.message : error}`);
    return 1;
  }

  console.log(`run-suites: ${group} — ${suites.length} suite(s)`);
  const { status, ran, failed } = runSuites(suites, root);
  if (failed !== null) {
    console.error(
      `\nrun-suites: ${group} FAILED at ${failed} (exit ${status}); ` +
        `${suites.length - ran.length} later suite(s) not run`,
    );
  } else {
    console.log(`run-suites: ${group} — ${suites.length} suite(s) passed`);
  }
  return status;
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = { main, parseArgs, runSuites, statusForSignal };
