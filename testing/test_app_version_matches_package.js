'use strict';

// APP_VERSION in src/runtime/metadata.ts is the version the server reports: serverInfo.version, and
// `version` in /health. package.json's version is the release's. They are written by hand, in two
// places, and nothing tied them together.
//
// Push to deploy depends on them being equal. od-deploy reads the new tree's version from its
// package.json and waits for /health to report that version (scripts/deploy/od-deploy.sh,
// wait_healthy). A release whose APP_VERSION was not bumped with package.json starts, answers
// healthy, and is withdrawn anyway, because /health never reports the version od-deploy waits for.

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');

const packageVersion = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;
const metadata = fs.readFileSync(path.join(REPO, 'src', 'runtime', 'metadata.ts'), 'utf8');
const declared = [...metadata.matchAll(/^export const APP_VERSION = '([^']*)';$/gm)].map((match) => match[1]);

assert.strictEqual(
  declared.length,
  1,
  `src/runtime/metadata.ts must declare APP_VERSION exactly once, as a string literal (found ${declared.length})`,
);
assert.strictEqual(typeof packageVersion, 'string', 'package.json has a version');
assert.strictEqual(
  declared[0],
  packageVersion,
  `APP_VERSION (${declared[0]}) must equal package.json's version (${packageVersion}): od-deploy waits for /health ` +
    'to report the version package.json names',
);

console.log(`PASS test_app_version_matches_package (${packageVersion})`);
