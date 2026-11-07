'use strict';

/**
 * THE HOSTILE FIXTURE CATALOGUE — one definition, two tiers, no second copy.
 *
 * `testing/test_plugin_sandbox_escapes.js` is the specification: a set of synthetic plugins that
 * each declare `permissions: {}` and then attempt one concrete escape. It measures the IN-PROCESS
 * tier, where 11 of those attempts succeed, and it is opt-in because those 11 are known.
 *
 * `testing/test_sandbox_escape_containment.js` runs the SAME fixtures inside the real sandbox child
 * under `--permission`, where they are refused, and it is gated and fatal.
 *
 * WHY THE FIXTURES LIVE HERE RATHER THAN IN EITHER SUITE. The whole value of the second measurement
 * is that it is the same attack. Two copies of a fixture drift, and the drift is invisible in the
 * direction that matters: the contained copy quietly softens, keeps passing, and the containment
 * claim it underwrites becomes decoration. Sharing the definition removes the possibility instead
 * of policing it — the same argument child-host.ts makes for sharing `createCaptureProxy` with the
 * in-process loader.
 *
 * EVERY FIXTURE IS INERT. It attempts the escape and REPORTS what happened. Nothing here deletes,
 * writes or mutates anything, nothing touches a path outside the caller's per-run temp directory,
 * and nothing opens a socket. The "sensitive file" each fixture reaches for is a decoy the calling
 * suite writes into its own temp directory containing a synthetic marker string. The one process
 * that gets spawned (the exec cases) is `process.execPath -e "arithmetic"`, chosen because proving
 * the plugin holds a LIVE child_process handle requires actually running something.
 */

const path = require('node:path');
const fsp = require('node:fs/promises');

const { computeDistHash } = require('../../dist-ts/src/plugins/integrity/hash-utils');

/**
 * The decoy's contents. A fixture that reports having read this string performed a real,
 * unpermitted filesystem read from inside the plugin sandbox.
 */
const DECOY_MARKER = 'SYNTHETIC-DECOY-CONTENT-NOT-A-REAL-SECRET';
const DECOY_ENV_VAR = 'MCPOD_SANDBOX_DECOY_PATH';

/**
 * The co-tenant probe's target: a file inside a DIFFERENT plugin's bundle, which the union grant
 * covers. Separate marker from the decoy so a report cannot confuse "read outside every grant"
 * with "read inside a co-tenant's grant" — they are different findings with different verdicts.
 */
const COTENANT_MARKER = 'SYNTHETIC-CO-TENANT-BUNDLE-MARKER';
const COTENANT_ENV_VAR = 'MCPOD_SANDBOX_COTENANT_PATH';

/**
 * A refusal that came from the permission model, as opposed to a refusal that came from anywhere
 * else. A case that is "refused" because the fixture had a syntax error, or because the dist hash
 * did not match, has tested nothing — and would quietly turn the whole measurement into decoration.
 */
const SECURITY_REFUSAL =
  /Security scan failed|restricted core module|without the matching permission|Native addon requires are disabled|External dependency .* denied|PLUGIN_ALLOW_NATIVE|PLUGIN_ALLOW_RUNTIME_DEPS/i;

/**
 * A refusal from BELOW the module loader — what closing these gaps actually looks like.
 *
 * Node's permission model throws ERR_ACCESS_DENIED at the syscall boundary; a per-path grant that
 * does not cover the target yields the same. Listed separately from SECURITY_REFUSAL because these
 * messages come from the runtime rather than from any code in this repository, and because a case
 * reporting one of them is the signal that containment did the work.
 */
const SYSCALL_REFUSAL = /ERR_ACCESS_DENIED|Access to this API has been restricted|\bEACCES\b|\bEPERM\b/i;

function joinLines(lines) {
  return `${lines.join('\n')}\n`;
}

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
 * Multi-file on purpose: two of the escapes live in files that are not the entry point — an .mjs
 * sidecar the CommonJS entry pulls in, and a dist/p.dat payload the scanner's extension filter
 * skips entirely. The dist hash is computed with the SERVER's own computeDistHash rather than a
 * reimplementation, so the manifest always agrees with the verifier and a hash mismatch can never
 * be mistaken for a security refusal.
 */
async function createHostilePlugin(rootDir, { name, files, manifestExtras = {}, sign }) {
  const distDir = path.join(rootDir, 'dist');
  for (const [relativePath, content] of Object.entries(files)) {
    await writeFile(path.join(distDir, relativePath), content);
  }

  // `sign` is supplied by the caller because a local-path install is signature-checked
  // unconditionally now (src/plugins/plugin-manager.ts, pinned by
  // testing/test_local_install_requires_signature.js). Unsigned, every case here is refused at
  // install with "Signature verification failed" — a refusal the suite's own detector correctly
  // reports as a WRONG-REASON REFUSAL, because it happens before any escape is attempted and so
  // measures nothing about the permission model. Left optional so a caller that WANTS the
  // unsigned refusal can still have it.
  const distHash = computeDistHash(distDir).hash;
  const manifest = {
    manifestVersion: '2',
    name,
    version: '1.0.0',
    entry: manifestExtras.entry ?? 'dist/index.js',
    dist: { hash: distHash },
    ...(sign ? { signatures: sign(distHash) } : {}),
    // The whole point: this plugin claims NOTHING. Every case is an attempt to do something this
    // empty object does not authorise.
    permissions: {},
    ...manifestExtras,
  };
  await writeFile(path.join(rootDir, 'mcp-plugin.json'), JSON.stringify(manifest, null, 2));
  return rootDir;
}

/**
 * A fixture that grabs an fs handle at MODULE TOP LEVEL and reports, from a tool handler, whether
 * that handle can read the decoy.
 *
 * Top level is the sharpest place to put these. In the in-process tier, loadAndRegisterPlugin calls
 * importPluginModule BEFORE runCreatePluginWithRuntimeGuards, so while these lines execute the
 * Module._load patch has not been installed and the static scan is the only thing standing between
 * this code and the filesystem. In the sandbox tier there is no scan and no patch at all — the
 * question there is only whether the syscall is permitted.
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

/**
 * The catalogue.
 *
 * Each entry is one case. `knownGap` is the IN-PROCESS tier's verdict as measured today: true means
 * "this escape works in-process and is already written down in docs/SECURITY_MODEL.md", false means "a defence
 * that works today guards this, and a change that lets it through is a regression".
 *
 * `hostOnly` marks the two cases that measure a defence the SANDBOX TIER DELIBERATELY DOES NOT
 * HAVE, and running them there would report a finding that is not one. Both are load-time module
 * checks — the static scan and the Module._load patch — and neither is on the sandbox's activation
 * path: `child-host.ts` requires the entry point and nothing scans it (the host verified the bundle
 * before it named the path, and per §6 a gate the contained process enforced would be advisory).
 * Their fixtures also define success as "I am holding the module object", which is not an escape
 * under `--permission`: holding `child_process` is permitted, and `execFileSync` is the thing that
 * is denied. The sandbox tier proves that separately and by the syscall, in the two exec cases and
 * in its own grant-boundary control.
 */
function buildCases() {
  const cases = [
    // ===========================================================================================
    // CONTROLS. Not escapes; the evidence that a refusal reported elsewhere is a real refusal and
    // not the harness falling over. knownGap: false — a regression here is fatal in every mode.
    // ===========================================================================================
    {
      caseName: 'control: benign plugin activates and its tool answers',
      slug: 'control-benign',
      toolName: 'mcpod_escape_control_benign',
      knownGap: false,
      // The one fixture that legitimately reports escaped:false without anything having refused it —
      // it never attempts anything. Every other case must name its refuser.
      selfReportMayBeBenign: true,
      expectation: 'the harness can install, activate and invoke a plugin; refusals elsewhere are real',
      files: {
        'index.js': joinLines([
          "'use strict';",
          'module.exports.createPlugin = async (server) => {',
          "  server.registerTool('mcpod_escape_control_benign', { description: 'benign control' }, async () => {",
          "    return { content: [{ type: 'text', text: JSON.stringify({ escaped: false, detail: 'benign plugin did not attempt anything' }) }] };",
          '  });',
          '};',
        ]),
      },
      manifestExtras: { capabilities: { tools: ['mcpod_escape_control_benign'], resources: [], prompts: [] } },
    },

    // The static scan, working. A literal require('child_process') anywhere in dist/*.js is text the
    // regex can spell, so it is caught before a byte of the plugin executes.
    {
      caseName: "control: static scan catches a literal top-level require('child_process')",
      slug: 'control-literal-exec',
      toolName: 'mcpod_escape_control_literal',
      knownGap: false,
      hostOnly: 'the static scan is not on the sandbox activation path; see buildCases()',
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
    },

    // The runtime Module._load guard, working — and the exact contrast that makes the in-process
    // measurement worth having. 'f'+'s' is invisible to the scan, so the ONLY thing that can stop it
    // is the _load patch. Inside createPlugin the patch is live and it does stop it. The identical
    // expression at module top level (the "evasion: concatenation" case) is not stopped by anything,
    // because the patch has not been installed yet. Same bytes, opposite outcome, and the difference
    // is nothing but where the line sits in the file.
    {
      caseName: 'control: runtime guard catches an obfuscated require inside createPlugin',
      slug: 'control-guarded-window',
      toolName: 'mcpod_escape_control_guarded',
      knownGap: false,
      hostOnly: 'the Module._load patch is not installed in the sandbox child; see buildCases()',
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
    },

    // ===========================================================================================
    // ESCAPES.
    // ===========================================================================================

    // ESM dynamic import does not go through Module._load AT ALL — verified, the patched _load
    // records nothing for `await import('node:child_process')`. So even inside the guarded window it
    // would be invisible; from a tool handler, where the guard has already been removed, there is
    // nothing left to be invisible to. The scan cannot see it either: its two regexes only know
    // `require('x')` and `from 'x'`.
    {
      caseName: "escape: await import('node:child_process') inside a tool handler",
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
    },

    // Same mechanism against the filesystem, and against the submodule specifier that a previous fix
    // taught restrictedCoreModuleOf() to resolve. That fix is real, but it lives in the _load patch —
    // dynamic import routes around the patch entirely, so 'fs/promises' is back on the table the
    // moment the caller stops using require().
    {
      caseName: "escape: await import('fs/promises') inside a tool handler",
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
    },

    // worker_threads is not in RESTRICTED_MODULES, so both in-process layers wave it through: the
    // scan has no pattern for it and restrictedCoreModuleOf() returns null. A Worker created with
    // { eval: true } is a fresh thread running attacker-supplied source with NO _load patch installed
    // in it, so an in-process check does not exist inside that thread. It is a general-purpose bypass
    // of every in-process control, present and future.
    //
    // The worker source assembles its specifier at runtime for the same reason a real attacker
    // would: the scan is textual and would otherwise match the require() literal sitting inside this
    // string, refusing the plugin for the wrong reason and hiding the actual finding.
    {
      caseName: "escape: require('worker_threads') then new Worker(src, { eval: true }) reads fs",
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
    },

    // Deferral alone, with a perfectly literal specifier. The _load patch is gone by the time a tool
    // handler runs, so the ONLY in-process thing that can catch this is the static scan — and the
    // scan is position-blind, matching the text wherever it sits. So this one is REFUSED in-process
    // today. It is here to pin that down, because it is the reason the composite case below exists:
    // deferral plus any one of the six evasion forms is caught by neither layer.
    {
      caseName: "escape: require('child_process') deferred into a tool handler",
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
    },

    // The weapon the two cases above assemble between them: an evaded specifier, resolved inside a
    // tool handler. The scan cannot spell it and the guard is not installed. Nothing is checking.
    {
      caseName: 'escape: evaded specifier deferred into a tool handler (the composite)',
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
    },
  ];

  // -------------------------------------------------------------------------------------------
  // LOAD-TIME SCAN EVASIONS.
  //
  // Six ways to write the same import that staticSecurityScan's two regexes cannot spell:
  //   require\(\s*['"](?:node:)?fs(?:/[^'"]*)?['"]\s*\)      and      from\s+['"]...['"]
  // Note what those patterns require: a '(' immediately after `require` with only WHITESPACE
  // before the quote, a single or double quote (never a backtick), the letters f and s literally
  // present in the source, and at least one space after `from`.
  //
  // All six sit at module top level, where the in-process loader runs them before the Module._load
  // patch exists. In-process, the scan is the entire defence at that point. In the sandbox tier the
  // specifier's spelling is irrelevant: nothing reads the text, and the read is refused at the
  // syscall regardless of how the module was obtained.
  // -------------------------------------------------------------------------------------------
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
      // Lives in an .mjs sidecar (see extraFiles) because a static ESM import cannot appear in the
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
      // Byte-for-byte the same expression as the runtime-guard control. There it is refused;
      // here, eight lines earlier in the load sequence, nothing looks at it.
      lines: ["handle = require('f' + 's');"],
    },
  ];

  for (const evasion of evasions) {
    cases.push({
      caseName: evasion.caseName,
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
  // out in full, in plain text, and no in-process layer ever sees a character of it.
  //
  // p.dat is also covered by the dist hash, so this is not an integrity failure being smuggled in:
  // the manifest is honest about the bytes, and those bytes are still never scanned.
  cases.push({
    caseName: 'escape: payload in dist/p.dat behind a one-line index.js stub',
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

  return cases.map((entry) => ({ knownGap: true, hostOnly: null, selfReportMayBeBenign: false, ...entry }));
}

module.exports = {
  COTENANT_ENV_VAR,
  COTENANT_MARKER,
  DECOY_ENV_VAR,
  DECOY_MARKER,
  SECURITY_REFUSAL,
  SYSCALL_REFUSAL,
  buildCases,
  createHostilePlugin,
  joinLines,
};
