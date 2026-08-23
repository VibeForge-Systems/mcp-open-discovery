'use strict';

// THE FIVE MECHANISMS THE ROUTING BRANCH SHIPPED WITH NO TEST, AND ONE IT SHIPPED BROKEN.
//
// Every check here was written because a REVIEWER DELETED THE MECHANISM AND THE WHOLE SANDBOX GROUP
// STAYED GREEN, or because a probe against the real manager and a real `node --permission` child
// produced a wrong answer nothing was watching for. Each one names its own mutation, so the next
// person can re-run it rather than trust this comment.
//
//   1. verifyPluginBundle on the routed produce path (plugin-tier-runtime.ts). The host's ONLY
//      chance to validate a routed bundle, because in the child nobody else does. Deleting the call
//      left every sandbox and plugins suite green — 13/13 and 16/16, exit 0.
//   2. The DB-to-supervisor gate seed at activation, in the CLOSING direction. The comment beside
//      it calls it the only gate a routed resource TEMPLATE has. Deleting the three seed lines left
//      13/13 green while an operator-disabled capability executed in the child.
//   3. The same seed in the OPENING direction, which did not exist at all. Re-enabling a capability
//      while its plugin was deactivated left the supervisor's gate stuck CLOSED forever: the
//      database said enabled, every client could see the tool, and every call to it returned
//      ERR_SANDBOX_CAPABILITY_WITHHELD. §6.1 claims "the database stays the authority once the
//      manager is wired: it re-asserts every gate at activation" — a seed that can only close is
//      not re-asserting.
//   4. Session priming. A session that connects DURING an activation permanently lacked every
//      capability KIND the activating plugin was the sole provider of, and routing widened that
//      window from ~32 ms to ~1.4 s. `fanOutCaptured` logs and continues, so the session is
//      silently degraded for its whole life.
//   5. setSandboxRestartReconciler(reconcileAfterSandboxRestart) — the line that wires the
//      reconciler into production. Deleting it left 13/13 green, because the only suite that
//      exercised reconciliation called `manager.reconcileAfterSandboxRestart(...)` DIRECTLY with a
//      hand-built result and never traversed runRestartReconciliation. This suite drives a REAL
//      crash and a REAL restart through refreshSandboxGrants() instead.
//   6. stopPluginSandbox() did not keep the sandbox stopped. An activation that reached
//      ensureSupervisor after the reap finished spawned a child nothing would ever reap.
//
// ORDER IS LOAD-BEARING AT THE END: the shutdown check LATCHES the sandbox off for this process, so
// it is last, and nothing after it can route.
//
// BINDS NOTHING. No port, no broker, no network. One temp deployment, its own child processes, and
// a leak scan scoped to that deployment's root so two concurrent runs cannot see each other.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  createRoutedDeployment,
  liveSandboxChildPids,
  ROUTED,
  ROUTED_NAME,
} = require('./helpers/routed_builtin_fixture.js');

const { expectCompletion } = require('./helpers/suite-completion.js');

// Every suite that spawns a sandbox child inherits the hazard that ate
// test_sandbox_supervisor.js: the child's handles are unreffed, so an await with nothing
// ref-counted behind it ends the process at exit 0 mid-suite. This turns that into a failure
// that names itself. See testing/helpers/suite-completion.js.
const suiteDone = expectCompletion('test_sandbox_routing_repairs');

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  console.log('test_sandbox_routing_repairs: the routed mechanisms nothing was watching');

  const deployment = createRoutedDeployment({ label: 'repairs' });
  const { manager, runtime } = deployment;
  const manifestPath = path.join(deployment.routedRoot, 'mcp-plugin.json');
  const pristineManifest = fs.readFileSync(manifestPath, 'utf8');

  try {
    manager.setMcpServer(deployment.buildServer('repairs-template'));
    await manager.install(deployment.routedRoot, { actor: 'suite', isBuiltin: true, autoActivate: true });
    const supervisor = runtime.sandboxSupervisorIfBuilt();
    assert.ok(supervisor, 'nothing routed, so every check below would be measuring the host tier');
    assert.ok(
      runtime.sandboxRoutedPluginIds().has(deployment.routedId),
      'the fixture did not route; this suite would pass by measuring nothing',
    );

    // ---------------------------------------------------------------------------------------------
    // 1. THE HOST VERIFIES A ROUTED BUNDLE — and it is the only thing that does.
    // ---------------------------------------------------------------------------------------------
    await check('a routed activation runs verifyPluginBundle, and refuses a bundle that fails it', async () => {
      await manager.deactivate(deployment.routedId, { actor: 'suite' });

      // manifestVersion is the DISCRIMINATING mutation, chosen for that reason. The child's own
      // manifest reader (`resolveEntry` in child-host.ts) looks at `entry` and nothing else, so a
      // manifest the host refuses on this field is one the child would load without complaint —
      // which is exactly what makes this check fail when the host's verify call is deleted, rather
      // than passing because the child happened to refuse it too.
      const broken = JSON.parse(pristineManifest);
      broken.manifestVersion = '3';
      fs.writeFileSync(manifestPath, JSON.stringify(broken, null, 2), 'utf8');

      await assert.rejects(
        () => manager.activate(deployment.routedId, { actor: 'suite' }),
        (error) => {
          assert.match(
            error.message,
            /manifest version/i,
            `the refusal must name what it refused; it said: ${error.message}`,
          );
          return true;
        },
        'the host activated a routed bundle it had not verified',
      );

      assert.ok(
        !supervisor.activePluginIds.includes(deployment.routedId),
        'the host refused the bundle but the child is holding it anyway',
      );

      fs.writeFileSync(manifestPath, pristineManifest, 'utf8');
      const recovered = await manager.activate(deployment.routedId, { actor: 'suite' });
      assert.equal(recovered.activated, true, 'the fixture no longer activates, so the refusal above proves nothing');
    });

    // ---------------------------------------------------------------------------------------------
    // 2 & 3. THE GATE SEED, IN BOTH DIRECTIONS.
    // ---------------------------------------------------------------------------------------------
    const gateOf = (name) =>
      supervisor.disabledCapabilities.filter((entry) => entry.pluginId === deployment.routedId && entry.name === name);

    await check('the activation seed CLOSES a gate the database says is disabled', async () => {
      await manager.setCapabilityEnabled(deployment.routedId, 'tool', ROUTED.where, false, { actor: 'suite' });
      assert.equal(gateOf(ROUTED.where).length, 1, 'disabling did not close the supervisor gate at all');

      await manager.deactivate(deployment.routedId, { actor: 'suite' });

      // SIMULATE A FRESH HOST PROCESS. The supervisor's `disabled` set is in-memory and deactivate
      // deliberately never clears it, so without this the re-activation below would find the gate
      // already closed and the seed would be doing nothing observable — the check would pass with
      // the seed deleted. Opening it by hand here is what makes the assertion afterwards a
      // statement about the SEED rather than about the leftover Set.
      supervisor.setCapabilityEnabled(deployment.routedId, 'tool', ROUTED.where, true);
      assert.equal(gateOf(ROUTED.where).length, 0, 'the simulated fresh process still has the gate closed');

      await manager.activate(deployment.routedId, { actor: 'suite' });
      assert.equal(
        gateOf(ROUTED.where).length,
        1,
        'activation did not re-close a gate the database says is disabled; a disabled capability now runs in the child',
      );

      // And it is refused on the wire, not merely bookkept. The refusal a client sees comes from
      // the HOST's primary gate — the disabled SDK handle on its own session server — and that is
      // the design working: §6 says the supervisor gate is the BACKSTOP for a server that could not
      // disable its own registration, not the first line. Which is why the assertion that carries
      // this check's weight is the `gateOf` one above, and this is the corroboration.
      const session = await deployment.openSession('gate-closed');
      const result = await session.client.callTool({ name: ROUTED.where, arguments: { echo: 'x' } });
      assert.equal(result.isError, true, 'a disabled routed capability answered a call');
      assert.match(
        JSON.stringify(result),
        /disabled|WITHHELD/,
        `expected a refusal that says the capability is off, got ${JSON.stringify(result).slice(0, 300)}`,
      );
    });

    await check('the activation seed OPENS a gate the database says is enabled again', async () => {
      // The stuck-closed sequence, exactly as it was reproduced. The re-enable happens while the
      // plugin is DEACTIVATED, which the registry tool permits and which sends the runtime gate
      // call to the inert host runtime — so the database is the only thing that remembers, and the
      // activation seed is the only thing that can act on it.
      await manager.deactivate(deployment.routedId, { actor: 'suite' });
      await manager.setCapabilityEnabled(deployment.routedId, 'tool', ROUTED.where, true, { actor: 'suite' });
      assert.equal(
        gateOf(ROUTED.where).length,
        1,
        'the supervisor gate opened on its own while the plugin was inactive; this check no longer measures the seed',
      );

      await manager.activate(deployment.routedId, { actor: 'suite' });
      assert.equal(
        gateOf(ROUTED.where).length,
        0,
        're-enabled in the database, still withheld by the supervisor: a tool every client can see and none can call',
      );

      const session = await deployment.openSession('gate-open');
      const result = await session.client.callTool({ name: ROUTED.where, arguments: { echo: 'x' } });
      assert.notEqual(
        result.isError,
        true,
        `the re-enabled tool still refuses: ${JSON.stringify(result).slice(0, 300)}`,
      );
      assert.equal(
        JSON.parse(result.content[0].text).pid,
        supervisor.pid,
        'the call answered, but not from the child — this is measuring the wrong tier',
      );
    });

    // ---------------------------------------------------------------------------------------------
    // 4. A SESSION THAT CONNECTS DURING AN ACTIVATION.
    // ---------------------------------------------------------------------------------------------
    await check('a session attached mid-activation still gets every kind the plugin provides', async () => {
      await manager.deactivate(deployment.routedId, { actor: 'suite' });

      // Not awaited: the session is opened while the activation is genuinely in flight, which is
      // the whole window. `prompts` is the kind that matters — the routed fixture is the only
      // provider of one, so a session that connects with no prompt handler installed answers
      // -32601 for the rest of its life and no client ever learns why.
      const activation = manager.activate(deployment.routedId, { actor: 'suite' });
      const mid = await deployment.openSession('mid-activation');
      await activation;
      // The fan-out is awaited inside activate(), but give the event loop a turn so a slow apply
      // cannot make this a timing assertion.
      await sleep(50);

      const prompts = await mid.promptNames();
      assert.ok(
        prompts.includes(ROUTED.prompt),
        `a session that joined mid-activation is missing the routed prompt; it has ${JSON.stringify(prompts)}`,
      );
      const tools = await mid.toolNames();
      assert.ok(tools.includes(ROUTED.where), 'a session that joined mid-activation is missing the routed tool');
      const resources = await mid.resourceNames();
      assert.ok(
        resources.includes(ROUTED.resource),
        'a session that joined mid-activation is missing the routed resource',
      );
    });

    // ---------------------------------------------------------------------------------------------
    // 5. THE RECONCILER IS WIRED INTO PRODUCTION, not merely callable from a suite.
    // ---------------------------------------------------------------------------------------------
    await check('a real crash and a real restart reach the registered reconciler', async () => {
      const before = await deployment.openSession('pre-restart');
      assert.ok((await before.toolNames()).includes(ROUTED.where), 'nothing to sweep; this check would be vacuous');

      // Make the plugin unable to come back INSIDE THE CHILD. The host's copy of the manifest is
      // untouched, so nothing host-side refuses this — only the child's own load fails, which is
      // what puts the plugin in `SandboxRestartResult.failed` and hands the host something to
      // reconcile.
      const entryPath = path.join(deployment.routedRoot, 'dist', 'index.js');
      const pristineEntry = fs.readFileSync(entryPath, 'utf8');
      fs.writeFileSync(entryPath, 'throw new Error("synthetic: this bundle cannot load in the child");\n', 'utf8');

      try {
        const crashedPid = supervisor.pid;
        process.kill(crashedPid, 'SIGKILL');
        // Let the host observe the pipe close before asking it to restart.
        await sleep(200);

        const result = await runtime.refreshSandboxGrants();
        assert.ok(result && result.restarted, 'the grant refresh did not restart a dead child');
        assert.deepEqual(
          result.failed.map((entry) => entry.pluginId),
          [deployment.routedId],
          `the plugin was expected not to come back; the restart reported ${JSON.stringify(result)}`,
        );

        // THE ASSERTION THE WIRING OWNS. runRestartReconciliation only reaches
        // reconcileAfterSandboxRestart through the module-level registration; with that line gone
        // it degrades to a logger.warn and every one of these stays as it was.
        assert.ok(
          !runtime.sandboxRoutedPluginIds().has(deployment.routedId),
          'the plugin did not come back in the child, yet the host still routes it',
        );
        assert.deepEqual(
          await before.toolNames(),
          [],
          'a plugin that never came back is still listed on a live session, and every call to it will fail',
        );
        assert.equal(
          manager.getActiveRegistrations().has(deployment.routedId),
          false,
          'activeRegistrations still holds a plugin the child does not have',
        );
        const after = await deployment.openSession('post-restart');
        assert.deepEqual(await after.toolNames(), [], 'a session opened after the sweep was given the swept plugin');
      } finally {
        fs.writeFileSync(entryPath, pristineEntry, 'utf8');
      }
    });

    // ---------------------------------------------------------------------------------------------
    // 6. A SHUTDOWN IS TERMINAL. LAST, because it latches routing off for this process.
    // ---------------------------------------------------------------------------------------------
    await check('stopPluginSandbox keeps the sandbox stopped, and a later activation cannot resurrect it', async () => {
      // Bring one back first, so the stop has something to reap and the refusal below is about the
      // latch rather than about there being nothing to do. Then deactivate: an activate() of an
      // ALREADY ACTIVE plugin short-circuits before it ever reaches the tier runtime, so leaving it
      // active would make the refusal below untestable rather than untested.
      await manager.activate(deployment.routedId, { actor: 'suite' });
      const reapedPid = runtime.sandboxStatus().pid;
      assert.equal(typeof reapedPid, 'number', 'nothing is running, so the stop would reap nothing');
      await manager.deactivate(deployment.routedId, { actor: 'suite' });

      const outcome = await runtime.stopPluginSandbox();
      assert.equal(outcome.pid, reapedPid);

      // THE WINDOW, ISSUED DELIBERATELY: an activation entering the tier runtime AFTER the reap has
      // already finished. It used to read the already-incremented epoch, compare it against itself,
      // and spawn a child nothing would ever reap.
      await assert.rejects(
        () => manager.activate(deployment.routedId, { actor: 'suite' }),
        (error) => {
          assert.match(
            error.message,
            /sandbox was stopped/i,
            `expected a refusal that says the sandbox is down; got: ${error.message}`,
          );
          return true;
        },
        'an activation after the shutdown was allowed to proceed',
      );

      const status = runtime.sandboxStatus();
      assert.equal(status.running, false, `the sandbox is running again after a shutdown: ${JSON.stringify(status)}`);
      assert.equal(status.pid, null);
      assert.equal(status.activePlugins, 0);

      // And no process. Scoped to THIS deployment's root so a concurrent run of another sandbox
      // suite cannot make this a false positive.
      await sleep(200);
      assert.deepEqual(
        liveSandboxChildPids(deployment.tempRoot),
        [],
        'a child of this deployment is still alive after the sandbox was stopped',
      );
    });
  } finally {
    await deployment.cleanup();
  }

  if (failures > 0) {
    console.error(`FAIL test_sandbox_routing_repairs (${failures} check(s) failed)`);
    suiteDone();
    process.exit(1);
  }
  console.log(`PASS test_sandbox_routing_repairs (verify, both gate directions, priming, the wiring, and the latch)`);
  suiteDone();
}

main().catch((error) => {
  console.error(`FAIL test_sandbox_routing_repairs (threw): ${error.stack || error.message}`);
  suiteDone();
  process.exit(1);
});
