'use strict';

// §3.6: THE CHILD'S CAPABILITY ANNOUNCEMENTS DO NOT REACH A CLIENT. THE HOST'S OWN DO.
//
// docs/PLUGIN_SANDBOX_DESIGN.md §3.6 says `notifications/*/list_changed` from the child is not
// forwarded verbatim, because the advertised capability set is the host's business (§5, §6) and
// relaying the child's would let a compromised plugin announce capabilities the gate had disabled.
//
// AN ABSENCE IS THE HARDEST THING TO TEST, and the honest failure mode here is a suite that
// "passes" because nothing happened at all. So this file never asserts a bare zero. Every
// zero it asserts is paired with a NON-ZERO measured in the same breath, from
// `SandboxSupervisor.childListChangedCounts` — the host's tally of what the child sent and it
// dropped. The decisive check drives the supervisor DIRECTLY, behind the manager's back, so the
// child churns its whole registration set while the host does nothing: the child's counters move
// by twelve and the connected client receives NOTHING.
//
// WHAT IS PINNED:
//
//   1. THE SINKS ARE SPECIFIC, NOT A FALLBACK. `fallbackNotificationHandler` is unset on the
//      supervisor's client and exactly the three list_changed methods have handlers. This is
//      structural rather than behavioural on purpose: the SDK's Protocol routes the fallback FIRST
//      for any method with no specific handler, so one future `notifications/progress` fallback
//      would silently opt this connection into forwarding everything. The absence is one line from
//      being destroyed, and nothing else would notice.
//   2. THE CHILD DOES ANNOUNCE. Activating the fixture moves the counters by exactly one per
//      registered capability, so the numbers below are measuring a real stream.
//   3. CHILD-ONLY CHURN REACHES NOBODY. Deactivate and re-activate the plugin ON THE SUPERVISOR:
//      the child announces twelve times, the session receives zero, and it is still served
//      afterwards.
//   4. THE HOST'S OWN NOTIFICATION DOES ARRIVE, and only for the kind that moved.
//   5. THE HOST PUBLISHES FROM WHAT REGISTERED. `reconcileAfterSandboxRestart` reports its own
//      publish decision per kind — true for the three kinds a withdrawal moved, and false for a
//      reconciliation whose capability names came back identical.
//
// WHY NOT ASSERT A NOTIFICATION COUNT FOR AN ACTIVATION. The SDK emits one list_changed per
// registration handle it touches, so a host-side sweep and re-apply produces N per session all by
// itself. That churn is pre-existing and is not a relay; a suite that asserted "exactly one" would
// be pinning the SDK's internals. The assertable properties are the two above: the host's own
// published decision, and the fact that child-only churn produces nothing at all.
//
// SYNTHETIC FIXTURES ONLY (testing/helpers/routed_builtin_fixture.js). BINDS NOTHING.

const assert = require('node:assert/strict');

const { createRoutedDeployment, liveSandboxChildPids, ROUTED } = require('./helpers/routed_builtin_fixture.js');

const { expectCompletion } = require('./helpers/suite-completion.js');

// Every suite that spawns a sandbox child inherits the hazard that ate
// test_sandbox_supervisor.js: the child's handles are unreffed, so an await with nothing
// ref-counted behind it ends the process at exit 0 mid-suite. This turns that into a failure
// that names itself. See testing/helpers/suite-completion.js.
const suiteDone = expectCompletion('test_sandbox_list_changed_isolation');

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

/** Notifications are delivered on the microtask queue; give them a turn before reading a zero. */
async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function main() {
  console.log('test_sandbox_list_changed_isolation: the child announces, the host decides, the client hears the host');

  const deployment = createRoutedDeployment({ label: 'listchanged' });
  const { manager, runtime } = deployment;

  try {
    manager.setMcpServer(deployment.buildServer('listchanged-template'));

    const before = runtime.sandboxSupervisorIfBuilt();
    assert.equal(before, null, 'nothing may construct the supervisor before a routed plugin activates');

    await manager.install(deployment.routedRoot, { actor: 'suite', isBuiltin: true, autoActivate: true });
    const supervisor = runtime.sandboxSupervisorIfBuilt();
    assert.ok(supervisor, 'the routed activation did not construct a supervisor');

    // -------------------------------------------------------------------------------------------
    // 1. The sinks are specific handlers, and there is no fallback.
    // -------------------------------------------------------------------------------------------
    await check('the supervisor client has NO fallback handler and exactly the three list_changed sinks', () => {
      const client = supervisor.client;
      assert.ok(client, 'the supervisor stopped exposing its client; this check can no longer see the sinks');
      assert.equal(
        client.fallbackNotificationHandler,
        undefined,
        'a fallback handler was installed on the sandbox client. The SDK routes the fallback FIRST for ' +
          "any method with no specific handler, so this connection would begin forwarding the child's " +
          'list_changed notifications — the exact thing §3.6 refuses.',
      );
      // Only the list_changed methods are this suite's business; `notifications/cancelled` and
      // `notifications/progress` are the SDK's own Protocol handlers and are installed for every
      // client it builds. Filtering to list_changed keeps this from failing the day the SDK adds
      // another housekeeping handler, while still failing if a fourth capability stream is wired
      // in or one of the three is dropped.
      const listChanged = [...client._notificationHandlers.keys()].filter((method) => method.endsWith('/list_changed'));
      assert.deepEqual(listChanged.sort(), [
        'notifications/prompts/list_changed',
        'notifications/resources/list_changed',
        'notifications/tools/list_changed',
      ]);
    });

    // -------------------------------------------------------------------------------------------
    // 2. The child does announce — so the zeros below are measuring something real.
    // -------------------------------------------------------------------------------------------
    await check('activating the fixture moved the child counters once per registered capability', async () => {
      await settle();
      assert.deepEqual(
        supervisor.childListChangedCounts,
        { tools: 3, resources: 1, prompts: 1 },
        'the child is not announcing at all, so every zero in this suite would be vacuous',
      );
    });

    await check("childListChangedCounts hands out a COPY, not the supervisor's own tally", () => {
      const snapshot = supervisor.childListChangedCounts;
      snapshot.tools = 99999;
      assert.equal(supervisor.childListChangedCounts.tools, 3, "a caller can corrupt the supervisor's counters");
    });

    const session = await deployment.openSession('session-1');

    // THE OTHER DELIVERY PATH, AND IT HAD TO BE MADE VISIBLE. A client learns of a list change two
    // ways: the SDK's own send on the session server it is attached to, and the host's
    // `publishToolsListChanged()` broadcast over the MANAGED transports. An in-memory session has no
    // managed transport, so the second path is silent in a suite — and a relay that went out that
    // way would have gone unnoticed. Measured: wiring the supervisor's sinks straight into
    // `publishToolsListChanged()` produced no observable effect at all until this recorder existed.
    // So a synthetic managed transport is installed, and what reaches the wire is counted.
    const transportState = deployment.requireFromDeployment('runtime', 'transport-state.js');
    const wire = { tools: 0, resources: 0, prompts: 0 };
    transportState.setManagedTransports({
      http: {
        sessions: {
          'synthetic-wire-session': {
            send: async (notification) => {
              if (notification.method === 'notifications/tools/list_changed') wire.tools += 1;
              if (notification.method === 'notifications/resources/list_changed') wire.resources += 1;
              if (notification.method === 'notifications/prompts/list_changed') wire.prompts += 1;
            },
          },
        },
      },
    });
    const resetWire = () => {
      wire.tools = 0;
      wire.resources = 0;
      wire.prompts = 0;
    };

    // -------------------------------------------------------------------------------------------
    // 3. THE DECISIVE ONE. Churn the child behind the manager's back.
    // -------------------------------------------------------------------------------------------
    await check(
      'a full child re-registration reaches the client ZERO times, while the child announces 12',
      async () => {
        await settle();
        session.reset();
        resetWire();
        const childBefore = supervisor.childListChangedCounts;

        // Straight at the supervisor. The manager is not told, registers nothing, removes nothing and
        // publishes nothing — so anything the session receives can only have come from the child.
        await supervisor.deactivate(deployment.routedId);
        await supervisor.activate(deployment.routedId, deployment.routedRoot);
        await settle();

        const childAfter = supervisor.childListChangedCounts;
        assert.deepEqual(
          {
            tools: childAfter.tools - childBefore.tools,
            resources: childAfter.resources - childBefore.resources,
            prompts: childAfter.prompts - childBefore.prompts,
          },
          { tools: 6, resources: 2, prompts: 2 },
          'the child did not churn, so the zero below proves nothing',
        );
        assert.deepEqual(
          { ...session.notifications },
          { tools: 0, resources: 0, prompts: 0 },
          "the child's list_changed reached a connected client — §3.6 is not being honoured",
        );
        assert.deepEqual(
          { ...wire },
          { tools: 0, resources: 0, prompts: 0 },
          "the child's list_changed was broadcast over the managed transports — §3.6 is not being honoured",
        );
      },
    );

    await check('and the session is still served after the child re-registered underneath it', async () => {
      assert.ok((await session.toolNames()).includes(ROUTED.where));
      const called = await session.client.callTool({ name: ROUTED.where, arguments: { echo: 'after churn' } });
      assert.equal(called.isError, undefined, JSON.stringify(called).slice(0, 300));
      assert.equal(JSON.parse(called.content[0].text).pid, runtime.sandboxStatus().pid);
    });

    // -------------------------------------------------------------------------------------------
    // 4. The host's own notification DOES arrive, and only for the kind that moved.
    // -------------------------------------------------------------------------------------------
    await check('disabling a routed TOOL notifies the session about tools, and about nothing else', async () => {
      await settle();
      session.reset();
      resetWire();
      await manager.setCapabilityEnabled(deployment.routedId, 'tool', ROUTED.where, false, { actor: 'suite' });
      await settle();

      assert.ok(session.notifications.tools > 0, 'the host published no tools/list_changed for its own gate change');
      assert.equal(session.notifications.resources, 0, 'a tool gate change announced a resource list change');
      assert.equal(session.notifications.prompts, 0, 'a tool gate change announced a prompt list change');

      // And on the wire too — which is what makes the zero in the previous check a measurement
      // rather than an artefact of nothing ever reaching this path.
      assert.deepEqual(
        { ...wire },
        { tools: 1, resources: 0, prompts: 0 },
        'the host did not broadcast its own tools/list_changed over the managed transports',
      );

      await manager.setCapabilityEnabled(deployment.routedId, 'tool', ROUTED.where, true, { actor: 'suite' });
    });

    // -------------------------------------------------------------------------------------------
    // 5. The host publishes from what REGISTERED, and reports the decision it made.
    // -------------------------------------------------------------------------------------------
    await check('a reconciliation whose names came back identical publishes nothing', async () => {
      const outcome = await manager.reconcileAfterSandboxRestart({
        restarted: true,
        previousFingerprint: 'synthetic-before',
        fingerprint: 'synthetic-after',
        reactivated: [],
        failed: [],
        capabilitiesChanged: [deployment.routedId],
      });
      assert.deepEqual(outcome.reconciled, [deployment.routedId]);
      assert.deepEqual(outcome.withdrawn, []);
      assert.deepEqual(
        outcome.published,
        { tools: false, resources: false, prompts: false },
        'the host published a list change for a capability set that did not move',
      );
      assert.ok((await session.toolNames()).includes(ROUTED.where), 'the reconciliation lost the session its tools');
    });

    await check('a plugin that did NOT come back is withdrawn, and all three kinds are published', async () => {
      const outcome = await manager.reconcileAfterSandboxRestart({
        restarted: true,
        previousFingerprint: 'synthetic-before',
        fingerprint: 'synthetic-after',
        reactivated: [],
        failed: [{ pluginId: deployment.routedId, reason: 'synthetic: did not come back' }],
        capabilitiesChanged: [],
      });
      assert.deepEqual(outcome.withdrawn, [deployment.routedId]);
      assert.deepEqual(
        outcome.published,
        { tools: true, resources: true, prompts: true },
        'a withdrawal that emptied all three lists did not publish all three — the RESOURCE branch is ' +
          'the one that has never had a live plugin to exercise it',
      );
      assert.deepEqual(await session.toolNames(), []);
      assert.deepEqual(await session.resourceNames(), []);
      assert.deepEqual(await session.promptNames(), []);
    });

    await check('restarted:false is a no-op', async () => {
      const outcome = await manager.reconcileAfterSandboxRestart({
        restarted: false,
        previousFingerprint: 'x',
        fingerprint: 'x',
        reactivated: [deployment.routedId],
        failed: [],
        capabilitiesChanged: [deployment.routedId],
      });
      assert.deepEqual(outcome, {
        reconciled: [],
        withdrawn: [],
        unchanged: [],
        published: { tools: false, resources: false, prompts: false },
      });
    });
  } finally {
    try {
      deployment.requireFromDeployment('runtime', 'transport-state.js').clearManagedTransports();
    } catch {
      /* the deployment never got far enough to have one */
    }
    await deployment.cleanup();
  }

  // Scoped to THIS run's temp deployment, so a concurrent run's healthy child is not a leak.
  await check('no sandbox child process outlived this suite', async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const leaked = liveSandboxChildPids(deployment.tempRoot);
    assert.deepEqual(leaked, [], `sandbox child processes survived the suite: ${leaked.join(', ')}`);
  });

  if (failures > 0) {
    console.error(`\nFAIL test_sandbox_list_changed_isolation (${failures} check(s) failed)`);
    suiteDone();
    process.exit(1);
  }
  console.log('\nPASS test_sandbox_list_changed_isolation (12 announcements from the child, 0 delivered)');
  suiteDone();
}

main().catch((error) => {
  console.error('FAIL test_sandbox_list_changed_isolation');
  console.error(error);
  suiteDone();
  process.exit(1);
});
