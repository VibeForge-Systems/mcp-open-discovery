'use strict';

// IS THE ROUTING REAL? Not "does the supervisor work" — that has its own suite — but: does
// `plugin-manager` actually put a plugin in another process and keep serving it correctly?
//
// The trap this file exists to avoid is the one this repository keeps walking into: a suite that
// passes whether or not the feature works. Every assertion below is one that a deliberately broken
// tree makes FAIL, and the breakages were run. The two that matter most:
//
//   * force `resolvePluginTier` to return `host` for everything, and sections 2, 3, 5.2 and 7 go
//     red — because they are written against the pid of the process that ran the handler, not
//     against a log line or a status flag;
//   * drop the tier branch out of `activatePluginCapabilities`, and the same happens.
//
// THE MEASUREMENT IS `process.pid`. The fixture's every capability reports the pid of whatever
// process actually executed it. A host that claimed to route while loading in-process would return
// its own pid, and no amount of correct-looking bookkeeping can fake somebody else's number. The
// second measurement is Node's permission model: the fixture reads a REAL file that exists and
// that the host can read, so the refusal in the child is `--permission` refusing, not ENOENT.
//
// WHAT IS PINNED, in the order it can break:
//
//   1. THE DEFAULT ROUTES. `MCPOD_SANDBOX_TIER` is unset. The routed fixture resolves to
//      `shared-sandbox` because of what the deployment IS, not because this suite configured it —
//      and two host-tier fixtures resolve to `host` with the two DISTINCT reasons the rules give.
//   2. THE PLUGIN RUNS IN THE CHILD, and the host-tier plugins run in the host. Three pids, read
//      off the wire through a real MCP client.
//   3. CONTAINMENT IS ENFORCED BY NODE, with a negative control. The same tool source, reading the
//      same real file: refused in the child with a structured `denied`, and read successfully by
//      the host-tier copy. A boundary that refuses nothing is not a boundary.
//   4. §5 CAPTURE/REPLAY SURVIVES THE BOUNDARY. A session opened AFTER activation is served all
//      three capability kinds, and costs NO further IPC — no second `sandbox/activate`, and not one
//      more notification out of the child.
//   5. §6 PER-CAPABILITY DISABLE STILL WITHDRAWS FROM A LIVE SESSION, for a ROUTED plugin, for all
//      three kinds — while the CHILD still lists the tool it is no longer allowed to serve. That
//      asymmetry is §6's entire argument and this is it happening through the manager.
//   6. §6 DEACTIVATE STILL WITHDRAWS FROM EVERY LIVE SESSION, with the removal arithmetic pinned
//      as capabilities x (template + sessions), and re-activation puts it all back.
//   7. §3.5 THE CRASH CONTRACT REACHES A REAL CLIENT. The child is SIGKILLed with a call in flight;
//      the client gets the ratified UNKNOWN code, nothing respawns underneath it, and the next call
//      says the same thing rather than quietly succeeding in a fresh process.
//   8. NOTHING IS LEFT RUNNING — and section 2 carries the control that keeps that zero honest, by
//      asserting the same scan CAN find the child while it is alive.
//
// SYNTHETIC FIXTURES ONLY (testing/helpers/routed_builtin_fixture.js). No shipped plugin is loaded
// in this process, so this suite cannot start passing or failing because a builtin changed.
//
// BINDS NOTHING. In-memory transports and one stdio pipe to one child process.

const assert = require('node:assert/strict');

const {
  createRoutedDeployment,
  liveSandboxChildPids,
  ROUTED_NAME,
  HOST_NAME,
  UNROUTED_TIER_NAME,
  ROUTED,
  HOSTED,
  UNROUTED,
} = require('./helpers/routed_builtin_fixture.js');

const { expectCompletion } = require('./helpers/suite-completion.js');

// Every suite that spawns a sandbox child inherits the hazard that ate
// test_sandbox_supervisor.js: the child's handles are unreffed, so an await with nothing
// ref-counted behind it ends the process at exit 0 mid-suite. This turns that into a failure
// that names itself. See testing/helpers/suite-completion.js.
const suiteDone = expectCompletion('test_sandbox_routing_end_to_end');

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

/**
 * Poll until this deployment has no live sandbox child, or the deadline expires. Returns what is
 * still there.
 *
 * A FIXED SLEEP IS A GUESS ABOUT THE KERNEL, and it was 250 ms here. Measured on this box over 5
 * rounds, the child is gone 10-15 ms after `deployment.cleanup()` RETURNS (35-52 ms after it is
 * called) — so the old number was ~17-25x the gap it needed to cover, and still a number nobody
 * could justify: too long every ordinary run, and no argument at all that it is long enough on a
 * loaded one. A poll answers the actual question ("is it gone yet?"), returns sooner in the common
 * case, and reports a genuine leak BY PID rather than by having waited long enough.
 */
async function waitForNoSandboxChild(withinRoot, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let live = liveSandboxChildPids(withinRoot);
  while (live.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    live = liveSandboxChildPids(withinRoot);
  }
  return live;
}

/** Read the pid the fixture stamped into a tools/call result. */
function pidFromToolResult(result) {
  assert.equal(result.isError, undefined, `the call reported an error: ${JSON.stringify(result).slice(0, 400)}`);
  return JSON.parse(result.content[0].text).pid;
}

async function main() {
  console.log('test_sandbox_routing_end_to_end: a routed plugin is served from another process');

  const deployment = createRoutedDeployment({ label: 'routing' });
  const { manager, runtime, tier } = deployment;

  try {
    // -------------------------------------------------------------------------------------------
    // 1. THE DEFAULT ROUTES, and the host arms carry their own reasons.
    // -------------------------------------------------------------------------------------------
    await check('MCPOD_SANDBOX_TIER is unset, so the DEPLOYMENT decides — not this suite', () => {
      assert.equal(process.env.MCPOD_SANDBOX_TIER, undefined);
      assert.deepEqual([...tier.routedPluginNames()].sort(), [...tier.defaultRoutedPluginNames()].sort());
      assert.ok(
        tier.routedPluginNames().includes(ROUTED_NAME),
        `the routed fixture is named ${ROUTED_NAME} precisely because the default set contains it`,
      );
    });

    const manifestOf = (root) => JSON.parse(require('node:fs').readFileSync(`${root}/mcp-plugin.json`, 'utf8'));
    const decisionFor = (root) =>
      tier.resolvePluginTier({
        manifest: manifestOf(root),
        isBuiltin: true,
        rootDir: root,
        builtinRootFor: manager.findBuiltinPluginRoot,
      });

    await check('the routed fixture resolves to shared-sandbox; the two host fixtures do not', () => {
      assert.deepEqual(decisionFor(deployment.routedRoot), {
        tier: 'shared-sandbox',
        reason: 'builtin bundle root is inside the shared tier grant',
      });
      assert.deepEqual(decisionFor(deployment.hostRoot), {
        tier: 'host',
        reason: 'not in the shared tier',
      });
      assert.deepEqual(decisionFor(deployment.unroutedTierRoot), {
        tier: 'host',
        reason: 'in the shared tier but not routed by this deployment',
      });
    });

    // -------------------------------------------------------------------------------------------
    // 2. THE PLUGIN RUNS IN THE CHILD. Three plugins, three activations, one process boundary.
    // -------------------------------------------------------------------------------------------
    manager.setMcpServer(deployment.buildServer('routing-template'));

    const install = (root) => manager.install(root, { actor: 'suite', isBuiltin: true, autoActivate: true });
    const routedInstall = await install(deployment.routedRoot);
    const hostInstall = await install(deployment.hostRoot);
    const unroutedInstall = await install(deployment.unroutedTierRoot);

    assert.equal(routedInstall.pluginId, deployment.routedId);
    assert.equal(hostInstall.pluginId, deployment.hostId);
    assert.equal(unroutedInstall.pluginId, deployment.unroutedTierId);

    const supervisor = runtime.sandboxSupervisorIfBuilt();
    const session = await deployment.openSession('session-1');

    await check('activating a routed plugin constructed the supervisor', () => {
      assert.ok(supervisor, 'no sandbox supervisor exists, so nothing was routed anywhere');
    });

    let childPid = null;
    await check('a child process exists, under --permission, holding only the ROUTED plugin', async () => {
      const status = runtime.sandboxStatus();
      assert.equal(status.running, true);
      assert.equal(typeof status.pid, 'number');
      assert.notEqual(status.pid, process.pid);
      childPid = status.pid;

      const argv = require('node:fs').readFileSync(`/proc/${childPid}/cmdline`, 'utf8').split('\u0000');
      assert.equal(argv[1], '--permission', `the child's argv does not start with --permission: ${argv.slice(0, 3)}`);

      // THE CONTROL FOR SECTION 8'S ZERO, and it belongs here because here is where a live child is
      // known to exist. `liveSandboxChildPids` filters on this deployment's tempRoot appearing in a
      // child's argv; if that ever stops being true, the leak scan at the end returns [] forever and
      // certifies "nothing survived" without being able to see anything at all. The expected value
      // is `childPid` from `sandboxStatus()` — NOT a number derived from the scan, which would be
      // equal by construction and could not fail.
      assert.ok(
        liveSandboxChildPids(deployment.tempRoot).includes(childPid),
        `the leak scan cannot find the child that is running right now (pid ${childPid}), so the zero ` +
          `it reports at the end of this suite would prove nothing. The tempRoot filter in ` +
          `routed_builtin_fixture.js no longer matches this child's argv.`,
      );

      assert.deepEqual([...runtime.sandboxRoutedPluginIds()], [deployment.routedId]);
      assert.equal(runtime.isRoutedPluginId(deployment.hostId), false);
      assert.equal(runtime.isRoutedPluginId(deployment.unroutedTierId), false);

      const childTools = await supervisor.listChildTools();
      assert.ok(childTools.includes(ROUTED.where), 'the child does not hold the routed plugin');
      assert.ok(
        !childTools.includes(HOSTED.where) && !childTools.includes(UNROUTED.where),
        `the child is holding a host-tier plugin: ${JSON.stringify(childTools)}`,
      );
    });

    await check('the routed tool reports the CHILD pid; the two host-tier tools report the HOST pid', async () => {
      const routed = await session.client.callTool({ name: ROUTED.where, arguments: { echo: 'x' } });
      const hosted = await session.client.callTool({ name: HOSTED.where, arguments: { echo: 'x' } });
      const unrouted = await session.client.callTool({ name: UNROUTED.where, arguments: { echo: 'x' } });

      assert.equal(pidFromToolResult(routed), childPid, `${ROUTED.where} did not run in the sandbox child`);
      assert.equal(pidFromToolResult(hosted), process.pid, `${HOSTED.where} did not run in the host`);
      assert.equal(pidFromToolResult(unrouted), process.pid, `${UNROUTED.where} did not run in the host`);

      // And the arguments genuinely crossed: a proxy that forwarded the request CONTEXT instead of
      // the arguments (the arity trap §5.1 records) would lose this.
      assert.equal(JSON.parse(routed.content[0].text).echo, 'x');
    });

    await check('the sandbox child does not hold its host on the event loop (the Stage 1 hang canary)', () => {
      assert.equal(
        supervisor.detachedFromEventLoop,
        true,
        'the SDK stopped exposing the ChildProcess; a suite that boots a routed server will now hang instead of exiting',
      );
    });

    // -------------------------------------------------------------------------------------------
    // 3. CONTAINMENT, WITH A NEGATIVE CONTROL. Same source, same file, two different answers.
    // -------------------------------------------------------------------------------------------
    await check('the routed plugin is REFUSED BY NODE when it reads outside the grant', async () => {
      const refused = await session.client.callTool({ name: ROUTED.outside, arguments: {} });
      assert.equal(refused.isError, true, 'the routed read outside the grant SUCCEEDED');
      assert.equal(refused.structuredContent.denied.code, 'ERR_ACCESS_DENIED');
      assert.equal(refused.structuredContent.denied.permission, 'FileSystemRead');
      assert.equal(refused.structuredContent.denied.resource, deployment.outsideFile);
    });

    await check(
      'the SAME source in the host tier reads that file successfully (so it is a boundary, not a bug)',
      async () => {
        const allowed = await session.client.callTool({ name: HOSTED.outside, arguments: {} });
        assert.equal(allowed.isError, undefined, `the host-tier read failed: ${JSON.stringify(allowed).slice(0, 300)}`);
        assert.equal(allowed.content[0].text, 'synthetic-marker-outside-the-grant');
      },
    );

    // -------------------------------------------------------------------------------------------
    // 4. §5 CAPTURE/REPLAY. A later session is served everything, at no IPC cost.
    // -------------------------------------------------------------------------------------------
    await check('a session opened AFTER activation is served all three kinds, from the child', async () => {
      const activationsBefore = supervisor.activePluginIds.length;
      const childNotificationsBefore = supervisor.childListChangedCounts;

      const later = await deployment.openSession('session-2');

      assert.ok((await later.toolNames()).includes(ROUTED.where), 'a later session is not served the routed tool');
      assert.ok(
        (await later.resourceNames()).includes(ROUTED.resource),
        'a later session is not served the routed RESOURCE',
      );
      assert.ok((await later.promptNames()).includes(ROUTED.prompt), 'a later session is not served the routed PROMPT');

      const read = await later.client.readResource({ uri: ROUTED.resourceUri });
      assert.equal(JSON.parse(read.contents[0].text).pid, childPid, 'the routed RESOURCE was not read in the child');
      const prompt = await later.client.getPrompt({ name: ROUTED.prompt, arguments: {} });
      assert.equal(
        JSON.parse(prompt.messages[0].content.text).pid,
        childPid,
        'the routed PROMPT was not rendered in the child',
      );

      assert.equal(
        supervisor.activePluginIds.length,
        activationsBefore,
        'a new session cost a second sandbox/activate; capture/replay is not being reused',
      );
      assert.deepEqual(
        supervisor.childListChangedCounts,
        childNotificationsBefore,
        'a new session made the child re-register; the captured set is not being replayed',
      );
    });

    const secondSession = deployment.sessions[1];

    // -------------------------------------------------------------------------------------------
    // 5. §6 PER-CAPABILITY DISABLE, for a ROUTED plugin, on a LIVE session, for all three kinds.
    // -------------------------------------------------------------------------------------------
    await check('disabling a routed TOOL withdraws it from every live session', async () => {
      const gate = await manager.setCapabilityEnabled(deployment.routedId, 'tool', ROUTED.where, false, {
        actor: 'suite',
      });
      assert.deepEqual(gate.gateFailures, []);
      for (const live of [session, secondSession]) {
        assert.ok(!(await live.toolNames()).includes(ROUTED.where), `${live.label} still lists a disabled routed tool`);
      }
    });

    await check('THE ASYMMETRY: the CHILD still holds the tool the host now refuses to proxy', async () => {
      assert.ok(
        (await supervisor.listChildTools()).includes(ROUTED.where),
        'the child was told about the gate; §6 decides it must never be',
      );
      assert.ok(
        supervisor.disabledCapabilities.some((entry) => entry.name === ROUTED.where),
        'the supervisor gate was not seeded from the manager',
      );

      // The SDK handle is out of the picture here: call the captured proxy closure directly. For a
      // resource template on SDK 1.30.0 this is the only gate there is, which is why the manager
      // gates the supervisor for every kind rather than only where a handle failed.
      const captured = manager.getActiveRegistrations().get(deployment.routedId);
      const entry = captured.tools.find((tool) => tool.name === ROUTED.where);
      const direct = await entry.handler({ echo: 'x' }, { requestId: 'suite-gate' });
      assert.equal(direct.isError, true, 'the supervisor gate did not refuse the proxy closure');
      assert.equal(direct.structuredContent.sandbox.code, deployment.protocol.SANDBOX_CAPABILITY_WITHHELD_CODE);
      assert.equal(direct.structuredContent.sandbox.reason, 'disabled');

      // The prompt proxy has no isError channel, so the SAME gate surfaces there as a throw.
      await manager.setCapabilityEnabled(deployment.routedId, 'prompt', ROUTED.prompt, false, { actor: 'suite' });
      const promptEntry = captured.prompts.find((prompt) => prompt.name === ROUTED.prompt);
      await assert.rejects(
        () => promptEntry.handler({ requestId: 'suite-gate' }),
        (error) => error.code === deployment.protocol.SANDBOX_CAPABILITY_WITHHELD_CODE,
        'the supervisor gate did not refuse the prompt proxy closure',
      );
      await manager.setCapabilityEnabled(deployment.routedId, 'prompt', ROUTED.prompt, true, { actor: 'suite' });
    });

    await check('disabling a routed RESOURCE and a routed PROMPT withdraws them too', async () => {
      await manager.setCapabilityEnabled(deployment.routedId, 'resource', ROUTED.resource, false, { actor: 'suite' });
      await manager.setCapabilityEnabled(deployment.routedId, 'prompt', ROUTED.prompt, false, { actor: 'suite' });

      assert.ok(!(await session.resourceNames()).includes(ROUTED.resource), 'a disabled routed resource is listed');
      assert.ok(!(await session.promptNames()).includes(ROUTED.prompt), 'a disabled routed prompt is listed');

      // Resources and prompts can only fail by throwing, so this is the shape §3.5's table names.
      await assert.rejects(() => session.client.readResource({ uri: ROUTED.resourceUri }));
      await assert.rejects(() => session.client.getPrompt({ name: ROUTED.prompt, arguments: {} }));
    });

    await check('re-enabling all three puts them back, served from the child', async () => {
      await manager.setCapabilityEnabled(deployment.routedId, 'tool', ROUTED.where, true, { actor: 'suite' });
      await manager.setCapabilityEnabled(deployment.routedId, 'resource', ROUTED.resource, true, { actor: 'suite' });
      await manager.setCapabilityEnabled(deployment.routedId, 'prompt', ROUTED.prompt, true, { actor: 'suite' });

      assert.deepEqual(supervisor.disabledCapabilities, []);
      const called = await session.client.callTool({ name: ROUTED.where, arguments: { echo: 'again' } });
      assert.equal(pidFromToolResult(called), childPid);
      const read = await session.client.readResource({ uri: ROUTED.resourceUri });
      assert.equal(JSON.parse(read.contents[0].text).pid, childPid);
    });

    // -------------------------------------------------------------------------------------------
    // 6. §6 DEACTIVATE. The arithmetic is pinned because it is what proves the ROUTED plugin's
    //    registrations were on the same targets as anybody else's.
    // -------------------------------------------------------------------------------------------
    await check('deactivate withdraws the routed plugin from the template and every live session', async () => {
      const captured = manager.getActiveRegistrations().get(deployment.routedId);
      const capabilities = captured.tools.length + captured.resources.length + captured.prompts.length;
      assert.equal(capabilities, 5, 'the fixture registers three tools, one resource and one prompt');
      const targets = 1 + manager.getSessionServerCount();
      assert.equal(targets, 3, 'the template plus two sessions');

      const outcome = await manager.deactivate(deployment.routedId, { actor: 'suite' });
      assert.deepEqual(outcome.removalFailures, []);
      assert.equal(
        outcome.registrationsRemoved,
        capabilities * targets,
        'the removal arithmetic does not describe a routed plugin registered on every target',
      );

      for (const live of [session, secondSession]) {
        assert.ok(!(await live.toolNames()).includes(ROUTED.where), `${live.label} still lists a deactivated tool`);
        assert.ok(
          !(await live.resourceNames()).includes(ROUTED.resource),
          `${live.label} still lists a deactivated resource`,
        );
        assert.ok(
          !(await live.promptNames()).includes(ROUTED.prompt),
          `${live.label} still lists a deactivated prompt`,
        );
      }

      assert.deepEqual(supervisor.activePluginIds, [], 'the child is still holding a deactivated plugin');
      assert.deepEqual([...runtime.sandboxRoutedPluginIds()], []);

      // The host-tier plugins are untouched by any of it.
      assert.ok((await session.toolNames()).includes(HOSTED.where), 'deactivating the routed plugin hit a host one');
    });

    await check('re-activation puts the routed plugin back and it is callable again, in the child', async () => {
      const again = await manager.activate(deployment.routedId, { actor: 'suite' });
      assert.equal(again.activated, true);
      assert.deepEqual([...runtime.sandboxRoutedPluginIds()], [deployment.routedId]);
      const called = await session.client.callTool({ name: ROUTED.where, arguments: { echo: 'revived' } });
      assert.equal(pidFromToolResult(called), childPid, 'the re-activated plugin is no longer in the child');
    });

    // -------------------------------------------------------------------------------------------
    // 7. §3.5 THE CRASH CONTRACT, DELIVERED TO A REAL CLIENT. Runs last: it kills the child.
    // -------------------------------------------------------------------------------------------
    await check('a call in flight when the child dies reports the ratified UNKNOWN code', async () => {
      const inFlight = session.client.callTool({ name: ROUTED.sleep, arguments: { ms: 30000 } });
      // Let the request reach the child before killing it, so this is genuinely an in-flight call
      // and not a call issued to a dead pipe.
      await new Promise((resolve) => setTimeout(resolve, 250));
      process.kill(childPid, 'SIGKILL');

      const result = await inFlight;
      assert.equal(result.isError, true, 'a call whose process was killed reported success');
      assert.equal(result.structuredContent.sandbox.code, deployment.protocol.SANDBOX_OUTCOME_UNKNOWN_CODE);
      assert.equal(result.structuredContent.sandbox.outcome, 'unknown');
      assert.equal(result.structuredContent.sandbox.tool, ROUTED.sleep);
      // NOT a refusal. An operator who read this as one would grant a permission to fix a dead
      // process — which is exactly why §3.5 refused to reuse a denial code.
      assert.equal(result.structuredContent.denied, undefined);
    });

    await check('nothing respawned underneath the caller, and the next call says the same thing', async () => {
      assert.deepEqual(runtime.sandboxStatus(), { running: false, pid: null, activePlugins: 1 });
      assert.equal(supervisor.running, false);

      const after = await session.client.callTool({ name: ROUTED.where, arguments: { echo: 'after death' } });
      assert.equal(after.isError, true, 'a call after the crash succeeded, so something respawned silently');
      assert.equal(after.structuredContent.sandbox.code, deployment.protocol.SANDBOX_OUTCOME_UNKNOWN_CODE);

      // And the host tier is entirely unaffected by the sandbox dying.
      const hosted = await session.client.callTool({ name: HOSTED.where, arguments: { echo: 'x' } });
      assert.equal(pidFromToolResult(hosted), process.pid);
    });
  } finally {
    await deployment.cleanup();
  }

  // ---------------------------------------------------------------------------------------------
  // 8. NOTHING LEFT RUNNING. Scoped to THIS run's temp deployment, which appears in every child's
  //    argv, so a second concurrent run of the suite cannot be mistaken for a leak.
  //
  //    WHAT THIS DOES AND DOES NOT COVER, stated so it is not read as more than it is. Section 7
  //    SIGKILLed the child, so a broken reap does NOT redden this — that is
  //    test_sandbox_shutdown_ordering.js's job, and a no-op stopPluginSandbox reddens four of its
  //    checks. What this catches is a respawn: anything that quietly brought a new child up after
  //    the crash, or during teardown, is a process this deployment's argv names and nothing killed.
  // ---------------------------------------------------------------------------------------------
  await check('no sandbox child process outlived this suite', async () => {
    // The reap is bounded and asynchronous at the OS level, so this waits for the answer instead of
    // sleeping past the question. The CONTROL for this zero is in section 2: the same scan, with the
    // same tempRoot, found the live child while it was running. Without that, the day argv stops
    // carrying tempRoot this returns [] forever and passes having looked at nothing.
    const leaked = await waitForNoSandboxChild(deployment.tempRoot);
    assert.deepEqual(leaked, [], `sandbox child processes survived the suite: ${leaked.join(', ')}`);
  });

  if (failures > 0) {
    console.error(`\nFAIL test_sandbox_routing_end_to_end (${failures} check(s) failed)`);
    suiteDone();
    process.exit(1);
  }
  console.log('\nPASS test_sandbox_routing_end_to_end (the routed plugin ran in another process, and was contained)');
  suiteDone();
}

main().catch((error) => {
  console.error('FAIL test_sandbox_routing_end_to_end');
  console.error(error);
  suiteDone();
  process.exit(1);
});
