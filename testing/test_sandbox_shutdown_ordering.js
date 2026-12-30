'use strict';

// §4.4: THE CONTAINED CHILD IS ALREADY DEAD WHEN THE TRANSPORTS ARE ASKED TO STOP.
//
// docs/PLUGIN_SANDBOX_DESIGN.md §4.4 fixes an ORDER, not an outcome: "The host shuts the child down
// before its own transports, so no session can receive a proxied call whose child is already gone." An
// outcome test — is the child dead afterwards? — passes for either order. So does a timestamp
// comparison at millisecond resolution, which is what the first attempt at this suite did: the
// real shutdown puts both events in the same millisecond, and `<=` on two equal numbers is not a
// measurement of anything.
//
// SO THE ORDER IS OBSERVED FROM INSIDE THE SEAM. `stopConfiguredTransports` is wrapped for the
// duration of the run; the wrapper's first act, before it delegates to the real one, is to record
// whether the sandbox is still running and whether its process is still alive. Reverse the two
// statements in `stopServer` and this reads `running: true` with a live pid, deterministically,
// with no timing involved. The wrapper is installed on the transport-manager module rather than on
// the barrel, because the barrel re-exports through getters that cannot be assigned.
//
// AND IT RUNS AGAINST THE REAL DEPLOYMENT. This is the one suite here that boots
// `startServer()` with the shipped builtins and the shipped default, so it is also the standing
// answer to "does the flipped default actually route in production shape?" — `/health` is read
// over a real HTTP request and has to report a live child holding real plugins before any of the
// shutdown assertions mean anything.
//
// WHAT IS PINNED:
//
//   1. THE DEFAULT ROUTES A REAL SERVER. One `child-host.js` grandchild exists, and the
//      unauthenticated /health response names it.
//   2. THE ORDER, observed at the seam: sandbox down and process gone BEFORE transports stop.
//   3. THE ORDER IS RECORDED, not merely performed. `getLastShutdownTrace()` is a copy, its
//      timestamps agree with the order, and it names the pid that was actually reaped.
//   4. A FAILED BOOT REAPS. A server that cannot start a transport exits non-zero and leaves no
//      contained process behind — the case `startServer`'s catch exists for, driven out of process
//      against the real binary.
//
// BINDS ONE EPHEMERAL PORT (the kernel picks it; see helpers/ephemeral.js) plus one stdio pipe per
// sandbox child. No fixed port, no broker, no network beyond loopback.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { boundPort } = require('./helpers/ephemeral.js');
const { liveSandboxChildPids } = require('./helpers/routed_builtin_fixture.js');

const REPO_ROOT = path.resolve(__dirname, '..');

const { expectCompletion } = require('./helpers/suite-completion.js');

// Every suite that spawns a sandbox child inherits the hazard that ate
// test_sandbox_supervisor.js: the child's handles are unreffed, so an await with nothing
// ref-counted behind it ends the process at exit 0 mid-suite. This turns that into a failure
// that names itself. See testing/helpers/suite-completion.js.
const suiteDone = expectCompletion('test_sandbox_shutdown_ordering');

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A server that cannot start a transport, driven as the real binary. Resolves what it did. */
function runFailedBoot(dataDir) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(REPO_ROOT, 'dist-ts', 'src', 'main.js')], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        // AMQP ONLY, against a broker that is not there. The HTTP transport is deliberately NOT the
        // vehicle: Express 5 reports a FAILED bind through the listen callback, so holding a port
        // produces a healthy-looking boot rather than a failure (recorded in the branch notes as a
        // pre-existing defect). This configuration reaches 'No transports could be started' AFTER
        // createMcpServer() has already spawned the sandbox child, which is the case under test.
        TRANSPORT_MODE: 'amqp',
        AMQP_ENABLED: 'true',
        // A login of its own: the server refuses the broker's guest account before it gets this far.
        AMQP_URL: 'amqp://lab:lab@127.0.0.1:1',
        AMQP_RECONNECT_DELAY: '100',
        DATA_DIR: dataDir,
        PLUGIN_DB_PATH: path.join(dataDir, 'plugin_store.db'),
        PLUGINS_ROOT: path.join(dataDir, 'plugins'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    const killer = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.on('exit', (code, signal) => {
      clearTimeout(killer);
      resolve({ code, signal, output });
    });
  });
}

async function main() {
  console.log('test_sandbox_shutdown_ordering: the child is gone before the transports are asked to stop');

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-shutdown-'));
  const savedEnv = {};
  const setEnv = (key, value) => {
    savedEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  setEnv('DATA_DIR', tempRoot);
  setEnv('PLUGIN_DB_PATH', path.join(tempRoot, 'plugin_store.db'));
  setEnv('PLUGINS_ROOT', path.join(tempRoot, 'plugins'));
  setEnv('TRANSPORT_MODE', 'http');
  setEnv('HTTP_PORT', '0');
  setEnv('AMQP_ENABLED', 'false');
  setEnv('REQUIRE_SIGNATURES', undefined);
  setEnv('PLUGIN_REQUIRE_SIGNED', undefined);
  // Unset on purpose: the shipped default is what this suite is here to exercise.
  setEnv('MCPOD_SANDBOX_TIER', undefined);

  const server = require('../dist-ts/src/server.js');
  const runtime = require('../dist-ts/src/plugins/plugin-tier-runtime.js');
  const transportManager = require('../dist-ts/src/transports/core/transport-manager.js');

  // THE ORDER PROBE. Wraps the real functions rather than replacing them, and is uninstalled in the
  // `finally` below, so nothing downstream of this suite sees a patched module.
  const realStart = transportManager.startConfiguredTransports;
  const realStop = transportManager.stopConfiguredTransports;
  let managed = null;
  let childPid = null;
  let sandboxAtTransportStop = null;
  transportManager.startConfiguredTransports = async (...args) => {
    const started = await realStart(...args);
    managed = started.managed;
    return started;
  };
  transportManager.stopConfiguredTransports = async (...args) => {
    // Read BEFORE delegating. This is the whole measurement: both the supervisor's own view and
    // the operating system's, because "the supervisor says it is down" and "the process is gone"
    // are different claims and §4.4 needs the second one.
    sandboxAtTransportStop = {
      ...runtime.sandboxStatus(),
      recordedPidAlive: childPid === null ? null : processAlive(childPid),
    };
    return realStop(...args);
  };

  try {
    // -------------------------------------------------------------------------------------------
    // 1. The real server, the shipped builtins, the shipped default.
    // -------------------------------------------------------------------------------------------
    await server.startServer();

    await check('the shipped default routed real builtins into a real child process', async () => {
      const status = runtime.sandboxStatus();
      assert.equal(status.running, true, 'a server booted with the shipped default is not running a sandbox');
      assert.equal(typeof status.pid, 'number');

      // WHICH BUILTINS, BY NAME, AND HOW MANY. This used to assert only `activePlugins > 0`, which
      // is true of any deployment that routes anything at all: de-routing openapi-bridge left this
      // suite — and the whole sandbox group — green, while SECURITY.md went on saying "two of the
      // five are in the shared-sandbox tier in fact" and PLUGIN_SANDBOXING.md went on naming both.
      // A posture the documentation states and nothing measures is a posture that drifts.
      //
      // The names are LITERALS on purpose. Deriving them from `defaultRoutedPluginNames()` — which
      // is what the other suite does — compares the constant to itself; these two are what the
      // shipped documents claim, written out, so changing the shipped set has to change this line
      // and therefore has to be noticed.
      assert.deepEqual(
        [...runtime.sandboxRoutedPluginIds()].sort(),
        ['openapi-bridge@0.1.0', 'prompts@1.0.0'],
        'the shipped default no longer routes exactly the two plugins docs/SECURITY_MODEL.md ("Where the ' +
          'boundary is, per plugin tier"), docs/PLUGIN_SANDBOXING.md and README.md ("How plugin code runs") ' +
          'name; update those documents in the same commit or restore the set',
      );
      assert.equal(status.activePlugins, 2, 'activePlugins must count the routed set, and the routed set is two');

      childPid = status.pid;

      // This suite runs against the REAL deployment root, which a second concurrent run shares, so
      // the scan cannot be used to count children — it is used only to confirm that the pid the
      // supervisor reports is genuinely a `child-host.js` process and not some other number.
      assert.ok(
        liveSandboxChildPids().includes(childPid),
        `sandboxStatus() reports pid ${childPid}, but no child-host.js process has it`,
      );
    });

    await check('/health reports the child, from sync getters, over a real request', async () => {
      const response = await fetch(`http://127.0.0.1:${boundPort(managed)}/health`);
      assert.equal(response.status, 200);
      const body = await response.json();
      // The expected value is a LITERAL 2, not `runtime.sandboxStatus().activePlugins`. Passing the
      // getter that produced the response as the expectation makes the assertion equal by
      // construction: it cannot fail, whatever the number is.
      assert.deepEqual(body.sandbox, { running: true, pid: childPid, activePlugins: 2 });
    });

    // -------------------------------------------------------------------------------------------
    // 2. THE ORDER, observed at the seam by the wrapper installed above.
    // -------------------------------------------------------------------------------------------
    await server.stopServer();

    await check('when the transports were asked to stop, the sandbox was ALREADY down', () => {
      assert.ok(sandboxAtTransportStop, 'stopConfiguredTransports was never called; the probe measured nothing');
      assert.equal(
        sandboxAtTransportStop.running,
        false,
        '§4.4 requires the child to be reaped BEFORE the transports stop; it was still running',
      );
      assert.equal(sandboxAtTransportStop.pid, null);
      assert.equal(
        sandboxAtTransportStop.recordedPidAlive,
        false,
        'the supervisor reported itself down while the child process was still alive; the reap is bookkeeping only',
      );
    });

    // -------------------------------------------------------------------------------------------
    // 3. The order is RECORDED, so an operator can read it after the fact.
    // -------------------------------------------------------------------------------------------
    await check('getLastShutdownTrace records the order and names the pid it reaped', () => {
      const trace = server.getLastShutdownTrace();
      assert.ok(trace, 'no shutdown trace was recorded');
      assert.equal(trace.hadManagedTransports, true);
      assert.equal(typeof trace.sandboxStoppedAt, 'number');
      assert.equal(typeof trace.transportsStoppedAt, 'number');
      assert.ok(
        trace.sandboxStoppedAt <= trace.transportsStoppedAt,
        `the recorded order disagrees with §4.4: sandbox ${trace.sandboxStoppedAt} > transports ${trace.transportsStoppedAt}`,
      );
      assert.equal(trace.sandbox.hadSupervisor, true);
      assert.equal(trace.sandbox.pid, childPid, 'the trace names a different pid than the one that was running');
      assert.deepEqual(runtime.lastSandboxStopOutcome(), trace.sandbox);
    });

    await check('the trace is a COPY; a caller cannot corrupt the record', () => {
      const trace = server.getLastShutdownTrace();
      trace.transportsStoppedAt = 0;
      trace.hadManagedTransports = 'tampered';
      const again = server.getLastShutdownTrace();
      assert.notEqual(again.transportsStoppedAt, 0);
      assert.equal(again.hadManagedTransports, true);
    });

    /**
     * Poll until `pid` is gone, or the deadline expires. Returns whether it went.
     *
     * DELIBERATELY DECLARED HERE, HALFWAY DOWN main(), AND THAT IS NOT AN ACCIDENT.
     * docs/archive/PLUGIN_SANDBOX_TIER3_DESIGN.md cites THIS FILE BY LINE NUMBER — `:193-195` and
     * `:209` in its §4.7, and `:209` and `:245-247` in its §7 stage 3, where they are named as
     * the pinned literals a future Tier-3 commit must change. A helper added beside `processAlive` at
     * the top would shift all four, in a document that is not this task's to repair. So every edit in
     * this file stays BELOW line 247, and this sits next to its first caller instead.
     *
     * WHY IT IS NOT A SLEEP. The 250 ms it replaces was a guess about how fast the kernel reaps.
     * Measured for the fixture deployment elsewhere in this task, over 5 rounds, the child is gone
     * 10-15 ms after teardown returns — so the number was far larger than an ordinary run needs and
     * still no bound at all on a loaded one. A slow reap made this check report a LEAK that was
     * really a process mid-exit: a false red, and the kind that teaches people to re-run rather than
     * to read. The reap this suite drives is `stopServer()`, not the fixture's, so that figure is
     * indicative rather than a measurement of this path — which is the reason to poll for the answer
     * instead of encoding either number.
     */
    const waitForProcessGone = async (pid, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (processAlive(pid) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return !processAlive(pid);
    };

    await check('the child process is gone', async () => {
      await waitForProcessGone(childPid);
      assert.equal(processAlive(childPid), false, 'the sandbox child outlived the shutdown');
      assert.ok(
        !liveSandboxChildPids().includes(childPid),
        `pid ${childPid} is still a live child-host.js process after stopServer`,
      );
    });

    // -------------------------------------------------------------------------------------------
    // 4. A FAILED BOOT REAPS. Out of process, against the real binary, because the case is
    //    "startServer threw" and this process has already booted once.
    // -------------------------------------------------------------------------------------------
    await check('a boot that cannot start a transport exits non-zero and leaves no contained process', async () => {
      const failedBootData = path.join(tempRoot, 'failed-boot');
      fs.mkdirSync(failedBootData, { recursive: true });
      const result = await runFailedBoot(failedBootData);

      assert.equal(result.signal, null, `the failed boot had to be killed rather than exiting: ${result.signal}`);
      assert.equal(result.code, 1, `a boot with no usable transport exited ${result.code}; expected 1`);
      assert.match(
        result.output,
        /No transports could be started/,
        'the run did not reach the failure this check is about',
      );
      // It got far enough to have spawned a child: createMcpServer() runs before the transports.
      assert.match(result.output, /Sandbox started/, 'the failed boot never spawned a sandbox, so it proves nothing');
      assert.match(result.output, /Plugin sandbox stopped/, 'the failed boot did not reap its sandbox child');

      // THE PID IT NAMED, not a before/after scan. A leaked grandchild is reparented to init, so
      // filtering by parent cannot find it, and a global scan would call a concurrent run's healthy
      // child a leak. The failed boot logs the pid it spawned; that exact process must be gone.
      const spawnedPid = /Sandbox started[^\n]*"pid":(\d+)/.exec(result.output);
      assert.ok(spawnedPid, `the failed boot's log does not name the pid it spawned: ${result.output.slice(-400)}`);
      await waitForProcessGone(Number(spawnedPid[1]));
      assert.equal(
        processAlive(Number(spawnedPid[1])),
        false,
        `a failed boot leaked its contained process (pid ${spawnedPid[1]})`,
      );
    });
  } finally {
    transportManager.startConfiguredTransports = realStart;
    transportManager.stopConfiguredTransports = realStop;
    await server.stopServer().catch(() => undefined);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`\nFAIL test_sandbox_shutdown_ordering (${failures} check(s) failed)`);
    suiteDone();
    process.exit(1);
  }
  console.log('\nPASS test_sandbox_shutdown_ordering (the child was already gone when the transports were told)');
  suiteDone();
}

main().catch((error) => {
  console.error('FAIL test_sandbox_shutdown_ordering');
  console.error(error);
  suiteDone();
  process.exit(1);
});
