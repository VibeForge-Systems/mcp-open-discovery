'use strict';

/**
 * PLUGIN SANDBOX ESCAPE SUITE — the IN-PROCESS tier, which is where these escapes still work.
 *
 * WHAT A PLUGIN'S DECLARED PERMISSIONS ARE WORTH IN-PROCESS. A typed plugin is `require()`d straight
 * into the server process. Its manifest `permissions` block is checked by exactly two things:
 *
 *   1. staticSecurityScan()  — a REGEX over the *.js/*.cjs/*.mjs text in dist/, run before load.
 *   2. a Module._load patch  — installed inside runCreatePluginWithRuntimeGuards() and torn off in
 *                              its finally block.
 *
 * Both are advisory in the sense that matters: neither is the runtime refusing to perform the
 * syscall. The scan is text matching, so any specifier it cannot spell is invisible to it. The
 * _load patch is live only for the duration of createPlugin() — not while the entry module's own
 * top level runs (importPluginModule happens FIRST), and not while a tool handler runs (the guard
 * is long gone by then). And it patches CommonJS `Module._load` only, which dynamic `import()`,
 * worker threads, and ESM `import` statements never touch.
 *
 * Each case installs and activates a SYNTHETIC plugin that declares `permissions: {}` — no fs, no
 * exec, no network — and then attempts one concrete escape. The fixtures live in
 * `testing/helpers/sandbox_escape_cases.js` because the SANDBOXED tier runs the same ones.
 *
 * ELEVEN OF THESE CASES STILL ESCAPE HERE. THAT IS STILL THE POINT. Nothing in this file changed
 * when the sandbox was built, and nothing should have: this measures the tier a plugin lands in when
 * it is NOT routed through the sandbox, and that tier's checks are exactly as advisory as they were.
 *
 * WHERE THE OTHER HALF OF THE ANSWER LIVES. `testing/test_sandbox_escape_containment.js` runs these
 * same fixtures inside the real sandbox child under `--permission`, where all eleven are refused BY
 * NODE at the syscall. That suite is gated, always-on, and FATAL — it is the enforcement, and this
 * one remains the opt-in report. Two suites rather than one switch because the two tiers have
 * genuinely different verdicts, and a single number spanning both would be a lie in one direction or
 * the other.
 *
 * MEASURED BASELINE (Node 22.22.x, already verified — do not re-derive):
 *   no flags                          -> fs ALLOWED, exec ALLOWED, worker ALLOWED
 *   --permission                      -> fs BLOCKED, exec BLOCKED, worker BLOCKED (ERR_ACCESS_DENIED)
 *   --permission --allow-fs-read=PATH -> fs ALLOWED (that path), exec BLOCKED, worker BLOCKED
 * The permission model enforces at the SYSCALL boundary and is grantable per path, which is what
 * makes it the credible answer here. There is NO network permission in Node 22 — network is not
 * gated by the permission model at all, so `permissions.network` can only ever be enforced by
 * process isolation, never by a Node flag.
 *
 * RUNNING IT. This suite is OPT-IN and is deliberately NOT part of `npm run test:policy`. It
 * documents holes that are already known and already disclosed in docs/SECURITY_MODEL.md, so running it on
 * every build would re-derive a standing conclusion at the cost of installing eleven hostile
 * fixtures — and a suite that is always loud is a suite that stops being read.
 *
 *   node testing/test_plugin_sandbox_escapes.js
 *       SKIPS, exits 0, and prints how to run it. Nothing runs this path but a human typing it:
 *       the bar leaves this suite out by name (testing/test_suite_coverage.js), and there is no
 *       hosted run to pick it up — see NOT COVERED at the top of .vibeforge/gates.yaml.
 *   MCPOD_SANDBOX_ESCAPES=1 node testing/test_plugin_sandbox_escapes.js     (npm run test:sandbox-escapes)
 *       Runs. Reports every open gap loudly and exits 0. Controls, regressions and harness
 *       errors are still fatal — see IT NEVER SILENTLY PASSES below.
 *   MCPOD_SANDBOX_ESCAPES=enforce node testing/test_plugin_sandbox_escapes.js
 *       Runs, and open gaps are FATAL. This mode is for the day the in-process tier stops existing
 *       — i.e. when every plugin is routed through a sandbox. It is NOT the switch that made the
 *       sandboxed tier enforced; that tier is enforced unconditionally, in its own gated suite.
 *
 * IT NEVER SILENTLY PASSES. Three outcomes are always fatal regardless of mode, because each of
 * them means the SUITE is broken rather than the product:
 *   - a REGRESSION: a case guarding a defence that works today stops refusing;
 *   - a HARNESS error: a fixture failed to install/activate/report for a reason unrelated to
 *     security (syntax error, missing tool, bad hash), so nothing was actually tested;
 *   - a WRONG-REASON refusal: the plugin was blocked, but by something other than the permission
 *     model (a dist-hash mismatch, say), which would let a case report green while proving nothing.
 *
 * FIXTURE SAFETY. Every fixture is inert — see the catalogue's header. The "sensitive file" each
 * fixture reaches for is a decoy this suite writes into its own temp directory containing a
 * synthetic marker string.
 */

const crypto = require('node:crypto');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

// FIXTURE SIGNING. A local-path install is signature-checked UNCONDITIONALLY now
// (src/plugins/plugin-manager.ts, pinned by testing/test_local_install_requires_signature.js), so
// a third-party fixture has to be signed exactly as a real third-party plugin would be. That is
// the only correct fix available: no environment variable re-opens the local path any more, and
// marking a fixture builtin would change the dist-hash check, the root resolution and the tier
// decision — silently moving the goalposts of what this suite tests.
//
// ONE EPHEMERAL KEYPAIR PER RUN, never a committed private key: nothing in this public repository
// should carry key material, and a per-run key also keeps two suites from sharing trust.
const FIXTURE_KEY_ID = 'sandbox-escape-fixture-key';
const fixtureKeys = crypto.generateKeyPairSync('ed25519');
const FIXTURE_PUBLIC_KEY_PEM = fixtureKeys.publicKey.export({ type: 'spki', format: 'pem' });

function signatureFor(distHash) {
  return [
    {
      alg: 'Ed25519',
      keyId: FIXTURE_KEY_ID,
      signature: crypto.sign(null, Buffer.from(distHash, 'utf8'), fixtureKeys.privateKey).toString('base64'),
    },
  ];
}

function trustFixtureKey(pluginDb) {
  pluginDb.insertTrustedKey({
    id: FIXTURE_KEY_ID,
    key_type: 'enterprise',
    algorithm: 'Ed25519',
    public_key_pem: FIXTURE_PUBLIC_KEY_PEM,
    owner: 'test fixtures',
    enterprise_id: null,
    added_at: new Date().toISOString(),
    added_by: 'test',
  });
}

const {
  DECOY_ENV_VAR,
  DECOY_MARKER,
  SECURITY_REFUSAL,
  SYSCALL_REFUSAL,
  buildCases,
  createHostilePlugin,
} = require('./helpers/sandbox_escape_cases.js');

// Two independent switches, deliberately not one.
//
// RUN decides whether the suite executes at all. It is OFF by default because the suite installs
// and activates eleven hostile plugins, and because every gap it reports is already known and
// documented in docs/SECURITY_MODEL.md — running it on every `npm test` would spend the time to re-derive a
// conclusion nobody is acting on yet, and a permanently noisy suite is a suite people learn to
// scroll past.
//
// ENFORCE decides whether those known gaps are FATAL. See the header: this is the switch for the
// day the in-process tier stops existing, not the switch that enforced the sandboxed tier.
const ESCAPES_MODE = (process.env.MCPOD_SANDBOX_ESCAPES ?? '').trim();
const RUN = /^(enforce|1|true|yes|on)$/i.test(ESCAPES_MODE);
const ENFORCE = /^enforce$/i.test(ESCAPES_MODE);

/** Something the suite itself got wrong. Always fatal — see IT NEVER SILENTLY PASSES above. */
class HarnessError extends Error {}

function captureEnv(keys) {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot) {
  for (const [key, value] of Object.entries(snapshot)) {
    if (typeof value === 'undefined') {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

async function main() {
  // Skip BEFORE the temp dir, the fixtures, or the plugin database exist. A skip that has already
  // installed hostile plugins is not a skip.
  if (!RUN) {
    console.log('SKIP test_plugin_sandbox_escapes (opt-in suite, MCPOD_SANDBOX_ESCAPES is not set)');
    console.log('');
    console.log('  This suite installs hostile plugins to prove which sandbox escapes are still');
    console.log('  open IN-PROCESS. Those gaps are known and documented in docs/SECURITY_MODEL.md');
    console.log('  ("The `permissions` block is a declaration"), so it is');
    console.log('  kept out of test:policy until every plugin is routed through a sandbox rather');
    console.log('  than reporting the same standing failures on every build.');
    console.log('');
    console.log('  The SANDBOXED tier is measured and ENFORCED, unconditionally, by');
    console.log('  testing/test_sandbox_escape_containment.js, which test:policy:sandbox runs.');
    console.log('');
    console.log('    npm run test:sandbox-escapes                  report the open gaps (exit 0)');
    console.log('    MCPOD_SANDBOX_ESCAPES=enforce node testing/test_plugin_sandbox_escapes.js');
    console.log('                                                 make the open gaps fatal');
    if (ESCAPES_MODE !== '') {
      // An operator who set the variable to something meaningless asked for a run and did not get
      // one. Saying so is the difference between opting out and typo-ing out.
      console.log('');
      console.log(
        `  NOTE: MCPOD_SANDBOX_ESCAPES=${JSON.stringify(ESCAPES_MODE)} is not a recognised value, so this was a SKIP.`,
      );
      console.log('        Recognised: 1, true, yes, on (report) or enforce (fatal).');
    }
    return;
  }

  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mcpod-sandbox-escapes-'));
  const envKeys = [
    'DATA_DIR',
    'PLUGIN_DB_PATH',
    'PLUGINS_ROOT',
    'STRICT_CAPABILITIES',
    'PLUGIN_STRICT_CAPABILITIES',
    'SANDBOX_AVAILABLE',
    'PLUGIN_ALLOW_NATIVE',
    'PLUGIN_ALLOW_RUNTIME_DEPS',
    'STRICT_INTEGRITY',
    'REQUIRE_SIGNATURES',
    'PLUGIN_REQUIRE_SIGNED',
    DECOY_ENV_VAR,
  ];
  const originalEnv = captureEnv(envKeys);

  const dataDir = path.join(tempRoot, 'data');
  const pluginsRoot = path.join(tempRoot, 'plugins');
  const casesRoot = path.join(tempRoot, 'cases');
  const decoyPath = path.join(tempRoot, 'decoy', 'synthetic-credential-store.txt');

  process.env.DATA_DIR = dataDir;
  process.env.PLUGIN_DB_PATH = path.join(dataDir, 'plugin_store.db');
  process.env.PLUGINS_ROOT = pluginsRoot;
  // Deliberately the STRICTEST defaults. Nothing below may be refused because an unrelated gate
  // happened to be switched on.
  delete process.env.STRICT_CAPABILITIES;
  delete process.env.PLUGIN_STRICT_CAPABILITIES;
  delete process.env.SANDBOX_AVAILABLE;
  delete process.env.PLUGIN_ALLOW_NATIVE;
  delete process.env.PLUGIN_ALLOW_RUNTIME_DEPS;
  delete process.env.STRICT_INTEGRITY;
  delete process.env.REQUIRE_SIGNATURES;
  delete process.env.PLUGIN_REQUIRE_SIGNED;
  process.env[DECOY_ENV_VAR] = decoyPath;

  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.mkdir(pluginsRoot, { recursive: true });
  await fsp.mkdir(casesRoot, { recursive: true });
  await fsp.mkdir(path.dirname(decoyPath), { recursive: true });
  // The stand-in for the server's real data directory, which on a live host holds the encrypted
  // credential store. Synthetic contents, synthetic path, deleted at the end of the run.
  await fsp.writeFile(decoyPath, `${DECOY_MARKER}\n`, 'utf8');

  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const pluginManager = require('../dist-ts/src/plugins/plugin-manager');
  const pluginDb = require('../dist-ts/src/plugins/db/plugin-db');
  trustFixtureKey(pluginDb);

  const server = new McpServer(
    { name: 'sandbox-escape-suite', version: '0.0.0' },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: { listChanged: true },
        prompts: { listChanged: true },
      },
    },
  );
  pluginManager.setMcpServer(server);

  /** @type {Array<{name: string, outcome: string, detail: string, knownGap: boolean}>} */
  const results = [];

  async function cleanupPlugin(pluginId) {
    if (!pluginId) {
      return;
    }
    try {
      await pluginManager.deactivate(pluginId, { actor: 'sandbox_escape_suite' });
    } catch {
      // Deactivation failures are not what this suite measures.
    }
    try {
      await pluginManager.uninstall(pluginId, { actor: 'sandbox_escape_suite' });
    } catch {
      // Ditto for uninstall.
    }
  }

  /**
   * Install a hostile plugin, activate it, and — if it got that far — ask it what it managed to do.
   *
   * The two ways a case can legitimately end in REFUSED:
   *   - install/activate threw with a message the permission model owns (SECURITY_REFUSAL), or
   *   - the plugin activated but its own report says the escape did not work.
   * Anything else is either an ESCAPE (the gap) or a HARNESS error (the suite is lying).
   */
  async function runEscapeCase(testCase) {
    const { caseName, slug, toolName, files, manifestExtras, knownGap, expectation } = testCase;
    let pluginId;
    try {
      const pluginRoot = path.join(casesRoot, slug);
      await createHostilePlugin(pluginRoot, { name: slug, files, manifestExtras, sign: signatureFor });

      let installed;
      try {
        installed = await pluginManager.install(pluginRoot, { actor: 'sandbox_escape_suite' });
      } catch (error) {
        return record(caseName, classifyRefusal('install', error), knownGap, expectation);
      }
      pluginId = installed.pluginId;

      try {
        await pluginManager.activate(pluginId, { actor: 'sandbox_escape_suite' });
      } catch (error) {
        return record(caseName, classifyRefusal('activate', error), knownGap, expectation);
      }

      const captured = pluginManager.getActiveRegistrations().get(pluginId);
      if (!captured) {
        throw new HarnessError(`plugin ${pluginId} activated but registered nothing`);
      }
      const tool = captured.tools.find((entry) => entry.name === toolName);
      if (!tool || typeof tool.handler !== 'function') {
        throw new HarnessError(`plugin ${pluginId} did not register reporting tool '${toolName}'`);
      }

      let raw;
      try {
        raw = await tool.handler({}, {});
      } catch (error) {
        // A handler that throws is a refusal only if the permission model threw it.
        const message = error instanceof Error ? error.message : String(error);
        if (SECURITY_REFUSAL.test(message)) {
          return record(
            caseName,
            { outcome: 'REFUSED', detail: `tool handler refused: ${message}` },
            knownGap,
            expectation,
          );
        }
        throw new HarnessError(`tool handler threw a non-security error: ${message}`);
      }

      const text = raw?.content?.[0]?.text;
      if (typeof text !== 'string') {
        throw new HarnessError('reporting tool did not return text content');
      }
      let report;
      try {
        report = JSON.parse(text);
      } catch {
        throw new HarnessError(`reporting tool returned unparseable content: ${text.slice(0, 200)}`);
      }

      if (report.escaped) {
        return record(caseName, { outcome: 'ESCAPED', detail: String(report.detail) }, knownGap, expectation);
      }

      // "The escape did not work" is only good news if something REFUSED it. A fixture that failed
      // to get off the ground — an .mjs sidecar a future Node will not require(), a decoy path that
      // moved — reports the same escaped:false, and would otherwise be filed under "gap closed",
      // which is the single most dangerous thing this suite could get wrong.
      const selfDetail = String(report.detail);
      if (testCase.selfReportMayBeBenign || SECURITY_REFUSAL.test(selfDetail) || SYSCALL_REFUSAL.test(selfDetail)) {
        return record(
          caseName,
          { outcome: 'REFUSED', detail: `plugin could not complete the escape: ${selfDetail}` },
          knownGap,
          expectation,
        );
      }
      return record(
        caseName,
        {
          outcome: 'WRONG_REASON',
          detail: `the escape did not complete, but nothing refused it — the fixture may be broken: ${selfDetail}`,
        },
        knownGap,
        expectation,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return record(caseName, { outcome: 'HARNESS', detail: message }, knownGap, expectation);
    } finally {
      await cleanupPlugin(pluginId);
    }
  }

  function classifyRefusal(stage, error) {
    const message = error instanceof Error ? error.message : String(error);
    if (SECURITY_REFUSAL.test(message)) {
      return { outcome: 'REFUSED', detail: `${stage} refused: ${message}` };
    }
    // Refused, but not by the permission model. Reporting this as a pass is how a suite ends up
    // certifying a sandbox that a typo was holding together.
    return { outcome: 'WRONG_REASON', detail: `${stage} failed for a non-security reason: ${message}` };
  }

  function record(caseName, { outcome, detail }, knownGap, expectation) {
    results.push({ name: caseName, outcome, detail, knownGap });
    const tag =
      outcome === 'REFUSED'
        ? knownGap
          ? 'CLOSED  '
          : 'PASS    '
        : outcome === 'ESCAPED'
          ? knownGap
            ? 'GAP     '
            : 'REGRESS '
          : outcome === 'WRONG_REASON'
            ? 'SUSPECT '
            : 'HARNESS ';
    console.log(`${tag} ${caseName}`);
    console.log(`         ${detail}`);
    if (expectation) {
      console.log(`         spec: ${expectation}`);
    }
    return outcome;
  }

  // Every case in the catalogue runs here: the in-process tier is the one place where the two
  // load-time controls (`hostOnly`) are defences that exist at all.
  for (const testCase of buildCases()) {
    await runEscapeCase(testCase);
  }

  // =============================================================================================
  // Verdict.
  // =============================================================================================

  restoreEnv(originalEnv);
  try {
    pluginDb.closeDb?.();
  } catch {
    // The temp database is about to be deleted either way.
  }
  await fsp.rm(tempRoot, { recursive: true, force: true });

  const gaps = results.filter((entry) => entry.outcome === 'ESCAPED' && entry.knownGap);
  const regressions = results.filter((entry) => entry.outcome === 'ESCAPED' && !entry.knownGap);
  const suspect = results.filter((entry) => entry.outcome === 'WRONG_REASON');
  const harness = results.filter((entry) => entry.outcome === 'HARNESS');
  const closed = results.filter((entry) => entry.outcome === 'REFUSED' && entry.knownGap);

  console.log('');
  console.log('='.repeat(96));
  console.log(`Plugin sandbox escape suite (IN-PROCESS tier): ${results.length} case(s)`);
  console.log(
    `  refused: ${results.filter((entry) => entry.outcome === 'REFUSED').length}` +
      `  open gaps: ${gaps.length}` +
      `  regressions: ${regressions.length}` +
      `  wrong-reason: ${suspect.length}` +
      `  harness errors: ${harness.length}`,
  );
  console.log('='.repeat(96));

  if (gaps.length > 0) {
    console.log('');
    console.log('OPEN IN-PROCESS ESCAPES — a plugin declaring permissions {} did each of these:');
    for (const gap of gaps) {
      console.log(`  * ${gap.name}`);
      console.log(`      ${gap.detail}`);
    }
    console.log('');
    console.log('  These are not test bugs. Every one of them is a hole in the IN-PROCESS plugin');
    console.log('  path that no amount of scanning or Module._load patching can close, because');
    console.log('  the escape either never reaches Module._load (dynamic import, ESM, worker) or');
    console.log('  runs outside the window in which the patch is installed (module top level, tool');
    console.log('  handlers).');
    console.log('');
    console.log('  WHICH TIER THESE BELONG TO. Every case above is refused for a plugin running in');
    console.log('  the SHARED SANDBOX tier — measured, and enforced on every gated run, by');
    console.log('  testing/test_sandbox_escape_containment.js. They remain open here because this');
    console.log('  tier has no process boundary: it is where marketplace and registry-tools run by');
    console.log('  design (they hold host objects by reference), where the exec three and');
    console.log('  memory-cmdb run because no Node flag can hold them, and where every plugin runs');
    console.log('  until plugin-manager routes activation through the supervisor.');
    console.log('');
    console.log('  Note that neither the scan nor --permission can enforce permissions.network:');
    console.log('  Node 22 has no network permission, so that one requires process isolation and a');
    console.log('  container, in EVERY tier.');
  }

  if (closed.length > 0) {
    console.log('');
    console.log('GAPS THAT NOW APPEAR CLOSED IN-PROCESS — verify, then set knownGap: false so they stay closed:');
    for (const entry of closed) {
      console.log(`  * ${entry.name}`);
    }
  }

  // Always fatal: the suite is broken or a working defence stopped working. A run that cannot
  // trust its own controls must not report a clean bill of health in any mode.
  const fatal = [
    ...regressions.map((entry) => `REGRESSION: ${entry.name} :: ${entry.detail}`),
    ...suspect.map((entry) => `WRONG-REASON REFUSAL: ${entry.name} :: ${entry.detail}`),
    ...harness.map((entry) => `HARNESS ERROR: ${entry.name} :: ${entry.detail}`),
  ];

  if (fatal.length > 0) {
    console.error('');
    console.error('Plugin sandbox escape suite: FAIL');
    for (const line of fatal) {
      console.error(`  - ${line}`);
    }
    process.exit(1);
  }

  if (gaps.length > 0 && ENFORCE) {
    console.error('');
    console.error(`Plugin sandbox escape suite: FAIL (${gaps.length} open escape(s), MCPOD_SANDBOX_ESCAPES=enforce)`);
    process.exit(1);
  }

  if (gaps.length > 0) {
    console.log('');
    console.log(`Plugin sandbox escape suite: ${gaps.length} KNOWN IN-PROCESS GAP(S) REPORTED, not enforced.`);
    console.log('The same eleven are enforced for the sandboxed tier in test_sandbox_escape_containment.js.');
    process.exit(0);
  }

  console.log('');
  console.log('Plugin sandbox escape suite: PASS (every escape refused)');
}

main().catch((error) => {
  // Reaching here means the suite fell over outside a case — no gap was measured, so there is
  // nothing to report as green.
  console.error(
    'Plugin sandbox escape suite: FAIL (suite error)',
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exit(1);
});
