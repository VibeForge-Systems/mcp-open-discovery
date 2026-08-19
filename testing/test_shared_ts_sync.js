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

const { discoverPlugins, discoverCanonicalModules } = require('../plugins/scripts/sync-shared.js');

// Deliberately NOT reusing the script's own discovery: an independent scan is the only way this
// can catch discovery itself regressing to an enumerated list.
function independentModuleScan() {
  return fs
    .readdirSync(path.join(REPO, 'plugins', 'scripts'))
    .filter((entry) => entry.endsWith('-canonical.ts'))
    .map((entry) => entry.slice(0, -'-canonical.ts'.length))
    .sort();
}

function independentPluginScan(moduleName) {
  return fs
    .readdirSync(PLUGINS_SRC)
    .filter((name) => fs.statSync(path.join(PLUGINS_SRC, name)).isDirectory())
    .filter((name) => fs.existsSync(path.join(PLUGINS_SRC, name, 'src', `${moduleName}.ts`)))
    .sort();
}

// Both axes are discovered, and both have already failed in this repo: an enumerated PLUGIN list
// hid openapi-bridge's divergent shared.ts, and syncing only shared.ts left the credential crypto
// — duplicated in credentials and proxmox — guarded by nothing at all until it drifted and killed
// every proxmox tool. A module or plugin missing from either axis must fail loudly here.
const expectedModules = independentModuleScan();
const coveredModules = discoverCanonicalModules()
  .map((entry) => entry.name)
  .sort();

assert.ok(expectedModules.length > 0, 'no *-canonical.ts found — this test is not checking anything');
assert.deepStrictEqual(
  coveredModules,
  expectedModules,
  `sync-shared.js does not cover every canonical module. Found on disk: ${expectedModules.join(', ')}; ` +
    `covered: ${coveredModules.join(', ')}.`,
);

const expected = [];
for (const moduleName of expectedModules) {
  const plugins = independentPluginScan(moduleName);
  assert.ok(
    plugins.length > 0,
    `canonical module ${moduleName} is vendored by no plugin — it is either dead or a plugin ` +
      'has stopped vendoring it',
  );
  const covered = discoverPlugins(moduleName);
  const missed = plugins.filter((name) => !covered.includes(name));
  assert.deepStrictEqual(
    missed,
    [],
    `sync-shared.js does not cover ${missed.join(', ')} for ${moduleName}.ts. Every plugin ` +
      'directory holding that file must be discovered, not enumerated — an allowlist is how ' +
      'openapi-bridge drifted while --check still reported success.',
  );
  expected.push(...plugins);
}

try {
  const output = execFileSync('node', [path.join('plugins', 'scripts', 'sync-shared.js'), '--check'], {
    cwd: REPO,
    stdio: 'pipe',
  })
    .toString()
    .trim();

  // The success line must name the covered set: a bare "in sync" cannot be distinguished from a
  // discovery bug that found nothing to compare.
  for (const name of [...new Set([...expected, ...expectedModules])]) {
    assert.ok(output.includes(name), `--check output does not account for ${name}: ${output}`);
  }

  console.log(
    `PASS test_shared_ts_sync (${expectedModules.length} canonical module(s) — ` +
      `${expectedModules.join(', ')} — in sync, coverage verified)`,
  );
} catch (error) {
  const output = (error.stdout?.toString() ?? '') + (error.stderr?.toString() ?? '');
  console.error(output.trim() || error.message);
  process.exit(1);
}
