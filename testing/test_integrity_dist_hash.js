'use strict';

// Regression tests for the plugin-integrity hash fixes (launch-readiness audit):
//   - computeDistHashFromZip must handle a wrapped archive (top-level dir prefix), not
//     silently produce the empty-set hash.
//   - An archive with no dist/ files must throw, never return a "valid" empty hash.

const assert = require('assert');
const AdmZip = require('adm-zip');
const { computeDistHashFromZip } = require('../dist-ts/src/plugins/integrity/hash-utils.js');

function zipWith(entries) {
  const zip = new AdmZip();
  for (const [name, content] of entries) {
    zip.addFile(name, Buffer.from(content));
  }
  return zip;
}

function main() {
  // 1. Flat archive (dist/ at root) hashes its files.
  const flat = zipWith([
    ['dist/index.js', 'console.log("a");'],
    ['dist/sub/util.js', 'module.exports = 1;'],
    ['mcp-plugin.json', '{}'],
  ]);
  const flatHash = computeDistHashFromZip(flat);
  assert.ok(/^sha256:[0-9a-f]{64}$/.test(flatHash), 'flat archive should produce a sha256 hash');

  // 2. Wrapped archive (plugin@1.0.0/dist/...) must hash the SAME content identically,
  //    not fall through to the empty-set hash.
  const wrapped = zipWith([
    ['plugin@1.0.0/dist/index.js', 'console.log("a");'],
    ['plugin@1.0.0/dist/sub/util.js', 'module.exports = 1;'],
    ['plugin@1.0.0/mcp-plugin.json', '{}'],
  ]);
  const wrappedHash = computeDistHashFromZip(wrapped);
  assert.strictEqual(
    wrappedHash,
    flatHash,
    'wrapped archive must hash the same dist/ content as the flat archive (prefix-aware)',
  );

  // 3. An archive with no dist/ files must throw, not return an empty-set hash.
  const noDist = zipWith([
    ['README.md', 'nothing here'],
    ['mcp-plugin.json', '{}'],
  ]);
  assert.throws(
    () => computeDistHashFromZip(noDist),
    /no dist\/ files/i,
    'archive with no dist/ files must throw, never compute an empty-set integrity hash',
  );

  console.log('PASS test_integrity_dist_hash (flat==wrapped, empty-dist throws)');
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
