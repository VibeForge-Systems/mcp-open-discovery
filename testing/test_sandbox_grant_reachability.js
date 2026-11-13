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
//      (resolvePluginTier refuses to route a non-builtin, and every tree the grant set names is
//      either first-party or a package manager's own output — dist-ts/src and plugins/src/<name>
//      on one side, whatever it grants under node_modules on the other, never .installed, which is
//      phrased that way so it stays true on both the narrowed and the fallback shape), so that
//      refusal is not what keeps property 2 out of reach right now. It is what makes granting such
//      a tree a change somebody could make.
//      It is echoed here because a reader of property 2 asking "so could an installed bundle reach
//      this?" needs the answer in this file; it is proved end to end by
//      testing/test_plugin_install_symlink_refusal.js.
//   4. AND THE TRIPWIRE, whose scope is stated here with its one exception rather than without it,
//      because an overstated boundary is worse than an absent one. There is no symlink in the
//      first-party trees the sandbox grants — dist-ts/src and the five bundle roots — and none in
//      any other subtree the computed grant set names, WITH THE EXCEPTION of a node_modules the
//      grant set had to grant WHOLE because the per-package narrowing could not hold on the
//      layout. That one is a package manager's entire output and carries `.bin` shims by
//      construction; the strong property is not available for it and it is held to the weaker
//      escape property instead — no link inside it resolves outside the granted set. The grant set
//      names that exception itself, in runtimeAliasSubtrees, and the exemption is decided by
//      CONTAINMENT of a resolved path rather than by how a grant is spelled. On the shipped npm
//      shape there is no such subtree and every granted tree takes the strong property. If any of
//      that changes, property 2 stops being theoretical and this goes red. Both walks confirm with
//      lstat rather than trusting the readdir dirent, which is load-bearing: see the comment on
//      walkForLinks.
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
    // failing, Node changed its matching rule and grants.ts's header — and docs/PLUGIN_SANDBOXING.md — get to
    // make a stronger promise than they do today. Read the header before weakening this.
    assert.equal(
      readUnder([`${granted}/*`], path.join(outside, 'secret.txt')),
      'ERR_ACCESS_DENIED',
      'the target is directly readable, so this fixture proves nothing',
    );
    assert.equal(
      readUnder([`${granted}/*`], path.join(granted, 'link_out')),
      'READ',
      'the outward symlink leak is closed — update src/sandbox/grants.ts and docs/PLUGIN_SANDBOXING.md ' +
        '("A symlink inside a granted directory reads through it"), which both state it as open',
    );
  });
});

// -------------------------------------------- 3. what actually holds the line

check('an installed archive cannot plant one: copyDirectory refuses a bundle containing a symlink', () => {
  // STRUCTURAL, AND ONLY AN ECHO. The behavioural proof lives in
  // testing/test_plugin_install_symlink_refusal.js, which drives the REAL install() over a staging
  // tree with a link planted in it and asserts three things this file cannot: that the install is
  // refused, that no link is under the install root, and — the edit that matters most — that the
  // link TARGET'S bytes are not there either, because a plain copy follows a symlink. What is kept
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
  const bodyOf = (signature) => {
    const at = source.indexOf(signature);
    assert.ok(at > 0, `${signature} is gone from plugin-manager.ts; this invariant needs re-establishing`);
    return source.slice(at, source.indexOf('\n}', at));
  };
  // copyDirectory asserts the installed-root invariant (only mcp-plugin.json and dist/) and hands
  // the walk to copyTree, which is the copy loop these assertions read.
  const entry = bodyOf('async function copyDirectory(');
  assert.match(entry, /assertPluginRootLayout\(sourceDir\);/, 'copyDirectory no longer asserts the root layout');
  assert.match(
    entry,
    /await copyTree\(sourceDir, destinationDir\);/,
    'copyDirectory no longer copies through copyTree',
  );
  const body = bodyOf('async function copyTree(');
  const refusalHelper = bodyOf('function symlinkRefusal(');
  assert.match(
    refusalHelper,
    /return new Error\(\s*`\$\{SYMLINK_IN_BUNDLE\}/,
    'symlinkRefusal no longer builds the SYMLINK_IN_BUNDLE error',
  );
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
    /^if \(kind\.isSymbolicLink\(\)\) \{\s*throw (?:new Error|symlinkRefusal)\(/,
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
 * different mistakes: `files` collapses when the roots handed in are empty or unbuilt, `dirs` when
 * the recursion is lost. Every caller asserts against both.
 *
 * WHAT NEITHER COUNT CAN DO is notice that ONE root among several went missing — the survivors
 * carry the sum past any fixed floor. Measured on the shipped npm shape: the five bundle roots
 * together are 132 files of the strict walk's 2,310, so losing every one of them still clears a
 * 100-file floor with 2,178 to spare, and losing four of the six first-party trees leaves
 * dist-ts/src's 201 files to clear it alone. That is why every caller also NAMES its trees and
 * asserts they are present, and why these floors are the second control rather than the only one.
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
  const trees = [
    path.join(REPO_ROOT, 'dist-ts', 'src'),
    ...SHARED_TIER_PLUGINS.map((name) => path.join(REPO_ROOT, 'plugins', 'src', name)),
  ];

  // CONTROL ONE, BY NAME, AND IT DOES NOT SKIP WHAT IS MISSING. Every one of the six must be on
  // disk. This list used to drop an absent root silently and lean on `trees.length > 1`, which was
  // measured passing with four of the five bundle roots moved away — the walk quietly shrank to
  // dist-ts/src, whose 201 files clear the floor below on their own, and nothing said that four
  // named trees had stopped being watched. A count cannot notice which tree went missing; only a
  // list of names can.
  const absent = trees.filter((tree) => !fs.existsSync(tree)).map((tree) => path.relative(REPO_ROOT, tree));
  assert.deepEqual(
    absent,
    [],
    'a first-party tree this tripwire is supposed to walk is not on disk, so it is no longer being ' +
      'watched and this check would pass without ever looking at it. Build the tree or correct the ' +
      `list; do not let it walk what happens to be there:\n  ${absent.join('\n  ')}`,
  );

  const walked = trees.map((tree) => walkForLinks(tree));
  const filesWalked = walked.reduce((total, result) => total + result.files, 0);
  const dirsWalked = walked.reduce((total, result) => total + result.dirs, 0);
  // CONTROL TWO. Two floors, both fixed rather than derived from the walk that just ran: on the
  // shipped npm shape these six trees hold 333 files in 21 subdirectories, so both clear by a wide
  // margin. They catch what the name list above cannot — EVERY tree present but unbuilt or empty,
  // and a walk that reads one level and never descends. Not ONE tree among several: emptying
  // plugins/src/prompts by itself leaves 317 of 333 files, which still clears a 100-file floor.
  // The paragraph at :222-224 states that limit correctly; this clause used to promise the
  // singular case and did not deliver it. An empty tree cannot hold a symlink, so the cost is
  // precision here rather than coverage. Which tree went missing is the name
  // list's job, not theirs; the two controls fail on different mistakes and neither subsumes the
  // other.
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
// contains a symlink at all. That is the property that matters, because a link inside a granted
// subtree is a read grant on its target whether or not the target happens to be granted too.
//
// ONE EXCEPTION, AND THE GRANT SET NAMES IT ITSELF. computeSharedTierGrants cannot narrow to
// packages on a layout where the resolver cannot be got through a per-package grant — a store-linked
// tree, or one reached through an alias — and there it falls back to granting a whole node_modules
// subtree and REPORTS that in runtimeAliasSubtrees. Such a subtree is a package manager's entire
// output and holds links by construction, so the strong property is not available for it and the
// escape property is what covers it. A grant set that does not report the field at all is one
// computed before the runtime grant was narrowed: nothing under runtimePaths is narrowed there, so
// all of it takes the fallback, and its first-party half is walked by the check above regardless.
//
// THE EXEMPTION IS DECIDED BY CONTAINMENT, NOT BY THE GRANT STRING, and that distinction is the
// whole point of this paragraph rather than a detail of it. On the fallback shape the per-package
// grants do not go away — `node_modules/adm-zip/*` sits in readPaths right beside `node_modules/*` —
// and on the store-linked layout that PROVOKED the fallback each of them realpaths into the store.
// Asking a set of raw grant strings whether it `has` the package grant then calls those store
// directories STRICT, and any link a package manager put inside one — `<pkg>/node_modules/.bin/…`,
// or a store-internal dependency edge — is reported as a finding although it resolves inside the
// same wide-granted node_modules and widens nothing. That is the identical false-positive class this
// check exists to remove, one layer down. So a root is exempt when its REALPATH lies inside the
// realpath of a subtree the grant set itself declared wide, and never because of how it is spelled.
check('nor in any other subtree the computed grant set names', () => {
  const grants = computeSharedTierGrants({ repoRoot: REPO_ROOT });

  // The subtrees granted WHOLE, resolved — containment below is decided against realpaths, so these
  // have to be realpaths too.
  const wideSubtrees = [];
  for (const granted of grants.runtimeAliasSubtrees ?? grants.runtimePaths) {
    if (!granted.endsWith(`${path.sep}*`)) continue; // A bare file grant opens no tree, so it exempts none.
    try {
      wideSubtrees.push(fs.realpathSync(granted.slice(0, -2)));
    } catch {
      continue; // Declared wide but not on disk: it grants nothing, so it exempts nothing.
    }
  }
  const insideWide = (real) => wideSubtrees.some((subtree) => real === subtree || real.startsWith(subtree + path.sep));

  // Deduplicated by realpath: a deployment reached through an alias is granted in both spellings of
  // the same directory, and walking it twice would double the file counts that guard this check.
  const roots = new Set();
  for (const granted of grants.readPaths) {
    if (!granted.endsWith(`${path.sep}*`)) continue; // A derived FILE grant opens no tree to walk.
    try {
      const real = fs.realpathSync(granted.slice(0, -2));
      if (!fs.statSync(real).isDirectory()) continue;
      roots.add(real);
    } catch {
      continue; // Granted but not on disk. addPath emits that deliberately; it reaches nothing.
    }
  }

  const strictRoots = [...roots].filter((real) => !insideWide(real));
  const wideRoots = [...roots].filter((real) => insideWide(real));
  const walkAll = (rootList) => {
    let files = 0;
    let dirs = 0;
    const links = [];
    for (const root of rootList) {
      const walked = walkForLinks(root);
      files += walked.files;
      dirs += walked.dirs;
      links.push(...walked.links);
    }
    return { links, files, dirs };
  };
  const strict = walkAll(strictRoots);
  const fallback = walkAll(wideRoots);

  // THE CONTROLS, AND EACH ONE GATES THE HALF IT IS PRINTED NEXT TO. That is a correction of a real
  // defect and not a tidying. The floors here used to accumulate over EVERY root, strict and wide
  // together, and were then asserted in front of the strict comparison — which made them unfailable
  // for the half they guarded on any shape that has a wide root, because node_modules alone is 7,283
  // files in 1,091 subdirectories. Measured: with the strict set forced empty the check printed `ok`
  // having walked no strict tree at all, and stayed `ok` with /etc/passwd symlinked into
  // plugins/src/prompts. A floor that gates a different collection than the assertion beside it
  // gates nothing.
  //
  //   (1) THE BUNDLE ROOTS MUST STILL BE IN THE STRICT SET, named independently from
  //       SHARED_TIER_PLUGINS. It counts nothing and demands specific trees by name, so it reddens
  //       saying which one stopped being watched. It cannot go vacuous WHILE THAT TIER LIST IS
  //       NON-EMPTY, and that qualifier is the fourth way out, measured rather than reasoned:
  //       empty SHARED_TIER_PLUGINS and this control demands nothing, so a link planted in a
  //       granted bundle root goes unseen HERE. What catches that is the sibling suite in the same
  //       group — test_sandbox_grants.js pins the tier list against the recorded self-containment
  //       measurement and reddens the moment it changes. Do not restate the guarantee without it.
  //       plugins/src/<name> is never a runtime path, so it is strict on every shape. It names all
  //       THREE ways a named tree leaves the strict walk — the grant set stops naming it, the wide
  //       exemption swallows it, or it is simply not on disk — and the third is why there is no
  //       existsSync guard in the filter below; see the comment there.
  //   (2) TWO FIXED FLOORS OVER THE STRICT WALK ONLY. `files` collapses when the strict set comes
  //       out empty or its trees are unbuilt; `dirs` when the recursion is lost, which no file
  //       floor catches reliably — the top level of the granted subtrees is 93 files on its own,
  //       seven short of a 100-file floor and over it on a tree with a few more. Neither floor can
  //       see ONE root of many go missing, and that is (1)'s job rather than a gap: measured, the
  //       five bundle roots are 132 files of this walk's 2,310, so all five could vanish and the
  //       floor would still clear on the remaining 2,178. The measured strict minimum across the
  //       three shapes is the un-narrowed one, 132 files in 10 subdirectories across the five
  //       bundle roots; the narrowed npm shape walks every granted subtree strictly (2,310 / 150)
  //       and the narrowed fallback shape walks dist-ts/src and the bundle roots (333 / 21).
  //   (3) THE SAME TWO FLOORS OVER THE WIDE WALK, when the grant set declared a wide subtree at all.
  //       Conditional on the SHAPE, never on the walk's own output: the narrowed npm shape reports
  //       runtimeAliasSubtrees empty and there is legitimately nothing to walk here, while every
  //       shape that does report one is reporting a package manager's whole output.
  //
  // The two halves also gate each other, which is why neither rests on a count alone. Break the
  // exemption OPEN so every root is called wide and (1) and (2) redden — that direction holds on
  // every shape, and it is the one worth quoting, because a widening exemption is how this walk
  // would actually go dormant. Break it SHUT so no root is exempt and the strict comparison reddens
  // on the twelve `.bin` shims npm installs by construction — but only on a shape that HAS a wide
  // subtree to break. On the shipped narrowed npm shape runtimeAliasSubtrees is already empty,
  // `insideWide` is already false for every root, and forcing it shut changes nothing and reddens
  // nothing. Verified in both directions on the un-narrowed shape and open on the fallback shape.
  const unwatched = SHARED_TIER_PLUGINS.map((name) => path.join(REPO_ROOT, 'plugins', 'src', name))
    .filter((root) => {
      // NO existsSync GUARD, AND ITS ABSENCE IS THE POINT. A guard here was measured letting four
      // of the five bundle roots be moved off disk with all seven checks still green: an absent
      // root contributed nothing to `unwatched`, the strict floor cleared on dist-ts/src plus the
      // nine package roots, and nothing named the tree that had stopped being walked. A bundle
      // root that is not on disk is not a shape this control tolerates — it is the third way this
      // walk goes dormant, alongside the grant set dropping a name and the wide exemption
      // swallowing one, and all three now redden here by name.
      let real;
      try {
        real = fs.realpathSync(root);
      } catch {
        return true;
      }
      return !strictRoots.includes(real);
    })
    .map((root) => path.relative(REPO_ROOT, root));
  assert.deepEqual(
    unwatched,
    [],
    'a bundle root the shared tier grants is not in the STRICT half of this walk, so the assertion ' +
      'below has stopped covering it. Either the grant set no longer names it, or the wide exemption ' +
      'grew until it swallowed it, or it is not on disk at all; all three are the finding, not a ' +
      `reason to lower the bar:\n  ${unwatched.join('\n  ')}`,
  );
  assert.ok(
    strict.files >= 100 && strict.dirs >= 5,
    `the STRICT half of this walk covered ${strictRoots.length} granted subtrees and passed ` +
      `${strict.files} files in ${strict.dirs} subdirectories. It is seeing nothing and would report ` +
      'no symlink whatever is on disk — check that the grant set names trees that exist, that the ' +
      'build ran, and that the wide exemption has not swallowed the strict set',
  );
  assert.ok(
    wideRoots.length === 0 || (fallback.files >= 100 && fallback.dirs >= 5),
    `the grant set declared ${wideSubtrees.length} subtree(s) granted WHOLE, but walking the ` +
      `${wideRoots.length} root(s) that fall inside them passed ${fallback.files} files in ` +
      `${fallback.dirs} subdirectories. A subtree granted whole is a package manager's entire ` +
      'output; seeing this little of it means the escape assertion below is reporting on nothing',
  );

  const found = strict.links.map(describeLink);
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
  const escaping = fallback.links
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
  // WHAT THIS FILTER EXEMPTS, SAID IN FULL, because the comment here used to justify only half of
  // it. The predicate drops every granted path whose repo-relative spelling begins `node_modules` —
  // not merely `node_modules` itself but `node_modules/zod` and every other per-package grant.
  //
  // `node_modules` itself is granted in BOTH forms on purpose (see the grants.ts header), so a
  // symlinked node_modules is expected. The per-package grants are exempt for a reason that was
  // measured rather than assumed: computeSharedTierGrants RESOLVES each package before granting it,
  // so a per-package path that is itself a symlink is a shape it reacts to. Built twice on this
  // tree — `node_modules/zod` and `node_modules/ajv` each moved out of the repository and symlinked
  // back — and both times grants.ts reported runtimeAliasSubtrees `['node_modules/*']` AND added the
  // resolved outside directory to readPaths in its own right. The target of such a link is granted
  // explicitly, so the reach is declared rather than hidden. On the narrowed shape the case cannot
  // arise at all: an aliased package is precisely what makes the narrowing fall back.
  //
  // SO IT IS NOT ASSERTED HERE, DELIBERATELY. A check that these links resolve inside some granted
  // root is green on every layout that can be built, which is an assertion with no control that
  // could fail it — house rule 3. If grants.ts ever stops granting the resolved path, this is the
  // line that has to grow teeth.
  const unexpected = suspect.filter((entry) => !entry.startsWith('node_modules'));
  assert.deepEqual(unexpected, [], `a granted path is itself a symlink:\n  ${unexpected.join('\n  ')}`);
});

if (failures > 0) {
  console.error(`FAIL test_sandbox_grant_reachability (${failures} check(s) failed)`);
  process.exit(1);
}
console.log('PASS test_sandbox_grant_reachability (lexical matching, the outward leak, and what holds it)');
