#!/usr/bin/env node
'use strict';

// Runs one group of the policy suite.
//
//   node testing/run-suites.js <group> [--root <dir>] [--fail-fast]
//
// The group's suites are listed one per line in testing/suites/<group>.txt.
// See testing/helpers/suite-list.js for why they live in a file instead of on a
// single package.json line.
//
// IT RUNS EVERY LISTED SUITE, AND IT USED TO STOP AT THE FIRST FAILURE. It
// replaced an `&&` chain and copied that chain's behaviour, which cost more than
// it was worth. Take `test_sandbox_child_ipc.js`, the 5th of the sandbox group's
// 20 suites: HAD it failed, the run would have stopped there, and with
// test:policy also chaining its five groups with `&&`, 27 of the 92 policy
// suites would have run and 65 would not — 50 of those 65 in groups that never
// started, so nothing printed about them at all. One red suite hiding the state
// of 70% of the bar.
//
// That is a DERIVATION from the group sizes, not an incident: child_ipc passes.
// The suite positions and totals are measured with readSuiteList over
// testing/suites/*.txt rather than counted by eye, and the arithmetic follows
// from them for whichever suite happens to fail first.
//
// So the run no longer stops. Three properties are preserved and asserted by
// testing/test_policy_suite_lists.js:
//   * suites run in the ORDER the list gives;
//   * every failure is NAMED in a consolidated block at the end of the group;
//   * the exit STATUS is the FIRST failing suite's own — including 128+N when a
//     child is killed by signal N, which is what `sh` would have reported.
//
// The status is the first failure's, not the last, because that is the honest
// one: it is the failure a developer triages first, and it does not change as
// later suites are added. Nothing downstream reads the VALUE. npm does carry it
// faithfully (measured: a script exiting 42 makes `npm run` exit 42; a child
// killed by SIGTERM makes it exit 143), but .vibeforge/gate.sh:338-346 branches
// only on `rc -eq 0`, and .vibeforge/hooks/pre-push exits with gate.sh's own rc.
// An earlier version of this comment claimed gate.sh "keys off" 128+N; it does
// not, and never did.
//
// --fail-fast (or VF_FAIL_FAST=1) restores the old stop-at-first-failure
// behaviour for a developer bisecting one suite. It is not the default: the
// default is the one the merge bar needs, which is to report everything.
//
// --root is for the test: it points the runner at a throwaway tree laid out like
// testing/ (suites/<group>.txt beside the suite files), so the ordering, the
// run-past-a-failure behaviour and the exit code can be driven end to end with
// fixtures instead of by failing one of the 92 real suites on purpose.

const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { readSuiteList, TESTING_DIR } = require('./helpers/suite-list.js');

// `sh` reports a signal-killed child as 128 + the signal number, and so must we.
function statusForSignal(signal) {
  const number = os.constants.signals[signal];
  return typeof number === 'number' ? 128 + number : 1;
}

function parseArgs(argv, env = process.env) {
  let group = null;
  let root = TESTING_DIR;
  let failFast = env.VF_FAIL_FAST === '1';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      root = argv[i + 1];
      if (!root) {
        throw new Error('--root needs a directory');
      }
      i += 1;
    } else if (arg === '--fail-fast') {
      failFast = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown option ${arg}`);
    } else if (group === null) {
      group = arg;
    } else {
      throw new Error(`unexpected argument ${arg} (one group at a time)`);
    }
  }
  if (group === null) {
    throw new Error('usage: node testing/run-suites.js <group> [--root <dir>] [--fail-fast]');
  }
  return { group, root, failFast };
}

// Runs every suite in order, collecting failures rather than returning at the
// first one. Returns { status, ran, failed, failures }:
//   * `ran` is what was actually started — how "it did not stop" is asserted,
//     and under --fail-fast how "it did stop" is asserted;
//   * `failures` is every failed suite with its own status, in run order;
//   * `status`/`failed` are the FIRST failure's, which is what the process exits
//     with and what the report leads on.
function runSuites(suites, root, { failFast = false } = {}) {
  const ran = [];
  const failures = [];
  for (const suite of suites) {
    ran.push(suite);
    const result = spawnSync(process.execPath, [path.join(root, suite)], { stdio: 'inherit' });

    let status = 0;
    if (result.error) {
      console.error(`could not start ${suite}: ${result.error.message}`);
      status = 1;
    } else if (result.signal) {
      status = statusForSignal(result.signal);
    } else if (result.status !== 0) {
      status = result.status;
    }

    if (status !== 0) {
      failures.push({ suite, status });
      if (failFast) {
        break;
      }
    }
  }
  return {
    status: failures.length > 0 ? failures[0].status : 0,
    ran,
    failed: failures.length > 0 ? failures[0].suite : null,
    failures,
  };
}

function main(argv, env = process.env) {
  let group;
  let root;
  let failFast;
  let suites;
  try {
    ({ group, root, failFast } = parseArgs(argv, env));
    suites = readSuiteList(group, root);
  } catch (error) {
    console.error(`run-suites: ${error instanceof Error ? error.message : error}`);
    return 1;
  }

  console.log(`run-suites: ${group} — ${suites.length} suite(s)${failFast ? ' (fail-fast)' : ''}`);
  const { status, ran, failed, failures } = runSuites(suites, root, { failFast });

  if (failures.length === 0) {
    console.log(`run-suites: ${group} — ${suites.length} suite(s) passed`);
    return status;
  }

  // One block, naming every suite that failed. The names are the point: a count
  // alone is what made a red run unreadable.
  const report = [
    '',
    `run-suites: ${group} — ${failures.length} of ${suites.length} suite(s) FAILED:`,
    ...failures.map((failure) => `  ${failure.suite} (exit ${failure.status})`),
  ];
  const notRun = suites.length - ran.length;
  if (notRun > 0) {
    report.push(`  (--fail-fast: ${notRun} later suite(s) not run, so this list may be incomplete)`);
  }
  report.push(`run-suites: ${group} exiting ${status} — first failure: ${failed}`);
  console.error(report.join('\n'));
  return status;
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = { main, parseArgs, runSuites, statusForSignal };
