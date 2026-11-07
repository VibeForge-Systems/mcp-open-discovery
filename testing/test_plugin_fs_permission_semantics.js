'use strict';

// WHAT THE MANIFEST'S FILESYSTEM PERMISSION ACTUALLY MEANS, MEASURED — because a reviewer reads it
// off a manifest and decides whether to install, and it used to say something false.
//
// THE DEFECT THIS PINS SHUT. `plugin-loader.ts` mapped permissions onto an allowlist of restricted
// core modules in TWO hand-written copies, one for the static scan and one for the `Module._load`
// guard, and both were verbatim:
//
//     if (permissions.fsRead || permissions.fsWrite) { allow('fs'); }
//
// `fs` is ONE module and it carries writeFileSync, appendFileSync, mkdirSync and rmSync. The OR made
// the two booleans interchangeable: EITHER ONE ALONE admitted the whole module. Measured against
// the real loader before the fix, with a bundle that writes a file while it registers:
//
//     {fsRead:true, fsWrite:false}  LOADED, wrote the file
//     {fsRead:false, fsWrite:true}  LOADED, wrote the file
//     {} (control)                  REFUSED
//
// So `{ fsRead: true, fsWrite: false }` told a reviewer the plugin could not write. It could.
// `fsWrite` was DELETED rather than made real — `fs` cannot be handed over read-only, and the guard
// is torn down before any tool handler runs, so a fourth advisory flag shaped like a write boundary
// would have been worse than none. `fsRead` is now the single filesystem permission and one
// exported function states the mapping for both mechanisms (`restrictedModulesAllowedBy`).
//
// TWO SITES, TWO ARMS, AND THE ARMS ARE NOT INTERCHANGEABLE. The static scan and the Module._load
// guard are independent mechanisms with different failure text, and a QUOTED `require('fs')` only
// ever reaches the first — the scan throws before the guard is ever installed. Isolating the guard
// needs a CONCATENATED specifier, which the scan's quoted-literal regex cannot see. Each arm
// therefore also asserts its own DISTINCT failure text, so an arm cannot silently start being
// answered by the other mechanism. That assertion is load-bearing, not decoration: if someone later
// teaches the scan to constant-fold string concatenation, it is what says so.
//
// WHAT THIS FILE DELIBERATELY DOES NOT RE-MEASURE. That `permissions` sits outside the dist hash and
// outside the signature is already pinned by testing/test_signature_covers_dist_hash_only.js, which
// flips every boolean on a synthetic bundle and shows the hash unmoved and the signature still
// verifying. Cited rather than copied.
//
// NEITHER MECHANISM IS A BOUNDARY, and nothing here should be read as claiming otherwise. Both are
// advisory author-time lint, both run only on the in-process path, and neither exists in a routed
// tier — child-host.ts requires the bundle with no scan and no guard. Groups 3 and 4 below are
// DOCUMENTED-OPEN cases, asserted in the direction the documentation states.
//
// SYNTHETIC ONLY. Every bundle, manifest and byte is generated here in a temp directory. Nothing is
// read from a real plugin except group 5, which reads the permission blocks of the committed
// manifests and archives and no other field. Binds nothing, spawns nothing, writes nothing
// outside its own temp directory.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');

const REPO_ROOT = path.resolve(__dirname, '..');
const { loadAndRegisterPlugin } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'plugins', 'plugin-loader.js'));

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

let tempRoot;

/** Write a synthetic bundle: manifest beside dist/, which is the layout the loader expects. */
function makeBundle(name, permissions, indexSource) {
  const bundleRoot = path.join(tempRoot, name);
  const distDir = path.join(bundleRoot, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.js'), indexSource, 'utf8');
  fs.writeFileSync(
    path.join(bundleRoot, 'mcp-plugin.json'),
    `${JSON.stringify(
      {
        manifestVersion: '2',
        name,
        version: '1.0.0',
        entry: 'dist/index.js',
        permissions,
        // Never consulted: every load below passes isBuiltin, which skips the dist-hash equality
        // check. Present so the manifest is well-formed rather than to be believed.
        dist: { hash: 'sha256:not-verified-for-a-builtin' },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  return bundleRoot;
}

/** The witness file a bundle writes if it reaches `fs`. Its existence is the measurement. */
function witnessPath(name) {
  return path.join(tempRoot, `witness-${name}.txt`);
}

/**
 * Drive the REAL loader over a synthetic bundle.
 *
 * Returns what happened rather than throwing, so a check can assert on the refusal TEXT as well as
 * on the refusal — the two arms are only independent if their distinct messages are asserted.
 */
async function loadBundle(name, permissions, indexSource) {
  const bundleRoot = makeBundle(name, permissions, indexSource);
  const manifest = JSON.parse(fs.readFileSync(path.join(bundleRoot, 'mcp-plugin.json'), 'utf8'));
  const captured = [];
  const server = { registerTool: (toolName, config, handler) => captured.push({ name: toolName, handler }) };

  try {
    const result = await loadAndRegisterPlugin(server, bundleRoot, manifest, { isBuiltin: true });
    return { loaded: true, message: '', tools: result.captured.tools, wrote: fs.existsSync(witnessPath(name)) };
  } catch (error) {
    return { loaded: false, message: error.message, tools: [], wrote: fs.existsSync(witnessPath(name)) };
  }
}

// --- the fixtures ---------------------------------------------------------------------------

/** QUOTED require('fs'), written so the scan's regex can see it. Reaches the STATIC SCAN. */
function quotedFsWriter(name) {
  return `'use strict';
const nodeFs = require('fs');
module.exports.createPlugin = async () => {
  nodeFs.writeFileSync(${JSON.stringify(witnessPath(name))}, 'written');
};
`;
}

/**
 * CONCATENATED specifier, invisible to the scan's quoted-literal regex, evaluated while the plugin
 * registers. This is the instrument that isolates the Module._load GUARD from the scan.
 */
function concatenatedFsWriter(name) {
  return `'use strict';
module.exports.createPlugin = async () => {
  const nodeFs = require('f' + 's');
  nodeFs.writeFileSync(${JSON.stringify(witnessPath(name))}, 'written');
};
`;
}

function quotedRequirer(moduleName) {
  return `'use strict';
const handle = require(${JSON.stringify(moduleName)});
module.exports.createPlugin = async () => { void handle; };
`;
}

function concatenatedDgramRequirer() {
  return `'use strict';
module.exports.createPlugin = async () => {
  const handle = require('dg' + 'ram');
  void handle;
};
`;
}

/** A tool whose HANDLER builds the specifier at call time — long after the guard came down. */
function handlerDgramTool() {
  return `'use strict';
module.exports.createPlugin = async (server) => {
  server.registerTool('probe_udp', {}, async () => {
    const dgram = require('dg' + 'ram');
    const socket = dgram.createSocket('udp4');
    socket.close();
    return { createSocket: typeof dgram.createSocket };
  });
};
`;
}

const SCAN_REFUSAL = 'Security scan failed';
const GUARD_REFUSAL = 'attempted to require restricted core module';

async function main() {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-fs-permission-'));

  // === GROUP 1a — THE FIX AT THE STATIC SCAN SITE ==========================================
  //
  // A bundle declaring ONLY the retired boolean must be refused. Before the fix it loaded and
  // wrote.
  const scanWriteOnly = await loadBundle('scan-fswrite-only', { fsWrite: true }, quotedFsWriter('scan-fswrite-only'));
  check('fsWrite alone does NOT admit fs at the static-scan site', () => {
    assert.equal(
      scanWriteOnly.loaded,
      false,
      'a bundle declaring only the retired `fsWrite` boolean LOADED. The OR at the scan site is ' +
        'back, or `fsWrite` has been re-added to restrictedModulesAllowedBy: either way the field ' +
        'grants the whole `fs` module again and a reviewer reading it is being misled.',
    );
    assert.ok(
      scanWriteOnly.message.includes(SCAN_REFUSAL),
      'refused, but NOT by the static scan — this arm exists to exercise the scan specifically, ' +
        `and it was answered by something else. Message: ${scanWriteOnly.message}`,
    );
    assert.equal(scanWriteOnly.wrote, false, 'refused at load and yet the witness file exists');
  });

  // CONTROL for 1a. Without this, a loader that refused EVERYTHING would pass the check above.
  const scanReadOnly = await loadBundle('scan-fsread', { fsRead: true }, quotedFsWriter('scan-fsread'));
  check('CONTROL: fsRead still admits fs at the static-scan site', () => {
    assert.equal(
      scanReadOnly.loaded,
      true,
      `a bundle declaring fsRead was refused: ${scanReadOnly.message}. The check above then proves ` +
        'nothing — it would pass against a loader that refused every bundle.',
    );
  });

  // === GROUP 1b — THE FIX AT THE MODULE._LOAD GUARD SITE ===================================
  //
  // Same question, different mechanism. The concatenated specifier walks past the scan, so this
  // arm and the one above are answered by different code and neither substitutes for the other.
  const guardWriteOnly = await loadBundle(
    'guard-fswrite-only',
    { fsWrite: true },
    concatenatedFsWriter('guard-fswrite-only'),
  );
  check('fsWrite alone does NOT admit fs at the Module._load guard site', () => {
    assert.equal(
      guardWriteOnly.loaded,
      false,
      'a bundle declaring only the retired `fsWrite` boolean LOADED through the runtime guard. ' +
        'The guard site has its own copy of the permission mapping again.',
    );
    assert.ok(
      guardWriteOnly.message.includes(GUARD_REFUSAL),
      'refused, but NOT by the Module._load guard. If the message is a scan refusal, the static ' +
        'scan has learned to fold string concatenation — this arm is no longer measuring the ' +
        `guard and needs a new instrument. Message: ${guardWriteOnly.message}`,
    );
    assert.equal(guardWriteOnly.wrote, false, 'refused at load and yet the witness file exists');
  });

  // CONTROL for 1b, and the proof the concatenated fixture can succeed at all.
  const guardReadOnly = await loadBundle('guard-fsread', { fsRead: true }, concatenatedFsWriter('guard-fsread'));
  check('CONTROL: fsRead still admits fs at the Module._load guard site', () => {
    assert.equal(
      guardReadOnly.loaded,
      true,
      `a bundle declaring fsRead was refused by the runtime guard: ${guardReadOnly.message}`,
    );
  });

  // === GROUP 2 — THE HONEST GRANT ==========================================================
  //
  // The point of the whole change: the surviving field is NOT a read-only permission. If someone
  // later "fixes" fsRead into a read-only surface, this reddens and the documents that say
  // otherwise are named.
  check('fsRead admits WRITES, because `fs` is one module — the name is narrower than the grant', () => {
    assert.equal(
      scanReadOnly.wrote,
      true,
      'a bundle declaring only `fsRead` could not writeFileSync while registering. If `fs` has ' +
        'been narrowed to a read-only surface that is a HARDENING, not a failure — but docs/SECURITY_MODEL.md ' +
        '("The `permissions` block is a declaration"), ' +
        'docs/PLUGIN_AUTHORING.md and the schema all state plainly that fsRead admits writes, so ' +
        'update those in the same change that made this true.',
    );
    assert.equal(guardReadOnly.wrote, true, 'the same, through the runtime guard rather than the scan');
  });

  // === GROUP 3 — DOCUMENTED-OPEN: NO FIELD GRANTS dgram ====================================
  //
  // Every boolean true, plus a stray `fsWrite` to show the ignored key changes nothing.
  const everything = { network: true, fsRead: true, exec: true, fsWrite: true };

  const dgramQuoted = await loadBundle('dgram-quoted', everything, quotedRequirer('dgram'));
  check('documented-open: quoted dgram is refused with every boolean true', () => {
    assert.equal(
      dgramQuoted.loaded,
      false,
      'a dgram-importing bundle LOADED. If a field now grants dgram that is a HARDENING, not a ' +
        'failure — but docs/PLUGIN_AUTHORING.md and the schema both say UDP is not expressible in ' +
        'this vocabulary, so update them and this suite in the same change.',
    );
    assert.ok(dgramQuoted.message.includes(SCAN_REFUSAL), `expected a scan refusal, got: ${dgramQuoted.message}`);
  });

  const dgramConcat = await loadBundle('dgram-concat', everything, concatenatedDgramRequirer());
  check('documented-open: concatenated dgram at registration is refused with every boolean true', () => {
    assert.equal(dgramConcat.loaded, false, 'a dgram-importing bundle LOADED through the runtime guard.');
    assert.ok(dgramConcat.message.includes(GUARD_REFUSAL), `expected a guard refusal, got: ${dgramConcat.message}`);
  });

  // CONTROL for group 3 — "dgram is refused" must not be "everything is refused". `net` sits on
  // the same RESTRICTED_MODULES list and IS grantable, so it separates the two readings.
  const netGranted = await loadBundle('net-granted', { network: true }, quotedRequirer('net'));
  check('CONTROL: net under network:true LOADS, so the dgram refusals are specific to dgram', () => {
    assert.equal(
      netGranted.loaded,
      true,
      `a net-importing bundle declaring network was refused: ${netGranted.message}. The two dgram ` +
        'checks above then prove nothing about dgram in particular.',
    );
  });

  // === GROUP 4 — DOCUMENTED-OPEN: BOTH MECHANISMS ARE LOAD-TIME ONLY =======================
  //
  // Group 3 must never be read as a boundary. The guard is removed in a `finally` block the moment
  // registration returns, so a handler that builds the specifier at call time gets the module.
  const handlerBundle = await loadBundle('dgram-handler', everything, handlerDgramTool());
  let handlerResult = null;
  let handlerError = '';
  if (handlerBundle.loaded && handlerBundle.tools.length === 1) {
    try {
      handlerResult = await handlerBundle.tools[0].handler({});
    } catch (error) {
      handlerError = error.message;
    }
  }
  check('documented-open: a HANDLER reaches dgram, so the refusals above are load-time only', () => {
    assert.equal(handlerBundle.loaded, true, `the handler fixture did not even load: ${handlerBundle.message}`);
    assert.equal(handlerBundle.tools.length, 1, 'the handler fixture registered no tool, so nothing was measured');
    assert.equal(
      handlerResult && handlerResult.createSocket,
      'function',
      'a tool handler could NOT reach dgram. That is a HARDENING, not a failure — but docs/SECURITY_MODEL.md ' +
        '("The `permissions` block is a declaration") ' +
        'and docs/PLUGIN_AUTHORING.md both state that the load guard is gone by the time a handler ' +
        `runs, so update them in the same change. Handler error: ${handlerError}`,
    );
  });

  // === GROUP 5 — NO SHIPPED MANIFEST OR ARCHIVE CARRIES THE RETIRED KEY ====================
  //
  // fsWrite was deleted from PluginPermissions and the loader first, then from the four first-party
  // manifests that still carried it. All four also declared fsRead, so dropping it cost none of them
  // an allowlist entry. What is pinned now is ABSENCE, `false` included: `fsWrite: false` beside
  // `fsRead: true` is exactly the reading that told a reviewer the plugin could not write.
  //
  // Checked with hasOwnProperty, not truthiness. Deleting the field from the TypeScript type
  // produced no compile error for any manifest — manifests are JSON.parse'd and cast — so nothing
  // else in the tree would notice the key coming back.
  //
  // FLOORED AGAINST A HAND-WRITTEN LITERAL, never against the length of the array just built: a
  // glob that silently matched nothing would otherwise satisfy every assertion below.
  const EXPECTED_MANIFEST_COUNT = 11;
  const pluginSrc = path.join(REPO_ROOT, 'plugins', 'src');
  const manifestFiles = fs
    .readdirSync(pluginSrc, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(pluginSrc, entry.name, 'mcp-plugin.json'))
    .filter((file) => fs.existsSync(file));
  const declaresFsWrite = (manifest) => Object.prototype.hasOwnProperty.call(manifest.permissions ?? {}, 'fsWrite');

  check(`CONTROL: ${EXPECTED_MANIFEST_COUNT} committed manifests were found to check`, () => {
    assert.equal(
      manifestFiles.length,
      EXPECTED_MANIFEST_COUNT,
      `expected ${EXPECTED_MANIFEST_COUNT} manifests under plugins/src, found ${manifestFiles.length}. ` +
        'If a plugin was added or removed, update this literal deliberately — it is the floor that ' +
        'stops the check below from passing over an empty set.',
    );
  });

  check('no committed manifest declares the retired fsWrite, true or false', () => {
    const carrying = manifestFiles
      .filter((file) => declaresFsWrite(JSON.parse(fs.readFileSync(file, 'utf8'))))
      .map((file) => path.relative(REPO_ROOT, file));

    assert.deepEqual(
      carrying,
      [],
      `these manifests declare fsWrite: ${carrying.join(', ')}. It grants nothing — fsRead is the one ` +
        'filesystem permission — and `fsWrite: false` beside `fsRead: true` tells a reviewer the ' +
        'plugin cannot write when it can. Delete the key, and declare fsRead if the plugin needs fs.',
    );
  });

  // The archives are what an install unpacks, and a grep of the tree cannot see inside them. A zip
  // left over from before the manifest edit would carry the key straight back out.
  const builtinDir = path.join(REPO_ROOT, 'plugins', 'builtin');
  const archives = fs.readdirSync(builtinDir).filter((file) => file.endsWith('.zip'));

  check(`CONTROL: ${EXPECTED_MANIFEST_COUNT} committed archives were found to check`, () => {
    assert.equal(
      archives.length,
      EXPECTED_MANIFEST_COUNT,
      `expected ${EXPECTED_MANIFEST_COUNT} archives under plugins/builtin, found ${archives.length}`,
    );
  });

  check('no committed archive embeds a manifest declaring fsWrite', () => {
    const carrying = archives.filter((file) => {
      const entry = new AdmZip(path.join(builtinDir, file)).getEntry('mcp-plugin.json');
      assert.ok(entry, `${file} carries no mcp-plugin.json, so it cannot be checked`);
      return declaresFsWrite(JSON.parse(entry.getData().toString('utf8')));
    });

    assert.deepEqual(
      carrying,
      [],
      `these archives still embed fsWrite: ${carrying.join(', ')}. ` +
        'Rebuild them: npm run build:plugins && npm run build:plugins:blessed.',
    );
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });

  if (failures > 0) {
    console.error(`\ntest_plugin_fs_permission_semantics: FAIL (${failures} check(s))`);
    process.exit(1);
  }
  console.log('PASS test_plugin_fs_permission_semantics (one filesystem permission, pinned at both loader sites)');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
