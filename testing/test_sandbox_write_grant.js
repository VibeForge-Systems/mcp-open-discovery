'use strict';

// THE WRITE GRANT, MEASURED IN THREE ARMS — AND THE THIRD ARM IS WHY THE OTHER TWO MEAN ANYTHING.
//
// docs/archive/PLUGIN_SANDBOX_TIER3_DESIGN.md §5 ("still no write grant") calls the missing write
// grant "the largest remaining 3am failure" and records the symptom — every write returns
// ERR_ACCESS_DENIED at first tool call — without saying whether that is Node's limit or this
// server's omission. It is the omission: `buildNodeArgs` emitted `--permission` plus
// `--allow-fs-read=` and nothing else.
//
// A ONE-ARM TEST HERE WOULD BE WORTHLESS, which is the whole design of this file. "A write inside
// the grant succeeds" passes just as well with no permission model at all, and "a write outside is
// refused" passes just as well with no write flag ever emitted — which is precisely the state this
// change is fixing. So every check below carries the arm that would notice its own mechanism going
// away:
//
//   ARM A  the computed argv WITH a write path      inside GRANTED, outside DENIED
//   ARM B  no `--permission` at all                 all targets WRITTEN  <- the fixture is writable,
//                                                                          so DENIED means the model
//   ARM C  the computed argv with NO write path     inside DENIED TOO    <- the flag is load-bearing;
//                                                                          delete its emission and
//                                                                          arm A collapses onto this
//
// AND ONE LIVE CELL, because an argv is not a sandbox. The last check spawns a real supervisor
// child, activates a synthetic plugin in it, and has that plugin write — through the whole
// production path, with the grant computed by `computeSharedTierGrants` and NOT by `extraNodeArgs`,
// whose own doc says it is for things production never grants.
//
// SYNTHETIC FIXTURES ONLY, in this suite's own temp directory. No builtin is loaded and nothing is
// written outside a directory this file created and removes.
//
// BINDS NOTHING. Short-lived subprocesses and one stdio pipe. No port, no broker, no network.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

const { SandboxSupervisor } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'supervisor.js'));
const { buildNodeArgs, computeSharedTierGrants, fingerprintOf } = require(
  path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'grants.js'),
);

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

const SILENT = { debug() {}, info() {}, warn() {}, error() {} };
const REQUEST_TIMEOUT_MS = 30000;

/**
 * Try to write each target in a child, and report what happened per target.
 *
 * `-e` so the probe itself needs no read grant — the same trick test_sandbox_grants.js uses. Pass
 * `nodeArgs: []` for the no-permission control arm.
 */
function probeWrites(nodeArgs, targets) {
  const script = [
    'const fs = require("fs");',
    'const out = {};',
    `for (const [k, p] of ${JSON.stringify(Object.entries(targets))}) {`,
    '  try { fs.writeFileSync(p, "probe"); out[k] = "WROTE"; }',
    '  catch (e) { out[k] = e.code || String(e.message); }',
    '}',
    'process.stdout.write(JSON.stringify(out));',
  ].join('\n');
  const result = spawnSync(process.execPath, [...nodeArgs, '-e', script], { encoding: 'utf8', timeout: 30000 });
  if (!result.stdout) {
    throw new Error(`write probe produced no output (status ${result.status}): ${(result.stderr || '').slice(0, 400)}`);
  }
  return JSON.parse(result.stdout);
}

/** A plugin that writes wherever it is told and reports the errno rather than throwing. */
const FIXTURE_ENTRY = (zodPath) => `'use strict';
const fs = require('fs');
const { z } = require(${JSON.stringify(zodPath)});

async function createPlugin(server) {
  server.registerTool(
    'fixture_write',
    { description: 'write a byte somewhere', inputSchema: { target: z.string() } },
    async (args) => {
      let outcome;
      try {
        fs.writeFileSync(args.target, 'from inside the cell');
        outcome = 'WROTE';
      } catch (error) {
        outcome = error.code || String(error.message);
      }
      return { content: [{ type: 'text', text: outcome }], structuredContent: { outcome } };
    },
  );
}

module.exports = { createPlugin };
`;

function writeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-write-fixture-'));
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'dist', 'index.js'), FIXTURE_ENTRY(path.join(REPO_ROOT, 'node_modules', 'zod')));
  fs.writeFileSync(
    path.join(root, 'mcp-plugin.json'),
    JSON.stringify({
      manifestVersion: '2',
      name: 'write-fixture',
      version: '0.0.0',
      entry: 'dist/index.js',
      dist: { hash: 'sha256:synthetic-fixture-not-verified-by-the-child' },
    }),
  );
  return root;
}

async function main() {
  const childEntry = path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'child-host.js');
  if (!fs.existsSync(childEntry)) {
    console.error(`FAIL: ${childEntry} is missing. Run npm run build:ts.`);
    process.exit(1);
  }

  // The scratch area every arm writes into. OUTSIDE every path the grant computation names, so a
  // grant that leaked from somewhere else cannot make an arm pass.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-write-grant-'));
  const granted = path.join(scratch, 'granted.txt');
  const sibling = path.join(scratch, 'sibling.txt');
  const fresh = path.join(scratch, 'brand-new.txt');
  const elsewhere = path.join(scratch, 'elsewhere', 'outside.txt');
  fs.mkdirSync(path.dirname(elsewhere));
  fs.writeFileSync(granted, 'seed');
  fs.writeFileSync(sibling, 'seed');
  fs.writeFileSync(elsewhere, 'seed');

  const targets = { granted, sibling, fresh, elsewhere };

  // Every arm writes, so the "the bytes did not land" assertions only mean something against a
  // known state. Re-seeded before each arm rather than once, or a later arm reads the earlier
  // arm's writes and the byte check silently stops being a check.
  const reseed = () => {
    fs.rmSync(fresh, { force: true });
    for (const file of [granted, sibling, elsewhere]) {
      fs.writeFileSync(file, 'seed');
    }
  };

  const withWrite = computeSharedTierGrants({
    repoRoot: REPO_ROOT,
    plugins: [],
    resolvePluginRoot: () => null,
    derivedFsReads: [],
    derivedAuthEnvVars: [],
    writePaths: [granted],
  });
  const withoutWrite = computeSharedTierGrants({
    repoRoot: REPO_ROOT,
    plugins: [],
    resolvePluginRoot: () => null,
    derivedFsReads: [],
    derivedAuthEnvVars: [],
  });

  try {
    // -------------------------------------------------------------------------------------------
    // ARM B FIRST, because it is the control the other two rest on. If the scratch directory is not
    // writable at all — a read-only tmpfs, a full disk, a stale handle — every DENIED below is a
    // fact about the filesystem rather than about the permission model, and this arm is the only
    // thing that can tell those apart.
    // -------------------------------------------------------------------------------------------
    await check('CONTROL: with no --permission at all, every target is writable', () => {
      reseed();
      const reach = probeWrites([], targets);
      for (const name of Object.keys(targets)) {
        assert.equal(
          reach[name],
          'WROTE',
          `${name} is not writable even with no permission model (${reach[name]}); every refusal ` +
            'measured below would be a fact about this filesystem, not about node --permission',
        );
      }
    });

    // -------------------------------------------------------------------------------------------
    // ARM A. The computed argv, carrying one write path, spawned as production would spawn it.
    // -------------------------------------------------------------------------------------------
    await check('a write INSIDE the grant succeeds, and it is the only one that does', () => {
      reseed();
      const reach = probeWrites(withWrite.nodeArgs, targets);
      assert.equal(
        reach.granted,
        'WROTE',
        `the granted file was refused (${reach.granted}); the write grant is emitted but not effective`,
      );
      assert.equal(fs.readFileSync(granted, 'utf8'), 'probe', 'the bytes did not actually land');
      // FILE-GRANULAR, and these two rows are what prove it. A directory grant would have let both
      // through — which is exactly the over-granting the derived READ paths exist to avoid, so the
      // write side is held to the same rule.
      assert.equal(reach.sibling, 'ERR_ACCESS_DENIED', `a SIBLING of the granted file was writable (${reach.sibling})`);
      assert.equal(
        reach.fresh,
        'ERR_ACCESS_DENIED',
        `a NEW file in the granted file's own directory was creatable (${reach.fresh})`,
      );
    });

    await check('a write OUTSIDE the grant is refused by Node, not by anything this repository wrote', () => {
      reseed();
      const reach = probeWrites(withWrite.nodeArgs, targets);
      assert.equal(
        reach.elsewhere,
        'ERR_ACCESS_DENIED',
        `a path the grant never named was writable (${reach.elsewhere})`,
      );
      assert.equal(fs.readFileSync(elsewhere, 'utf8'), 'seed', 'the refused write still changed the file');
    });

    // -------------------------------------------------------------------------------------------
    // ARM C. The same argv with the write component empty — which is the argv the tier ships on,
    // and the argv this whole change leaves production running. If the emission in buildNodeArgs
    // disappears, ARM A becomes this, so this arm is what makes ARM A a measurement of the flag
    // rather than of the temp directory.
    // -------------------------------------------------------------------------------------------
    await check(
      'CONTROL: with no write path computed, no --allow-fs-write is emitted and even the granted file is refused',
      () => {
        assert.deepEqual(withoutWrite.writePaths, [], 'the shipped configuration must compute no write paths');
        assert.ok(
          !withoutWrite.nodeArgs.some((arg) => arg.startsWith('--allow-fs-write')),
          `an empty write set still emitted a write flag: ${JSON.stringify(withoutWrite.nodeArgs.slice(-4))}`,
        );
        reseed();
        const reach = probeWrites(withoutWrite.nodeArgs, targets);
        assert.equal(fs.readFileSync(granted, 'utf8'), 'seed', 'the refused write landed on the granted file anyway');
        assert.equal(fs.existsSync(fresh), false, 'the refused create left a file behind');
        for (const name of Object.keys(targets)) {
          assert.equal(
            reach[name],
            'ERR_ACCESS_DENIED',
            `${name} was writable on the argv that emits NO write flag (${reach[name]}); the flag is ` +
              'not what is doing the work in ARM A and that suite proves nothing',
          );
        }
      },
    );

    // -------------------------------------------------------------------------------------------
    // The cheap, string-level half — the one that says WHICH flag is wrong when an arm above goes
    // red. Same shape as the existing read-side check in test_sandbox_grants.js.
    // -------------------------------------------------------------------------------------------
    await check('each write path gets its own flag, after the reads, and a comma cannot split one', () => {
      // Node accepts a comma-separated list. A path at /srv/a,b.json joined into one flag becomes
      // two grants for two files that do not exist, and the plugin is refused a write it was
      // granted — wrong in a way nothing reports.
      assert.deepEqual(buildNodeArgs(['/srv/r'], ['/srv/a,b.json', '/srv/w']), [
        '--permission',
        '--allow-fs-read=/srv/r',
        '--allow-fs-write=/srv/a,b.json',
        '--allow-fs-write=/srv/w',
      ]);
      assert.deepEqual(buildNodeArgs(['/srv/r']), ['--permission', '--allow-fs-read=/srv/r']);
    });

    await check('a write path is granted as that exact FILE, never its directory', () => {
      assert.deepEqual(withWrite.writePaths.includes(granted), true);
      assert.ok(
        !withWrite.writePaths.some((entry) => entry.endsWith(`${path.sep}*`)),
        `a write grant became a subtree: ${JSON.stringify(withWrite.writePaths)}`,
      );
    });

    await check('adding a write path is a RESTART: the fingerprint moves, and the read set is untouched', () => {
      // §4.2's restart trigger. A running child's permissions cannot be widened, so a write path
      // that appeared while the child was up has to provoke a respawn rather than an amendment.
      assert.notEqual(
        withWrite.fingerprint,
        withoutWrite.fingerprint,
        'a new write grant left the fingerprint where it was; the supervisor would never restart',
      );
      assert.deepEqual(
        withWrite.readPaths,
        withoutWrite.readPaths,
        'adding a write path changed the READ set too, so the two components are not independent',
      );
      // And the digest keeps the components apart: a path that moves from one set to the other is a
      // change in what the child may DO, and must not hash the same as leaving it where it was.
      assert.notEqual(
        fingerprintOf(['/a'], ['/b']),
        fingerprintOf(['/b'], ['/a']),
        'the fingerprint flattens its components, so a read/write swap is invisible to it',
      );
    });

    // -------------------------------------------------------------------------------------------
    // AND THE WHOLE PATH. An argv is not a sandbox: this is the supervisor spawning a real child on
    // the computed grant and a real plugin doing the writing from inside it.
    // -------------------------------------------------------------------------------------------
    const fixtureRoot = writeFixture();
    const cellGranted = path.join(scratch, 'cell-granted.txt');
    const cellDenied = path.join(scratch, 'cell-denied.txt');
    fs.writeFileSync(cellGranted, 'seed');
    fs.writeFileSync(cellDenied, 'seed');

    const supervisor = new SandboxSupervisor({
      name: 'write-grant',
      repoRoot: REPO_ROOT,
      // The production composition, with ONE write path added — and NOT through `extraNodeArgs`,
      // whose own doc reserves it for "something production never grants". A write grant reached
      // through that hook would be indistinguishable from a test's.
      computeGrants: () =>
        computeSharedTierGrants({
          repoRoot: REPO_ROOT,
          plugins: ['write-fixture'],
          resolvePluginRoot: () => fixtureRoot,
          derivedFsReads: [],
          derivedAuthEnvVars: [],
          writePaths: [cellGranted],
        }),
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      logger: SILENT,
    });

    try {
      await supervisor.start();
      const captured = await supervisor.activate('write-fixture', fixtureRoot);
      const tool = captured.tools.find((entry) => entry.name === 'fixture_write');
      assert.ok(tool, 'the fixture did not register its tool; the rows below would say nothing');

      const call = async (target) => (await tool.handler({ target }, {})).structuredContent.outcome;

      await check('a real cell writes the file its grant names', async () => {
        assert.equal(await call(cellGranted), 'WROTE');
        assert.equal(
          fs.readFileSync(cellGranted, 'utf8'),
          'from inside the cell',
          'the cell reported WROTE and the bytes are not there',
        );
      });

      await check('and the same cell is refused a file the grant does not name', async () => {
        assert.equal(await call(cellDenied), 'ERR_ACCESS_DENIED');
        assert.equal(fs.readFileSync(cellDenied, 'utf8'), 'seed', 'the refused write landed anyway');
      });

      await check('the argv the supervisor actually spawned carries exactly one write flag', () => {
        const emitted = supervisor.grants.nodeArgs.filter((arg) => arg.startsWith('--allow-fs-write='));
        assert.deepEqual(
          emitted,
          [`--allow-fs-write=${cellGranted}`],
          'the child was spawned with a write grant that is not the one that was computed',
        );
      });
    } finally {
      await supervisor.stop().catch(() => {});
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`FAIL test_sandbox_write_grant (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_sandbox_write_grant (three arms, a file-granular grant, and one live cell)');
}

main().then(
  () => process.exit(failures > 0 ? 1 : 0),
  (error) => {
    console.error(`FAIL test_sandbox_write_grant: ${error && error.stack ? error.stack : error}`);
    process.exit(1);
  },
);
