#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// Copies each canonical plugin module (plugins/scripts/<name>-canonical.ts) into every plugin
// that vendors it as src/<name>.ts, so a contract implemented in more than one bundle cannot
// drift per-plugin.
// Usage: node plugins/scripts/sync-shared.js  (pass --check to verify without writing)
//
// Two things here are DISCOVERED from the filesystem rather than enumerated, both because an
// enumerated list has already failed in this repo:
//
//   1. WHICH PLUGINS. A hardcoded plugin list is how openapi-bridge silently ran a divergent
//      two-argument buildTextResponse while --check still reported "in sync across all plugins".
//      Any plugin directory holding src/<name>.ts is covered the moment it exists; plugins
//      without one (prompts has no shared.ts) are simply not discovered.
//
//   2. WHICH MODULES. Only shared.ts used to be synced, so credential crypto — duplicated
//      verbatim in the credentials and proxmox plugins — was covered by nothing. When the store
//      moved to authenticated GCM, only one copy followed; every proxmox tool then died on
//      Invalid initialization vector for every credential. Any plugins/scripts/*-canonical.ts
//      is now picked up automatically, so adding a canonical module is enough to guard it.

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const SCRIPTS_DIR = path.join(ROOT, 'plugins', 'scripts');
const PLUGINS_SRC = path.join(ROOT, 'plugins', 'src');
const CANONICAL_SUFFIX = '-canonical.ts';

/**
 * Every canonical module, as { name, canonicalPath }. `name` is the basename a plugin vendors
 * it under: shared-canonical.ts -> shared.ts. Exported so the enforcing test can cross-check
 * this discovery against its own independent scan.
 */
function discoverCanonicalModules() {
  return fs
    .readdirSync(SCRIPTS_DIR)
    .filter((entry) => entry.endsWith(CANONICAL_SUFFIX))
    .map((entry) => ({
      name: entry.slice(0, -CANONICAL_SUFFIX.length),
      canonicalPath: path.join(SCRIPTS_DIR, entry),
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Every plugin directory that vendors src/<moduleName>.ts, sorted. Exported so the enforcing
 * test can cross-check this discovery against its own independent scan — a guard for the guard.
 */
function discoverPlugins(moduleName = 'shared') {
  return fs
    .readdirSync(PLUGINS_SRC, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => fs.existsSync(path.join(PLUGINS_SRC, name, 'src', `${moduleName}.ts`)))
    .sort();
}

function normalize(text) {
  return text.replace(/\r\n/g, '\n').trimEnd() + '\n';
}

function main() {
  const check = process.argv.includes('--check');
  const modules = discoverCanonicalModules();
  const drifted = [];
  const summary = [];

  if (modules.length === 0) {
    console.error(`No *${CANONICAL_SUFFIX} files found under ${SCRIPTS_DIR} — discovery is broken.`);
    process.exit(1);
  }

  for (const { name, canonicalPath } of modules) {
    const canonical = normalize(fs.readFileSync(canonicalPath, 'utf8'));
    const plugins = discoverPlugins(name);

    if (plugins.length === 0) {
      console.error(
        `Canonical module ${name} is vendored by no plugin. Either a plugin should hold ` +
          `src/${name}.ts, or the canonical file is dead and should be deleted.`,
      );
      process.exit(1);
    }

    for (const plugin of plugins) {
      const target = path.join(PLUGINS_SRC, plugin, 'src', `${name}.ts`);
      if (normalize(fs.readFileSync(target, 'utf8')) !== canonical) {
        drifted.push(`${plugin}/${name}.ts`);
        if (!check) {
          fs.writeFileSync(target, canonical);
        }
      }
    }

    summary.push(`${name} -> ${plugins.length} (${plugins.join(', ')})`);
  }

  if (check) {
    if (drifted.length) {
      console.error(`Canonical drift detected in: ${drifted.join(', ')}. Run: node plugins/scripts/sync-shared.js`);
      process.exit(1);
    }
    // Name the covered set: a bare "in sync" line cannot distinguish full coverage from a
    // discovery bug that found nothing to check.
    console.log(`Canonical modules in sync — ${summary.join('; ')}`);
    return;
  }

  console.log(drifted.length ? `Synced: ${drifted.join(', ')}` : 'Canonical modules already in sync');
}

module.exports = { discoverPlugins, discoverCanonicalModules, SCRIPTS_DIR, PLUGINS_SRC, CANONICAL_SUFFIX };

if (require.main === module) {
  main();
}
