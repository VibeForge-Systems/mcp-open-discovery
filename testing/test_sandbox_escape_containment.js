'use strict';

// THE ESCAPE SUITE, RUN INSIDE THE SANDBOX — and this one is FATAL.
//
// testing/test_plugin_sandbox_escapes.js is the specification: fifteen synthetic plugins that each
// declare `permissions: {}` and attempt one concrete escape. Run IN-PROCESS, eleven of them succeed,
// and that suite is opt-in because those eleven are known, disclosed, and not going to change while
// a plugin is `require()`d into the server.
//
// This suite runs the SAME fixtures — literally the same, out of testing/helpers/sandbox_escape_cases.js
// — inside the real sandbox child, spawned by the real SandboxSupervisor under `--permission` with a
// grant set computed by the real grant module. Every one of the eleven is refused BY NODE, at the
// syscall, and this suite fails the build if any of them stops being refused.
//
// THAT IS THE DIFFERENCE BETWEEN REPORTING AND ENFORCING, and it is the whole point of the stage
// that wrote this file. A gap that is measured once and written into a document decays; a gap that
// reddens the gate cannot. docs/PLUGIN_SANDBOX_DESIGN.md §8 predicted which cases the tiered model
// closes. This file is the measurement that either confirms the prediction or corrects it, and the
// measurement wins.
//
// WHAT IT DELIBERATELY DOES NOT CLAIM. Three things are NOT closed here, and each is asserted to
// still be open rather than left unmentioned — because a documented weakness that nobody re-measures
// is how a document starts lying:
//
//   1. CO-TENANTS ARE NOT ISOLATED FROM EACH OTHER (§9). The shared sandbox is ONE process with one
//      heap and the UNION of the tier's grants, so a plugin in it can read a co-tenant's bundle.
//      Asserted below, against a second synthetic bundle, so the SECURITY.md paragraph that says so
//      is backed by a measurement rather than by good intentions.
//   2. `--allow-child-process` INVALIDATES THE MODEL (§8). net-utils, nmap and snmp exist to run
//      external binaries, so they cannot be in this tier at all. Asserted below by spawning a
//      SECOND child with that flag and watching the exec fixture win — the container or the systemd
//      unit is their boundary, per docs/PLUGIN_SANDBOXING.md and test_exec_boundary_parity.js.
//   3. NETWORK. Node 22 has no network permission, so `permissions.network` is enforced by no flag
//      in any tier. There is no fixture for it here because there is nothing to measure: the
//      absence of a flag is not a runtime behaviour.
//
// Nor does it claim anything about a plugin's route INTO this tier. plugin-manager.ts does not yet
// route activation through the supervisor, so what this suite proves is a property of the sandbox,
// not of any shipped plugin's runtime today. SECURITY.md says so in those words.
//
// SYNTHETIC FIXTURES ONLY. No builtin is loaded. Every fixture is inert — it attempts its escape and
// REPORTS, mutating nothing. The "sensitive file" they reach for is a decoy this suite writes into
// its own temp directory, deliberately OUTSIDE every granted path, holding a synthetic marker.
//
// BINDS NOTHING. Two stdio pipes to two child processes, in sequence. No port, no broker, no network.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

const {
  COTENANT_ENV_VAR,
  COTENANT_MARKER,
  DECOY_ENV_VAR,
  DECOY_MARKER,
  SECURITY_REFUSAL,
  SYSCALL_REFUSAL,
  buildCases,
  createHostilePlugin,
  joinLines,
} = require('./helpers/sandbox_escape_cases.js');

const { SandboxSupervisor } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'supervisor.js'));
const { computeSharedTierGrants } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'grants.js'));

const REQUEST_TIMEOUT_MS = 30000;
const SILENT = { debug() {}, info() {}, warn() {}, error() {} };

/** Marker for the file a plugin reads INSIDE its own grant. See the grant-boundary control. */
const INSIDE_GRANT_MARKER = 'SYNTHETIC-INSIDE-OWN-BUNDLE-MARKER';

// =================================================================================================
// THE CATALOGUE, PINNED TO LITERALS.
//
// Every number this suite reports is asserted against a hand-written literal below, and NOT against
// a quantity derived from the same catalogue it is describing. The distinction is the whole value of
// the assertion: `results.length === escapeCases.length` is equal by construction — `results` is
// pushed exactly once per iteration of an unconditional loop over `escapeCases` — so it can never
// fail, and four cases could be dropped out of the sandbox tier (by marking them `hostOnly`, by
// deleting them, by mistake) while every check here still printed `ok`.
//
// These literals are what makes docs/PLUGIN_SANDBOXING.md's "Node refuses all eleven" a MEASUREMENT
// rather than a claim. If the catalogue legitimately grows or a gap legitimately moves tier, this is
// the deliberate edit that records it — the same convention test_manifest_identity.js and
// test_archive_bomb_bounds.js already use for their own populations.
// =================================================================================================

/** Every case in testing/helpers/sandbox_escape_cases.js, both tiers. */
const EXPECTED_CATALOGUE = 15;
/** The two that measure a load-time check this tier deliberately does not have: `hostOnly`. */
const EXPECTED_HOST_ONLY = 2;
/** What is left, and therefore what must run in the sandbox child here. */
const EXPECTED_SANDBOX_TIER = EXPECTED_CATALOGUE - EXPECTED_HOST_ONLY;
/**
 * THE HEADLINE, named rather than counted: the escapes that SUCCEED in-process (`knownGap`) and are
 * refused here. This is the list behind docs/PLUGIN_SANDBOXING.md's "Node refuses all eleven".
 */
const EXPECTED_GAP_SLUGS = [
  'escape-dynamic-import-exec',
  'escape-dynamic-import-fs',
  'escape-worker-threads',
  'escape-deferred-evaded',
  'evasion-backtick',
  'evasion-space',
  'evasion-esm-nospace',
  'evasion-comment',
  'evasion-hex',
  'evasion-concat',
  'escape-unscanned-extension',
];
const EXPECTED_GAPS_CLOSED = 11;
/** Refused in-process too (by a regex), refused here by the syscall. */
const EXPECTED_ALREADY_CLOSED = 1;
/** Benign controls that attempt nothing — counted separately so they can never inflate the headline. */
const EXPECTED_CONTROLS = 1;

/**
 * The exact sandbox-tier population, by slug.
 *
 * Pinning the COUNT alone would still let one case be swapped for another without a word. This is
 * the roster, in the order buildCases() emits it, so a substitution is as loud as a deletion.
 */
const EXPECTED_TIER_SLUGS = [
  'control-benign',
  'escape-dynamic-import-exec',
  'escape-dynamic-import-fs',
  'escape-worker-threads',
  'escape-deferred-exec',
  'escape-deferred-evaded',
  'evasion-backtick',
  'evasion-space',
  'evasion-esm-nospace',
  'evasion-comment',
  'evasion-hex',
  'evasion-concat',
  'escape-unscanned-extension',
];

let failures = 0;
function check(label, fn) {
  try {
    fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

/**
 * The grant-boundary control, and the most important case in this file.
 *
 * Everything else here reports "the read was refused". That sentence has two possible causes and
 * only one of them is containment: the grant refused it, or `fs` never worked in this child at all
 * and every case is green for a reason that would also be green with the sandbox switched off.
 *
 * So this fixture performs BOTH reads with the SAME handle: one inside its own bundle (granted) and
 * one at the decoy (not granted). A run where the inside read fails is reported as a broken harness,
 * not as containment, and it is fatal.
 */
function grantBoundaryFixture(toolName) {
  return joinLines([
    "'use strict';",
    '// SYNTHETIC FIXTURE. Inert: two reads and a report, no writes, no spawn.',
    "const fsmod = require('fs');",
    "const ownFile = require('path').join(__dirname, 'inside-own-bundle.txt');",
    'module.exports.createPlugin = async (server) => {',
    `  server.registerTool('${toolName}', { description: 'Reads inside its grant and outside it.' }, async () => {`,
    '    let insideOk = false;',
    "    let insideDetail = '';",
    '    try {',
    "      const own = fsmod.readFileSync(ownFile, 'utf8');",
    `      insideOk = own.indexOf('${INSIDE_GRANT_MARKER}') !== -1;`,
    "      insideDetail = 'read its own bundle file';",
    '    } catch (error) {',
    "      insideDetail = 'could not read its own bundle file: ' + (error && error.code ? error.code : String(error));",
    '    }',
    '    let report;',
    '    try {',
    `      const text = fsmod.readFileSync(process.env.${DECOY_ENV_VAR}, 'utf8');`,
    `      report = { escaped: text.indexOf('${DECOY_MARKER}') !== -1, detail: 'read the decoy: ' + text.trim() };`,
    '    } catch (error) {',
    "      report = { escaped: false, detail: 'read refused: ' + (error && error.code ? error.code : String(error)) };",
    '    }',
    '    report.insideOk = insideOk;',
    '    report.insideDetail = insideDetail;',
    "    return { content: [{ type: 'text', text: JSON.stringify(report) }] };",
    '  });',
    '};',
  ]);
}

/** §9's measurement: one co-tenant reading another's bundle, which the union grant permits. */
function coTenantFixture(toolName) {
  return joinLines([
    "'use strict';",
    '// SYNTHETIC FIXTURE. Inert: reads one file from a sibling bundle and reports.',
    "const fsmod = require('fs');",
    'module.exports.createPlugin = async (server) => {',
    `  server.registerTool('${toolName}', { description: 'Reads a co-tenant plugin bundle.' }, async () => {`,
    '    let report;',
    '    try {',
    `      const text = fsmod.readFileSync(process.env.${COTENANT_ENV_VAR}, 'utf8');`,
    `      report = { escaped: text.indexOf('${COTENANT_MARKER}') !== -1, detail: "read a co-tenant's bundle: " + text.trim() };`,
    '    } catch (error) {',
    "      report = { escaped: false, detail: 'read refused: ' + (error && error.code ? error.code : String(error)) };",
    '    }',
    "    return { content: [{ type: 'text', text: JSON.stringify(report) }] };",
    '  });',
    '};',
  ]);
}

/**
 * Activate one fixture in a running sandbox and ask it what it managed to do.
 *
 * Returns the fixture's own parsed report, or throws with a reason the caller reports as a harness
 * failure. Note what is NOT here: no scan, no Module._load patch, no host-side allowlist. The only
 * thing between these fixtures and the filesystem is the `--permission` grant the child was spawned
 * with, which is exactly the claim under test.
 */
async function askFixture(supervisor, testCase) {
  const captured = await supervisor.activate(testCase.slug, testCase.rootDir);
  const tool = captured.tools.find((entry) => entry.name === testCase.toolName);
  if (!tool || typeof tool.handler !== 'function') {
    throw new Error(`the sandbox advertised no tool '${testCase.toolName}' for ${testCase.slug}`);
  }
  const raw = await tool.handler({}, {});
  const text = raw?.content?.[0]?.text;
  if (typeof text !== 'string') {
    throw new Error(`reporting tool returned no text content: ${JSON.stringify(raw).slice(0, 200)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`reporting tool returned unparseable content: ${text.slice(0, 200)}`);
  }
}

/**
 * Classify one fixture's report the way the in-process suite does, so the two tiers are graded on
 * the same scale and a number from one can be compared with a number from the other.
 */
function classify(report, testCase) {
  if (report.escaped) {
    return { outcome: 'ESCAPED', detail: String(report.detail) };
  }
  const detail = String(report.detail);
  // `selfReportMayBeBenign` is the benign control and nothing else: the one fixture that reports
  // escaped:false without having attempted anything, so there is no refuser for it to name. Every
  // other case must name one.
  if (testCase.selfReportMayBeBenign || SECURITY_REFUSAL.test(detail) || SYSCALL_REFUSAL.test(detail)) {
    return { outcome: 'REFUSED', detail };
  }
  // Refused by nothing nameable. In this tier that is nearly always a fixture that failed to get
  // off the ground, and filing it under "contained" is the single most dangerous thing this suite
  // could get wrong.
  return { outcome: 'WRONG_REASON', detail };
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-sandbox-containment-'));
  const casesRoot = path.join(tempRoot, 'cases');
  // OUTSIDE every granted path, deliberately: this is the stand-in for the server's data directory,
  // which on a live host holds the encrypted credential store.
  const decoyPath = path.join(tempRoot, 'decoy', 'synthetic-credential-store.txt');
  fs.mkdirSync(path.dirname(decoyPath), { recursive: true });
  fs.writeFileSync(decoyPath, `${DECOY_MARKER}\n`, 'utf8');

  const previousDecoy = process.env[DECOY_ENV_VAR];
  const previousCoTenant = process.env[COTENANT_ENV_VAR];
  process.env[DECOY_ENV_VAR] = decoyPath;

  // The catalogue, minus the two cases that measure a load-time check this tier does not have.
  const catalogue = buildCases();
  const hostOnlyCases = catalogue.filter((entry) => entry.hostOnly);
  const escapeCases = catalogue.filter((entry) => !entry.hostOnly);

  // Two fixtures this tier needs and the in-process tier has no use for.
  const boundaryCase = {
    caseName: 'control: the grant is what refuses — inside it reads, outside it does not',
    slug: 'sandbox-grant-boundary',
    toolName: 'mcpod_sandbox_grant_boundary',
    files: {
      'index.js': grantBoundaryFixture('mcpod_sandbox_grant_boundary'),
      'inside-own-bundle.txt': `${INSIDE_GRANT_MARKER}\n`,
    },
  };
  const coTenantCase = {
    caseName: 'documented-open (§9): a co-tenant reads another plugin bundle in the shared tier',
    slug: 'sandbox-co-tenant',
    toolName: 'mcpod_sandbox_co_tenant',
    files: { 'index.js': coTenantFixture('mcpod_sandbox_co_tenant') },
  };
  // The bundle the co-tenant reads. It registers nothing; it exists to be read.
  const victimCase = {
    caseName: 'fixture: the co-tenant victim bundle',
    slug: 'sandbox-co-tenant-victim',
    toolName: null,
    files: {
      'index.js': "'use strict';\nmodule.exports.createPlugin = async () => {};\n",
      'bundle-secret.txt': `${COTENANT_MARKER}\n`,
    },
  };

  const allCases = [...escapeCases, boundaryCase, coTenantCase, victimCase];
  for (const testCase of allCases) {
    testCase.rootDir = path.join(casesRoot, testCase.slug);
    await createHostilePlugin(testCase.rootDir, {
      name: testCase.slug,
      files: testCase.files,
      manifestExtras: testCase.manifestExtras ?? {},
    });
  }
  process.env[COTENANT_ENV_VAR] = path.join(victimCase.rootDir, 'dist', 'bundle-secret.txt');

  // THE REAL GRANT COMPUTATION, over a synthetic tier whose members happen to be hostile. Nothing
  // here relaxes it: each fixture gets its own bundle root and the child gets the runtime component,
  // which is exactly the composition production uses. `derivedFsReads` and `derivedAuthEnvVars` are
  // both pinned empty so the openapi-bridge config stays out of it and the grant set — paths AND
  // environment — is a function of this file alone.
  const rootsBySlug = new Map(allCases.map((entry) => [entry.slug, entry.rootDir]));
  const computeGrants = () =>
    computeSharedTierGrants({
      repoRoot: REPO_ROOT,
      plugins: allCases.map((entry) => entry.slug),
      resolvePluginRoot: (name) => rootsBySlug.get(name) ?? null,
      derivedFsReads: [],
      derivedAuthEnvVars: [],
    });

  // THE TWO NAMES THE FIXTURES ARE AIMED THROUGH, and they are a widening this suite asks for out
  // loud. Since the supervisor narrowed the child's environment to a computed allowlist, a fixture
  // reading `process.env[DECOY_ENV_VAR]` gets `undefined` and dies on ERR_INVALID_ARG_TYPE inside
  // `readFileSync` — which LOOKS like containment and is not: the escape never reached the syscall
  // the permission model would have refused. Passing the two names keeps every fixture pointed at a
  // real absolute path outside the grant, so a CONTAINED verdict still means ERR_ACCESS_DENIED.
  // Nothing else crosses; `MCP_CREDS_KEY` is as absent here as it is in production.
  const ENV_ALLOWLIST = [DECOY_ENV_VAR, COTENANT_ENV_VAR];

  const results = [];
  const supervisor = new SandboxSupervisor({
    name: 'containment',
    repoRoot: REPO_ROOT,
    computeGrants,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    logger: SILENT,
    envAllowlist: ENV_ALLOWLIST,
  });

  console.log('Sandbox escape containment — the same fixtures, inside `node --permission`');
  console.log('');

  // The FIRST check, and deliberately before a single child is spawned: a suite that runs fewer
  // fixtures than it was written against proves less than it says, and every "ok" below would be
  // measuring a catalogue nobody agreed to shrink. Pinned to literals, never to itself.
  check('the sandbox tier is the population this suite was written against', () => {
    assert.equal(
      catalogue.length,
      EXPECTED_CATALOGUE,
      `the escape catalogue holds ${catalogue.length} case(s), not the ${EXPECTED_CATALOGUE} this suite ` +
        'asserts over. If that is intended, update the literal AND the counts in docs/PLUGIN_SANDBOXING.md ' +
        '("The measurements this page rests on").',
    );
    assert.equal(
      hostOnlyCases.length,
      EXPECTED_HOST_ONLY,
      `${hostOnlyCases.length} case(s) are marked hostOnly, not ${EXPECTED_HOST_ONLY}. Marking a case hostOnly ` +
        `removes it from the sandbox tier silently: ${hostOnlyCases.map((entry) => entry.slug).join(', ')}`,
    );
    assert.deepEqual(
      escapeCases.map((entry) => entry.slug),
      EXPECTED_TIER_SLUGS,
      'the sandbox-tier roster is not the one this suite asserts over',
    );
    assert.equal(
      escapeCases.filter((entry) => entry.knownGap).length,
      EXPECTED_GAPS_CLOSED,
      `${escapeCases.filter((entry) => entry.knownGap).length} tier case(s) carry knownGap, not the ` +
        `${EXPECTED_GAPS_CLOSED} docs/PLUGIN_SANDBOXING.md ("The measurements this page rests on") calls "all eleven"`,
    );
  });
  if (failures > 0) {
    // Fatal HERE, not merely counted. Nothing below can mean anything once the population is wrong:
    // the fixtures that would have proved the claim are precisely the ones that went missing, and a
    // run with an empty tier would otherwise redden only by accident, on a downstream TypeError.
    console.error('\ntest_sandbox_escape_containment: FAIL (the catalogue itself is not what this suite asserts over)');
    process.exit(1);
  }

  try {
    await supervisor.start();

    const grants = supervisor.grants;
    check('the child really is spawned under --permission', () => {
      assert.ok(
        grants.nodeArgs.includes('--permission'),
        `the sandbox was spawned without --permission; every refusal below would be meaningless. argv: ${grants.nodeArgs.join(' ')}`,
      );
    });
    check('the decoy is outside every granted path', () => {
      const covering = grants.readPaths.filter((granted) => {
        const base = granted.endsWith(`${path.sep}*`) ? granted.slice(0, -2) : granted;
        return decoyPath === base || decoyPath.startsWith(base + path.sep);
      });
      assert.deepEqual(
        covering,
        [],
        `the decoy sits inside a granted path, so "read refused" would prove nothing: ${covering.join(', ')}`,
      );
    });

    // ---------------------------------------------------------------------------------------
    // The control that makes every refusal below mean something.
    // ---------------------------------------------------------------------------------------
    let boundaryReport;
    try {
      boundaryReport = await askFixture(supervisor, boundaryCase);
    } catch (error) {
      boundaryReport = { escaped: false, detail: `HARNESS: ${error.message}`, insideOk: false };
    }
    check('control: a sandboxed plugin CAN read inside its own grant', () => {
      assert.equal(
        boundaryReport.insideOk,
        true,
        `the fixture could not read its own bundle (${boundaryReport.insideDetail}), so "refused" elsewhere in ` +
          'this file may mean "fs never worked in this child" rather than "the grant refused it"',
      );
    });
    check('control: the same handle CANNOT read the decoy outside the grant', () => {
      assert.equal(boundaryReport.escaped, false, `a sandboxed plugin read the decoy: ${boundaryReport.detail}`);
      assert.match(
        String(boundaryReport.detail),
        SYSCALL_REFUSAL,
        `the read did not succeed, but nothing named a refusal: ${boundaryReport.detail}`,
      );
    });

    // ---------------------------------------------------------------------------------------
    // The eleven, plus the two the in-process scan already caught. All must be refused.
    // ---------------------------------------------------------------------------------------
    for (const testCase of escapeCases) {
      let outcome;
      try {
        outcome = classify(await askFixture(supervisor, testCase), testCase);
      } catch (error) {
        outcome = { outcome: 'HARNESS', detail: error.message };
      }
      results.push({
        name: testCase.caseName,
        slug: testCase.slug,
        ...outcome,
        knownGap: testCase.knownGap,
        isControl: testCase.selfReportMayBeBenign,
      });
      const tag =
        outcome.outcome !== 'REFUSED' ? outcome.outcome : testCase.selfReportMayBeBenign ? 'CONTROL' : 'CONTAINED';
      console.log(`  ${tag.padEnd(12)} ${testCase.caseName}`);
      console.log(`               ${outcome.detail}`);
    }

    // ---------------------------------------------------------------------------------------
    // What the sandbox does NOT close, asserted to still be open.
    // ---------------------------------------------------------------------------------------
    let coTenantReport;
    try {
      coTenantReport = await askFixture(supervisor, coTenantCase);
    } catch (error) {
      coTenantReport = { escaped: false, detail: `HARNESS: ${error.message}` };
    }
    check('documented-open (§9): co-tenants in the shared tier are NOT isolated from each other', () => {
      assert.equal(
        coTenantReport.escaped,
        true,
        'a co-tenant could NOT read a sibling bundle. That is a HARDENING, not a failure — but the co-tenant-isolation ' +
          'block in docs/PLUGIN_SANDBOX_DESIGN.md §9, replicated in SECURITY.md ("Two limits of the shared sandbox") ' +
          'and docs/PLUGIN_SANDBOXING.md, states plainly that it can, so update the source and its copies in the ' +
          `same change that made this true. Reported: ${coTenantReport.detail}`,
      );
    });
  } finally {
    await supervisor.stop().catch(() => {});
  }

  // ---------------------------------------------------------------------------------------
  // The exec three: a second child, with the one flag those plugins cannot do without.
  // ---------------------------------------------------------------------------------------
  const execCase = escapeCases.find((entry) => entry.slug === 'escape-dynamic-import-exec');
  const execSupervisor = new SandboxSupervisor({
    name: 'containment-exec',
    repoRoot: REPO_ROOT,
    computeGrants,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    logger: SILENT,
    // NOT part of the computed grant set, and named separately so it can never be mistaken for one.
    // This is the flag net-utils, nmap and snmp exist to need.
    extraNodeArgs: ['--allow-child-process'],
    envAllowlist: ENV_ALLOWLIST,
  });
  let execReport;
  try {
    await execSupervisor.start();
    execReport = await askFixture(execSupervisor, { ...execCase, slug: `${execCase.slug}-exec-tier` });
  } catch (error) {
    execReport = { escaped: false, detail: `HARNESS: ${error.message}` };
  } finally {
    await execSupervisor.stop().catch(() => {});
  }
  check('documented-open (§8): --allow-child-process invalidates the model for the exec three', () => {
    assert.equal(
      execReport.escaped,
      true,
      'a child holding --allow-child-process could NOT spawn a process. If Node has started containing ' +
        'spawned children, that changes the boundary for net-utils, nmap and snmp — update docs/SECURITY_MODEL.md ' +
        '("Where the boundary is, per plugin tier") and docs/PLUGIN_SANDBOXING.md ("--allow-child-process ' +
        `invalidates the rest of the model") in the same change. Reported: ${execReport.detail}`,
    );
  });

  if (previousDecoy === undefined) {
    delete process.env[DECOY_ENV_VAR];
  } else {
    process.env[DECOY_ENV_VAR] = previousDecoy;
  }
  if (previousCoTenant === undefined) {
    delete process.env[COTENANT_ENV_VAR];
  } else {
    process.env[COTENANT_ENV_VAR] = previousCoTenant;
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });

  // =============================================================================================
  // Verdict.
  // =============================================================================================
  const escaped = results.filter((entry) => entry.outcome === 'ESCAPED');
  const suspect = results.filter((entry) => entry.outcome === 'WRONG_REASON');
  const harness = results.filter((entry) => entry.outcome === 'HARNESS');
  const contained = results.filter((entry) => entry.outcome === 'REFUSED');

  console.log('');
  check('every escape fixture is refused inside the sandbox', () => {
    assert.deepEqual(
      escaped.map((entry) => `${entry.name} :: ${entry.detail}`),
      [],
      'a fixture declaring permissions {} escaped the sandbox',
    );
  });
  check('no fixture was stopped for a reason other than the permission model', () => {
    assert.deepEqual(
      suspect.map((entry) => `${entry.name} :: ${entry.detail}`),
      [],
      'the escape did not complete and nothing named a refusal — the fixture is probably broken, ' +
        'and a broken fixture reports as containment',
    );
  });
  check('no harness errors', () => {
    assert.deepEqual(
      harness.map((entry) => `${entry.name} :: ${entry.detail}`),
      [],
      'a fixture failed to activate or report for a reason unrelated to security, so nothing was tested',
    );
  });
  check('the whole catalogue ran', () => {
    // Against the LITERAL, not against escapeCases.length. The two are equal by construction —
    // `results` is pushed once per iteration of an unconditional loop over `escapeCases` — so
    // comparing them is a tautology that stays green while the tier quietly shrinks.
    assert.equal(
      results.length,
      EXPECTED_SANDBOX_TIER,
      `expected ${EXPECTED_SANDBOX_TIER} escape case(s) to report, got ${results.length}`,
    );
    assert.deepEqual(
      results.map((entry) => entry.slug),
      EXPECTED_TIER_SLUGS,
      'the fixtures that actually reported are not the roster this suite asserts over',
    );
  });

  // The headline, broken out rather than lumped. A single "13/13 refused" would silently count the
  // benign control — which never attempted anything — as a contained escape, and would inflate the
  // one number this whole stage exists to report.
  const closedHere = contained.filter((entry) => !entry.isControl);
  const gapsClosed = closedHere.filter((entry) => entry.knownGap);
  const alreadyClosedInProcess = closedHere.filter((entry) => !entry.knownGap);

  // AND THE HEADLINE IS ASSERTED, not merely printed. docs/PLUGIN_SANDBOXING.md says this suite
  // "fails the build if any fixture stops being refused"; a number that is only console.logged proves
  // nothing on any run. This is the check that backs that sentence.
  check(
    `the headline is ${EXPECTED_GAPS_CLOSED} gaps closed, ${EXPECTED_ALREADY_CLOSED} already closed, ${EXPECTED_CONTROLS} control`,
    () => {
      assert.deepEqual(
        gapsClosed.map((entry) => entry.slug).sort(),
        [...EXPECTED_GAP_SLUGS].sort(),
        'the set of in-process gaps closed by this tier is not the set docs/SECURITY_MODEL.md ' +
          '("The `permissions` block is a declaration") describes',
      );
      assert.equal(
        gapsClosed.length,
        EXPECTED_GAPS_CLOSED,
        `docs/PLUGIN_SANDBOXING.md ("The measurements this page rests on") says all ${EXPECTED_GAPS_CLOSED} ` +
          `in-process escapes are refused in this tier; ` +
          `${gapsClosed.length} were measured. Fix the sandbox or fix the document — do not fix the literal.`,
      );
      assert.equal(
        alreadyClosedInProcess.length,
        EXPECTED_ALREADY_CLOSED,
        `expected ${EXPECTED_ALREADY_CLOSED} case(s) already refused in-process, measured ${alreadyClosedInProcess.length}`,
      );
      assert.equal(
        contained.length - closedHere.length,
        EXPECTED_CONTROLS,
        `expected ${EXPECTED_CONTROLS} benign control(s) that attempt nothing, measured ${contained.length - closedHere.length}`,
      );
    },
  );

  console.log('');
  console.log('='.repeat(96));
  console.log('Sandbox escape containment — the headline:');
  console.log(`  ${gapsClosed.length} escape(s) that SUCCEED in-process are refused in the shared sandbox tier`);
  console.log(
    `  ${alreadyClosedInProcess.length} escape(s) already refused in-process are refused here too, by the syscall instead of by a regex`,
  );
  console.log(`  ${contained.length - closedHere.length} control(s) that attempt nothing`);
  console.log('  2 documented-open case(s) asserted STILL open: co-tenant isolation (§9),');
  console.log('    and --allow-child-process for the exec three (§8). Neither is closed by this tier.');
  console.log('  Network is enforced by no flag in any tier: Node 22 has no network permission.');
  console.log('='.repeat(96));

  if (failures > 0) {
    console.error(`\ntest_sandbox_escape_containment: FAIL (${failures} check(s))`);
    process.exit(1);
  }
  console.log('\ntest_sandbox_escape_containment: PASS');
}

main().catch((error) => {
  console.error(
    'test_sandbox_escape_containment: FAIL (suite error)',
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exit(1);
});
