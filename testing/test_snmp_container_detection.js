'use strict';

// A DENIED READ IS NOT EVIDENCE OF ABSENCE.
//
// THE DEFECT THIS PINS. plugins/src/snmp/src/tools.ts decided, at MODULE LOAD, how SNMP binaries
// would be invoked:
//
//   function isRunningInContainer() {
//     try { return fs.existsSync('/.dockerenv') || (... '/proc/1/cgroup' ...); }
//     catch { return false; }                      // <-- the whole bug
//   }
//   const IN_CONTAINER = isRunningInContainer();
//
// `fs.existsSync` is contracted to RETURN a boolean, so every caller reads a throw as impossible.
// Under `node --permission` it is not: an ungranted path makes it throw ERR_ACCESS_DENIED (verified
// on Node 22 — it carries `permission: 'FileSystemRead'` and the `resource`) instead of returning
// false. The bare catch turned "I was refused, I know nothing" into the confident claim "there is
// no /.dockerenv here, so we are NOT in a container" — the exact opposite of the truth on the
// containerised production deployment.
//
// WHY THAT IS AN OUTAGE AND NOT A COSMETIC WRONG ANSWER. IN_CONTAINER=false is what selects the
// docker-exec dispatch path: every SNMP command first runs `which` and `docker ps`, and shells
// `docker exec <name> snmpget ...` as soon as a container name resolves — which is exactly what
// MCP_OD_SNMP_DOCKER_CONTAINER exists to supply. Inside a container there is no docker CLI and no
// socket, so the tool fails; and under a sandbox those two probes are themselves child_process
// spawns that the same policy will refuse. Nothing logs, nothing warns, no error mentions
// containers or permissions: SNMP tools just stop working, wearing an SNMP-shaped error, for a
// reason that is not SNMP. And because the probe runs at module load, it is decided once, before
// any tool is called, so no retry or reconfiguration can shake it loose.
//
// WHAT THE FIX MUST DO, and what each section below actually checks:
//   1. keep "checked, not a container" and "could not check" as DIFFERENT verdicts;
//   2. under uncertainty run binaries DIRECTLY — wrong-in-a-container is silent and total, whereas
//      wrong-on-a-host either just works (net-snmp installed) or fails loudly with ENOENT;
//   3. SAY SO on stderr, naming the refused paths and the override that pins the decision;
//   4. not over-correct: a probe that genuinely answers "no" must still produce the host verdict.
//
// NO --permission REQUIRED. The refusals here are synthetic errors carrying the shape Node sets,
// injected two ways: into the exported detection function, and onto `node:fs` before a fresh
// require of the compiled plugin, which is the only way to exercise the module-load decision. A
// suite that could only run under --permission would only work in the environment that does not
// exist yet — the environment this change exists to make safe.
//
// Both compiled trees are checked. dist-ts/ and plugins/src/<name>/dist are separate builds of the
// same source and have diverged before; production loads the latter, the test harness the former.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');

const REPO = path.resolve(__dirname, '..');

const DOCKERENV = '/.dockerenv';
const INIT_CGROUP = '/proc/1/cgroup';
const OVERRIDE_KEY = 'MCP_OD_SNMP_IN_CONTAINER';

// Synthetic throughout: RFC 5737 TEST-NET-1 and a container name that exists nowhere.
const HOST = '192.0.2.10';
const SYNTHETIC_CONTAINER = 'synthetic-mcp-server-1';

const BUILD_TREES = [
  { label: 'dist-ts', dir: path.join(REPO, 'dist-ts', 'plugins', 'src', 'snmp', 'src') },
  { label: 'plugins/src/snmp/dist', dir: path.join(REPO, 'plugins', 'src', 'snmp', 'dist') },
];

// ---------------------------------------------------------------------------------------------
// Synthetic refusals.
// ---------------------------------------------------------------------------------------------

// The shape Node's permission model actually throws. `code` is what any classifier may key on;
// message text is deliberately NOT load-bearing anywhere in the fix.
function accessDenied(resource) {
  const error = new Error(`Access to this API has been restricted. resource: ${resource}`);
  error.code = 'ERR_ACCESS_DENIED';
  error.permission = 'FileSystemRead';
  error.resource = resource;
  return error;
}

function errnoError(code) {
  const error = new Error(`${code}: synthetic`);
  error.code = code;
  return error;
}

/**
 * Builds the injected probe set. `dockerenv` is 'present' | 'absent' | 'denied'; `cgroup` is
 * 'denied' | 'missing' (ENOENT) | 'eacces' | a literal file body.
 */
function makeProbes(spec) {
  const warnings = [];
  const consulted = [];

  const probes = {
    existsSync(target) {
      consulted.push(target);
      assert.equal(target, DOCKERENV, `detection probed an unexpected path with existsSync: ${target}`);
      if (spec.dockerenv === 'denied') {
        throw accessDenied(DOCKERENV);
      }
      return spec.dockerenv === 'present';
    },
    readFileSync(target) {
      consulted.push(target);
      assert.equal(target, INIT_CGROUP, `detection probed an unexpected path with readFileSync: ${target}`);
      if (spec.cgroup === 'denied') {
        throw accessDenied(INIT_CGROUP);
      }
      if (spec.cgroup === 'missing') {
        throw errnoError('ENOENT');
      }
      if (spec.cgroup === 'eacces') {
        throw errnoError('EACCES');
      }
      return spec.cgroup;
    },
    env: spec.env || {},
    warn: (message) => warnings.push(message),
  };

  return { probes, warnings, consulted };
}

// ---------------------------------------------------------------------------------------------
// Section 1 — the detection function itself, per compiled tree.
// ---------------------------------------------------------------------------------------------

function testBothProbesRefused(tools, label) {
  const { probes, warnings } = makeProbes({ dockerenv: 'denied', cgroup: 'denied' });
  const detection = tools.detectContainerEnvironment(probes);

  // THE LOAD-BEARING ASSERTION. The old code answered this case with `false`, which downstream
  // meant "host", which meant docker-exec.
  assert.notEqual(
    detection.verdict,
    'host',
    'two refused reads must NEVER be reported as the positive finding "not in a container"',
  );
  assert.equal(
    detection.verdict,
    'indeterminate',
    'a refusal must produce its own verdict, distinct from both container and host',
  );

  assert.equal(
    detection.execMode,
    'direct',
    'under uncertainty snmp binaries must run directly: guessing host inside a container is a silent total outage, guessing container on a host is at worst a loud ENOENT',
  );
  assert.notEqual(
    detection.execMode,
    'docker-exec',
    'an unproven host verdict must not send the plugin down the docker exec path',
  );

  // The verdict has to be actionable, not just correct.
  assert.equal(detection.unreadable.length, 2, 'both refused probes must be recorded');
  assert.ok(
    detection.unreadable.some((entry) => entry.includes(DOCKERENV)),
    `the refused ${DOCKERENV} probe must be named`,
  );
  assert.ok(
    detection.unreadable.some((entry) => entry.includes(INIT_CGROUP)),
    `the refused ${INIT_CGROUP} probe must be named`,
  );
  assert.ok(
    detection.unreadable.every((entry) => entry.includes('ERR_ACCESS_DENIED')),
    'each record must carry the code that refused it, so the cause is not guesswork',
  );

  // Section 3 of the contract: an operator must be told, not left to infer it from behaviour.
  assert.equal(warnings.length, 1, 'an indeterminate verdict must emit exactly one operator warning');
  const warning = warnings[0];
  assert.ok(warning.includes('INDETERMINATE'), 'the warning must state that detection failed');
  assert.ok(
    warning.includes(DOCKERENV) && warning.includes(INIT_CGROUP),
    'the warning must name the paths that were refused',
  );
  assert.ok(
    warning.includes(OVERRIDE_KEY),
    `the warning must name ${OVERRIDE_KEY}, the knob that resolves this deterministically`,
  );

  console.log(`  ok [${label}] both probes refused -> indeterminate + direct exec + one warning`);
}

function testRefusalDoesNotErasePositiveEvidence(tools, label) {
  const { probes, warnings } = makeProbes({ dockerenv: 'denied', cgroup: '12:memory:/docker/abc123' });
  const detection = tools.detectContainerEnvironment(probes);

  assert.equal(
    detection.verdict,
    'container',
    'one confirmed container marker is a fact; a denial on the other probe cannot subtract from it',
  );
  assert.equal(detection.execMode, 'direct');
  assert.equal(
    detection.unreadable.length,
    1,
    'the denial is still recorded even though it did not change the verdict',
  );
  assert.equal(warnings.length, 0, 'a settled verdict must not warn');

  console.log(`  ok [${label}] a refusal alongside positive evidence still resolves to container`);
}

function testGenuineAbsenceStillYieldsHost(tools, label) {
  const { probes, warnings } = makeProbes({ dockerenv: 'absent', cgroup: '0::/user.slice/user-1000.slice' });
  const detection = tools.detectContainerEnvironment(probes);

  // Guards the over-correction: "call everything indeterminate" would pass section 1 and break
  // every real host deployment, which relies on the docker-exec path.
  assert.equal(detection.verdict, 'host', 'probes that actually answered must still produce a host verdict');
  assert.equal(
    detection.execMode,
    'docker-exec',
    'a confirmed host must keep using the docker exec path; the fix must not swallow the host case',
  );
  assert.equal(detection.unreadable.length, 0);
  assert.equal(warnings.length, 0, 'a confident answer must not nag');

  console.log(`  ok [${label}] answered probes with no container marker -> host + docker exec`);
}

function testMissingProcIsRealEvidence(tools, label) {
  const { probes } = makeProbes({ dockerenv: 'absent', cgroup: 'missing' });
  const detection = tools.detectContainerEnvironment(probes);

  // ENOENT is the one failure that IS an answer: /proc does not exist on macOS or Windows, and
  // that genuinely means "not a Linux container". Treating it as unknown would push every
  // non-Linux developer onto the direct path for no reason.
  assert.equal(
    detection.verdict,
    'host',
    'ENOENT on /proc/1/cgroup is a real answer (no /proc at all), not a failure to check',
  );
  assert.equal(detection.unreadable.length, 0);

  console.log(`  ok [${label}] ENOENT on ${INIT_CGROUP} counts as absence, not as unknown`);
}

function testOrdinaryPermissionErrorIsAlsoUnknown(tools, label) {
  const { probes } = makeProbes({ dockerenv: 'absent', cgroup: 'eacces' });
  const detection = tools.detectContainerEnvironment(probes);

  // The rule is about what we learned, not about which layer refused us. A POSIX EACCES tells us
  // exactly as much about the file's contents as Node's ERR_ACCESS_DENIED does: nothing.
  assert.equal(
    detection.verdict,
    'indeterminate',
    'an ordinary EACCES is a read we were not allowed to perform, so it is not evidence either',
  );
  assert.equal(detection.execMode, 'direct');

  console.log(`  ok [${label}] EACCES is treated as unknown, not as absence`);
}

function testDockerEnvPresentStillDetected(tools, label) {
  const { probes } = makeProbes({ dockerenv: 'present', cgroup: 'unused' });
  const detection = tools.detectContainerEnvironment(probes);

  assert.equal(detection.verdict, 'container', `${DOCKERENV} must still be a positive detection`);
  assert.equal(detection.execMode, 'direct');

  console.log(`  ok [${label}] ${DOCKERENV} present -> container (unchanged behaviour)`);
}

function testOverridePinsTheDecision(tools, label) {
  for (const [value, verdict, execMode] of [
    ['true', 'container', 'direct'],
    ['0', 'host', 'docker-exec'],
  ]) {
    // Both probes refused: the override has to work in precisely the situation that motivates it,
    // so it must be consulted BEFORE anything touches the filesystem.
    const { probes, warnings, consulted } = makeProbes({
      dockerenv: 'denied',
      cgroup: 'denied',
      env: { [OVERRIDE_KEY]: value },
    });
    const detection = tools.detectContainerEnvironment(probes);

    assert.equal(detection.verdict, verdict, `${OVERRIDE_KEY}=${value} must pin the verdict to ${verdict}`);
    assert.equal(detection.execMode, execMode);
    assert.equal(consulted.length, 0, 'an explicit override must not need the filesystem at all');
    assert.equal(warnings.length, 0, 'a pinned decision is not an uncertain one');
  }

  const { probes, warnings } = makeProbes({
    dockerenv: 'absent',
    cgroup: 'unused',
    env: { [OVERRIDE_KEY]: 'perhaps' },
  });
  const detection = tools.detectContainerEnvironment(probes);
  assert.equal(detection.verdict, 'host', 'an unusable override must fall back to probing, not to a guess');
  assert.equal(warnings.length, 1, 'an operator who thinks they pinned this and has not must be told');
  assert.ok(
    warnings[0].includes(OVERRIDE_KEY) && warnings[0].includes('perhaps'),
    'the warning must quote the value it could not use',
  );

  console.log(`  ok [${label}] ${OVERRIDE_KEY} pins both directions; an unusable value warns and falls through`);
}

// ---------------------------------------------------------------------------------------------
// Section 2 — the decision as it is actually made: at module load, from the real `node:fs`.
// ---------------------------------------------------------------------------------------------

/**
 * Denies ONLY the two container-probe paths and delegates everything else to the real fs, which is
 * how a partial --allow-fs-read grant behaves. A blanket stub would also break `require` itself.
 */
function installFsDenial() {
  const realExistsSync = fs.existsSync;
  const realReadFileSync = fs.readFileSync;

  fs.existsSync = function existsSync(target, ...rest) {
    if (target === DOCKERENV || target === INIT_CGROUP) {
      throw accessDenied(target);
    }
    return realExistsSync.call(this, target, ...rest);
  };
  fs.readFileSync = function readFileSync(target, ...rest) {
    if (target === DOCKERENV || target === INIT_CGROUP) {
      throw accessDenied(target);
    }
    return realReadFileSync.call(this, target, ...rest);
  };

  return function restore() {
    fs.existsSync = realExistsSync;
    fs.readFileSync = realReadFileSync;
  };
}

function purgeModuleCache(dir) {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(dir + path.sep)) {
      delete require.cache[key];
    }
  }
}

function testModuleLoadUnderDenial(tree) {
  purgeModuleCache(tree.dir);

  const restoreFs = installFsDenial();
  const realWarn = console.warn;
  const warnings = [];
  console.warn = (message) => warnings.push(String(message));

  let tools;
  try {
    // The compiled CJS holds `node:fs` through the module cache, so replacing the properties on the
    // cached builtin is exactly what the plugin sees at load. Nothing here needs --permission.
    tools = require(path.join(tree.dir, 'tools.js'));
  } finally {
    console.warn = realWarn;
    restoreFs();
  }

  const detection = tools.CONTAINER_DETECTION;

  // THE REGRESSION. Under the old `catch { return false }` the module-load constant said "host".
  assert.notEqual(
    detection.verdict,
    'host',
    'a plugin loaded with both container probes refused must NOT conclude at module load that it is on a host',
  );
  assert.equal(
    detection.verdict,
    'indeterminate',
    'the module-load verdict must record that the check could not be performed',
  );
  assert.equal(
    detection.execMode,
    'direct',
    'the module-load execution mode under refusal must be direct, not docker exec',
  );

  assert.ok(
    warnings.some((line) => line.includes('INDETERMINATE') && line.includes(OVERRIDE_KEY)),
    'loading the plugin without being able to check must put a warning on stderr, not pick a branch in silence',
  );

  console.log(`  ok [${tree.label}] module load under refusal -> indeterminate, direct, warned on stderr`);
  purgeModuleCache(tree.dir);
}

// ---------------------------------------------------------------------------------------------
// Section 3 — the consequence: which binary actually gets spawned.
// ---------------------------------------------------------------------------------------------

function installChildProcessStub(calls) {
  const realSpawn = childProcess.spawn;
  const realSpawnSync = childProcess.spawnSync;

  childProcess.spawnSync = (command, args) => {
    calls.push({ kind: 'spawnSync', command, args });
    return { status: 0, stdout: '', stderr: '' };
  };

  childProcess.spawn = (command, args) => {
    calls.push({ kind: 'spawn', command, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('.1.3.6.1.2.1.1.1.0 = STRING: synthetic-device\n'));
      child.emit('close', 0);
    });
    return child;
  };

  return function restore() {
    childProcess.spawn = realSpawn;
    childProcess.spawnSync = realSpawnSync;
  };
}

async function testDispatchUnderDenial(tree) {
  purgeModuleCache(tree.dir);

  const calls = [];
  const restoreChildProcess = installChildProcessStub(calls);
  const restoreFs = installFsDenial();
  const realWarn = console.warn;
  console.warn = () => {};

  // MCP_OD_SNMP_DOCKER_CONTAINER is the documented way to name the container to exec into, so
  // setting it makes resolveDockerContainerName() short-circuit and the docker-exec branch
  // reachable with no docker daemon anywhere in this test. It is set here rather than left to
  // `docker ps` so the check is deterministic on any machine: the assertion below must fail
  // because the code chose docker, never because a developer happened to have containers running.
  const realContainerEnv = process.env.MCP_OD_SNMP_DOCKER_CONTAINER;
  process.env.MCP_OD_SNMP_DOCKER_CONTAINER = SYNTHETIC_CONTAINER;

  try {
    const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');
    const plugin = await captureTypedPlugin('snmp');

    const createSession = plugin.findTool('mcp_od_snmp_create_session');
    assert.ok(createSession, 'mcp_od_snmp_create_session must be registered');
    const created = await createSession.handler(
      createSession.inputSchema.parse({ host: HOST, community: 'public', version: '2c', response_format: 'json' }),
    );
    const sessionId = created.structuredContent.sessionId;
    assert.ok(sessionId, 'a session id is required to drive mcp_od_snmp_get');

    const get = plugin.findTool('mcp_od_snmp_get');
    const response = await get.handler(
      get.inputSchema.parse({ sessionId, oids: ['1.3.6.1.2.1.1.1.0'], response_format: 'json' }),
    );
    assert.equal(response.isError, undefined, `mcp_od_snmp_get must succeed: ${response.content?.[0]?.text}`);
  } finally {
    if (realContainerEnv === undefined) {
      delete process.env.MCP_OD_SNMP_DOCKER_CONTAINER;
    } else {
      process.env.MCP_OD_SNMP_DOCKER_CONTAINER = realContainerEnv;
    }
    console.warn = realWarn;
    restoreFs();
    restoreChildProcess();
    purgeModuleCache(tree.dir);
  }

  const spawned = calls.filter((call) => call.kind === 'spawn');
  assert.ok(spawned.length > 0, 'the stub must actually have been reached, or this proves nothing');

  // THE PRODUCTION BREAK, stated as an assertion. Old code: spawn('docker', ['exec',
  // 'synthetic-mcp-server-1', 'snmpget', ...]) issued from inside that same container.
  for (const call of calls) {
    assert.notEqual(
      call.command,
      'docker',
      'a plugin that could not check whether it is containerised must not shell out to docker: inside a container there is no docker CLI or socket, and every SNMP tool fails wearing an SNMP-shaped error',
    );
  }
  assert.equal(spawned[0].command, 'snmpget', 'the snmp binary must be invoked directly when detection was refused');

  console.log(`  ok [${tree.label}] refused detection dispatches snmpget directly, never docker exec`);
}

// ---------------------------------------------------------------------------------------------

async function main() {
  for (const tree of BUILD_TREES) {
    assert.ok(
      fs.existsSync(path.join(tree.dir, 'tools.js')),
      `${tree.label} is not built. Run npm run build:ts && npm run build:plugins.`,
    );

    const tools = require(path.join(tree.dir, 'tools.js'));
    assert.equal(
      typeof tools.detectContainerEnvironment,
      'function',
      `${tree.label} must export detectContainerEnvironment so the decision is testable without --permission`,
    );

    testBothProbesRefused(tools, tree.label);
    testRefusalDoesNotErasePositiveEvidence(tools, tree.label);
    testGenuineAbsenceStillYieldsHost(tools, tree.label);
    testMissingProcIsRealEvidence(tools, tree.label);
    testOrdinaryPermissionErrorIsAlsoUnknown(tools, tree.label);
    testDockerEnvPresentStillDetected(tools, tree.label);
    testOverridePinsTheDecision(tools, tree.label);

    purgeModuleCache(tree.dir);
    testModuleLoadUnderDenial(tree);
  }

  // Dispatch is driven through the typed plugin harness, which loads dist-ts by construction.
  await testDispatchUnderDenial(BUILD_TREES[0]);

  console.log('PASS test_snmp_container_detection');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
