'use strict';

// THE NINE PACKAGES: IS THE LIST STILL THE MEASUREMENT IT CLAIMS TO BE, AND DOES THE CHILD STILL RUN?
//
// src/sandbox/grants.ts used to grant `node_modules/*` — 263 installed packages, 82 MB, 7,295 files,
// every one readable by every tenant of the shared tier. It now grants nine named packages, because
// nine is what the child's import graph actually contains. That number is only worth anything while
// something keeps re-taking the measurement, because BOTH ways of getting it wrong are silent from
// the outside:
//
//   TOO FEW   a package the child needs is missing from the list. At module load that is a boot
//             failure and it is loud. Behind an error branch or a first tool call it is a refusal
//             HOURS after a healthy-looking boot, in an error handler, at 3am. That failure mode is
//             the entire reason zabbix is still held out of the default tier, and it is the one this
//             suite is built around.
//   TOO MANY  a package the child stopped loading stays granted. Nothing breaks, which is exactly
//             why nobody notices, and the boundary quietly overstates itself again.
//
// SIX PROPERTIES:
//
//   1. THE LIST IS INSTALLED AND GRANTED, one subtree per package and nothing else under
//      node_modules. Asserted against a LITERAL set of names, never against the collection the grant
//      was computed from.
//   2. THE LIVE CONTROL, and it is the check the merge bar is written around. The SHIPPED child is
//      spawned under EXACTLY the production argv, connected to with a real MCP client, and driven
//      through activation of BOTH routed builtins (prompts and openapi-bridge), a tools/list, a real
//      tool call and four real error paths. Zero ERR_ACCESS_DENIED anywhere in its stderr. A DENY
//      row somewhere else means nothing if the child cannot boot and serve, so this comes first.
//      READ FROM A FINISHED STREAM, and the word finished is doing real work: property 2 is a
//      NEGATIVE, so there is nothing to wait FOR and a buffer read early reports "no refusal" when
//      it means "not delivered yet". driveChild now waits for the child's stderr to END and records
//      whether it did; the check asserts that first. See the comment on `finish` for what was
//      measured, and testing/helpers/stream-wait.js for why a sleep could not do this job.
//   3. THE ERROR PATHS REALLY RAN. Property 2 would pass vacuously if every request had failed for
//      an unrelated reason, so each error path is asserted to have produced the error it was aiming
//      at — not merely "an error".
//   4. NO MEMBER OF THE LIST IS REACHED FIRST ON A LAZY PATH, and this is the property that answers
//      the 3am objection instead of arguing with it. Each of the nine is dropped in turn and the
//      shipped child spawned against the result: all nine die AT BOOT, exit 1, with the package
//      named in `resource:`. So "the list is too short" is always a loud failure at startup, never a
//      refusal inside an error handler hours later. If a package ever survives being dropped, the
//      lazy case has arrived and this says so.
//   5. THE LIST IS REGENERATED FROM require.cache OF A LIVE CHILD, and diffed BOTH WAYS. This is
//      what stops the list from being a snapshot somebody maintains by eye.
//   6. THE FOUR NEIGHBOURS ARE STILL NEIGHBOURS. amqplib, axios, better-sqlite3 and express are
//      named by dist-ts/src files the child does not load; grants.ts's header rests on that reading,
//      so it is re-read here rather than left to rot.
//
// WHAT IS STILL NOT CLOSED, stated because an unstated limit is the thing this repository refuses to
// ship. Property 4 says nothing about a package the child does not load TODAY. If child-host grows a
// require into one of the four neighbours behind an error branch, no exercise here takes that branch
// and the refusal arrives at first call. Property 6 is what watches for it, and it watches the
// SOURCE, not the behaviour.
//
// BINDS NOTHING. Two stdio pipes to two short-lived children, plus ten spawns that exit immediately.
// No port, no broker, no network — every tool exercised is a status/list call or an argument
// rejection.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const CHILD_ENTRY = path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'child-host.js');
const NODE_MODULES = path.join(REPO_ROOT, 'node_modules');
const PROBE = path.join(__dirname, 'helpers', 'sandbox_require_cache_probe.js');

const { Client } = require(
  path.join(NODE_MODULES, '@modelcontextprotocol', 'sdk', 'dist', 'cjs', 'client', 'index.js'),
);
const { StdioClientTransport } = require(
  path.join(NODE_MODULES, '@modelcontextprotocol', 'sdk', 'dist', 'cjs', 'client', 'stdio.js'),
);
const {
  SANDBOX_ACTIVATE_METHOD,
  SANDBOX_DEACTIVATE_METHOD,
  SandboxActivateResultSchema,
  SandboxDeactivateResultSchema,
} = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'protocol.js'));
const { CHILD_RUNTIME_PACKAGES, computeSharedTierGrants } = require(
  path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'grants.js'),
);
const { expectCompletion } = require('./helpers/suite-completion.js');
const { collectStream } = require('./helpers/stream-wait.js');

// THE MARKER, RESTATED RATHER THAN IMPORTED, and that is not laziness. The probe installs a
// process-level `exit` handler the moment it is loaded, so `require`-ing it here would make THIS
// process dump its own require.cache onto stderr at the end of the run — noise in the group log, and
// a second marker for the parser below to trip over. The pair is kept honest by asserting the
// probe's source carries these exact strings, which is checked before the payload is read.
const REQUIRE_CACHE_MARKER = '@@MCPOD_REQUIRE_CACHE@@';
const REQUIRE_CACHE_END = '@@MCPOD_REQUIRE_CACHE_END@@';

// Every suite that spawns a sandbox child inherits the hazard that ate test_sandbox_supervisor.js:
// the child's handles are unreffed, so an await with nothing ref-counted behind it ends the process
// at exit 0 mid-suite. See testing/helpers/suite-completion.js.
const suiteDone = expectCompletion('test_sandbox_runtime_packages');

/**
 * THE NINE, WRITTEN OUT HERE AS A LITERAL.
 *
 * Deliberately not `[...CHILD_RUNTIME_PACKAGES]`. A list compared against itself is equal by
 * construction and cannot detect that it shrank; this file is the second, independent statement of
 * the same fact, so deleting a package from the constant reddens this suite instead of sailing
 * through it. Changing the tier's dependencies means editing BOTH, on purpose.
 */
const EXPECTED_PACKAGES = [
  '@modelcontextprotocol/sdk',
  'adm-zip',
  'ajv',
  'ajv-formats',
  'fast-deep-equal',
  'fast-uri',
  'json-schema-traverse',
  'zod',
  'zod-to-json-schema',
];

/**
 * The four packages the static reading found named in the granted trees but never loaded.
 *
 * Named here, not just in a comment, because they are the standing risk of the narrowing: if
 * child-host ever grows a require path into one of these, the child dies. Property 5 re-reads the
 * source to check the reading has not rotted.
 */
const KNOWN_UNLOADED_NEIGHBOURS = {
  '@vibeforge-systems/amqp-mcp-transport': path.join('dist-ts', 'src', 'transports', 'amqp', 'amqp-transport.js'),
  axios: path.join('dist-ts', 'src', 'plugins', 'marketplace', 'marketplace-client.js'),
  'better-sqlite3': path.join('dist-ts', 'src', 'plugins', 'db', 'plugin-db.js'),
  express: path.join('dist-ts', 'src', 'transports', 'core', 'streamable-http-transport.js'),
};

/** The two builtins the shipped default routes. Both must survive the narrowing, or it is not safe. */
const ROUTED_BUILTINS = ['prompts', 'openapi-bridge'];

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

/** Which installed package a path belongs to, following the realpath, or null. */
function packageOf(filePath) {
  const candidates = [filePath];
  try {
    candidates.push(fs.realpathSync(filePath));
  } catch {
    // Gone, or never on disk. The literal spelling is still worth classifying.
  }
  for (const candidate of candidates) {
    if (!candidate.startsWith(NODE_MODULES + path.sep)) {
      continue;
    }
    const parts = candidate.slice(NODE_MODULES.length + 1).split(path.sep);
    return parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
  }
  return null;
}

/**
 * Boot the shipped child under exactly these node args and drive the full exercise.
 *
 * Returns what each step produced plus the whole of the child's stderr. NOTHING HERE THROWS, and
 * that is deliberate: a package missing from CHILD_RUNTIME_PACKAGES kills the child during connect,
 * and the SDK reports that as a bare `McpError: Connection closed` with no mention of the sandbox,
 * the grant or the package. A raw stack out of the harness is a failure nobody can attribute. So the
 * failure is CAPTURED here with the child's own stderr beside it, and the checks below turn it into
 * a named assertion that quotes the ERR_ACCESS_DENIED.
 */
async function driveChild(nodeArgs) {
  const transport = new StdioClientTransport({ command: process.execPath, args: nodeArgs, stderr: 'pipe' });
  const client = new Client({ name: 'runtime-packages-suite', version: '0.0.0' }, { capabilities: {} });

  // Attached BEFORE connect, and it can be: with `stderr: 'pipe'` the SDK builds the PassThrough in
  // its CONSTRUCTOR and pipes the real fd 2 into it at spawn (client/stdio.js:57-62, :110-112, and
  // its own doc at :116-121). On a child that dies during startup this is the only evidence there
  // is, and attaching after connect would miss all of it.
  const collected = collectStream(transport.stderr, { label: "the child's stderr" });
  const run = {
    activations: {},
    errors: {},
    failure: null,
    // Whether the buffer below is FINISHED. Every negative assertion on it checks this first.
    stderrEnded: false,
    stderrEndError: null,
    stderr: () => collected.text(),
  };

  /**
   * ONE ENDING FOR ALL FOUR EXIT PATHS, AND IT IS A DELIVERY GUARANTEE RATHER THAN A GUESS.
   *
   * This used to be `setTimeout(500)` on the three failure paths and `close()` plus `setTimeout(1500)`
   * on the success path. Measured on this box, 3/3 runs against a real sandbox child: `close()`
   * already awaits the child's 'close' event (SDK client/stdio.js:150-185) and Node emits that only
   * once the stdio streams have closed, so the stderr PassThrough had ALREADY ENDED 0-2 ms BEFORE
   * close() resolved (close itself took 8-12 ms). An ended stream cannot deliver anything further,
   * so the 1500 ms could not have been protecting the read — it was 1.5 s of nothing, twice a run.
   *
   * What the sleeps could not do is notice the case they were nominally there for: close() SIGKILLs
   * and returns WITHOUT awaiting 'close' when the child outlives 2 s + 2 s (stdio.js:175-182), and a
   * buffer read there is unfinished with no way for the reader to tell. So the wait is now on the
   * stream's own end, and its OUTCOME is recorded — a deadline reddens the checks below instead of
   * letting them certify a partial read.
   */
  const finish = async () => {
    await transport.close().catch(() => undefined);
    try {
      await collected.waitForEnd({ timeoutMs: 10_000 });
      run.stderrEnded = true;
    } catch (error) {
      run.stderrEndError = String(error && error.message);
    }
    return run;
  };

  try {
    await client.connect(transport);
  } catch (error) {
    run.failure = { at: 'connect', message: String(error && error.message) };
    return finish();
  }

  try {
    for (const name of ROUTED_BUILTINS) {
      run.activations[name] = await client.request(
        {
          method: SANDBOX_ACTIVATE_METHOD,
          params: { pluginId: `builtin-${name}`, rootDir: path.join(REPO_ROOT, 'plugins', 'src', name) },
        },
        SandboxActivateResultSchema,
        { timeout: 30_000 },
      );
    }
  } catch (error) {
    run.failure = { at: 'activate', message: String(error && error.message) };
    return finish();
  }

  try {
    run.tools = await client.listTools();
    run.prompts = await client.listPrompts();
    // A REAL tool call, in the child, with no network and no configuration behind it.
    run.toolResult = await client.callTool({ name: 'openapi_bridge_status', arguments: {} }, undefined, {
      timeout: 30_000,
    });
    // And a real prompt, which is the other routed builtin's only capability kind.
    run.promptResult = await client.getPrompt(
      { name: 'cmdb_ci_classification', arguments: { ci_data: 'host: a' } },
      undefined,
      { timeout: 30_000 },
    );
  } catch (error) {
    run.failure = { at: 'serve', message: String(error && error.message) };
    return finish();
  }

  // FOUR ERROR PATHS. A package required only when something goes wrong does not appear in a
  // startup trace, and this is where the narrowing would fail hours after a clean boot.
  const errorPath = async (name, fn) => {
    try {
      run.errors[name] = { threw: false, value: await fn() };
    } catch (error) {
      run.errors[name] = { threw: true, message: String(error && error.message) };
    }
  };
  await errorPath('unknown_tool', () =>
    client.callTool({ name: 'no_such_tool_at_all', arguments: {} }, undefined, { timeout: 30_000 }),
  );
  // response_format is a zod enum with a default, so this reaches the child's OWN schema (§3, the
  // child validates) and comes back through zod's error formatting — a code path a boot never takes.
  await errorPath('bad_tool_arguments', () =>
    client.callTool({ name: 'openapi_bridge_status', arguments: { response_format: 'not-a-format' } }, undefined, {
      timeout: 30_000,
    }),
  );
  await errorPath('bad_prompt_arguments', () =>
    client.getPrompt({ name: 'cmdb_ci_classification', arguments: { ci_data: 42 } }, undefined, { timeout: 30_000 }),
  );
  await errorPath('deactivate_unknown_plugin', () =>
    client.request(
      { method: SANDBOX_DEACTIVATE_METHOD, params: { pluginId: 'never-activated-here' } },
      SandboxDeactivateResultSchema,
      { timeout: 30_000 },
    ),
  );

  // The probe writes on `exit`. Waiting for the stream to END is what makes "the marker is not
  // there" a finding rather than a guess about when the exit handler ran.
  return finish();
}

async function main() {
  console.log('test_sandbox_runtime_packages: nine packages, re-measured against the child that runs');

  if (!fs.existsSync(CHILD_ENTRY)) {
    console.error(`FAIL: ${CHILD_ENTRY} is missing. Run npm run build:ts.`);
    suiteDone();
    process.exit(1);
  }

  const grants = computeSharedTierGrants({ repoRoot: REPO_ROOT });

  // -------------------------------------------------------------- 1. the list, and what it grants

  await check('the nine are named, installed, and granted one subtree each', () => {
    assert.deepEqual(
      [...CHILD_RUNTIME_PACKAGES].sort(),
      [...EXPECTED_PACKAGES].sort(),
      'CHILD_RUNTIME_PACKAGES no longer matches the set this suite was measured against — if the ' +
        'child genuinely changed its dependencies, re-run the measurement and edit BOTH',
    );
    for (const name of EXPECTED_PACKAGES) {
      const installed = path.join(NODE_MODULES, ...name.split('/'));
      assert.ok(fs.existsSync(installed), `${name} is granted but not installed; the grant names nothing`);
      assert.ok(
        grants.runtimePaths.includes(path.join(installed, '*')),
        `${name} is not granted as a subtree; runtimePaths has ${JSON.stringify(grants.runtimePaths)}`,
      );
    }
  });

  await check('and NOTHING else under node_modules is granted', () => {
    // The check that would have caught the old grant. `node_modules/*` classifies as no package at
    // all, so the assertion is written to make that spelling fail loudly rather than pass as "zero
    // extra packages".
    const nodeModulesGrants = grants.readPaths.filter((granted) => granted.startsWith(NODE_MODULES + path.sep));
    assert.ok(nodeModulesGrants.length > 0, 'no node_modules grant at all; the child could not boot');
    const named = new Set();
    for (const granted of nodeModulesGrants) {
      const rest = granted.slice(NODE_MODULES.length + 1).split(path.sep);
      const name = rest[0] === '*' ? '<THE WHOLE TREE>' : rest[0].startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0];
      named.add(name);
    }
    assert.deepEqual(
      [...named].sort(),
      [...EXPECTED_PACKAGES].sort(),
      'the grant names a different set of packages than the measurement says the child loads',
    );
  });

  await check('a node_modules of ORDINARY DIRECTORIES needs no subtree fallback', () => {
    // runtimeAliasSubtrees is the honest report of where the narrowing is partial, and two shapes
    // put something in it: a node_modules reached through a symlink (which forces `<link>/*`, and
    // that spelling reaches every package under it), and one whose ENTRIES are links into a store
    // (pnpm, `npm link` — where no name-derived grant reaches what the resolver opens, so the whole
    // subtree is granted). Here it must be empty, and if it is not, this tree is not the shape the
    // numbers above describe and every count in this suite is about a different deployment.
    assert.deepEqual(
      grants.runtimeAliasSubtrees,
      [],
      'this tree is reached through a symlink, or its packages are linked into a store, so the ' +
        'package narrowing is partial and every count in this suite is measuring a different ' +
        'deployment shape',
    );
  });

  // --------------------------------------------------- 2 & 3. the live control, and its error paths

  const production = await driveChild([...grants.nodeArgs, CHILD_ENTRY]);

  /** The one diagnostic worth printing when the narrowing is wrong: what the child said as it died. */
  function quoteFailure(run) {
    if (!run.failure) {
      return '';
    }
    const stderr = run.stderr();
    const denial = stderr.match(/[^\n]*(?:ERR_ACCESS_DENIED|Access to this API has been restricted)[^\n]*/g);
    return (
      `the child failed at ${run.failure.at}: ${run.failure.message}. ` +
      (denial
        ? `It was refused a read, which means a package it needs is missing from CHILD_RUNTIME_PACKAGES:\n    ${denial.slice(0, 4).join('\n    ')}`
        : run.stderrEnded
          ? `No ERR_ACCESS_DENIED on its finished stderr, so this is NOT the grant. stderr:\n${stderr.slice(0, 800)}`
          : `stderr did NOT finish, so absence here certifies nothing — this diagnostic cannot tell ` +
            `you whether the grant was the cause. stderr so far:\n${stderr.slice(0, 800)}`)
    );
  }

  await check('THE CONTROL: the shipped child boots on the narrowed grant and activates both routed builtins', () => {
    assert.equal(production.failure, null, quoteFailure(production));
    assert.deepEqual(
      ROUTED_BUILTINS.map((name) => production.activations[name].pluginId),
      ROUTED_BUILTINS.map((name) => `builtin-${name}`),
      'a routed builtin failed to activate under the narrowed grant',
    );
    assert.deepEqual(
      production.activations['openapi-bridge'].capabilities.tools.map((tool) => tool.name).sort(),
      ['openapi_bridge_list_specs', 'openapi_bridge_status'],
      'openapi-bridge advertised a different tool set; it did not load the way this suite measured it',
    );
    assert.ok(
      production.activations.prompts.capabilities.prompts.map((entry) => entry.name).includes('cmdb_ci_classification'),
      'prompts activated without the prompt the call below uses',
    );
  });

  await check('and serves a real tool call and a real prompt from inside it', () => {
    assert.equal(production.failure, null, quoteFailure(production));
    assert.notEqual(
      production.toolResult.isError,
      true,
      `openapi_bridge_status failed: ${JSON.stringify(production.toolResult).slice(0, 300)}`,
    );
    assert.ok(production.promptResult.messages.length > 0, 'the routed prompt returned no messages');
    assert.ok(
      production.tools.tools.map((tool) => tool.name).includes('openapi_bridge_status'),
      'the child does not list the tool it just served',
    );
  });

  await check('the four error paths each produced the failure they were aiming at', () => {
    // Property 2 would pass vacuously on a child that answered nothing, so each of these is pinned
    // to its own message rather than to "an error happened".
    assert.equal(production.failure, null, quoteFailure(production));
    assert.match(
      production.errors.unknown_tool.threw
        ? production.errors.unknown_tool.message
        : JSON.stringify(production.errors.unknown_tool.value),
      /no_such_tool_at_all/,
      'the unknown-tool path did not reject by name',
    );
    const badArgs = production.errors.bad_tool_arguments;
    assert.match(
      badArgs.threw ? badArgs.message : JSON.stringify(badArgs.value),
      /not-a-format|invalid|expected/i,
      'a tool call with a value outside its enum was accepted; the child is not validating, so this ' +
        'path exercised nothing',
    );
    assert.ok(production.errors.bad_prompt_arguments.threw, 'a prompt call with a wrong-typed argument was accepted');
    assert.match(
      production.errors.deactivate_unknown_plugin.message ?? '',
      /never-activated-here/,
      'deactivating an unknown plugin did not name it',
    );
  });

  await check('NOT ONE ERR_ACCESS_DENIED anywhere in that child, boot to shutdown', () => {
    // The whole narrowing, in one assertion. A package missing from CHILD_RUNTIME_PACKAGES surfaces
    // here — at module load as a dead child, on an error branch as a refusal logged by the loader
    // while everything else still looks healthy.
    //
    // AND THE PRECONDITION IS THE POINT OF THE PRECONDITION. This is a SECURITY claim shaped as a
    // negative: there is no needle to wait for, so the only sound moment to read is once nothing
    // further can arrive. Getting that wrong does not flake the assertion — it DELETES it, silently,
    // in green. An over-narrowed grant could be refused by the runtime, have its ERR_ACCESS_DENIED
    // still in the pipe, and a check that read anyway would certify the grant clean. So an
    // unfinished stream fails HERE, and says which of the two things happened.
    assert.ok(
      production.stderrEnded,
      `the child's stderr never finished, so this check observed nothing rather than nothing-wrong — ` +
        `it CANNOT certify the grant. This is a deadline, not a refusal: ${production.stderrEndError}`,
    );
    const stderr = production.stderr();
    const denials = stderr.match(/ERR_ACCESS_DENIED|Access to this API has been restricted/g) ?? [];
    assert.deepEqual(
      denials,
      [],
      `the narrowed grant refused the child something it needs. stderr:\n${stderr.slice(0, 1500)}`,
    );
  });

  // ------------------------------------ 3b. and none of the nine is reached first on a LAZY path

  await check('dropping ANY one of the nine kills the child at BOOT, naming the package', () => {
    // THE MEASUREMENT THAT MADE THE NARROWING SHIPPABLE, and it is cheap enough to keep taking.
    //
    // The whole objection to a package allowlist is the lazily-required member: the child boots
    // clean, serves for hours, and is then refused a read inside an error handler. This asks the
    // question directly — drop each package in turn, spawn the SHIPPED child, and see WHERE it
    // fails. All nine fail at boot, exit 1, with the package named in `resource:`. There is no lazy
    // member to be surprised by, so a wrong list is always loud.
    //
    // If this ever reports a package the child SURVIVES without, that is not a test to relax: it
    // means the list has a member reached only later, and the 3am failure mode has arrived.
    const pluginGrants = grants.pluginPaths;
    const distTs = grants.runtimePaths.filter((granted) => granted.includes(`${path.sep}dist-ts${path.sep}`));
    const packageGrant = (name) => path.join(NODE_MODULES, ...name.split('/'), '*');

    const spawnWith = (packages) =>
      spawnSync(
        process.execPath,
        [
          '--permission',
          ...[...distTs, ...pluginGrants, ...packages.map(packageGrant)].map((g) => `--allow-fs-read=${g}`),
          CHILD_ENTRY,
        ],
        { encoding: 'utf8', input: '', timeout: 30_000 },
      );

    // The control, and it is not optional: if the full set did not boot here either, every row
    // below would be measuring a broken harness rather than a missing package.
    const control = spawnWith(EXPECTED_PACKAGES);
    assert.equal(
      control.status,
      0,
      `the control failed: the full package set did not boot the child, so every DENY below is ` +
        `meaningless. stderr: ${String(control.stderr ?? '').slice(0, 400)}`,
    );

    const survived = [];
    const unnamed = [];
    for (const dropped of EXPECTED_PACKAGES) {
      const result = spawnWith(EXPECTED_PACKAGES.filter((name) => name !== dropped));
      const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
      if (result.status === 0 || !/ERR_ACCESS_DENIED/.test(output)) {
        survived.push(dropped);
        continue;
      }
      // The refusal must NAME the package, or SandboxStartupError quotes stderr that says nothing
      // an operator can act on.
      if (!output.includes(`${path.sep}${dropped.split('/').join(path.sep)}${path.sep}`)) {
        unnamed.push(`${dropped} (refused: ${(output.match(/resource: '([^']*)'/) || [])[1] ?? '?'})`);
      }
    }
    assert.deepEqual(
      survived,
      [],
      `the child booted WITHOUT these packages, so each is reached only on a later path — the ` +
        `refusal will arrive at first call instead of at boot: ${survived.join(', ')}`,
    );
    assert.deepEqual(
      unnamed,
      [],
      `dropping these killed the child, but the refusal does not name them, so the startup error ` +
        `cannot tell an operator which grant to add: ${unnamed.join(', ')}`,
    );
  });

  // ------------------------------------------------------------------- 4. regenerate, and diff both ways

  await check("the list regenerated from the child's own require.cache is exactly the nine", async () => {
    // The marker strings are restated in this file rather than imported (see the top). This is what
    // keeps the two copies honest: a rename in the probe fails HERE, naming the cause, instead of
    // surfacing as "the probe wrote no marker" and reading like a dead child.
    const probeSource = fs.readFileSync(PROBE, 'utf8');
    assert.ok(
      probeSource.includes(REQUIRE_CACHE_MARKER) && probeSource.includes(REQUIRE_CACHE_END),
      'the probe no longer writes the markers this suite parses; they are declared in both files',
    );
    const withProbe = await driveChild([
      ...grants.nodeArgs,
      // The probe is a TEST grant and nothing else grants it. See the helper's header.
      `--allow-fs-read=${PROBE}`,
      '--require',
      PROBE,
      CHILD_ENTRY,
    ]);
    assert.equal(withProbe.failure, null, quoteFailure(withProbe));
    // The marker is written from an `exit` handler, so "it is not in the buffer" has two very
    // different causes and they need different fixes: the probe did not write, or the child was
    // SIGKILLed before its exit handler could. Only a FINISHED stream can tell them apart, which is
    // why this is asserted before the buffer is searched rather than folded into the message.
    assert.ok(
      withProbe.stderrEnded,
      `the probed child's stderr never finished, so a missing marker below would be unattributable: ` +
        `${withProbe.stderrEndError}`,
    );
    const stderr = withProbe.stderr();
    const start = stderr.indexOf(REQUIRE_CACHE_MARKER);
    assert.ok(
      start >= 0,
      `the child's stderr ENDED without the require.cache marker, so the probe did not write it — ` +
        `this is not a timing artefact, the stream is finished. stderr:\n${stderr.slice(-1200)}`,
    );
    const payload = stderr.slice(start + REQUIRE_CACHE_MARKER.length, stderr.indexOf(REQUIRE_CACHE_END, start));
    assert.ok(!payload.startsWith('ERROR:'), `the probe failed inside the child: ${payload}`);

    const modules = JSON.parse(payload);
    assert.ok(modules.length > 100, `only ${modules.length} modules in require.cache; the child barely started`);

    const loaded = new Set();
    for (const modulePath of modules) {
      const name = packageOf(modulePath);
      if (name) {
        loaded.add(name);
      }
    }
    assert.deepEqual(
      [...loaded].sort(),
      [...EXPECTED_PACKAGES].sort(),
      'the child no longer loads exactly the nine packages it is granted. A package it has STARTED ' +
        'loading must be added to CHILD_RUNTIME_PACKAGES (and to EXPECTED_PACKAGES here) or the ' +
        'next deployment dies at boot; one it has STOPPED loading must be removed, or the grant is ' +
        'overstating itself again',
    );
  });

  // ------------------------------- 5. the standing risk, kept from rotting into a stale comment

  await check('the four unloaded neighbours are still exactly that: named in dist-ts/src, never loaded', () => {
    // grants.ts's header says these four are the reason the narrowing has a risk at all. If one of
    // them moves into a file the child DOES load, this goes red before the child does.
    for (const [packageName, relativeFile] of Object.entries(KNOWN_UNLOADED_NEIGHBOURS)) {
      const file = path.join(REPO_ROOT, relativeFile);
      assert.ok(fs.existsSync(file), `${relativeFile} is gone; the reading in grants.ts's header needs re-taking`);
      const source = fs.readFileSync(file, 'utf8');
      assert.match(
        source,
        new RegExp(`require\\(["']${packageName.replace(/[.*+?^$()|[\]\\]/g, '\\$&')}["']\\)`),
        `${relativeFile} no longer requires ${packageName}; the header's static reading is stale`,
      );
      assert.ok(
        !EXPECTED_PACKAGES.includes(packageName),
        `${packageName} is now granted, so it is no longer one of the neighbours held out`,
      );
    }
    const childSource = fs.readFileSync(path.join(REPO_ROOT, 'src', 'sandbox', 'child-host.ts'), 'utf8');
    for (const packageName of Object.keys(KNOWN_UNLOADED_NEIGHBOURS)) {
      assert.doesNotMatch(
        childSource,
        new RegExp(`['"]${packageName.replace(/[.*+?^$()|[\]\\]/g, '\\$&')}['"]`),
        `child-host.ts now names ${packageName}, which is NOT in the runtime grant — the child will ` +
          'be refused it, at boot or on the first branch that reaches it',
      );
    }
  });

  if (failures > 0) {
    console.error(`FAIL test_sandbox_runtime_packages (${failures} check(s) failed)`);
    suiteDone();
    process.exit(1);
  }
  console.log('PASS test_sandbox_runtime_packages (nine packages, a child that boots on them, and a diff both ways)');
  suiteDone();
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  suiteDone();
  process.exit(1);
});
