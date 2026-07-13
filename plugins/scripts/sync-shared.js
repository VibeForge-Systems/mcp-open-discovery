#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// Copies the canonical plugin shared helpers (plugins/scripts/shared-canonical.ts) into every
// plugin's src/shared.ts so the response-envelope contract cannot drift per-plugin.
// Usage: node plugins/scripts/sync-shared.js  (pass --check to verify without writing)

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const CANONICAL = path.join(ROOT, 'plugins', 'scripts', 'shared-canonical.ts');
const PLUGINS_SRC = path.join(ROOT, 'plugins', 'src');

// Plugins that use the shared response helpers (all except prompts, which has no shared.ts).
const PLUGINS = [
  'credentials',
  'marketplace',
  'memory-cmdb',
  'net-utils',
  'nmap',
  'proxmox',
  'registry-tools',
  'snmp',
  'zabbix',
];

function normalize(text) {
  return text.replace(/\r\n/g, '\n').trimEnd() + '\n';
}

function main() {
  const check = process.argv.includes('--check');
  const canonical = normalize(fs.readFileSync(CANONICAL, 'utf8'));
  const drifted = [];

  for (const plugin of PLUGINS) {
    const target = path.join(PLUGINS_SRC, plugin, 'src', 'shared.ts');
    if (!fs.existsSync(target)) {
      console.error(`Missing shared.ts for plugin: ${plugin}`);
      process.exit(1);
    }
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
    console.log('shared.ts is in sync across all plugins');
    return;
  }

  console.log(drifted.length ? `Synced shared.ts to: ${drifted.join(', ')}` : 'shared.ts already in sync');
}

main();
