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
//
// No closing paren: this must match however many segments follow 'data'. The
// closing QUOTE stays, so `path.join(process.cwd(), 'database', ...)` is not a
// false positive.
//
// path.resolve as well as path.join. They are interchangeable here — both root
// a relative segment at cwd — so a guard that knows only one spelling is the
// same trap as the one that knew only one argument count.
const HARDCODED = /path\.(?:join|resolve)\(\s*process\.cwd\(\)\s*,\s*(['"])data\1/g;
const HONOURS_ENV = /process\.env\.DATA_DIR/;

// Scanned over the whole file rather than line by line, because \s* spans
// newlines and a wrapped call would otherwise be invisible:
//
//   path.join(
//     process.cwd(),
//     'data',
//     'mcp_memory.db',
//   );
//
// That is not hypothetical here. `format` is advisory (enforce: false in
// .vibeforge/gates.yaml) and both offending lines were over 100 characters, so
// a future `npm run format` would wrap exactly these calls and blind a
// line-based check — the guard would go green at the moment the code got
// tidier.
//
// HONOURS_ENV is then checked against the text immediately BEFORE the match
// rather than the whole line, since the fix puts the env read a couple of dozen
// characters ahead of the fallback:
//
//   path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'x')
//                                     ^ match starts here, guard is behind it
const ENV_LOOKBEHIND = 200;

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
      for (const match of text.matchAll(HARDCODED)) {
        const before = text.slice(Math.max(0, match.index - ENV_LOOKBEHIND), match.index);
        if (HONOURS_ENV.test(before)) continue;
        const lineNumber = text.slice(0, match.index).split('\n').length;
        offenders.push(`${path.relative(REPO, file)}:${lineNumber}`);
      }
    }
  }

  assert.deepStrictEqual(
    offenders,
    [],
    'these resolve a data directory from cwd without honouring DATA_DIR, so they ' +
      'write to a read-only path on a hardened install:\n  ' +
      offenders.join('\n  '),
  );

  console.log('PASS test_data_dir_honoured (all data paths respect DATA_DIR)');
}

main();
