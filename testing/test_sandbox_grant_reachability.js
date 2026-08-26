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
//      (resolvePluginTier refuses to route a non-builtin, and the grant set names dist-ts/src, the
//      packages the child loads and plugins/src/<name>), so that refusal is not what keeps property
//      2 out of reach right now. It is what makes granting such a tree a change somebody could make.
//      It is echoed here because a reader of property 2 asking "so could an installed bundle reach
//      this?" needs the answer in this file; it is proved end to end by
//      testing/test_plugin_install_symlink_refusal.js.
//   4. AND THE TRIPWIRE: there is no symlink in the first-party trees the sandbox grants —
//      dist-ts/src and the five bundle roots — and none in any other subtree the computed grant set
//      names either. If either changes, property 2 stops being theoretical and this goes red. Both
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
 * Every symlink under `root`, as `{ rel, target, resolved }`, plus how many plain files it passed
 * and how many subdirectories it actually descended INTO — `root` itself is not counted, so `dirs`
 * is zero for a walk that reads one level and stops. Links are NOT followed.
 *
 * THE TWO COUNTS ARE NOT DECORATION. They are what stands between a walk that found no link because
 * there is none and a walk that found no link because it looked at nothing, and they fail on
 * different mistakes: `files` collapses when a root is absent or unbuilt, `dirs` when the recursion
 * is lost. Every caller asserts against both.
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
  const links = [];
  let files = 0;
  let dirs = 0;
  const walk = (dir, isRoot) => {
    if (!isRoot) dirs += 1;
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
        links.push({ rel: path.relative(REPO_ROOT, full), target, resolved: path.resolve(dir, target) });
        continue;
      }
      if (stat.isDirectory()) walk(full, false);
      else files += 1;
    }
  };
  walk(root, true);
  return { links, files, dirs };
}

/** How a link reads in a failure message: where it is, and what it names. */
function describeLink(link) {
  return `${link.rel} -> ${link.target}`;
}

check('no symlink exists in the first-party trees the sandbox grants today', () => {
  // SCOPE, SAID HERE RATHER THAN LEFT SILENT. These are the granted trees this project's own edits
  // can dirty: the compiled runtime and the five bundle roots. They are named from
  // SHARED_TIER_PLUGINS and a literal path, NOT from computeSharedTierGrants, and that duplication
  // with the check below is deliberate — this one keeps watching the trees the repository owns even
  // if the grant computation itself goes wrong and stops naming them. The check below is the wider
  // one: it walks whatever the deployment actually computed.
  const trees = [path.join(REPO_ROOT, 'dist-ts', 'src')];
  for (const name of SHARED_TIER_PLUGINS) {
    const root = path.join(REPO_ROOT, 'plugins', 'src', name);
    if (fs.existsSync(root)) trees.push(root);
  }
  assert.ok(trees.length > 1, 'no granted tree was found to walk; the tripwire would pass vacuously');

  const walked = trees.map((tree) => walkForLinks(tree));
  const filesWalked = walked.reduce((total, result) => total + result.files, 0);
  const dirsWalked = walked.reduce((total, result) => total + result.dirs, 0);
  // THE CONTROL. Two floors, both fixed rather than derived from the walk that just ran: on the
  // shipped npm shape these six trees hold 333 files in 21 subdirectories, so both clear by a wide
  // margin. Each catches a different way of seeing nothing — an unbuilt or absent tree, and a walk
  // that reads one level and never descends.
  assert.ok(
    filesWalked >= 100 && dirsWalked >= 5,
    `the walk over ${trees.length} first-party trees passed ${filesWalked} files in ${dirsWalked} ` +
      'subdirectories, which is too little for a built tree: it is looking at nothing and would ' +
      'report no links whatever is there',
  );

  const found = walked.flatMap((result) => result.links).map(describeLink);
  assert.deepEqual(
    found,
    [],
    `a symlink now lives inside a granted tree, which is a read grant on its target:\n  ${found.join('\n  ')}`,
  );
});

// EVERY OTHER SUBTREE THE GRANT SET NAMES, walked the same way, with the roots taken FROM the grant
// set rather than typed here.
//
// WHAT THIS REPLACED, AND WHY THE OLD SHAPE HAD TO GO. This check used to hardcode `node_modules` as
// its walk root and assert the weaker property that no link under it left the granted set, because
// the runtime grant WAS the whole of node_modules and npm puts twelve `.bin` shims in it by
// construction — so "holds no link" would have been false on any clean install. Both halves of that
// premise dissolved when the runtime grant narrowed to the packages the child actually loads. The
// hardcoded walk then reported those twelve shims as an ESCAPE — `.bin/tsc -> ../typescript/bin/tsc`,
// and typescript/ is no longer granted — which is a WIDENING reported at the moment the grant
// strictly narrowed, the worst shape a false positive can take. Measured under the narrowed grant, a
// child reading `node_modules/.bin/tsc` gets ERR_ACCESS_DENIED and the same child reading the shim's
// target `node_modules/typescript/bin/tsc` gets ERR_ACCESS_DENIED too. Neither end is reachable;
// there was nothing to find.
//
// SO IT ASKS THE GRANT SET, and asserts the STRONGER property: no subtree the deployment grants
// contains a symlink at all. On the shipped npm shape that holds across all fifteen granted
// subtrees — 0 links, 2,310 files — and it is the property that matters, because a link inside a
// granted subtree is a read grant on its target whether or not the target happens to be granted too.
//
// ONE EXCEPTION, AND THE GRANT SET NAMES IT ITSELF. computeSharedTierGrants cannot narrow to
// packages on a layout where the resolver cannot be got through a per-package grant — a store-linked
// tree, or one reached through an alias — and there it falls back to granting a whole node_modules
// subtree and REPORTS that in runtimeAliasSubtrees. Such a subtree is a package manager's entire
// output and holds links by construction, so the strong property is not available for it and the
// escape property is what covers it. A grant set that does not report the field at all is one
// computed before the runtime grant was narrowed: nothing under runtimePaths is narrowed there, so
// all of it takes the fallback, and its first-party half is walked by the check above regardless.
check('nor in any other subtree the computed grant set names', () => {
  const grants = computeSharedTierGrants({ repoRoot: REPO_ROOT });
  const wide = new Set(grants.runtimeAliasSubtrees ?? grants.runtimePaths);

  // Deduplicated by realpath: a deployment reached through an alias is granted in both spellings of
  // the same directory, and walking it twice would double the file count that guards this check.
  const roots = new Map();
  for (const granted of grants.readPaths) {
    if (!granted.endsWith(`${path.sep}*`)) continue; // A derived FILE grant opens no tree to walk.
    const base = granted.slice(0, -2);
    let real;
    try {
      real = fs.realpathSync(base);
      if (!fs.statSync(real).isDirectory()) continue;
    } catch {
      continue; // Granted but not on disk. addPath emits that deliberately; it reaches nothing.
    }
    roots.set(real, (roots.get(real) ?? false) || wide.has(granted));
  }

  let filesWalked = 0;
  let dirsWalked = 0;
  const strict = [];
  const fallback = [];
  for (const [root, isWide] of roots) {
    const { links, files, dirs } = walkForLinks(root);
    filesWalked += files;
    dirsWalked += dirs;
    (isWide ? fallback : strict).push(...links);
  }

  // THE CONTROL, two fixed floors rather than anything derived from the walk that just ran. Measured
  // on the shipped npm shape: the narrowed grant set walks 2,310 files in 150 subdirectories across
  // fifteen subtrees, and the un-narrowed one 132 files in 10 subdirectories across the five bundle
  // roots it does not hand to the fallback. The DIRECTORY floor earns its place separately from the
  // file floor: the top level of those fifteen subtrees is already 93 files, so a lost recursion is
  // only seven files short of clearing a file floor of 100, and on a tree with a few more top-level
  // files it would clear it outright and report no links at all.
  assert.ok(
    filesWalked >= 100 && dirsWalked >= 5,
    `the walk over ${roots.size} granted subtrees passed ${filesWalked} files in ${dirsWalked} ` +
      'subdirectories. It is seeing nothing and would report no symlink whatever is on disk — check ' +
      'that the grant set names trees that exist, and that the build ran',
  );

  const found = strict.map(describeLink);
  assert.deepEqual(
    found,
    [],
    'a symlink lives inside a subtree the sandbox grants, and by the KNOWN LIMIT above that is a ' +
      'read grant on its target — reachable from every plugin in the tier, at a path no grant ' +
      'names. These subtrees are the compiled runtime, the bundle roots and the individual packages ' +
      'the child loads; none of them has any business holding a link, so this is the finding and ' +
      `not a fixture to relax:\n  ${found.join('\n  ')}`,
  );

  const grantedRoots = grants.readPaths.map((granted) =>
    granted.endsWith(`${path.sep}*`) ? granted.slice(0, -2) : granted,
  );
  const escaping = fallback
    .filter((link) => !grantedRoots.some((root) => link.resolved === root || link.resolved.startsWith(root + path.sep)))
    .map(describeLink);
  assert.deepEqual(
    escaping,
    [],
    'a symlink under a subtree that had to be granted WHOLE resolves outside every granted root, ' +
      'so the sandbox grant reaches that target. That subtree is granted wide because the ' +
      'per-package narrowing could not hold on this layout, which is the shape where this is worth ' +
      `watching — it is the finding, not a broken fixture:\n  ${escaping.join('\n  ')}`,
  );
});

// And the granted paths THEMSELVES, which neither walk above can see: a walk starts inside a root
// and never lstats the root. This is also the only check that looks at a derived FILE grant
// (openapi-bridge's specs), because a file grant opens no tree for the walk to enter.
check('nor is a path the computed grant set names itself a symlink', () => {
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
