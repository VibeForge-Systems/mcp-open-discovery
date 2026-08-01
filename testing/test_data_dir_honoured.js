'use strict';

// Every persistence site must resolve its directory from DATA_DIR, falling back
// to cwd/data only when the variable is unset.
//
// This is invisible on a dev box, where cwd is writable and cwd/data happens to
// be the right answer. It breaks only on a hardened deployment: the systemd unit
// runs with WorkingDirectory=/opt/mcp-open-discovery under ProtectSystem=strict,
// so cwd is READ-ONLY and only DATA_DIR (/var/lib/mcp-open-discovery) is listed
// in ReadWritePaths. A module that hardcodes cwd/data fails every write with
// EROFS there while passing every test here.
//
// It shipped that way twice. First: credentials and proxmox hardcoded cwd/data
// while plugin-db and memory-cmdb read the variable, so the credentials store
// was unwritable on a hardened install even though the CMDB worked.
//
// Then it shipped AGAIN, past this very test, because the pattern below used to
// end in `\)` — which required 'data' to be the LAST argument to path.join.
// Anything with a further path segment was invisible:
//
//   CAUGHT   path.join(process.cwd(), 'data')
//   MISSED   path.join(process.cwd(), 'data', 'plugin_extractions', ...)
//   MISSED   path.join(process.cwd(), 'data', 'mcp_memory.db')
//
// Both MISSED forms were real, in marketplace and memory-cmdb, and had to be
// found by hand (61f4a46) while this file reported green. A guard that only
// recognises the narrowest spelling of a bug is a guard that certifies the
// others. The trailing paren is gone deliberately — match the prefix, not a
// complete call.
//
// Static check by design — reproducing it at runtime needs a read-only mount.

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const REPO = path.join(__dirname, '..');
const ROOTS = [path.join(REPO, 'src'), path.join(REPO, 'plugins', 'src')];

// cwd/data as a *fallback* is fine; as the only source it is the bug.
// No closing paren: this must match however many segments follow 'data'.
const HARDCODED = /path\.join\(\s*process\.cwd\(\)\s*,\s*['"]data['"]/;
const HONOURS_ENV = /process\.env\.DATA_DIR/;

function* sourceFiles(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      yield* sourceFiles(full);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      yield full;
    }
  }
}

function main() {
  const offenders = [];

  for (const root of ROOTS) {
    if (!fs.existsSync(root)) continue;
    for (const file of sourceFiles(root)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const [index, line] of text.split('\n').entries()) {
        if (!HARDCODED.test(line)) continue;
        // Same line, or the assignment it belongs to, must consult the env var.
        if (HONOURS_ENV.test(line)) continue;
        offenders.push(`${path.relative(REPO, file)}:${index + 1}`);
      }
    }
  }

  assert.deepStrictEqual(
    offenders,
    [],
    'these resolve a data directory from cwd without honouring DATA_DIR, so they ' +
      'write to a read-only path on a hardened install:\n  ' + offenders.join('\n  '),
  );

  console.log('PASS test_data_dir_honoured (all data paths respect DATA_DIR)');
}

main();
