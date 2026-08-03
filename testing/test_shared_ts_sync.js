'use strict';

// Guards against per-plugin shared.ts drift (launch-readiness audit HCI-6e): every plugin's
// src/shared.ts must equal the canonical source of truth (plugins/scripts/shared-canonical.ts).
// If this fails, run: node plugins/scripts/sync-shared.js
//
// It also guards the guard. The original sync-shared.js checked a hardcoded 9-plugin list that
// omitted openapi-bridge, so --check reported "in sync across all plugins" and exited 0 while
// openapi-bridge ran a completely different two-argument buildTextResponse. A drift checker that
// silently under-covers is worse than none, so the coverage assertion below re-derives the plugin
// set independently and fails if sync-shared.js has stopped seeing any of it.

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..');
const PLUGINS_SRC = path.join(REPO, 'plugins', 'src');

const { discoverPlugins } = require('../plugins/scripts/sync-shared.js');

// Deliberately NOT reusing discoverPlugins' implementation: an independent scan is the only way
// this can catch discovery itself regressing to an enumerated list.
function independentScan() {
  return fs
    .readdirSync(PLUGINS_SRC)
    .filter((name) => fs.statSync(path.join(PLUGINS_SRC, name)).isDirectory())
    .filter((name) => fs.existsSync(path.join(PLUGINS_SRC, name, 'src', 'shared.ts')))
    .sort();
}

const expected = independentScan();
const covered = discoverPlugins();

assert.ok(expected.length > 0, 'no plugin src/shared.ts found — this test is not actually checking anything');

const missed = expected.filter((name) => !covered.includes(name));
assert.deepStrictEqual(
  missed,
  [],
  `sync-shared.js does not cover: ${missed.join(', ')}. Every plugin directory with a ` +
    'src/shared.ts must be discovered, not enumerated — an allowlist is how openapi-bridge ' +
    'drifted while --check still reported success.',
);

try {
  const output = execFileSync('node', [path.join('plugins', 'scripts', 'sync-shared.js'), '--check'], {
    cwd: REPO,
    stdio: 'pipe',
  })
    .toString()
    .trim();

  // The success line must name the covered set: a bare "in sync" cannot be distinguished from a
  // discovery bug that found nothing to compare.
  for (const plugin of expected) {
    assert.ok(output.includes(plugin), `--check output does not account for ${plugin}: ${output}`);
  }

  console.log(`PASS test_shared_ts_sync (${covered.length} plugin shared.ts in sync with canonical, coverage verified)`);
} catch (error) {
  const output = (error.stdout?.toString() ?? '') + (error.stderr?.toString() ?? '');
  console.error(output.trim() || error.message);
  process.exit(1);
}
