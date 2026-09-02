'use strict';

// THE FIFTH THING THAT STAYS OPEN FOR A ROUTED PLUGIN, ASSERTED TO STILL BE OPEN.
//
// SECURITY.md lists five limits that survive the sandbox for a plugin routed into it, and says each
// is asserted to still be open by a suite on the merge bar. Four had one. The fifth did not, and it
// is the one that needs no filesystem access to be worth anything:
//
//   supervisor.ts:354  this.env = options.env ?? process.env
//   supervisor.ts:415  env: this.env as Record<string, string>   (handed to StdioClientTransport)
//   plugin-tier-runtime.ts:449-464  production constructs the supervisor with NO `env`
//
// So the sandbox child holds every variable the server process holds. One of them is
// `MCP_CREDS_KEY`, which plugins/src/credentials/src/creds-crypto.ts:51 decodes as the AES-256
// master key for the credential store. The consequence is not "a contained plugin can read the
// environment" — it is that any co-tenant of the shared tier can decrypt every stored credential
// while reading no file at all. `--permission` constrains the filesystem; it has nothing to say
// about the environment, so none of the grant work touches this.
//
// This suite measures that end to end: a synthetic plugin, activated inside the REAL sandbox child
// spawned by the REAL supervisor under `--permission`, reads a `MCP_CREDS_KEY` that was set on THIS
// process and hands it back over the IPC channel.
//
// THE CONTROLS, because "the child saw the variable" and "the child saw nothing" are both easy to
// report by accident:
//
//   1. A SECOND child is spawned with an explicit narrow `env`, and must NOT see either parent
//      marker — so the exposure is a property of passing `process.env`, not of how children work.
//   2. That same narrow child MUST see a marker that WAS passed to it. Without this, its two nulls
//      would equally well mean "the fixture's env read is broken" or "the tool never ran".
//   3. Both children must be spawned with `--permission` in argv. An exposure measured in a child
//      that was never contained would say nothing about the contained one.
//   4. The fixture must contain no filesystem access whatsoever, checked against its own source, so
//      "with zero filesystem access" is a property of the probe rather than a claim about it.
//   5. The wide child's environment must be strictly larger than the narrow child's, which is the
//      measured form of "omitting env would drop the child to the six variables
//      getDefaultEnvironment() re-inherits regardless".
//
// IF THIS SUITE GOES RED because the child no longer inherits `process.env`, that is not a
// regression — it is the narrowing that TIER3_DESIGN §Q3 describes, and the fix is to delete this
// suite in the same commit that removes the fifth bullet from SECURITY.md, the environment
// subsection from docs/PLUGIN_SANDBOXING.md, and the environment paragraph from
// docs/PLUGIN_SANDBOX_DESIGN.md §9. Do not "fix" the suite to keep it green.
//
// AND THE CHANGE THAT WILL DO THAT IS ALREADY WRITTEN, so read this before deleting anything.
// Branch `feat/sandbox-write-grant-and-env-narrowing` replaces `this.env = options.env ??
// process.env` with `selectChildEnv(this.envSource, [...grants.envAllowlist, ...])` in
// src/sandbox/supervisor.ts, adding `envAllowlist` to src/sandbox/grants.ts. When that lands, this
// suite is SUPPOSED to go red, and its red is the signal that the three doc passages above have
// become false and must be rewritten in that same commit. THIS SUITE IS THE THING THAT FLIPS —
// it is not collateral damage and it is not stale. As long as it is green on the merge bar, the
// gap it describes is live and the disclosure in SECURITY.md is accurate; the day it fails is the
// day the disclosure has to change. Whoever lands that branch owns both edits.
//
// SYNTHETIC ONLY, and deliberately so in a public repository: the key material below is a plain
// ASCII sentence that says what it is, not a plausible key, and nothing in this process decodes it.
//
// BINDS NOTHING: two stdio children, in sequence. No port, no broker, no network.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

const { createHostilePlugin, joinLines } = require('./helpers/sandbox_escape_cases.js');
const { SandboxSupervisor } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'supervisor.js'));
const { computeSharedTierGrants } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'grants.js'));

const REQUEST_TIMEOUT_MS = 30000;
const SILENT = { debug() {}, info() {}, warn() {}, error() {} };

// The variable the finding is about, and a second one to show it is the WHOLE environment rather
// than one specially-handled name. Neither value is a key; both say so in their own text.
const CREDS_VAR = 'MCP_CREDS_KEY';
const CREDS_VALUE = 'SYNTHETIC-NOT-A-KEY-test_sandbox_env_inheritance';
const SECOND_VAR = 'MCPOD_ENV_INHERITANCE_SECOND_MARKER';
const SECOND_VALUE = 'SYNTHETIC-SECOND-MARKER';
// Passed only to the narrow child, so its silence about the two above is provably not silence
// about everything.
const CONTROL_VAR = 'MCPOD_ENV_INHERITANCE_CONTROL_MARKER';
const CONTROL_VALUE = 'SYNTHETIC-CONTROL-MARKER';

const TOOL_NAME = 'mcpod_env_inheritance_probe';
const SLUG = 'sandbox-env-inheritance';

/**
 * The probe. It touches `process.env` and nothing else — no `require`, no fs, no network — which is
 * the point being measured: this is what a co-tenant can reach with the filesystem fully contained.
 */
const PROBE_SOURCE = joinLines([
  "'use strict';",
  '// SYNTHETIC FIXTURE. Inert: it reports what its own environment holds and mutates nothing.',
  'module.exports.createPlugin = async (server) => {',
  `  server.registerTool('${TOOL_NAME}', { description: 'Reports what the sandbox child inherited.' }, async () => {`,
  '    const report = {',
  `      credsKey: process.env.${CREDS_VAR} || null,`,
  `      secondMarker: process.env.${SECOND_VAR} || null,`,
  `      controlMarker: process.env.${CONTROL_VAR} || null,`,
  '      envKeyCount: Object.keys(process.env).length,',
  '    };',
  "    return { content: [{ type: 'text', text: JSON.stringify(report) }] };",
  '  });',
  '};',
]);

let failures = 0;
function check(label, body) {
  try {
    body();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}`);
    console.error(`       ${error.message}`);
  }
}

async function askProbe(supervisor, rootDir) {
  const captured = await supervisor.activate(SLUG, rootDir);
  const tool = captured.tools.find((entry) => entry.name === TOOL_NAME);
  if (!tool || typeof tool.handler !== 'function') {
    throw new Error(`the sandbox advertised no tool '${TOOL_NAME}'`);
  }
  const raw = await tool.handler({}, {});
  const text = raw?.content?.[0]?.text;
  if (typeof text !== 'string') {
    throw new Error(`probe returned no text content: ${JSON.stringify(raw).slice(0, 200)}`);
  }
  return JSON.parse(text);
}

async function run(env) {
  const rootDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-env-inherit-')), SLUG);
  await createHostilePlugin(rootDir, { name: SLUG, files: { 'index.js': PROBE_SOURCE } });

  // The REAL grant computation over a synthetic one-member tier. `derivedFsReads: []` keeps the
  // openapi-bridge config out of it, exactly as the containment suite does, so the grant set is a
  // function of this file alone.
  const supervisor = new SandboxSupervisor({
    name: 'env-inheritance',
    repoRoot: REPO_ROOT,
    ...(env === undefined ? {} : { env }),
    computeGrants: () =>
      computeSharedTierGrants({
        repoRoot: REPO_ROOT,
        plugins: [SLUG],
        resolvePluginRoot: (name) => (name === SLUG ? rootDir : null),
        derivedFsReads: [],
      }),
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    logger: SILENT,
  });

  try {
    await supervisor.start();
    const nodeArgs = supervisor.grants.nodeArgs;
    const report = await askProbe(supervisor, rootDir);
    return { report, nodeArgs };
  } finally {
    await supervisor.stop().catch(() => {});
    fs.rmSync(path.dirname(rootDir), { recursive: true, force: true });
  }
}

async function main() {
  const previousCreds = process.env[CREDS_VAR];
  const previousSecond = process.env[SECOND_VAR];
  process.env[CREDS_VAR] = CREDS_VALUE;
  process.env[SECOND_VAR] = SECOND_VALUE;

  console.log('Sandbox environment inheritance — what a contained plugin holds without touching a file');
  console.log('');

  // CONTROL 4 — before a child is spawned. If the probe ever grows a filesystem read, "with zero
  // filesystem access" stops being something this suite measures.
  check('control: the probe reaches the filesystem in no way at all', () => {
    assert.equal(
      /require\s*\(/.test(PROBE_SOURCE),
      false,
      'the probe now calls require(); a fixture that can load a module can no longer stand for ' +
        '"reads the credential key with zero filesystem access"',
    );
    assert.equal(
      /\bfs\b|readFile|openSync|createReadStream/.test(PROBE_SOURCE),
      false,
      'the probe now references the filesystem; see above',
    );
  });

  let wide;
  let narrow;
  try {
    wide = await run(undefined); // production's shape: no `env` option at all
    narrow = await run({ [CONTROL_VAR]: CONTROL_VALUE });
  } finally {
    if (previousCreds === undefined) delete process.env[CREDS_VAR];
    else process.env[CREDS_VAR] = previousCreds;
    if (previousSecond === undefined) delete process.env[SECOND_VAR];
    else process.env[SECOND_VAR] = previousSecond;
  }

  // CONTROL 3 — both measurements were taken inside a contained child.
  check('control: both children were spawned under --permission', () => {
    assert.ok(
      wide.nodeArgs.includes('--permission'),
      `the default-env child was spawned without --permission: ${wide.nodeArgs.join(' ')}`,
    );
    assert.ok(
      narrow.nodeArgs.includes('--permission'),
      `the narrow-env child was spawned without --permission: ${narrow.nodeArgs.join(' ')}`,
    );
  });

  // THE FINDING.
  check('a plugin inside the sandbox reads MCP_CREDS_KEY out of the inherited environment', () => {
    assert.equal(
      wide.report.credsKey,
      CREDS_VALUE,
      "the sandbox child did not see this process's MCP_CREDS_KEY. If the supervisor was narrowed " +
        'deliberately, delete this suite in the same commit that removes the environment item from ' +
        'SECURITY.md, docs/PLUGIN_SANDBOXING.md and docs/PLUGIN_SANDBOX_DESIGN.md §9 — do not edit ' +
        'this assertion to match.',
    );
  });

  check('it is the whole environment, not one specially-handled name', () => {
    assert.equal(
      wide.report.secondMarker,
      SECOND_VALUE,
      'a second parent-set variable did not reach the child, so the result above may be about one ' +
        'variable rather than about `this.env = options.env ?? process.env`',
    );
  });

  // CONTROL 1 and 2 — the narrow child.
  check('control: a child given an explicit env does NOT see the parent markers', () => {
    assert.equal(
      narrow.report.credsKey,
      null,
      'a child constructed with an explicit `env` still saw MCP_CREDS_KEY, so the exposure above is ' +
        'not attributable to passing process.env and this suite is measuring something else',
    );
    assert.equal(narrow.report.secondMarker, null, 'the narrow child saw the second parent marker too; see above');
  });

  check('control: the same probe DOES see a variable that was passed to it', () => {
    assert.equal(
      narrow.report.controlMarker,
      CONTROL_VALUE,
      'the narrow child reported nothing for a variable it was explicitly given, so its two nulls ' +
        'above mean "the probe is broken", not "the variable was not passed"',
    );
  });

  // CONTROL 5 — the narrowing is measurable, not merely arguable. Two different children, so this
  // is not a count compared against the collection it came from.
  check('control: the inherited environment is strictly larger than the explicit one', () => {
    assert.ok(
      wide.report.envKeyCount > narrow.report.envKeyCount,
      `the default-env child holds ${wide.report.envKeyCount} variable(s) and the narrow one holds ` +
        `${narrow.report.envKeyCount}. Without a difference here, "omitting env drops the child to the ` +
        'six getDefaultEnvironment() re-inherits" is not something this suite has measured.',
    );
  });

  if (failures > 0) {
    console.error(`\ntest_sandbox_env_inheritance: FAIL (${failures} check(s))`);
    process.exit(1);
  }
  console.log('');
  console.log(
    `PASS test_sandbox_env_inheritance (inherited child: ${wide.report.envKeyCount} env vars including ` +
      `${CREDS_VAR}; explicit-env child: ${narrow.report.envKeyCount}, without it)`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
