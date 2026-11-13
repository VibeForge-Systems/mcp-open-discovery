'use strict';

// Regression test for the mcp_od_store_verify ARBITRARY-FILE CONFIRMATION ORACLE.
//
// THE DEFECT. The verify handler walked `manifest.dist.checksums.files[].path` — attacker-supplied
// JSON out of a plugin manifest — through nothing but
//
//     entry.path.replace(/^dist\//, '').replace(/^\.\//, '')
//
// before `path.join(distDir, …)`, and then READ the resulting file and returned its sha256 to the
// caller in the `mismatches` array. Stripping a prefix is not containment:
// `dist/../../../../../../etc/passwd` normalises to `../../../../../../etc/passwd`, which
// path.join resolves straight out of the plugin's directory. Reproduced live against a planted
// file — `dist/../SECRET.txt` was read and its digest returned.
//
// THE AMPLIFIER, and the reason this is not merely a bug in an unauthenticated tool:
// signature-verifier.ts verifies a signature over ONLY `manifest.dist.hash` (the hash STRING). The
// checksum `path` entries sit outside the signature payload entirely, so they can be rewritten on
// a GENUINELY SIGNED, genuinely trusted plugin without invalidating anything. The mcpod-dist-v2
// cutover left the payload unchanged on purpose; widening it is a separate decision, and
// containment at the sink is not. Recorded in docs/archive/LAUNCH_READINESS_AUDIT_2026-07.md under
// "the plugin signature vouches for one string, while the manifest carries other
// security-relevant fields"; docs/SECURITY_MODEL.md ("What a signature covers") states the limit
// as it stands.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { assertContainedIn: pluginGuard } = require('../plugins/src/marketplace/dist/path-safety.js');
const { assertContainedIn: coreGuard } = require('../dist-ts/src/plugins/manifest-identity.js');

const tempRoots = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}
function cleanup() {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The exact normalisation the handler applies before joining. Reproduced, not imported. */
function normalise(entryPath) {
  return entryPath.replace(/^dist\//, '').replace(/^\.\//, '');
}

// ---------------------------------------------------------------------------------------------
// 1. The oracle, demonstrated end to end against the pre-fix logic, then closed.
// ---------------------------------------------------------------------------------------------

function testTraversalIsRefusedAtTheSink() {
  // A realistic layout: <extractRoot>/<plugin@version>/dist, with a secret one level up — which
  // is exactly where install.lock.json and any operator material sits.
  const extractRoot = tempDir('mcpod-verify-');
  const pluginRoot = path.join(extractRoot, 'evil@1.0.0');
  const distDir = path.join(pluginRoot, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.js'), 'module.exports = 1;\n');
  const secretPath = path.join(pluginRoot, 'install.lock.json');
  const secret = '{"signerKeyId":"prod-key","signatureVerified":true}';
  fs.writeFileSync(secretPath, secret);

  const hostilePaths = [
    'dist/../install.lock.json',
    './../install.lock.json',
    '../install.lock.json',
    'dist/../../../../../../etc/passwd',
    './../../../../../../etc/shadow',
    'sub/../../install.lock.json',
  ];

  for (const hostile of hostilePaths) {
    const joined = path.join(distDir, normalise(hostile));

    // (a) THE PRE-FIX BEHAVIOUR, demonstrated rather than described: normalisation alone leaves
    //     the path outside distDir. If this stops being true the fixture has gone stale and the
    //     test below would be asserting nothing.
    const escapes = path.relative(distDir, joined).startsWith('..') || path.isAbsolute(path.relative(distDir, joined));
    assert.ok(escapes, `fixture problem: ${hostile} no longer escapes distDir after normalisation`);

    // (b) ...and for the lock-file cases it really was READABLE, with its digest returned to the
    //     caller. That is the oracle: a caller learns the sha256 of any file the service can read.
    if (joined.endsWith('install.lock.json')) {
      assert.ok(fs.existsSync(joined), `fixture problem: ${hostile} should resolve to a real file`);
      assert.equal(
        crypto.createHash('sha256').update(fs.readFileSync(joined)).digest('hex'),
        crypto.createHash('sha256').update(secret).digest('hex'),
        'the pre-fix path really does read the out-of-tree file',
      );
    }

    // (c) THE FIX: the guard refuses it.
    assert.throws(
      () => pluginGuard(distDir, joined, 'Checksum path'),
      /escapes its root/,
      `${hostile} must be refused by the containment guard`,
    );
  }

  // WORTH PINNING BECAUSE IT LOOKS LIKE AN ESCAPE AND IS NOT: an absolute checksum path is
  // CONCATENATED by path.join, so `/etc/passwd` yields `<distDir>/etc/passwd` — contained, and
  // simply missing. The escape is upward traversal, not a leading separator. Stated here so a
  // future reader does not "harden" this into an over-rejection, and so the hostile list above is
  // understood to be exhaustive of the shapes that actually escape.
  assert.equal(
    pluginGuard(distDir, path.join(distDir, normalise('/etc/passwd')), 'Checksum path'),
    path.join(distDir, 'etc', 'passwd'),
    'an absolute checksum path is concatenated by path.join and stays contained',
  );

  // MUST NOT OVER-REJECT. Legitimate checksum entries — with and without the `dist/` prefix the
  // producer writes, and nested — still pass, or the tool reports false failures on every plugin.
  for (const legitimate of ['index.js', 'dist/index.js', './index.js', 'sub/util.js', 'dist/sub/util.js']) {
    const joined = path.join(distDir, normalise(legitimate));
    assert.equal(
      pluginGuard(distDir, joined, 'Checksum path'),
      path.resolve(joined),
      `${legitimate} is a legitimate checksum path and must be accepted`,
    );
  }

  console.log(
    `  ok ${hostilePaths.length} traversal shapes refused at the verify sink; 5 legitimate checksum paths still accepted`,
  );
}

// ---------------------------------------------------------------------------------------------
// 2. The plugin's copy must not drift from the core guard.
// ---------------------------------------------------------------------------------------------

function testPluginCopyMatchesTheCoreGuard() {
  // The marketplace plugin compiles with rootDir ./src and is vendored into its own zip, so it
  // cannot import src/plugins/manifest-identity.ts. A copy is the honest arrangement — but a copy
  // that nobody pins is how the next divergence appears (the hash-utils copy had already drifted
  // on dotfile handling before anyone noticed). Same vectors, both implementations, same verdict.
  const vectors = [
    ['/a/b', '/a/b/c', 'accept'],
    ['/a/b', '/a/b/c/d/e', 'accept'],
    ['/a/b', '/a/b/x@1.0.0-..', 'accept'],
    ['/a/b', '/a/b-evil', 'reject'],
    ['/a/b', '/a/b', 'reject'],
    ['/a/b', '/a', 'reject'],
    ['/a/b', '/a/b/../../c', 'reject'],
    ['/a/b', '/', 'reject'],
    ['/a/b', '/etc/passwd', 'reject'],
  ];

  for (const [base, candidate, verdict] of vectors) {
    const core = (() => {
      try {
        return coreGuard(base, candidate, 'x');
      } catch (error) {
        return `THREW:${/escapes its root/.test(error.message)}`;
      }
    })();
    const plugin = (() => {
      try {
        return pluginGuard(base, candidate, 'x');
      } catch (error) {
        return `THREW:${/escapes its root/.test(error.message)}`;
      }
    })();
    assert.equal(plugin, core, `the plugin copy diverged from the core guard on ${base} / ${candidate}`);
    if (verdict === 'reject') {
      assert.equal(plugin, 'THREW:true', `${candidate} must be rejected by both`);
    } else {
      assert.equal(plugin, path.resolve(candidate), `${candidate} must be accepted by both`);
    }
  }

  console.log(
    `  ok the marketplace copy of assertContainedIn agrees with the core guard on all ${vectors.length} vectors`,
  );
}

// ---------------------------------------------------------------------------------------------
// 3. The handler actually calls it. A guard nobody invokes is decoration.
// ---------------------------------------------------------------------------------------------

function testHandlerIsWired() {
  // Assert against the COMPILED output, which is what ships inside the zip and what the running
  // server loads — not against the TypeScript source, which could be edited without rebuilding.
  const compiled = fs.readFileSync(
    path.join(__dirname, '..', 'plugins', 'src', 'marketplace', 'dist', 'index.js'),
    'utf8',
  );
  assert.match(
    compiled,
    /path_safety_1\.assertContainedIn|assertContainedIn/,
    'the compiled handler must call the guard',
  );
  assert.match(
    compiled,
    /Checksum path escapes dist/,
    'the compiled handler must report an escaping checksum path as an issue rather than reading it',
  );

  // ...and the handler must not read a checksum path at all. It compares each listed digest with
  // the record the bounded, O_NOFOLLOW walk already made of that file, so no file is opened here
  // and nothing a checksum path names can be read. The handler body is the compiled text between
  // its tool name and the next tool's.
  const guardAt = compiled.indexOf('Checksum path escapes dist');
  assert.ok(guardAt > -1, 'the escape branch must exist in the compiled handler');
  const start = compiled.indexOf("name: 'mcp_od_store_verify'");
  const end = compiled.indexOf("name: 'mcp_od_store_install'");
  assert.ok(
    start > -1 && end > start && guardAt > start && guardAt < end,
    'could not find the store_verify handler body',
  );
  const body = compiled.slice(start, end);
  for (const read of ['readFileSync', 'openSync', 'createReadStream', 'readSync']) {
    assert.ok(!body.includes(read), `the store_verify handler must not read a file itself (found ${read})`);
  }
  assert.match(body, /walked\?\.records/, 'the handler must compare checksums with the walk records');

  console.log('  ok the compiled mcp_od_store_verify handler contains the guard and reads no checksum path itself');
}

// ---------------------------------------------------------------------------------------------

function main() {
  testTraversalIsRefusedAtTheSink();
  testPluginCopyMatchesTheCoreGuard();
  testHandlerIsWired();

  console.log('PASS test_marketplace_verify_containment');
}

try {
  main();
  cleanup();
} catch (error) {
  cleanup();
  console.error(error);
  process.exit(1);
}
