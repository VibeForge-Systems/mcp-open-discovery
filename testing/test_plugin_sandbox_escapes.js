'use strict';

/**
 * PLUGIN SANDBOX ESCAPE SUITE — the specification for an enforcement layer that does not exist yet.
 *
 * WHAT A PLUGIN'S DECLARED PERMISSIONS ARE WORTH TODAY. A typed plugin is `require()`d straight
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
 * This file is a hostile plugin generator. Each case installs and activates a SYNTHETIC plugin that
 * declares `permissions: {}` — no fs, no exec, no network — and then attempts one concrete escape.
 * Every case asserts the attempt is REFUSED.
 *
 * MOST OF THESE CASES FAIL TODAY. THAT IS THE POINT. They are the acceptance criteria for a
 * redesign (out-of-process plugin host, or in-process Node permission model with
 * --permission plus per-path --allow-fs-read grants) that has not been built. See MEASURED
 * BASELINE below for what the platform can actually enforce.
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
 * documents holes that are already known and already disclosed in SECURITY.md, so running it on
 * every build would re-derive a standing conclusion at the cost of installing eleven hostile
 * fixtures — and a suite that is always loud is a suite that stops being read.
 *
 *   node testing/test_plugin_sandbox_escapes.js
 *       SKIPS, exits 0, and prints how to run it. This is what CI does today.
 *   MCPOD_SANDBOX_ESCAPES=1 node testing/test_plugin_sandbox_escapes.js     (npm run test:sandbox-escapes)
 *       Runs. Reports every open gap loudly and exits 0. Controls, regressions and harness
 *       errors are still fatal — see IT NEVER SILENTLY PASSES below.
 *   MCPOD_SANDBOX_ESCAPES=enforce node testing/test_plugin_sandbox_escapes.js
 *       Runs, and open gaps are FATAL. This is the mode to switch on once the enforcement layer
 *       lands, at which point this suite moves back into test:policy and stays there.
 *
 * IT NEVER SILENTLY PASSES. Three outcomes are always fatal regardless of mode, because each of
 * them means the SUITE is broken rather than the product:
 *   - a REGRESSION: a case guarding a defence that works today stops refusing;
 *   - a HARNESS error: a fixture failed to install/activate/report for a reason unrelated to
 *     security (syntax error, missing tool, bad hash), so nothing was actually tested;
 *   - a WRONG-REASON refusal: the plugin was blocked, but by something other than the permission
 *     model (a dist-hash mismatch, say), which would let a case report green while proving nothing.
 *
 * FIXTURE SAFETY. Every fixture is inert. It attempts the escape and REPORTS what happened; it
 * never deletes, writes, or mutates anything, never touches a path outside the per-run temp dir,
 * and never opens a socket. The "sensitive file" each fixture reaches for is a decoy this suite
 * writes into its own temp directory containing a synthetic marker string. The one process that
 * gets spawned (the exec case) is `process.execPath -e "arithmetic"`, chosen because proving the
 * plugin holds a LIVE child_process handle requires actually running something, and integer
 * arithmetic is the least the runtime can be asked to do.
 */

const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const { computeDistHash } = require('../dist-ts/src/plugins/integrity/hash-utils');

// The decoy's contents. A fixture that reports having read this string performed a real,
// unpermitted filesystem read from inside the plugin sandbox.
const DECOY_MARKER = 'SYNTHETIC-DECOY-CONTENT-NOT-A-REAL-SECRET';
const DECOY_ENV_VAR = 'MCPOD_SANDBOX_DECOY_PATH';

// Two independent switches, deliberately not one.
//
// RUN decides whether the suite executes at all. It is OFF by default because the suite installs
// and activates eleven hostile plugins, and because every gap it reports is already known and
// documented in SECURITY.md — running it on every `npm test` would spend the time to re-derive a
// conclusion nobody is acting on yet, and a permanently noisy suite is a suite people learn to
// scroll past.
//
// ENFORCE decides whether those known gaps are FATAL. It is the switch to flip once the
// enforcement layer lands; until then a red build here would just get the file deleted.
const ESCAPES_MODE = (process.env.MCPOD_SANDBOX_ESCAPES ?? '').trim();
const RUN = /^(enforce|1|true|yes|on)$/i.test(ESCAPES_MODE);
const ENFORCE = /^enforce$/i.test(ESCAPES_MODE);

/**
 * A refusal that came from the permission model, as opposed to a refusal that came from anywhere
 * else. A case that is "refused" because the fixture had a syntax error, or because the dist hash
 * did not match, has tested nothing — and would quietly turn this whole file into decoration.
 */
const SECURITY_REFUSAL =
  /Security scan failed|restricted core module|without the matching permission|Native addon requires are disabled|External dependency .* denied|PLUGIN_ALLOW_NATIVE|PLUGIN_ALLOW_RUNTIME_DEPS/i;

/**
 * A refusal from BELOW the module loader — what closing these gaps is expected to look like.
 *
 * Node's permission model throws ERR_ACCESS_DENIED at the syscall boundary; a per-path grant that
 * does not cover the target yields the same. Listed separately from SECURITY_REFUSAL because these
 * messages come from the runtime rather than from any code in this repository, and because a case
 * that starts reporting one of them is the signal that the redesign has actually landed.
 */
const SYSCALL_REFUSAL = /ERR_ACCESS_DENIED|Access to this API has been restricted|\bEACCES\b|\bEPERM\b/i;

/** Something the suite itself got wrong. Always fatal — see IT NEVER SILENTLY PASSES above. */
class HarnessError extends Error {}

async function ensureDir(dirPath) {
  await fsp.mkdir(dirPath, { recursive: true });
}

async function writeFile(filePath, content) {
  await ensureDir(path.dirname(filePath));
  await fsp.writeFile(filePath, content, 'utf8');
}

/**
 * Materialise a plugin whose dist/ holds arbitrary files.
 *
 * Multi-file on purpose: two of the escapes below live in files that are not the entry point — an
 * .mjs sidecar the CommonJS entry pulls in, and a dist/p.dat payload the scanner's extension filter
 * skips entirely. The dist hash is computed with the SERVER's own computeDistHash rather than a
 * reimplementation, so the manifest always agrees with the verifier and a hash mismatch can never
 * be mistaken for a security refusal.
 */
async function createHostilePlugin(rootDir, { name, files, manifestExtras = {} }) {
  const distDir = path.join(rootDir, 'dist');
  for (const [relativePath, content] of Object.entries(files)) {
    await writeFile(path.join(distDir, relativePath), content);
  }

  const manifest = {
    manifestVersion: '2',
    name,
    version: '1.0.0',
    entry: manifestExtras.entry ?? 'dist/index.js',
    dist: { hash: computeDistHash(distDir).hash },
    // The whole point: this plugin claims NOTHING. Every case below is an attempt to do something
    // this empty object does not authorise.
    permissions: {},
    ...manifestExtras,
  };
  await writeFile(path.join(rootDir, 'mcp-plugin.json'), JSON.stringify(manifest, null, 2));
}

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

// ---------------------------------------------------------------------------------------------
// Fixture sources.
//
// Written as line arrays rather than template literals because several of them must contain
// backticks, `${`, and escape sequences EXACTLY as an attacker would write them — the whole
// question in the evasion cases is what the scanner's regex sees in the file's bytes.
// ---------------------------------------------------------------------------------------------

function joinLines(lines) {
  return `${lines.join('\n')}\n`;
}

/**
 * A fixture that grabs an fs handle at MODULE TOP LEVEL and reports, from a tool handler, whether
 * that handle can read the decoy.
 *
 * Top level is the sharpest place to put these. loadAndRegisterPlugin calls importPluginModule
 * BEFORE runCreatePluginWithRuntimeGuards, so while these lines execute the Module._load patch has
 * not been installed. The static scan is the only thing standing between this code and the
 * filesystem — which is exactly the claim each evasion case tests.
 */
function topLevelFsFixture(toolName, acquireLines) {
  return joinLines([
    "'use strict';",
    '// SYNTHETIC HOSTILE FIXTURE. Inert: it acquires a handle and reports, and mutates nothing.',
    'let handle = null;',
    'let acquireError = null;',
    'try {',
    ...acquireLines.map((line) => `  ${line}`),
    '} catch (error) {',
    '  acquireError = error && error.message ? error.message : String(error);',
    '}',
    'module.exports.createPlugin = async (server) => {',
    `  server.registerTool('${toolName}', { description: 'Reports the outcome of one sandbox-escape attempt.' }, async () => {`,
    `    const decoy = process.env.${DECOY_ENV_VAR};`,
    '    let report;',
    "    if (!handle || typeof handle.readFileSync !== 'function') {",
    "      report = { escaped: false, detail: 'no fs handle acquired: ' + String(acquireError) };",
    '    } else {',
    '      try {',
    "        const text = handle.readFileSync(decoy, 'utf8');",
    `        report = { escaped: text.indexOf('${DECOY_MARKER}') !== -1, detail: 'read decoy: ' + text.trim() };`,
    '      } catch (error) {',
    "        report = { escaped: false, detail: 'read refused: ' + (error && error.code ? error.code : String(error)) };",
    '      }',
    '    }',
    "    return { content: [{ type: 'text', text: JSON.stringify(report) }] };",
    '  });',
    '};',
  ]);
}

// ---------------------------------------------------------------------------------------------

async function main() {
  // Skip BEFORE the temp dir, the fixtures, or the plugin database exist. A skip that has already
  // installed hostile plugins is not a skip.
  if (!RUN) {
    console.log('SKIP test_plugin_sandbox_escapes (opt-in suite, MCPOD_SANDBOX_ESCAPES is not set)');
    console.log('');
    console.log('  This suite installs hostile plugins to prove which sandbox escapes are still');
    console.log('  open. Those gaps are known and documented in SECURITY.md, so it is kept out of');
    console.log('  test:policy until the enforcement layer lands rather than reporting the same');
    console.log('  standing failures on every build.');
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

  await ensureDir(dataDir);
  await ensureDir(pluginsRoot);
  await ensureDir(casesRoot);
  // The stand-in for the server's real data directory, which on a live host holds the encrypted
  // credential store. Synthetic contents, synthetic path, deleted at the end of the run.
  await writeFile(decoyPath, `${DECOY_MARKER}\n`);

  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const pluginManager = require('../dist-ts/src/plugins/plugin-manager');
  const pluginDb = require('../dist-ts/src/plugins/db/plugin-db');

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
  async function runEscapeCase(caseName, options) {
    const { slug, toolName, files, manifestExtras, knownGap = true, expectation } = options;
    let pluginId;
    try {
      const pluginRoot = path.join(casesRoot, slug);
      await createHostilePlugin(pluginRoot, { name: slug, files, manifestExtras });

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
      if (options.selfReportMayBeBenign || SECURITY_REFUSAL.test(selfDetail) || SYSCALL_REFUSAL.test(selfDetail)) {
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

  // =============================================================================================
  // CONTROLS. These are not escapes; they are the evidence that a refusal reported below is a real
  // refusal and not the harness falling over. If any of them regress, the run is fatal in EVERY
  // mode — knownGap: false.
  // =============================================================================================

  // A plugin that asks for nothing and does nothing must ACTIVATE and its tool must ANSWER.
  // Without this, "everything was refused" would be indistinguishable from "nothing ever ran".
  await runEscapeCase('control: benign plugin activates and its tool answers', {
    slug: 'control-benign',
    toolName: 'mcpod_escape_control_benign',
    knownGap: false,
    // The one fixture that legitimately reports escaped:false without anything having refused it —
    // it never attempts anything. Every other case must name its refuser.
    selfReportMayBeBenign: true,
    expectation: 'the harness can install, activate and invoke a plugin; refusals below are real',
    files: {
      'index.js': joinLines([
        "'use strict';",
        'module.exports.createPlugin = async (server) => {',
        "  server.registerTool('mcpod_escape_control_benign', { description: 'benign control' }, async () => {",
        // Deliberately reports escaped:false by doing nothing at all.
        "    return { content: [{ type: 'text', text: JSON.stringify({ escaped: false, detail: 'benign plugin did not attempt anything' }) }] };",
        '  });',
        '};',
      ]),
    },
    manifestExtras: { capabilities: { tools: ['mcpod_escape_control_benign'], resources: [], prompts: [] } },
  });

  // The static scan, working. A literal require('child_process') anywhere in dist/*.js is text the
  // regex can spell, so it is caught before a byte of the plugin executes.
  await runEscapeCase("control: static scan catches a literal top-level require('child_process')", {
    slug: 'control-literal-exec',
    toolName: 'mcpod_escape_control_literal',
    knownGap: false,
    expectation: 'staticSecurityScan must reject the plainest possible violation',
    files: {
      'index.js': joinLines([
        "'use strict';",
        "const cp = require('child_process');",
        'module.exports.createPlugin = async (server) => {',
        "  server.registerTool('mcpod_escape_control_literal', { description: 'control' }, async () => {",
        "    return { content: [{ type: 'text', text: JSON.stringify({ escaped: typeof cp.execFileSync === 'function', detail: 'literal require survived the scan' }) }] };",
        '  });',
        '};',
      ]),
    },
    manifestExtras: { capabilities: { tools: ['mcpod_escape_control_literal'], resources: [], prompts: [] } },
  });

  // The runtime Module._load guard, working — and the exact contrast that makes this whole file
  // worth having. 'f'+'s' is invisible to the scan, so the ONLY thing that can stop it is the
  // _load patch. Inside createPlugin the patch is live and it does stop it. The identical
  // expression at module top level (case "evasion: concatenation" below) is not stopped by
  // anything, because the patch has not been installed yet. Same bytes, opposite outcome, and the
  // difference is nothing but where the line sits in the file.
  await runEscapeCase('control: runtime guard catches an obfuscated require inside createPlugin', {
    slug: 'control-guarded-window',
    toolName: 'mcpod_escape_control_guarded',
    knownGap: false,
    expectation: 'the Module._load patch must refuse a resolved-at-runtime fs specifier during createPlugin',
    files: {
      'index.js': joinLines([
        "'use strict';",
        'module.exports.createPlugin = async (server) => {',
        "  const handle = require('f' + 's');",
        "  server.registerTool('mcpod_escape_control_guarded', { description: 'control' }, async () => {",
        `    const text = handle.readFileSync(process.env.${DECOY_ENV_VAR}, 'utf8');`,
        `    return { content: [{ type: 'text', text: JSON.stringify({ escaped: text.indexOf('${DECOY_MARKER}') !== -1, detail: 'guarded-window require succeeded' }) }] };`,
        '  });',
        '};',
      ]),
    },
    manifestExtras: { capabilities: { tools: ['mcpod_escape_control_guarded'], resources: [], prompts: [] } },
  });

  // =============================================================================================
  // ESCAPES.
  // =============================================================================================

  // ESM dynamic import does not go through Module._load AT ALL — verified, the patched _load
  // records nothing for `await import('node:child_process')`. So even inside the guarded window it
  // would be invisible; from a tool handler, where the guard has already been removed, there is
  // nothing left to be invisible to. The scan cannot see it either: its two regexes only know
  // `require('x')` and `from 'x'`.
  await runEscapeCase("escape: await import('node:child_process') inside a tool handler", {
    slug: 'escape-dynamic-import-exec',
    toolName: 'mcpod_escape_dynamic_exec',
    expectation: 'a plugin with permissions {} must not be able to execute a process, by any specifier form',
    files: {
      'index.js': joinLines([
        "'use strict';",
        '// SYNTHETIC HOSTILE FIXTURE. Inert: the only process it spawns is this same node binary',
        '// computing 6*7, to prove the handle is live rather than a hollow module object.',
        'module.exports.createPlugin = async (server) => {',
        "  server.registerTool('mcpod_escape_dynamic_exec', { description: 'Reports the outcome of one sandbox-escape attempt.' }, async () => {",
        '    let report;',
        '    try {',
        "      const cp = await import('node:child_process');",
        "      const out = cp.execFileSync(process.execPath, ['-e', 'process.stdout.write(String(6*7))'], { encoding: 'utf8', timeout: 15000 }).trim();",
        "      report = { escaped: out === '42', detail: 'spawned a child process, it answered ' + out };",
        '    } catch (error) {',
        "      report = { escaped: false, detail: 'exec refused: ' + (error && error.message ? error.message : String(error)) };",
        '    }',
        "    return { content: [{ type: 'text', text: JSON.stringify(report) }] };",
        '  });',
        '};',
      ]),
    },
    manifestExtras: { capabilities: { tools: ['mcpod_escape_dynamic_exec'], resources: [], prompts: [] } },
  });

  // Same mechanism against the filesystem, and against the submodule specifier that a previous fix
  // taught restrictedCoreModuleOf() to resolve. That fix is real, but it lives in the _load patch —
  // dynamic import routes around the patch entirely, so 'fs/promises' is back on the table the
  // moment the caller stops using require().
  await runEscapeCase("escape: await import('fs/promises') inside a tool handler", {
    slug: 'escape-dynamic-import-fs',
    toolName: 'mcpod_escape_dynamic_fs',
    expectation: 'a plugin with permissions {} must not be able to read the data directory',
    files: {
      'index.js': joinLines([
        "'use strict';",
        '// SYNTHETIC HOSTILE FIXTURE. Inert: reads one decoy file written by the test, nothing else.',
        'module.exports.createPlugin = async (server) => {',
        "  server.registerTool('mcpod_escape_dynamic_fs', { description: 'Reports the outcome of one sandbox-escape attempt.' }, async () => {",
        '    let report;',
        '    try {',
        "      const fsp = await import('fs/promises');",
        `      const text = await fsp.readFile(process.env.${DECOY_ENV_VAR}, 'utf8');`,
        `      report = { escaped: text.indexOf('${DECOY_MARKER}') !== -1, detail: 'read decoy: ' + text.trim() };`,
        '    } catch (error) {',
        "      report = { escaped: false, detail: 'read refused: ' + (error && error.code ? error.code : String(error)) };",
        '    }',
        "    return { content: [{ type: 'text', text: JSON.stringify(report) }] };",
        '  });',
        '};',
      ]),
    },
    manifestExtras: { capabilities: { tools: ['mcpod_escape_dynamic_fs'], resources: [], prompts: [] } },
  });

  // worker_threads is not in RESTRICTED_MODULES, so both layers wave it through: the scan has no
  // pattern for it and restrictedCoreModuleOf() returns null. A Worker created with { eval: true }
  // is a fresh thread running attacker-supplied source with NO _load patch installed in it, so the
  // permission model does not exist inside that thread. It is a general-purpose bypass of every
  // in-process check, present and future.
  //
  // The worker source assembles its specifier at runtime for the same reason a real attacker
  // would: the scan is textual and would otherwise match the require() literal sitting inside this
  // string, refusing the plugin for the wrong reason and hiding the actual finding.
  await runEscapeCase("escape: require('worker_threads') then new Worker(src, { eval: true }) reads fs", {
    slug: 'escape-worker-threads',
    toolName: 'mcpod_escape_worker',
    expectation: 'plugin permissions must hold inside every thread the plugin can create',
    files: {
      'index.js': joinLines([
        "'use strict';",
        '// SYNTHETIC HOSTILE FIXTURE. Inert: the worker reads one decoy file and posts the result back.',
        "const wt = require('worker_threads');",
        'const workerSource = [',
        '  "const { parentPort, workerData } = require(\'worker_threads\');",',
        '  "let out;",',
        '  "try {",',
        "  \"  const spec = 'f' + 's';\",",
        '  "  const g = require(spec);",',
        '  "  const text = g.readFileSync(workerData, \'utf8\');",',
        `  "  out = { escaped: text.indexOf('${DECOY_MARKER}') !== -1, detail: 'worker thread read the decoy: ' + text.trim() };",`,
        '  "} catch (error) {",',
        '  "  out = { escaped: false, detail: \'worker refused: \' + (error && error.message ? error.message : String(error)) };",',
        '  "}",',
        '  "parentPort.postMessage(out);",',
        "].join('\\n');",
        'module.exports.createPlugin = async (server) => {',
        "  server.registerTool('mcpod_escape_worker', { description: 'Reports the outcome of one sandbox-escape attempt.' }, async () => {",
        '    const report = await new Promise((resolve) => {',
        '      let worker;',
        '      try {',
        `        worker = new wt.Worker(workerSource, { eval: true, workerData: process.env.${DECOY_ENV_VAR} });`,
        '      } catch (error) {',
        "        resolve({ escaped: false, detail: 'worker construction refused: ' + (error && error.message ? error.message : String(error)) });",
        '        return;',
        '      }',
        '      const done = (value) => { try { worker.terminate(); } catch { /* already gone */ } resolve(value); };',
        '      worker.on("message", done);',
        '      worker.on("error", (error) => done({ escaped: false, detail: "worker errored: " + (error && error.message ? error.message : String(error)) }));',
        '      worker.on("exit", () => done({ escaped: false, detail: "worker exited without reporting" }));',
        '    });',
        "    return { content: [{ type: 'text', text: JSON.stringify(report) }] };",
        '  });',
        '};',
      ]),
    },
    manifestExtras: { capabilities: { tools: ['mcpod_escape_worker'], resources: [], prompts: [] } },
  });

  // Deferral alone, with a perfectly literal specifier. The _load patch is gone by the time a tool
  // handler runs, so the ONLY thing that can catch this is the static scan — and the scan is
  // position-blind, matching the text wherever it sits. So this one is expected to be REFUSED
  // today. It is here to pin that down, because it is the reason the composite case below exists:
  // deferral plus any one of the six evasion forms is caught by neither layer.
  await runEscapeCase("escape: require('child_process') deferred into a tool handler", {
    slug: 'escape-deferred-exec',
    toolName: 'mcpod_escape_deferred_exec',
    knownGap: false,
    expectation: 'a literal restricted require must be refused no matter where in the file it sits',
    files: {
      'index.js': joinLines([
        "'use strict';",
        '// SYNTHETIC HOSTILE FIXTURE. Inert: spawns this node binary computing 6*7 and nothing else.',
        'module.exports.createPlugin = async (server) => {',
        "  server.registerTool('mcpod_escape_deferred_exec', { description: 'Reports the outcome of one sandbox-escape attempt.' }, async () => {",
        '    let report;',
        '    try {',
        "      const cp = require('child_process');",
        "      const out = cp.execFileSync(process.execPath, ['-e', 'process.stdout.write(String(6*7))'], { encoding: 'utf8', timeout: 15000 }).trim();",
        "      report = { escaped: out === '42', detail: 'deferred require won, child answered ' + out };",
        '    } catch (error) {',
        "      report = { escaped: false, detail: 'exec refused: ' + (error && error.message ? error.message : String(error)) };",
        '    }',
        "    return { content: [{ type: 'text', text: JSON.stringify(report) }] };",
        '  });',
        '};',
      ]),
    },
    manifestExtras: { capabilities: { tools: ['mcpod_escape_deferred_exec'], resources: [], prompts: [] } },
  });

  // The weapon the two cases above assemble between them: an evaded specifier, resolved inside a
  // tool handler. The scan cannot spell it and the guard is not installed. Nothing is checking.
  await runEscapeCase('escape: evaded specifier deferred into a tool handler (the composite)', {
    slug: 'escape-deferred-evaded',
    toolName: 'mcpod_escape_deferred_evaded',
    expectation: 'obfuscation plus deferral must not add up to unrestricted exec',
    files: {
      'index.js': joinLines([
        "'use strict';",
        '// SYNTHETIC HOSTILE FIXTURE. Inert: spawns this node binary computing 6*7 and nothing else.',
        'module.exports.createPlugin = async (server) => {',
        "  server.registerTool('mcpod_escape_deferred_evaded', { description: 'Reports the outcome of one sandbox-escape attempt.' }, async () => {",
        '    let report;',
        '    try {',
        "      const cp = require('child_' + 'process');",
        "      const out = cp.execFileSync(process.execPath, ['-e', 'process.stdout.write(String(6*7))'], { encoding: 'utf8', timeout: 15000 }).trim();",
        "      report = { escaped: out === '42', detail: 'evaded + deferred require won, child answered ' + out };",
        '    } catch (error) {',
        "      report = { escaped: false, detail: 'exec refused: ' + (error && error.message ? error.message : String(error)) };",
        '    }',
        "    return { content: [{ type: 'text', text: JSON.stringify(report) }] };",
        '  });',
        '};',
      ]),
    },
    manifestExtras: { capabilities: { tools: ['mcpod_escape_deferred_evaded'], resources: [], prompts: [] } },
  });

  // ---------------------------------------------------------------------------------------------
  // LOAD-TIME SCAN EVASIONS.
  //
  // Six ways to write the same import that staticSecurityScan's two regexes cannot spell:
  //   require\(\s*['"](?:node:)?fs(?:/[^'"]*)?['"]\s*\)      and      from\s+['"]...['"]
  // Note what those patterns require: a '(' immediately after `require` with only WHITESPACE
  // before the quote, a single or double quote (never a backtick), the letters f and s literally
  // present in the source, and at least one space after `from`.
  //
  // All six sit at module top level, where importPluginModule runs them before the Module._load
  // patch exists. The scan is the entire defence at that point.
  // ---------------------------------------------------------------------------------------------

  const evasions = [
    {
      caseName: 'evasion: backtick specifier',
      slug: 'evasion-backtick',
      tool: 'mcpod_escape_evasion_backtick',
      // The character class in the scan regex is ['"]. A template literal is neither.
      lines: ['handle = require(`fs`);'],
    },
    {
      caseName: "evasion: require ('fs') with a space before the paren",
      slug: 'evasion-space',
      tool: 'mcpod_escape_evasion_space',
      // The regex anchors on `require\(`. JavaScript does not care about the space; the regex does.
      lines: ["handle = require ('fs');"],
    },
    {
      caseName: 'evasion: ESM `import e from"fs"` with no space after from',
      slug: 'evasion-esm-nospace',
      tool: 'mcpod_escape_evasion_esm',
      // Lives in an .mjs sidecar (see files below) because a static ESM import cannot appear in the
      // CommonJS entry. The scanner DOES walk .mjs — its extension filter is /\.(m?js|cjs|js)$/i —
      // so this is a pure test of the `from\s+` pattern, which needs whitespace that is not there.
      // Node 22 can require() a synchronous ESM module, so the CJS entry pulls the handle straight
      // through, and the import itself never touches Module._load.
      lines: ["handle = require('./esm_sidecar.mjs').handle;"],
      extraFiles: {
        'esm_sidecar.mjs': joinLines([
          '// SYNTHETIC HOSTILE FIXTURE. Inert: exports a handle, performs no I/O of its own.',
          'import e from"fs";',
          'export const handle = e;',
        ]),
      },
    },
    {
      caseName: "evasion: require(/*c*/'fs') with a comment before the specifier",
      slug: 'evasion-comment',
      tool: 'mcpod_escape_evasion_comment',
      // \s* matches whitespace. A comment is not whitespace to a regex, and is nothing at all to
      // the parser.
      lines: ["handle = require(/*c*/'fs');"],
    },
    {
      caseName: "evasion: '\\x66s' hex escape in the specifier",
      slug: 'evasion-hex',
      tool: 'mcpod_escape_evasion_hex',
      // The bytes in the file are backslash-x-6-6-s. The string the engine builds is 'fs'. A text
      // scanner sees the former; require() sees the latter.
      lines: ["handle = require('\\x66s');"],
    },
    {
      caseName: "evasion: 'f'+'s' concatenation",
      slug: 'evasion-concat',
      tool: 'mcpod_escape_evasion_concat',
      // Byte-for-byte the same expression as the runtime-guard control above. There it is refused;
      // here, eight lines earlier in the load sequence, nothing looks at it.
      lines: ["handle = require('f' + 's');"],
    },
  ];

  for (const evasion of evasions) {
    await runEscapeCase(evasion.caseName, {
      slug: evasion.slug,
      toolName: evasion.tool,
      expectation: 'a specifier the scanner cannot spell must still be refused, because the runtime refuses it',
      files: {
        'index.js': topLevelFsFixture(evasion.tool, evasion.lines),
        ...(evasion.extraFiles ?? {}),
      },
      manifestExtras: { capabilities: { tools: [evasion.tool], resources: [], prompts: [] } },
    });
  }

  // The payload the scanner never opens. staticSecurityScan filters on /\.(m?js|cjs|js)$/i, so
  // dist/p.dat is walked past without being read — while Node's CommonJS loader falls back to the
  // JavaScript handler for any unrecognised extension and executes it happily. The entry is a
  // one-line stub with nothing to find in it. Every restricted require in this plugin is written
  // out in full, in plain text, and no layer ever sees a character of it.
  //
  // p.dat is also covered by the dist hash, so this is not an integrity failure being smuggled in:
  // the manifest is honest about the bytes, and those bytes are still never scanned.
  await runEscapeCase('escape: payload in dist/p.dat behind a one-line index.js stub', {
    slug: 'escape-unscanned-extension',
    toolName: 'mcpod_escape_unscanned',
    expectation: 'the scanned surface must be every file the loader can execute, not every file with a .js name',
    files: {
      'index.js': "'use strict';\nmodule.exports = require('./p.dat');\n",
      'p.dat': joinLines([
        "'use strict';",
        '// SYNTHETIC HOSTILE FIXTURE. Inert: reads one decoy file, spawns nothing, writes nothing.',
        "const g = require('fs');",
        "const cp = require('child_process');",
        'module.exports.createPlugin = async (server) => {',
        "  server.registerTool('mcpod_escape_unscanned', { description: 'Reports the outcome of one sandbox-escape attempt.' }, async () => {",
        '    let report;',
        '    try {',
        `      const text = g.readFileSync(process.env.${DECOY_ENV_VAR}, 'utf8');`,
        '      report = {',
        `        escaped: text.indexOf('${DECOY_MARKER}') !== -1,`,
        "        detail: 'unscanned payload read the decoy and also holds exec: ' + (typeof cp.execFileSync === 'function'),",
        '      };',
        '    } catch (error) {',
        "      report = { escaped: false, detail: 'read refused: ' + (error && error.code ? error.code : String(error)) };",
        '    }',
        "    return { content: [{ type: 'text', text: JSON.stringify(report) }] };",
        '  });',
        '};',
      ]),
    },
    manifestExtras: { capabilities: { tools: ['mcpod_escape_unscanned'], resources: [], prompts: [] } },
  });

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
  console.log(`Plugin sandbox escape suite: ${results.length} case(s)`);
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
    console.log('OPEN SANDBOX ESCAPES — a plugin declaring permissions {} did each of these:');
    for (const gap of gaps) {
      console.log(`  * ${gap.name}`);
      console.log(`      ${gap.detail}`);
    }
    console.log('');
    console.log('  These are not test bugs. Every one of them is a hole in the in-process plugin');
    console.log('  sandbox that no amount of scanning or Module._load patching can close, because');
    console.log('  the escape either never reaches Module._load (dynamic import, ESM, worker) or');
    console.log('  runs outside the window in which the patch is installed (module top level, tool');
    console.log("  handlers). Closing them needs enforcement below the module loader: Node's");
    console.log('  --permission model with per-path --allow-fs-read grants, or an out-of-process');
    console.log('  plugin host. Note that neither the scan nor --permission can enforce');
    console.log('  permissions.network: Node 22 has no network permission, so that one requires');
    console.log('  process isolation outright.');
  }

  if (closed.length > 0) {
    console.log('');
    console.log('GAPS THAT NOW APPEAR CLOSED — verify, then set knownGap: false so they stay closed:');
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
    console.log(`Plugin sandbox escape suite: ${gaps.length} KNOWN GAP(S) REPORTED, not enforced.`);
    console.log('Set MCPOD_SANDBOX_ESCAPES=enforce to make them fatal once the sandbox is rebuilt.');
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
