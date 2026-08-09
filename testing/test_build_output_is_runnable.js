'use strict';

// THE BUILD OUTPUT MUST BE RUNNABLE WITHOUT THE SOURCE TREE.
//
// plugin-db.ts resolves schema.sql from a candidate list. The first entry is
// path.join(__dirname, 'schema.sql') — which never existed in dist-ts/, because tsc emits .js and
// nothing else. The second is path.join(process.cwd(), 'src', 'plugins', 'db', 'schema.sql'): the
// TypeScript SOURCE tree. So the running server has always read its database schema out of src/.
//
// That is invisible in a developer checkout, where src/ is right there, and breaks in exactly the
// two places that matter:
//
//   - A PUBLISHED PACKAGE. package.json `files` ships dist-ts/ and NOT src/. schema.sql would
//     simply be absent and the server could not create its database.
//   - UNDER A PERMISSION ALLOWLIST derived from the build output, which is where the sandbox work
//     is heading. A grant covering dist-ts/ does not cover src/, and the failure would present as
//     a sandbox bug rather than the packaging bug it is.
//
// WHY A FALLBACK MADE THIS HARD TO SEE, which is the transferable lesson: the candidate list is
// not wrong to exist, but a fallback that always succeeds locally means the primary path can be
// broken for the entire life of the project without one symptom. Testing "does it work" would pass
// on the fallback. This tests that the PRIMARY path resolves, and separately that nothing is left
// depending on the fallback.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const DIST = path.join(REPO_ROOT, 'dist-ts');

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

function main() {
  check('every asset the build needs sits beside its compiled module', () => {
    const schema = path.join(DIST, 'src', 'plugins', 'db', 'schema.sql');
    assert.ok(
      fs.existsSync(schema),
      `schema.sql is missing from the build output at ${schema}. Run npm run build:ts — ` +
        `scripts/copy-build-assets.js places it there.`,
    );
    assert.ok(
      fs.readFileSync(schema).equals(fs.readFileSync(path.join(REPO_ROOT, 'src', 'plugins', 'db', 'schema.sql'))),
      'the copied schema.sql differs from source — a stale copy would create the WRONG database',
    );
  });

  check('the shipped file list can actually produce a working install', () => {
    // package.json `files` is the contract with npm. If an asset the runtime needs is outside it,
    // the published package is broken in a way no test in this repository would otherwise notice.
    const shipped = require(path.join(REPO_ROOT, 'package.json')).files;
    assert.ok(
      shipped.some((entry) => entry === 'dist-ts/' || entry === 'dist-ts'),
      'dist-ts/ must be shipped',
    );
    assert.ok(
      !shipped.some((entry) => entry.startsWith('src/')),
      'src/ is deliberately NOT shipped, which is why the build output must be self-sufficient',
    );
  });

  check('the database opens with the SOURCE TREE HIDDEN — the published-package case', () => {
    // The real test. Run from a directory that has dist-ts/ and no src/ at all, so the cwd
    // fallback cannot possibly resolve and only the __dirname candidate can succeed.
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'noSrc-'));
    try {
      // A symlinked dist-ts keeps this fast; node_modules is needed for better-sqlite3.
      fs.symlinkSync(DIST, path.join(staging, 'dist-ts'), 'dir');
      fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(staging, 'node_modules'), 'dir');
      assert.ok(!fs.existsSync(path.join(staging, 'src')), 'the staging tree must have no src/');

      const dataDir = path.join(staging, 'data');
      fs.mkdirSync(dataDir, { recursive: true });

      const script =
        `process.env.DATA_DIR=${JSON.stringify(dataDir)};` +
        `process.env.PLUGIN_DB_PATH=${JSON.stringify(path.join(dataDir, 'plugin_store.db'))};` +
        `const db=require(${JSON.stringify(path.join(staging, 'dist-ts', 'src', 'plugins', 'db', 'plugin-db.js'))});` +
        // getDb() applies schema.sql. If it resolves, the schema was found without src/.
        'db.getDb();' +
        'console.log(JSON.stringify({ok:true}));';

      let parsed;
      try {
        const stdout = execFileSync(process.execPath, ['-e', script], {
          cwd: staging, // <- cwd has no src/, so the fallback candidate cannot resolve
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 60000,
        });
        parsed = JSON.parse(stdout.trim().split('\n').pop());
      } catch (error) {
        const combined = `${error.stdout ?? ''}${error.stderr ?? ''}`;
        assert.fail(
          `the database could not open without a source tree, which is what a published install ` +
            `and a dist-ts-scoped permission grant both look like: ${combined.slice(0, 300).replace(/\n/g, ' ')}`,
        );
      }
      assert.equal(parsed.ok, true, 'getDb() must succeed with no src/ present');
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  });

  if (failures > 0) {
    console.error(`FAIL test_build_output_is_runnable (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_build_output_is_runnable (dist-ts/ is self-sufficient; no source tree required)');
}

main();
