#!/usr/bin/env node
'use strict';

// Copy non-TypeScript assets into the build output.
//
// tsc emits .js and nothing else, so a .sql file sitting next to the module that reads it never
// reaches dist-ts/. plugin-db.ts resolves schema.sql from a candidate list whose FIRST entry is
// path.join(__dirname, 'schema.sql') — which has never existed in the build — and whose second is
// path.join(process.cwd(), 'src', 'plugins', 'db', 'schema.sql'), the TypeScript SOURCE tree.
//
// So the running server has always read its database schema out of src/. That works in a developer
// checkout and fails in two places that matter:
//
//   - a published package. package.json `files` ships dist-ts/ and NOT src/, so schema.sql is
//     simply absent and the server cannot create its database.
//   - under a permission allowlist derived from the build output, which is the shape the sandbox
//     work is heading for. A grant covering dist-ts/ would not cover src/, and the failure would
//     look like a sandbox bug rather than a packaging one.
//
// Copying the asset makes the first candidate resolve, so the source-tree fallback becomes what it
// was presumably always meant to be — a convenience for running from a checkout, not the only path
// that works.

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

/**
 * Assets that must sit beside their compiled module.
 *
 * Explicit rather than a glob: a glob would silently start copying anything a future contributor
 * dropped into src/, and the point of this file is that what ends up in the build is deliberate.
 */
const ASSETS = [path.join('src', 'plugins', 'db', 'schema.sql')];

let copied = 0;
const problems = [];

for (const relativePath of ASSETS) {
  const source = path.join(REPO_ROOT, relativePath);
  const destination = path.join(REPO_ROOT, 'dist-ts', relativePath);

  if (!fs.existsSync(source)) {
    // Fail loudly. A missing asset silently skipped is how schema.sql came to be resolved from the
    // source tree in the first place.
    problems.push(`missing source asset: ${relativePath}`);
    continue;
  }

  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
  copied += 1;
}

if (problems.length > 0) {
  console.error('copy-build-assets FAILED:');
  for (const problem of problems) {
    console.error(`  - ${problem}`);
  }
  process.exit(1);
}

console.log(`copy-build-assets: ${copied} asset(s) copied into dist-ts/`);
