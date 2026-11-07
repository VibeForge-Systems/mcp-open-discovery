'use strict';

// A PARAGRAPH THAT THREE DOCUMENTS PROMISE TO CARRY VERBATIM, HELD TO THAT PROMISE.
//
// docs/PLUGIN_SANDBOX_DESIGN.md §9 is the binding contract for the shared sandbox tier, and it
// declares that its co-tenant-isolation paragraph is replicated into SECURITY.md and
// docs/PLUGIN_SANDBOXING.md. Before this suite existed all three had diverged, and TWO of them had
// drifted into being FALSE in the PRESENT TENSE: DESIGN said untrusted plugins "get their own
// process" (6b62b96:docs/PLUGIN_SANDBOX_DESIGN.md:782), and PLUGIN_SANDBOXING.md said "the design
// gives untrusted plugins their own process" (6b62b96:docs/PLUGIN_SANDBOXING.md:433-434).
// SECURITY.md was the only correct copy — "untrusted plugins are specified to get their own
// process" (6b62b96:SECURITY.md:277). So a reader who followed
// 6b62b96:docs/PLUGIN_SANDBOX_TIER3_DESIGN.md:9 to the binding
// contract got the wrong answer, a second copy agreed with it, and nothing anywhere reddened.
// Agreement between copies is not the property worth checking; agreement with the SOURCE is.
//
// WHAT IS KEYED ON WHAT, and why it is not a hardcoded triple:
//
//   - the SOURCE is DESIGN, because that is the document the others cite as binding;
//   - the TARGETS come from DESIGN's own declaration line ("**Replicated verbatim** into: ..."),
//     so adding a fourth copy is one edit to the doc that already claims to own the paragraph and
//     the new copy is gated from that commit onward. Nothing here lists SECURITY.md by name;
//   - the BLOCK BOUNDS come from markers in the files themselves, so the surrounding prose in each
//     document is free to differ, which is the only way three documents with three different jobs
//     can carry one paragraph without one of them being made unreadable.
//
// IT FAILS FROM BOTH DIRECTIONS, because a one-directional check on a declaration is a check on
// whoever remembered to update the declaration:
//
//   - a declared file whose copy has drifted fails, NAMING the file and the first line that moved;
//   - a declared file that carries no copy at all fails;
//   - a file that carries the markers WITHOUT being declared fails, so a fourth copy cannot be
//     added quietly and left ungated. That direction is the one that needs an independent
//     enumeration, so it comes from walking the tree for the markers rather than from the
//     declaration that is being checked.
//
// THE CONTROLS. Every assertion below is over content this file did not compute for itself, and
// three things are checked only to notice this suite going dormant: the source block must be found
// at all; EVERY block must still contain ITS OWN sentinel sentence, in the source and in each copy
// (an emptied block must not trivially match an emptied copy, and a block that still carries its
// sentence must not vouch for a sibling that was emptied); and the tree walk must have reached the
// source document itself (a walk that silently stopped matching would otherwise make the
// "undeclared copy" direction vacuous).
//
// BINDS NOTHING, SPAWNS NOTHING: it reads markdown.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

// The document that OWNS the paragraph and declares who else carries it.
const SOURCE_DOC = path.join('docs', 'PLUGIN_SANDBOX_DESIGN.md');

// The marker convention. Uniform across every file so the block bounds are a property of the
// files, not of a table in here.
const START = (id) => `<!-- replicated-block: ${id} -->`;
const END = (id) => `<!-- end replicated-block: ${id} -->`;
const BLOCK_RE = /<!-- replicated-block: ([a-z0-9-]+) -->([\s\S]*?)<!-- end replicated-block: \1 -->/g;

// The declaration, as it reads in the source document:
//   **Replicated verbatim** into: `SECURITY.md`, `docs/PLUGIN_SANDBOXING.md`
const DECLARATION_RE = /^\*\*Replicated verbatim\*\* into:\s*(.+)$/gm;

// One sentence each block must still contain, KEYED BY BLOCK ID. Not a copy of the paragraph — one
// phrase per block, so that gutting a block cannot make every comparison pass against an equally
// gutted copy.
//
// Keyed, and required below to be EXHAUSTIVE, because a single scalar sentinel graded the FILE
// rather than the BLOCK. With one phrase and an "is it carried anywhere" test, a surviving block
// vouched for an emptied one: 'datadir-refusal' could be deleted from the source AND from every
// declared copy in the same commit with this suite still fully green, because the co-tenant
// paragraph still contained the one hardcoded phrase. A third block added later gets the same
// treatment as these two — CONTROL 2 fails until it is named here — which is what makes this a rule
// rather than a patch for today's two blocks.
const SENTINELS = new Map([
  ['co-tenant-isolation', 'Co-tenants in the shared sandbox are not isolated from each other'],
  ['datadir-refusal', 'a missing write grant is not the reason'],
]);

// Where a replica may live. Markdown only, and never inside a build output, a dependency tree, or
// another agent's worktree checkout of this same repository.
const SKIP_DIRS = new Set(['node_modules', '.git', '.claude', 'dist', 'dist-ts', 'coverage', '.vibeforge']);

let failures = 0;
function check(label, body) {
  try {
    body();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}`);
    console.error(`       ${error.message}`);
  }
}

function markdownFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      markdownFiles(path.join(dir, entry.name), out);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

/** Every marked block in one document, by id. Outer whitespace trimmed; nothing else touched. */
function blocksIn(text) {
  const found = new Map();
  BLOCK_RE.lastIndex = 0;
  let match;
  while ((match = BLOCK_RE.exec(text)) !== null) {
    found.set(match[1], { body: match[2].trim(), endIndex: match.index + match[0].length });
  }
  return found;
}

/** Backticked repo-relative paths on one declaration line, in order. */
function declaredPaths(line) {
  return [...line.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
}

/**
 * Pair each declaration with the block it follows.
 *
 * The declaration carries no id — it is prose a human reads directly under the paragraph it is
 * about — so the pairing is positional: a declaration belongs to the nearest marked block that
 * ENDS above it. A declaration with no block above it is an error rather than an ignored line.
 */
function pairDeclarations(text, blocks) {
  const byId = new Map();
  DECLARATION_RE.lastIndex = 0;
  let match;
  while ((match = DECLARATION_RE.exec(text)) !== null) {
    const at = match.index;
    let owner = null;
    for (const [id, block] of blocks) {
      if (block.endIndex <= at && (owner === null || block.endIndex > blocks.get(owner).endIndex)) {
        owner = id;
      }
    }
    assert.ok(
      owner !== null,
      `${SOURCE_DOC} has a "Replicated verbatim into:" line with no replicated block above it: ${match[0]}`,
    );
    assert.ok(
      !byId.has(owner),
      `${SOURCE_DOC} declares replication twice for block '${owner}'; one declaration per block.`,
    );
    byId.set(owner, { paths: declaredPaths(match[1]), line: match[0] });
  }
  return byId;
}

/** The first line where two copies of a block differ, 1-indexed within the block. */
function firstDifference(expected, actual) {
  const left = expected.split('\n');
  const right = actual.split('\n');
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    if (left[index] !== right[index]) {
      return {
        line: index + 1,
        expected: left[index] === undefined ? '<end of block>' : left[index],
        actual: right[index] === undefined ? '<end of block>' : right[index],
      };
    }
  }
  return null;
}

function main() {
  const sourcePath = path.join(REPO_ROOT, SOURCE_DOC);
  const sourceText = fs.readFileSync(sourcePath, 'utf8');
  const sourceBlocks = blocksIn(sourceText);

  // CONTROL 1 — the marker convention still exists in the document that owns it. If the markers are
  // renamed and this constant is not, every loop below iterates over nothing and reports success.
  check('the source document still carries at least one replicated block', () => {
    assert.ok(
      sourceBlocks.size > 0,
      `${SOURCE_DOC} carries no "${START('<id>')}" marker. Either the paragraph was un-replicated ` +
        '(say so, and delete this suite) or the marker convention changed and this suite is now blind.',
    );
  });
  if (failures > 0) {
    console.error('\ntest_doc_replica_parity: FAIL (the source document is not the shape this suite reads)');
    process.exit(1);
  }

  // CONTROL 2 — EVERY block still says the thing IT exists to say. Two empty blocks compare equal,
  // so byte-identity alone cannot tell a replicated paragraph from a replicated absence. Per block
  // id, in three parts: the map covers every block, every block matches its phrase, and no entry
  // outlives its block.
  check('every replicated block in the source is named in SENTINELS', () => {
    const unnamed = [...sourceBlocks.keys()].filter((id) => !SENTINELS.has(id)).sort();
    assert.deepEqual(
      unnamed,
      [],
      `these blocks in ${SOURCE_DOC} have no entry in the SENTINELS map of ` +
        `testing/test_doc_replica_parity.js: ${unnamed.join(', ')}. Until each is named there it ` +
        'could be emptied in the source AND in every declared copy at once with every comparison ' +
        'below still passing. Add one short phrase from the block — one that would not survive the ' +
        'block being gutted or rewritten to mean something else.',
    );
  });

  check('every replicated block in the source still carries its own sentinel sentence', () => {
    const gutted = [...sourceBlocks]
      .filter(([id, block]) => SENTINELS.has(id) && !block.body.includes(SENTINELS.get(id)))
      .map(([id]) => `${id} (missing: "${SENTINELS.get(id)}")`)
      .sort();
    assert.deepEqual(
      gutted,
      [],
      `these blocks in ${SOURCE_DOC} no longer contain their own sentinel sentence: ` +
        `${gutted.join('; ')}. A gutted block would compare equal against equally gutted copies, so ` +
        'this suite refuses to grade one. If the paragraph was rewritten on purpose, update its ' +
        'SENTINELS entry in the same commit.',
    );
  });

  check('every SENTINELS entry names a block the source still carries', () => {
    const orphaned = [...SENTINELS.keys()].filter((id) => !sourceBlocks.has(id)).sort();
    assert.deepEqual(
      orphaned,
      [],
      `SENTINELS in testing/test_doc_replica_parity.js names blocks that ${SOURCE_DOC} does not ` +
        `carry: ${orphaned.join(', ')}. Either the block was renamed, and the entry now guards ` +
        'nothing — rename it — or it was deleted, and the entry should go with it.',
    );
  });

  const declarations = pairDeclarations(sourceText, sourceBlocks);

  check('every replicated block in the source declares where it is replicated to', () => {
    const undeclared = [...sourceBlocks.keys()].filter((id) => !declarations.has(id)).sort();
    assert.deepEqual(
      undeclared,
      [],
      `these blocks in ${SOURCE_DOC} carry replica markers but no "**Replicated verbatim** into:" ` +
        `line beneath them, so nothing states where their copies live: ${undeclared.join(', ')}`,
    );
  });

  // The comparison itself, driven by the declaration.
  for (const [id, declaration] of declarations) {
    const expected = sourceBlocks.get(id).body;

    check(`block '${id}' declares at least one replica`, () => {
      assert.ok(declaration.paths.length > 0, `the declaration for '${id}' names no file: ${declaration.line}`);
    });

    for (const relative of declaration.paths) {
      const target = path.join(REPO_ROOT, relative);
      const exists = fs.existsSync(target);
      const copy = exists ? blocksIn(fs.readFileSync(target, 'utf8')).get(id) : undefined;

      check(`block '${id}' is present in ${relative}`, () => {
        assert.ok(exists, `${SOURCE_DOC} declares '${id}' replicated into ${relative}, which does not exist`);
        assert.ok(
          copy,
          `${relative} is declared as a replica of '${id}' but carries no "${START(id)}" / "${END(id)}" ` +
            'block. Either paste the block in with its markers, or drop the file from the declaration in ' +
            `${SOURCE_DOC}.`,
        );
      });
      // Nothing further can be said about a copy that is not there, and the check above already
      // named why. Cascading a diff failure onto it would only bury the message that matters.
      if (!copy) continue;

      // The sentinel again, in the COPY. Byte-identity against a source that carries the sentence
      // implies this — but only for as long as the diff below actually works, and a control that
      // leans on the thing it is controlling is not one. This is the assertion that reddens when a
      // block is emptied in the source and in every copy at once, which byte-identity cannot see.
      // Skipped when the id has no entry: the first CONTROL 2 check has already failed for that.
      if (SENTINELS.has(id)) {
        check(`block '${id}' still carries its sentinel sentence in ${relative}`, () => {
          assert.ok(
            copy.body.includes(SENTINELS.get(id)),
            `THE COPY IN ${relative} no longer contains the sentinel sentence for block '${id}': ` +
              `"${SENTINELS.get(id)}". The paragraph was emptied or rewritten here. If that was ` +
              `deliberate it belongs in ${SOURCE_DOC} FIRST, with its SENTINELS entry updated in ` +
              'the same commit, and is then pasted out.',
          );
        });
      }

      check(`block '${id}' is byte-identical in ${relative}`, () => {
        const difference = firstDifference(expected, copy.body);
        assert.equal(
          difference,
          null,
          difference === null
            ? ''
            : `THE COPY IN ${relative} HAS DIVERGED from ${SOURCE_DOC} at line ${difference.line} of the ` +
                `block.\n         ${SOURCE_DOC} has: ${difference.expected}\n         ${relative} has: ` +
                `${difference.actual}\n       Fix the copy that is wrong, not whichever is easier to edit — ` +
                `${SOURCE_DOC} is the binding contract, so a change of substance belongs there FIRST and is ` +
                'then pasted out.',
        );
      });
    }
  }

  // The other direction, from an independent enumeration: the tree itself.
  const scanned = markdownFiles(REPO_ROOT);
  const carriers = new Map();
  for (const file of scanned) {
    for (const id of blocksIn(fs.readFileSync(file, 'utf8')).keys()) {
      const relative = path.relative(REPO_ROOT, file).split(path.sep).join('/');
      if (!carriers.has(id)) carriers.set(id, new Set());
      carriers.get(id).add(relative);
    }
  }

  // CONTROL 3 — the walk reached the document the declaration comes from. If it did not, the
  // set comparison below is comparing the declaration against an empty scan and cannot fail.
  check('the tree walk reaches the source document', () => {
    const sourceRelative = SOURCE_DOC.split(path.sep).join('/');
    const reached = scanned.map((file) => path.relative(REPO_ROOT, file).split(path.sep).join('/'));
    assert.ok(
      reached.includes(sourceRelative),
      `the markdown walk did not reach ${sourceRelative}, so its "no undeclared copies" check below ` +
        'would pass against an empty scan',
    );
  });

  for (const [id, declaration] of declarations) {
    check(`no undeclared copy of block '${id}' exists anywhere in the tree`, () => {
      const sourceRelative = SOURCE_DOC.split(path.sep).join('/');
      const allowed = new Set([sourceRelative, ...declaration.paths.map((p) => p.split(path.sep).join('/'))]);
      const undeclared = [...(carriers.get(id) ?? [])].filter((file) => !allowed.has(file)).sort();
      assert.deepEqual(
        undeclared,
        [],
        `these files carry the '${id}' block but are not named on the declaration in ${SOURCE_DOC}, so ` +
          `nothing was checking them: ${undeclared.join(', ')}. Add them to that line — one edit brings a ` +
          'fourth copy under this gate.',
      );
    });
  }

  if (failures > 0) {
    console.error(`\ntest_doc_replica_parity: FAIL (${failures} check(s))`);
    process.exit(1);
  }
  const replicaCount = [...declarations.values()].reduce((total, entry) => total + entry.paths.length, 0);
  console.log(
    `PASS test_doc_replica_parity (${declarations.size} declared block(s), ${replicaCount} replica(s), ` +
      `${scanned.length} markdown file(s) scanned)`,
  );
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
