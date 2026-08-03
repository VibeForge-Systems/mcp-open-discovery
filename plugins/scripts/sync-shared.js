#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// Copies the canonical plugin shared helpers (plugins/scripts/shared-canonical.ts) into every
// plugin's src/shared.ts so the response-envelope contract cannot drift per-plugin.
// Usage: node plugins/scripts/sync-shared.js  (pass --check to verify without writing)
//
// Coverage is DISCOVERED from the filesystem, never enumerated. A hardcoded plugin list is how
// openapi-bridge silently ran a divergent two-argument buildTextResponse for months while
// --check still reported "in sync across all plugins". Any plugin directory that has a
// src/shared.ts is covered automatically the moment it exists; plugins without one (prompts)
// are simply not discovered.

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const CANONICAL = path.join(ROOT, 'plugins', 'scripts', 'shared-canonical.ts');
const PLUGINS_SRC = path.join(ROOT, 'plugins', 'src');

/**
 * Every plugin directory that vendors a src/shared.ts, sorted. Exported so the enforcing test
 * can cross-check this discovery against its own independent scan — a guard for the guard.
 */
function discoverPlugins() {
  return fs
    .readdirSync(PLUGINS_SRC, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => fs.existsSync(path.join(PLUGINS_SRC, name, 'src', 'shared.ts')))
    .sort();
}

function normalize(text) {
  return text.replace(/\r\n/g, '\n').trimEnd() + '\n';
}

function main() {
  const check = process.argv.includes('--check');
  const canonical = normalize(fs.readFileSync(CANONICAL, 'utf8'));
  const plugins = discoverPlugins();
  const drifted = [];

  if (plugins.length === 0) {
    console.error(`No plugin src/shared.ts files found under ${PLUGINS_SRC} — discovery is broken.`);
    process.exit(1);
  }

  for (const plugin of plugins) {
    const target = path.join(PLUGINS_SRC, plugin, 'src', 'shared.ts');
    const current = normalize(fs.readFileSync(target, 'utf8'));
    if (current !== canonical) {
      drifted.push(plugin);
      if (!check) {
        fs.writeFileSync(target, canonical);
      }
    }
  }

  if (check) {
    if (drifted.length) {
      console.error(`shared.ts drift detected in: ${drifted.join(', ')}. Run: node plugins/scripts/sync-shared.js`);
      process.exit(1);
    }
    // Name the covered set: a bare "in sync" line cannot distinguish full coverage from a
    // discovery bug that found nothing to check.
    console.log(`shared.ts is in sync across ${plugins.length} plugins: ${plugins.join(', ')}`);
    return;
  }

  console.log(drifted.length ? `Synced shared.ts to: ${drifted.join(', ')}` : 'shared.ts already in sync');
}

module.exports = { discoverPlugins, CANONICAL, PLUGINS_SRC };

if (require.main === module) {
  main();
}
