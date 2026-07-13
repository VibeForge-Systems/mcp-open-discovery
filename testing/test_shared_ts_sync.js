'use strict';

// Guards against per-plugin shared.ts drift (launch-readiness audit HCI-6e): every plugin's
// src/shared.ts must equal the canonical source of truth (plugins/scripts/shared-canonical.ts).
// If this fails, run: node plugins/scripts/sync-shared.js

const { execFileSync } = require('node:child_process');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');

try {
  execFileSync('node', [path.join('plugins', 'scripts', 'sync-shared.js'), '--check'], {
    cwd: REPO,
    stdio: 'pipe',
  });
  console.log('PASS test_shared_ts_sync (all plugin shared.ts in sync with canonical)');
} catch (error) {
  const output = (error.stdout?.toString() ?? '') + (error.stderr?.toString() ?? '');
  console.error(output.trim() || error.message);
  process.exit(1);
}
