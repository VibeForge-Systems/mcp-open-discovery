#!/usr/bin/env node
'use strict';

// Compile a TypeScript project, then remove the compiled files that compile no longer produces.
//
// tsc never cleans its outDir. A module that is renamed or deleted leaves its .js, .d.ts and maps
// behind for good: after amqp-server-transport.ts and amqp-utils.ts moved into a package, their
// compiled copies stayed in dist-ts/ until test_amqp_extension_contract.js tripped over them. The
// deploy path is worse, because nothing trips there. install_ubuntu.sh rsyncs the checkout with
// dist-ts/ and plugins/src/*/dist excluded and then builds in place, so a deployed tree carried
// the orphans of every module ever deleted, and a builtin's dist/ — which is hashed — could drift
// from the tree CI tested.
//
// WHY PRUNE AFTER, AND NOT rm -rf BEFORE. The installer builds under a server that is still running
// from that tree until the restart at the end. Deleting the outDir first opens a window in which
// every module the running process has not yet loaded is simply missing. Pruning afterwards removes
// only files nothing compiles any more, and by then tsc has rewritten every file that is current.
//
// WHAT IS PRUNED, and nothing else:
//   - files with an extension tsc emits (.js, .d.ts and their maps and module variants),
//   - strictly inside the project's outDir,
//   - that this compile did not list (--listEmittedFiles).
// Assets copied in by another step (schema.sql) have other extensions and are never touched, and
// symlinks are neither followed nor removed. A failed compile, or one that emitted nothing, prunes
// nothing: its emit list is not a statement of what the project contains.
//
//   node scripts/tsc-build.js -p <tsconfig.json> [other tsc options]

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ts = require('typescript');

const TSC = require.resolve('typescript/bin/tsc');
const TSC_OUTPUT = /\.(?:[cm]?js|d\.[cm]?ts)(?:\.map)?$/;
const LISTED_PREFIX = 'TSFILE: ';

function fail(message) {
  console.error(`tsc-build: ${message}`);
  process.exit(1);
}

function resolveConfigPath(args) {
  const index = args.findIndex((arg) => arg === '-p' || arg === '--project');
  if (index === -1 || !args[index + 1]) {
    fail('usage: node scripts/tsc-build.js -p <tsconfig.json> [tsc options]');
  }
  const target = path.resolve(args[index + 1]);
  return fs.existsSync(target) && fs.statSync(target).isDirectory() ? path.join(target, 'tsconfig.json') : target;
}

/** The outDir to prune, or a refusal. Resolved by TypeScript itself, so `extends` is honoured. */
function resolveOutDir(configPath) {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) =>
        fail(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')),
    },
  );
  const { outDir, noEmit } = parsed.options;
  if (noEmit) {
    fail(`${configPath} sets noEmit; there is no build output to prune`);
  }
  if (!outDir) {
    fail(`${configPath} sets no outDir; refusing to prune output mixed in with its sources`);
  }
  const fromProject = path.relative(path.dirname(configPath), outDir);
  if (!fromProject || fromProject.startsWith('..') || path.isAbsolute(fromProject)) {
    fail(`outDir ${outDir} is not strictly inside ${path.dirname(configPath)}; refusing to prune it`);
  }
  return path.resolve(outDir);
}

function compiledFilesUnder(dir, found = []) {
  if (!fs.existsSync(dir)) {
    return found;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      compiledFilesUnder(full, found);
    } else if (entry.isFile() && TSC_OUTPUT.test(entry.name)) {
      found.push(full);
    }
  }
  return found;
}

/** Remove the directories pruning emptied, deepest first, stopping at the outDir itself. */
function removeEmptiedDirectories(outDir, prunedFiles) {
  const parents = new Set(prunedFiles.map((file) => path.dirname(file)));
  const byDepth = [...parents].sort((a, b) => b.split(path.sep).length - a.split(path.sep).length);
  for (let dir of byDepth) {
    while (dir !== outDir && dir.startsWith(outDir + path.sep) && fs.readdirSync(dir).length === 0) {
      fs.rmdirSync(dir);
      dir = path.dirname(dir);
    }
  }
}

const args = process.argv.slice(2);
const configPath = resolveConfigPath(args);
const outDir = resolveOutDir(configPath);

const result = spawnSync(process.execPath, [TSC, ...args, '--listEmittedFiles'], {
  encoding: 'utf8',
  maxBuffer: 256 * 1024 * 1024,
});
if (result.error) {
  fail(result.error.message);
}

const emitted = new Set();
for (const line of result.stdout.split(/\r?\n/)) {
  if (line.startsWith(LISTED_PREFIX)) {
    emitted.add(path.resolve(line.slice(LISTED_PREFIX.length).trim()));
  } else if (line) {
    process.stdout.write(`${line}\n`);
  }
}
process.stderr.write(result.stderr);

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
if (emitted.size === 0) {
  console.warn(`tsc-build: ${configPath} emitted nothing; leaving ${outDir} as it was`);
  process.exit(0);
}

// The emit list and the walk must describe the same files before either is trusted to delete one.
// If tsc reported paths in another form than the walk sees them — a symlinked checkout, a case
// difference — nothing would match, and every file in the outDir would look stale.
const onDisk = compiledFilesUnder(outDir);
const onDiskSet = new Set(onDisk);
const emittedHere = [...emitted].filter((file) => file.startsWith(outDir + path.sep) && TSC_OUTPUT.test(file));
const unaccounted = emittedHere.filter((file) => !onDiskSet.has(file));
// The compile itself succeeded, so this warns rather than failing the build: pruning is hygiene,
// and a deploy must not stop over it.
if (emittedHere.length === 0 || unaccounted.length > 0) {
  console.warn(
    `tsc-build: the emit list does not line up with ${outDir} (${emittedHere.length} emitted inside it, ` +
      `${unaccounted.length} of those not found on disk, e.g. ${unaccounted[0] ?? 'none'}); pruned nothing`,
  );
  process.exit(0);
}

const pruned = onDisk.filter((file) => !emitted.has(file));
for (const file of pruned) {
  fs.rmSync(file);
}
removeEmptiedDirectories(outDir, pruned);

if (pruned.length > 0) {
  const shown = pruned.slice(0, 20).map((file) => `  - ${path.relative(outDir, file)}`);
  const more = pruned.length > shown.length ? [`  … and ${pruned.length - shown.length} more`] : [];
  console.log([`tsc-build: pruned ${pruned.length} stale file(s) from ${outDir}:`, ...shown, ...more].join('\n'));
}
