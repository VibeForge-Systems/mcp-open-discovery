#!/usr/bin/env node
'use strict';

// WHAT A GRANT REACHES, WHICH IS NOT WHAT IT NAMES.
//
// Every other sandbox suite asks whether the grant SET is right. This one asks what a child holding
// that grant can actually OPEN, because the two came apart once already and nothing noticed: the
// grant named `dist-ts/*`, dist-ts holds a second compiled copy of all eleven builtins, and so both
// plugins deliberately held back in the host — plus credentials' crypto and store — were readable
// from inside the sandbox by a grant that never spelled their names. The suite that was supposed to
// catch it filtered the grant STRINGS for a plugin name and passed.
//
// FOUR PROPERTIES:
//
//   1. THE MATCHING RULE, MEASURED. Node matches the REQUESTED path against the granted patterns
//      lexically and resolves NEITHER side. This is written down here because grants.ts carried the
//      opposite claim in a comment for months ("the permission model checks ... the resolved one"),
//      and a wrong model in a comment is how the next grant gets computed wrong. Measured, never
//      inferred.
//   2. THE LIMIT THAT FOLLOWS FROM IT, asserted as a limit rather than hidden. A symlink INSIDE a
//      granted subtree is a read grant on its target. The same file at its real path is refused.
//      No grant computation can prevent this; the permission model never sees the link. This suite
//      asserts the escape STILL WORKS, in the same spirit as the co-tenant read in
//      test_sandbox_escape_containment.js — an honest boundary states its own edge.
//   3. WHAT ACTUALLY HOLDS THE LINE, which is not in the sandbox at all: copyDirectory in
//      plugin-manager REFUSES an install whose staged bundle contains a symbolic link, so no link
//      ever reaches a granted tree. That invariant was uncited, untested and load-bearing, then
//      merely incidental — a silent drop falling out of the copy's type filter. It is now an
//      explicit branch, proved end to end by testing/test_plugin_install_symlink_refusal.js, and
//      echoed here because the reader of property 2 needs to see what keeps it out of reach.
//   4. AND THE TRIPWIRE: there is no symlink anywhere in the trees the sandbox grants today. If one
//      ever appears, property 2 stops being theoretical and this goes red.
//
// BINDS NOTHING. Short-lived subprocesses under a temp directory. No port, no broker, no network.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

const { SHARED_TIER_PLUGINS, buildNodeArgs, computeSharedTierGrants } = require(
  path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'grants.js'),
);

let failures = 0;
function check(label, fn) {
  try {
    fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

/**
 * Read one path in a child holding exactly these grants. Returns 'READ' or the errno code.
 *
 * `-e` so the harness needs no grant of its own.
 */
function readUnder(readPaths, target) {
  const script = [
    'const fs = require("fs");',
    `try { fs.readFileSync(${JSON.stringify(target)}); process.stdout.write("READ"); }`,
    'catch (e) { process.stdout.write(e.code || String(e.message)); }',
  ].join('\n');
  const result = spawnSync(process.execPath, [...buildNodeArgs(readPaths), '-e', script], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (!result.stdout) {
    throw new Error(`probe produced no output (status ${result.status}): ${(result.stderr || '').slice(0, 300)}`);
  }
  return result.stdout;
}

function withFixture(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grant-reach-'));
  try {
    const granted = path.join(root, 'granted');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(granted);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(granted, 'inside.txt'), 'INSIDE');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'OUTSIDE-SECRET');
    // A link INSIDE the granted tree pointing out of it, and an alias OUTSIDE pointing in.
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(granted, 'link_out'));
    fs.symlinkSync(granted, path.join(root, 'alias'));
    return fn({ root, granted, outside, alias: path.join(root, 'alias') });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

console.log('test_sandbox_grant_reachability: what the grant reaches, not what it names');

// ---------------------------------------------------------------- 1. the rule

check('the match is lexical: a grant is not followed INWARD through an alias', () => {
  withFixture(({ granted, alias }) => {
    assert.equal(readUnder([`${granted}/*`], path.join(granted, 'inside.txt')), 'READ', 'control');
    assert.equal(
      readUnder([`${granted}/*`], path.join(alias, 'inside.txt')),
      'ERR_ACCESS_DENIED',
      'an alias to a granted directory was honoured; the model resolved the requested path',
    );
  });
});

check('the match is lexical: the GRANTED path is not resolved either', () => {
  withFixture(({ granted, alias }) => {
    assert.equal(readUnder([`${alias}/*`], path.join(alias, 'inside.txt')), 'READ', 'control');
    assert.equal(
      readUnder([`${alias}/*`], path.join(granted, 'inside.txt')),
      'ERR_ACCESS_DENIED',
      'granting an alias also granted its target; the model resolved the grant',
    );
  });
});

// -------------------------------------------------------------- 2. the limit

check('KNOWN LIMIT: a symlink inside a granted subtree still reaches its target', () => {
  withFixture(({ granted, outside }) => {
    // The same bytes, refused at their real path and served through the link. If this ever starts
    // failing, Node changed its matching rule and grants.ts's header — and SECURITY.md — get to
    // make a stronger promise than they do today. Read the header before weakening this.
    assert.equal(
      readUnder([`${granted}/*`], path.join(outside, 'secret.txt')),
      'ERR_ACCESS_DENIED',
      'the target is directly readable, so this fixture proves nothing',
    );
    assert.equal(
      readUnder([`${granted}/*`], path.join(granted, 'link_out')),
      'READ',
      'the outward symlink leak is closed — update grants.ts and SECURITY.md, which both state it as open',
    );
  });
});

// -------------------------------------------- 3. what actually holds the line

check('an installed archive cannot plant one: copyDirectory refuses a bundle containing a symlink', () => {
  // STRUCTURAL, AND NOW ONLY AN ECHO. The behavioural proof lives in
  // testing/test_plugin_install_symlink_refusal.js, which drives the REAL install() over a staging
  // tree with a link planted in it and asserts three things this file cannot: that the install is
  // refused, that no link is under the install root, and — the edit that matters most — that the
  // link TARGET'S bytes are not there either, because fs.copyFile follows a symlink. What is kept
  // here is the statement of the dependency, beside the limit it holds up: a reader who has just
  // read property 2 needs to see, in this file, what stops anything installable from reaching it.
  //
  // If this fails, the sandbox's filesystem boundary is being opened and property 2 is becoming
  // reachable by an installed bundle. Read the behavioural suite and the copy loop's own comment
  // before treating it as a test to fix.
  const source = fs.readFileSync(path.join(REPO_ROOT, 'src', 'plugins', 'plugin-manager.ts'), 'utf8');
  const start = source.indexOf('async function copyDirectory(');
  assert.ok(start > 0, 'copyDirectory is gone from plugin-manager.ts; this invariant needs re-establishing');
  const body = source.slice(start, source.indexOf('\n}', start));
  assert.ok(body.includes('entry.isDirectory()'), 'copyDirectory no longer branches on isDirectory()');
  assert.ok(body.includes('entry.isFile()'), 'copyDirectory no longer branches on isFile()');
  const refusal = body.indexOf('if (entry.isSymbolicLink()) {');
  assert.ok(refusal > 0, 'copyDirectory no longer has its explicit symlink branch');
  assert.match(
    body.slice(refusal),
    /^if \(entry\.isSymbolicLink\(\)\) \{\s*throw new Error\(/,
    'copyDirectory sees a symlink and does something other than throw: an installed bundle can now ' +
      'carry a link into its own granted tree, which by the KNOWN LIMIT above is a read grant on ' +
      'the link target',
  );
});

// ------------------------------------------------------------ 4. the tripwire

check('no symlink exists anywhere in the trees the sandbox grants today', () => {
  const trees = [path.join(REPO_ROOT, 'dist-ts', 'src')];
  for (const name of SHARED_TIER_PLUGINS) {
    const root = path.join(REPO_ROOT, 'plugins', 'src', name);
    if (fs.existsSync(root)) trees.push(root);
  }
  assert.ok(trees.length > 1, 'no granted tree was found to walk; the tripwire would pass vacuously');

  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        found.push(`${path.relative(REPO_ROOT, full)} -> ${fs.readlinkSync(full)}`);
        continue;
      }
      if (entry.isDirectory()) walk(full);
    }
  };
  for (const tree of trees) walk(tree);

  assert.deepEqual(
    found,
    [],
    `a symlink now lives inside a granted tree, which is a read grant on its target:\n  ${found.join('\n  ')}`,
  );
});

// The grant set the deployment actually computes, walked the same way — this catches a derived
// read (openapi-bridge specs) pointing somewhere with a link in it, which the tree walk above
// cannot see because it only knows about bundle roots.
check('nor in any directory the computed grant set names', () => {
  const grants = computeSharedTierGrants({ repoRoot: REPO_ROOT });
  const suspect = [];
  for (const granted of grants.readPaths) {
    const base = granted.endsWith(`${path.sep}*`) ? granted.slice(0, -2) : granted;
    let stat;
    try {
      stat = fs.lstatSync(base);
    } catch {
      continue; // A grant for something not on disk yet is deliberate; see addPath in grants.ts.
    }
    if (stat.isSymbolicLink()) suspect.push(`${path.relative(REPO_ROOT, base)} -> ${fs.readlinkSync(base)}`);
  }
  // node_modules is granted in BOTH forms on purpose (see the grants.ts header), so a symlinked
  // node_modules is expected and is not what this is looking for.
  const unexpected = suspect.filter((entry) => !entry.startsWith('node_modules'));
  assert.deepEqual(unexpected, [], `a granted path is itself a symlink:\n  ${unexpected.join('\n  ')}`);
});

if (failures > 0) {
  console.error(`FAIL test_sandbox_grant_reachability (${failures} check(s) failed)`);
  process.exit(1);
}
console.log('PASS test_sandbox_grant_reachability (lexical matching, the outward leak, and what holds it)');
