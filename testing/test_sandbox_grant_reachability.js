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
//   3. WHAT WOULD HOLD THE LINE FOR A TREE THAT IS NOT FIRST-PARTY, which is not in the sandbox at
//      all: copyDirectory in plugin-manager REFUSES an install whose staged bundle contains a
//      symbolic link. Say its altitude exactly — no tier grants an installed tree today
//      (resolvePluginTier refuses to route a non-builtin, and the grant set names dist-ts/src,
//      node_modules and plugins/src/<name>), so that refusal is not what keeps property 2 out of
//      reach right now. It is what makes granting such a tree a change somebody could make. It is
//      echoed here because a reader of property 2 asking "so could an installed bundle reach this?"
//      needs the answer in this file; it is proved end to end by
//      testing/test_plugin_install_symlink_refusal.js.
//   4. AND THE TRIPWIRE: there is no symlink in the first-party trees the sandbox grants — dist-ts/src
//      and the five bundle roots — and no symlink under the granted node_modules points out of the
//      granted set. If either changes, property 2 stops being theoretical and this goes red. Both
//      walks confirm with lstat rather than trusting the readdir dirent, which is load-bearing:
//      see the comment on walkForLinks.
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
  // STRUCTURAL, AND ONLY AN ECHO. The behavioural proof lives in
  // testing/test_plugin_install_symlink_refusal.js, which drives the REAL install() over a staging
  // tree with a link planted in it and asserts three things this file cannot: that the install is
  // refused, that no link is under the install root, and — the edit that matters most — that the
  // link TARGET'S bytes are not there either, because fs.copyFile follows a symlink. What is kept
  // here is the statement of the dependency, beside the limit it holds up: a reader who has just
  // read property 2 needs to see, in this file, what an installed bundle would and would not be
  // able to carry if such a tree were ever granted.
  //
  // WHAT THIS ECHO CANNOT SEE, so that nobody mistakes it for cover: it reads the .ts SOURCE. It
  // cannot see whether the throw survives its call site (a `try { await copyDirectory(...) } catch
  // {}` in performInstall leaves this green and refuses nothing), and it cannot see whether the
  // source is what actually ran — dist-ts is. Only the behavioural suite catches either. That is
  // measured, and it is why that suite is on the MUST_EXIST floor; see testing/test_suite_coverage.js.
  //
  // If this fails, read the behavioural suite and the copy loop's own comment before treating it as
  // a test to fix.
  const source = fs.readFileSync(path.join(REPO_ROOT, 'src', 'plugins', 'plugin-manager.ts'), 'utf8');
  const start = source.indexOf('async function copyDirectory(');
  assert.ok(start > 0, 'copyDirectory is gone from plugin-manager.ts; this invariant needs re-establishing');
  const body = source.slice(start, source.indexOf('\n}', start));
  // The kind is read with lstat, NOT from the readdir dirent, and that is a security decision
  // rather than a style one: a dirent reports a regular file for a real symlink on any filesystem
  // that emulates links in a file (CIFS with mfsymlinks), which fails the refusal OPEN into the
  // copyFile branch. Reverting to `entry.isSymbolicLink()` must redden something.
  assert.match(
    body,
    /const kind = await fs\.lstat\(sourcePath\);/,
    'copyDirectory no longer lstats the entry: if it decides from the readdir dirent again, the ' +
      'refusal is blind on any filesystem that reports a symlink as a regular file',
  );
  assert.ok(!/entry\.is(SymbolicLink|File|Directory)\(\)/.test(body), 'copyDirectory branches on the dirent again');
  assert.ok(body.includes('kind.isDirectory()'), 'copyDirectory no longer branches on isDirectory()');
  assert.ok(body.includes('kind.isFile()'), 'copyDirectory no longer branches on isFile()');
  const refusal = body.indexOf('if (kind.isSymbolicLink()) {');
  assert.ok(refusal > 0, 'copyDirectory no longer has its explicit symlink branch');
  assert.match(
    body.slice(refusal),
    /^if \(kind\.isSymbolicLink\(\)\) \{\s*throw new Error\(/,
    'copyDirectory sees a symlink and does something other than throw: an installed bundle could ' +
      'now carry a link into its own tree, and by the KNOWN LIMIT above any grant of that tree ' +
      'would be a read grant on the link target',
  );
});

// ------------------------------------------------------------ 4. the tripwire

/**
 * Every symlink under `root`, as `{ rel, target, resolved }`. Links are NOT followed.
 *
 * lstat, NOT the dirent, and that is the whole point of the helper. `readdirSync(withFileTypes)`
 * reports the type the DIRECTORY ENTRY carries (`d_type`); Node falls back to lstat only on
 * DT_UNKNOWN. A filesystem that emulates symlinks inside a regular file — CIFS/SMB with
 * `mfsymlinks`, which is what this repository is developed on — answers DT_REG, so
 * `entry.isSymbolicLink()` is FALSE for a real link. This tripwire used to ask the dirent, and it
 * was measured passing with `plugins/src/prompts/REVIEW_PROBE_LINK -> /etc/passwd` sitting inside a
 * granted tree. A tripwire that is blind on the developer's own filesystem is not a tripwire.
 */
function walkForLinks(root) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      let stat;
      try {
        stat = fs.lstatSync(full);
      } catch {
        continue; // Raced away between the readdir and the lstat; it is not in the tree either.
      }
      if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(full);
        found.push({ rel: path.relative(REPO_ROOT, full), target, resolved: path.resolve(dir, target) });
        continue;
      }
      if (stat.isDirectory()) walk(full);
    }
  };
  walk(root);
  return found;
}

check('no symlink exists in the first-party trees the sandbox grants today', () => {
  // SCOPE, SAID HERE RATHER THAN LEFT SILENT. These are the granted trees this project's own edits
  // can dirty: the compiled runtime and the five bundle roots. node_modules is granted too and is
  // NOT walked here — it is npm's output, not ours, and it carries symlinks by construction (twelve
  // bin shims under .bin on a clean `npm ci`). The check below is what covers it, on the weaker but
  // truthful property that none of them leaves the granted set. Do not describe this check as
  // watching everything the deployment grants; it watches six of the seven roots.
  const trees = [path.join(REPO_ROOT, 'dist-ts', 'src')];
  for (const name of SHARED_TIER_PLUGINS) {
    const root = path.join(REPO_ROOT, 'plugins', 'src', name);
    if (fs.existsSync(root)) trees.push(root);
  }
  assert.ok(trees.length > 1, 'no granted tree was found to walk; the tripwire would pass vacuously');

  const found = trees.flatMap((tree) => walkForLinks(tree)).map((link) => `${link.rel} -> ${link.target}`);
  assert.deepEqual(
    found,
    [],
    `a symlink now lives inside a granted tree, which is a read grant on its target:\n  ${found.join('\n  ')}`,
  );
});

// node_modules IS granted, recursively, and it is the one granted tree that legitimately contains
// links. Asserting it holds none would be false on any clean install, so assert the property that
// actually matters instead: no link in it reaches OUT of the granted set. A bin shim pointing at a
// sibling package is inside node_modules and harmless; a store or workspace link pointing somewhere
// else is a read grant on that somewhere, which is exactly the KNOWN LIMIT above, arriving through
// a tree nobody inspects. The control is the count: if this walk stops finding the shims it is
// looking through nothing.
check('nor does any symlink under the granted node_modules point out of the granted set', () => {
  const modules = path.join(REPO_ROOT, 'node_modules');
  if (!fs.existsSync(modules)) {
    assert.fail('node_modules is missing, so this check would pass vacuously; run npm ci');
  }
  const links = walkForLinks(modules);
  assert.ok(
    links.length >= 1,
    'no symlink was found under node_modules at all — npm writes bin shims there, so this walk is ' +
      'seeing nothing and would pass vacuously',
  );

  const roots = computeSharedTierGrants({ repoRoot: REPO_ROOT }).readPaths.map((granted) =>
    granted.endsWith(`${path.sep}*`) ? granted.slice(0, -2) : granted,
  );
  const escaping = links
    .filter((link) => !roots.some((root) => link.resolved === root || link.resolved.startsWith(root + path.sep)))
    .map((link) => `${link.rel} -> ${link.target}`);
  assert.deepEqual(
    escaping,
    [],
    'a symlink under node_modules resolves outside every granted root, so the sandbox grant reaches ' +
      `that target. This is the finding, not a broken fixture — a pnpm store or workspace layout ` +
      `genuinely widens the grant this way:\n  ${escaping.join('\n  ')}`,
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
