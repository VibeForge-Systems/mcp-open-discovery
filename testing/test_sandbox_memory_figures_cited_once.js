'use strict';

// The shared sandbox's memory figures are stated in ONE place, and every other site points at it.
//
// WHY THIS EXISTS, and why a prose fix alone would not have been one. The cost of the shared
// sandbox child is a single measured fact — `scripts/measure-sandbox-rss.js`, reproducible, in the
// table under "### Measured cost" in docs/PLUGIN_SANDBOXING.md. It was also RESTATED, in a source
// comment and in two design documents. Restating is not a style problem: when f7ed973 corrected the
// measurement it corrected the copies it happened to grep, and the ones it missed went on asserting
// the retired figures in the present tense. `src/plugins/plugin-tier-runtime.ts` was the worst of
// them, because a number in SOURCE is trusted more and re-read less than one in a design doc.
//
// So the repair was not "fix six numbers". It was: one cited home, pointers everywhere else. This
// suite is what makes that checkable, because prose is not a durable artefact and the next person
// to add a paragraph will reach for the number rather than the pointer.
//
// THREE THINGS ARE ASSERTED.
//   (a) No figure the canonical block states appears anywhere outside that block.
//   (b) No RETIRED figure — the pre-f7ed973 probe's 77.8 / 460 / 73.5 / 65.7 — appears in any .md
//       or .ts file. That is the merge bar for this work, written down so it outlives the branch.
//   (c) The block still states its own derived arithmetic, so (a) cannot be satisfied by gutting
//       the thing everyone points at.
//
// THE FORBIDDEN SET IS DERIVED, NOT HARDCODED. The table's figures are read out of the canonical
// block itself, so changing a measurement (re-run the script on a new Node) automatically changes
// what may not be restated. A hardcoded list would go stale in exactly the way this suite exists to
// prevent. The block's DERIVED figures — the arithmetic it does on its own rows — are hand-listed,
// but each one is asserted to still be PRESENT in the block, so a hand entry that stops being used
// fails loudly instead of quietly forbidding a string nobody writes.
//
// CONTROLS, because "no restatement was found" proves nothing on its own. Every direction here can
// pass by finding nothing, so each has something that would notice it going dormant:
//   (i)   the canonical block must be locatable at all;
//   (ii)  it must still contain SENTINEL_ROW and at least MIN_TABLE_FIGURES rows, so a gutted block
//         cannot empty the derived forbidden set and make every other check vacuous;
//   (iii) the tree walk must reach NAMED_FILES by name AND at least MIN_FILES_WALKED files, so a
//         walk that silently stopped matching cannot pass by scanning nothing;
//   (iv)  ARCHAEOLOGY_HOME must exist and must still contain the retired figure it is exempted for,
//         so the one exemption in (b) cannot rot into a hole that lets 73.5 back in generally.
//
// WHERE THE RETIRED FIGURES LIVE NOW, said out loud because it is a decision and not an accident.
// scripts/measure-sandbox-rss.js's header explains that the design's original probe did not load
// the MCP SDK, and names that probe's figure. That script is the artefact whose entire purpose is
// to stop the gap reopening, so it is the right home for the archaeology — and it is a .js file,
// which is why (b) is scoped to .md and .ts. This is the ONLY exemption, it is by explicit path,
// and control (iv) keeps it honest.
//
// WHAT THIS CANNOT SEE, stated rather than implied:
//   1. A restatement that drops the unit ("costs 87.6 for three tenants"). Every pattern is
//      anchored on ` MB` or the `x` of a ratio, because 0.6 and 4.9 are short enough to collide
//      with section numbers and unrelated prose otherwise — docs/PLUGIN_SANDBOX_TIER3_DESIGN.md
//      has a "### 4.9 Cell teardown" that must not redden this.
//   2. A PARAPHRASE ("about ninety megabytes"). Nothing here reads English.
//   3. A DIFFERENT, legitimate memory measurement. TIER3_DESIGN §Memory measures four separate
//      cells with `ps -o rss=` and states its own method; those figures are not the shared tier's
//      and are deliberately not in the forbidden set. Forbidding "all memory figures" would
//      pressure someone into deleting real evidence.
//   4. This file itself, which necessarily contains the strings it forbids and is exempted by path.
//
// A NOTE FOR WHOEVER TURNS THIS RED. If you are adding a figure: the fix is almost never to add an
// exemption. It is to point at docs/PLUGIN_SANDBOXING.md "### Measured cost" the way the other
// sites now do. If the measurement itself moved, re-run `node scripts/measure-sandbox-rss.js` and
// edit the table — the forbidden set follows it automatically.
//
// This reads files. It binds nothing, spawns nothing, touches no network, and runs no git.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

/** The one document that may state these numbers, and the markers that bound the part that may. */
const CANONICAL_DOC = path.join('docs', 'PLUGIN_SANDBOXING.md');
const BLOCK_START = '<!-- measured-figures: sandbox-rss -->';
const BLOCK_END = '<!-- end measured-figures: sandbox-rss -->';

/**
 * Control (ii). A row the block must still carry, and a floor on how many figures the table yields.
 * Without these, deleting the table would leave the derived forbidden set empty and every
 * outside-the-block assertion would pass against a document that no longer says anything.
 */
const SENTINEL_ROW = '261.1 MB';
const MIN_TABLE_FIGURES = 5;

/**
 * The arithmetic the block performs on its own rows. Hand-listed because it is derived rather than
 * tabulated — and asserted PRESENT in the block below, which is what stops a hand list from
 * decaying into a set of strings nobody writes any more.
 */
const DERIVED_FIGURES = ['0.6 MB', '88.8 MB', '435 MB', '2.98x', '4.9x'];

/**
 * The pre-f7ed973 probe's figures. A reader meets none of these as a live claim anywhere, which is
 * the point: they were retired, and every "it used to say X" that repeated them was one more copy
 * to keep in sync.
 */
const RETIRED_FIGURES = ['77.8 MB', '460 MB', '73.5 MB', '65.7 MB'];

/** The single legal home for the archaeology, and control (iv)'s subject. */
const ARCHAEOLOGY_HOME = path.join('scripts', 'measure-sandbox-rss.js');
const ARCHAEOLOGY_FIGURE = '73.5 MB';

/** This file necessarily contains every string it forbids. */
const SELF = path.join('testing', path.basename(__filename));

/**
 * Control (iii). Named because these are the files the restatements actually lived in: a walk that
 * stops reaching them has gone dormant, whatever else it found. MIN_FILES_WALKED is a hand-written
 * floor, independent of the walk, so it is not a count checked against the collection it came from.
 */
const NAMED_FILES = [
  CANONICAL_DOC,
  path.join('docs', 'PLUGIN_SANDBOX_DESIGN.md'),
  path.join('docs', 'PLUGIN_SANDBOX_TIER3_DESIGN.md'),
  path.join('src', 'plugins', 'plugin-tier-runtime.ts'),
  ARCHAEOLOGY_HOME,
];
const MIN_FILES_WALKED = 60;

/** Build output, dependencies, git internals, and other agents' checkouts of this same repository. */
const SKIP_DIRS = new Set(['node_modules', '.git', '.claude', 'dist', 'dist-ts', 'coverage', '.vibeforge']);
const EXTENSIONS = ['.md', '.ts', '.js'];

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

/**
 * A figure as a regular expression.
 *
 * The lookbehind is what keeps `87.0 MB` from matching inside `187.0 MB`, and the trailing `\b`
 * keeps `4.9x` from matching `4.9xyz`. Whitespace before the unit is flexible because a line wrap
 * can put a newline there.
 */
function figurePattern(figure) {
  const [number, unit] = figure.endsWith('x') ? [figure.slice(0, -1), 'x'] : [figure.replace(/ MB$/, ''), 'MB'];
  const escaped = number.replace(/\./g, '\\.');
  const separator = unit === 'MB' ? '\\s*' : '';
  return new RegExp(`(?<![\\d.])${escaped}${separator}${unit}\\b`);
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else if (entry.isFile() && EXTENSIONS.includes(path.extname(entry.name))) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

/** Every hit of `figure` in `text`, labelled `file:line` and naming WHICH figure was restated. */
function hitsIn(relPath, text, figure, pattern) {
  const found = [];
  text.split('\n').forEach((line, index) => {
    if (pattern.test(line)) found.push(`${relPath}:${index + 1} [${figure}] ${line.trim()}`);
  });
  return found;
}

function main() {
  // ---- Control (i): the canonical block exists and can be found. ----------------------------
  const canonicalText = fs.readFileSync(path.join(REPO_ROOT, CANONICAL_DOC), 'utf8');
  const startAt = canonicalText.indexOf(BLOCK_START);
  const endAt = canonicalText.indexOf(BLOCK_END);
  check('the canonical measured-figures block is present and bounded', () => {
    assert.ok(startAt !== -1, `${CANONICAL_DOC} no longer contains ${BLOCK_START}`);
    assert.ok(endAt !== -1, `${CANONICAL_DOC} no longer contains ${BLOCK_END}`);
    assert.ok(endAt > startAt, `${CANONICAL_DOC}'s measured-figures markers are inverted`);
  });
  if (startAt === -1 || endAt === -1 || endAt <= startAt) {
    console.error('FAIL test_sandbox_memory_figures_cited_once (canonical block unusable)');
    process.exit(1);
  }

  const block = canonicalText.slice(startAt, endAt + BLOCK_END.length);
  const outsideBlock = canonicalText.slice(0, startAt) + canonicalText.slice(endAt + BLOCK_END.length);

  // ---- Control (ii): the block was not gutted. ----------------------------------------------
  // Table rows read as: | some label | **87.6 MB** |
  const tableFigures = [...block.matchAll(/\|\s*\*\*(\d+\.\d+ MB)\*\*\s*\|/g)].map((match) => match[1]);
  check('the canonical block still carries its table', () => {
    assert.ok(
      block.includes(SENTINEL_ROW),
      `the block no longer contains "${SENTINEL_ROW}" — if the table was gutted, every "not restated ` +
        'elsewhere" assertion below would pass against a document that says nothing',
    );
    assert.ok(
      tableFigures.length >= MIN_TABLE_FIGURES,
      `only ${tableFigures.length} table figure(s) parsed out of the canonical block (floor is ` +
        `${MIN_TABLE_FIGURES}); either the table shrank or the row pattern in this suite stopped matching`,
    );
  });

  // ---- Control (ii, second half): the hand-listed derived figures are still used. ------------
  check('the canonical block still states its own derived arithmetic', () => {
    const absent = DERIVED_FIGURES.filter((figure) => !figurePattern(figure).test(block));
    assert.deepEqual(
      absent,
      [],
      `DERIVED_FIGURES lists ${absent.join(', ')}, which the canonical block no longer states — ` +
        'forbidding a figure nobody writes is a dormant check; update this list with the block',
    );
  });

  // ---- Control (iv): the one exemption still points at something real. ----------------------
  check('the archaeology still lives where the exemption says it does', () => {
    const homePath = path.join(REPO_ROOT, ARCHAEOLOGY_HOME);
    assert.ok(fs.existsSync(homePath), `${ARCHAEOLOGY_HOME} is gone — the retired figures now have no home at all`);
    const homeText = fs.readFileSync(homePath, 'utf8');
    assert.ok(
      figurePattern(ARCHAEOLOGY_FIGURE).test(homeText),
      `${ARCHAEOLOGY_HOME} no longer records ${ARCHAEOLOGY_FIGURE}. Either it moved (say where) or the ` +
        'exemption below is now a hole that lets the retired figure back in unnoticed',
    );
  });

  // ---- Control (iii): the walk is a live, independent enumeration. ---------------------------
  const walked = walk(REPO_ROOT).map((absolute) => path.relative(REPO_ROOT, absolute));
  check('the tree walk reaches the files the restatements lived in', () => {
    const missing = NAMED_FILES.filter((named) => !walked.includes(named));
    assert.deepEqual(missing, [], `the walk did not reach: ${missing.join(', ')}`);
    assert.ok(
      walked.length >= MIN_FILES_WALKED,
      `the walk found only ${walked.length} file(s), below the hand-written floor of ${MIN_FILES_WALKED} — ` +
        'a walk that scans nothing satisfies every check below by finding nothing',
    );
  });

  const sources = new Map();
  for (const relPath of walked) {
    sources.set(relPath, fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8'));
  }

  // ---- (a) Nothing the canonical block states is restated anywhere else. ---------------------
  check('no measured figure is restated outside the canonical block', () => {
    const restated = [];
    for (const figure of [...tableFigures, ...DERIVED_FIGURES]) {
      const pattern = figurePattern(figure);
      for (const [relPath, text] of sources) {
        if (relPath === SELF) continue;
        const body = relPath === CANONICAL_DOC ? outsideBlock : text;
        restated.push(...hitsIn(relPath, body, figure, pattern));
      }
    }
    assert.deepEqual(
      restated,
      [],
      "the shared sandbox's memory figures are stated outside docs/PLUGIN_SANDBOXING.md's " +
        `"### Measured cost" block:\n  ${restated.join('\n  ')}\n` +
        '  Point at that table instead of copying the number out of it — copying is what made the ' +
        'figures disagree in the first place.',
    );
  });

  // ---- (b) The retired figures are gone from every document and every source file. -----------
  check('no retired figure survives in a document or in source', () => {
    const survivors = [];
    for (const figure of RETIRED_FIGURES) {
      const pattern = figurePattern(figure);
      for (const [relPath, text] of sources) {
        if (relPath === SELF || relPath === ARCHAEOLOGY_HOME) continue;
        if (!['.md', '.ts'].includes(path.extname(relPath))) continue;
        survivors.push(...hitsIn(relPath, text, figure, pattern));
      }
    }
    assert.deepEqual(
      survivors,
      [],
      `retired sandbox memory figures (${RETIRED_FIGURES.join(', ')}) are still quoted:\n  ` +
        `${survivors.join('\n  ')}\n  These came from a probe that never loaded the MCP SDK. A reader ` +
        'meets none of them as a live claim; the only place they belong is the header of ' +
        `${ARCHAEOLOGY_HOME}.`,
    );
  });

  if (failures > 0) {
    console.error(`FAIL test_sandbox_memory_figures_cited_once (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log(
    `PASS test_sandbox_memory_figures_cited_once (${tableFigures.length} tabulated + ` +
      `${DERIVED_FIGURES.length} derived figure(s) held to one home, ${RETIRED_FIGURES.length} retired ` +
      `figure(s) barred, ${walked.length} file(s) scanned)`,
  );
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
