'use strict';

// A SUITE THAT STOPS RUNNING MUST NOT LOOK LIKE A SUITE THAT PASSED.
//
// THE FAILURE THIS EXISTS FOR, MEASURED RATHER THAN IMAGINED. `run-suites.js` decides pass or fail
// from the child's EXIT CODE and nothing else — deliberately, because it replaced an `&&` chain and
// has to behave like one. That is a complete answer only while "exited 0" and "finished" are the
// same event. They are not. Node exits 0 the moment its event loop has nothing ref'd left to do,
// even in the middle of an `await`, and it prints nothing when it does.
//
// It happened here. `SandboxSupervisor` unrefs the sandbox child and all three of its stdio sockets
// so a contained process can never hold the host open. A REQUEST survives that, because the SDK's
// per-request timeout is a ref'd timer; a CLOSE does not, because every timer in
// `StdioClientTransport`'s close ladder is unreffed. So `test_sandbox_supervisor.js` began exiting
// silently inside `await supervisor.stop()` after its tenth check — the config-change restart, the
// replay-after-restart and BOTH halves of the §3.5 crash contract stopped running — and the group
// went on reporting 13/13 passed for weeks of edits, because the process exited 0.
//
// Four checks disappearing from a gated suite is not a smaller problem than four checks failing. It
// is a larger one: a failure is reported and a disappearance is not.
//
// HOW TO USE IT. Call `expectCompletion('test_x')` at the TOP of the suite, and call the returned
// `done()` on the line where the suite has genuinely finished — after its own PASS line, or after
// it has decided to exit non-zero. Anything that ends the process before `done()` — an early exit,
// a drained loop, an unhandled rejection that Node reports and then exits on — turns into a
// non-zero exit that names the suite.
//
// WHY AN `exit` HANDLER AND NOT A REF'D TIMER. A keepalive timer would MASK the defect: the suite
// would run to the end and nobody would learn that the code under test cannot hold its own loop
// open. This changes nothing about how the suite runs; it only refuses to call an early exit a
// pass.

/**
 * Arm the guard. Returns `done()`, which disarms it.
 *
 * Idempotent: calling `done()` twice is harmless, and a suite that never arms is unaffected.
 */
function expectCompletion(suiteName) {
  let finished = false;
  process.on('exit', (code) => {
    if (finished) {
      return;
    }
    // A suite that has ALREADY decided to fail keeps its own exit code; the point here is that a
    // silent zero must never be mistaken for a pass.
    console.error(
      `FAIL ${suiteName} (the process ended before the suite finished — ` +
        'exit code ' +
        String(code) +
        '. Something awaited a promise nothing ref-counted keeps alive, so checks after that point ' +
        'never ran. See testing/helpers/suite-completion.js.)',
    );
    if (code === 0) {
      process.exitCode = 1;
    }
  });
  return function done() {
    finished = true;
  };
}

module.exports = { expectCompletion };
