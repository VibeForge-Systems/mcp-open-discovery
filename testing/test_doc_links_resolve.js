'use strict';

// The FRONT DOOR's references still point at files that exist, and still point at the two
// documents that say what installing a plugin actually does.
//
// WHY THIS EXISTS. README.md and docs/QUICK_REFERENCE.md are the two pages a new operator reads
// before anything else, and both of them are prose: nothing compiles them, nothing runs them, and
// a rename three directories away turns a link into a 404 that no other check in this repository
// would notice. `docs/REPO_EXTRACTION_CHECKLIST.md` and `docs/LEGACY_ASSET_CURATION.md` were on
// the QUICK_REFERENCE read-first list for months; had either been moved during the extraction
// sweep that produced them, the list would have kept naming them and the merge bar would have
// stayed green.
//
// The second half is the part that matters more. The front door said nothing about plugin
// isolation at all — `grep -ciE 'sandbox|isolat|boundary|untrusted|co-tenant' README.md
// docs/QUICK_REFERENCE.md` returned 0 and 0 — while the Product Pitch sold "policy-aware packaged
// plugin loading". The repair was to state, in README's plugin section, that an installed plugin
// runs in the HOST PROCESS with no boundary, and to link the two documents that explain the tier
// model rather than restate it. Prose repairs decay. This file is what stops that particular
// repair from being quietly deleted or reworded into nothing.
//
// TWO INDEPENDENT SOURCES, WHICH IS THE WHOLE DESIGN. A link checker that derives everything from
// the document it is checking cannot fail usefully: break the extractor's regex and it finds zero
// links, resolves zero of them, and passes. So the requirement is written down on the OTHER side.
// REQUIRED_REFERENCES below is a hand-written list of targets each document must be found to
// reference; it is not derived from the documents, so a dormant extractor fails it by finding
// nothing, and a deleted link fails it by name. That list doubles as the enforcement of the front
// door's security pointers — the two entries that are load-bearing rather than incidental are
// SECURITY.md and docs/PLUGIN_SANDBOXING.md.
//
// Deliberately NOT asserted: a count of the references found. This repository has twice shipped a
// check that compared a count against the very collection it was computed from, which cannot fail.
// The hand list is the control instead.
//
// WHAT IT CANNOT SEE, said out loud:
//   1. ANCHORS. `docs/FOO.md#some-heading` is checked as far as `docs/FOO.md` existing. A heading
//      that was renamed still resolves here. Checking anchors needs a Markdown heading parser and
//      a slugging rule that matches GitHub's, and neither is worth it for two files.
//   2. EXTERNAL URLs. https:// targets are skipped — asserting them means network access, and no
//      suite in testing/ dials the internet.
//   3. FENCED CODE BLOCKS are stripped before extraction, so a path that appears only inside a
//      ```bash or ```text block is not checked. Those are example output, not references.
//   4. Non-`.md` inline code. `docker/compose.yml` and `dist-ts/` appear as code spans in
//      QUICK_REFERENCE; the second is gitignored build output that does not exist on a bare
//      checkout, so the code-span rule is restricted to documentation files (see DOC_SPAN below).
//      Markdown LINK targets are checked whatever their extension.
//
// A NOTE FOR WHOEVER TURNS THIS RED BY EDITING SECURITY.md. The QUOTED_SENTENCE check below is a
// three-way parity: the sentence is written here, and must appear both in SECURITY.md (where it is
// the authority) and in README.md (where it is quoted). Rewording it in SECURITY.md alone leaves
// README attributing a sentence to a document that no longer contains it, which is the failure
// this catches. The fix is to update all three, not to delete the check.
//
// This reads four files. It binds nothing, spawns nothing and touches no network.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');

/** The two front-door documents. Paths are repo-relative and are used as the failure labels. */
const DOCS = ['README.md', path.join('docs', 'QUICK_REFERENCE.md')];

/**
 * Targets each document must be found to reference, repo-root-relative.
 *
 * THE CONTROL. Written by hand on purpose: it is the independent enumeration that a broken
 * extractor cannot satisfy by finding nothing. SECURITY.md and docs/PLUGIN_SANDBOXING.md are here
 * because the front door pointing at them is the property being defended, not because they happen
 * to be linked today.
 */
const REQUIRED_REFERENCES = {
  'README.md': [
    'SECURITY.md',
    'docs/PLUGIN_SANDBOXING.md',
    'docs/QUICK_REFERENCE.md',
    'docs/ENVIRONMENT_VARIABLES.md',
    'CONTRIBUTING.md',
    'CHANGELOG.md',
  ],
  'docs/QUICK_REFERENCE.md': ['SECURITY.md', 'docs/PLUGIN_SANDBOXING.md'],
};

/**
 * README's plugin section, and what it must still say.
 *
 * `host process` is the merge-bar phrase: it is the one fact a reader of the Product Pitch does not
 * otherwise get. The two links are asserted here as well as in REQUIRED_REFERENCES because their
 * presence SOMEWHERE in the file is not the property — being reachable from the paragraph that
 * warns you is.
 */
const PLUGIN_SECTION_HEADING = '### How plugin code runs';
const PLUGIN_SECTION_PHRASES = ['host process'];
const PLUGIN_SECTION_LINKS = ['SECURITY.md', 'docs/PLUGIN_SANDBOXING.md'];

/** SECURITY.md's sentence, quoted verbatim by README. See the header note. */
const QUOTED_SENTENCE = "Installing a plugin is equivalent to running its code as the server's user account.";

/** A code span is treated as a documentation reference only if it names a doc file. */
const DOC_SPAN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.(?:md|mmd)$/;

function read(relative) {
  return fs.readFileSync(path.join(REPO, relative), 'utf8');
}

/** Blank out fenced code blocks so their contents are not mistaken for references. */
function stripFences(text) {
  let fenced = false;
  return text
    .split('\n')
    .map((line) => {
      if (/^\s*```/.test(line)) {
        fenced = !fenced;
        return '';
      }
      return fenced ? '' : line;
    })
    .join('\n');
}

/** Absolute URLs, mail links and bare anchors are out of scope — see the header. */
function isExternal(target) {
  return /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//') || target.startsWith('#');
}

/**
 * Every relative reference in one document, as {target, raw, kind}.
 *
 * `target` is normalised to repo-root-relative so both the existence check and the hand list
 * compare the same shape. Markdown link targets resolve against the DOCUMENT's directory, which is
 * how Markdown itself resolves them; code spans resolve against the repo root, which is how both
 * files actually write them (`docs/ENVIRONMENT_VARIABLES.md` appears inside docs/).
 */
function referencesIn(docPath, text) {
  const body = stripFences(text);
  const docDir = path.dirname(docPath);
  const found = [];

  const add = (raw, kind, base) => {
    if (isExternal(raw)) return;
    const withoutAnchor = raw.split('#')[0].trim();
    if (withoutAnchor === '') return;
    const rooted = withoutAnchor.startsWith('/')
      ? withoutAnchor.slice(1)
      : path.posix.join(base === '.' ? '' : base, withoutAnchor);
    found.push({ target: path.posix.normalize(rooted), raw, kind });
  };

  // Inline links: [text](target "optional title")
  for (const m of body.matchAll(/\[[^\]\n]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    add(m[1], 'link', docDir);
  }
  // Reference definitions: [label]: target
  for (const m of body.matchAll(/^\s{0,3}\[[^\]\n]+\]:\s*(\S+)/gm)) {
    add(m[1], 'link-definition', docDir);
  }
  // Code spans that name a documentation file: `docs/FOO.md`
  for (const m of body.matchAll(/`([^`\n]+)`/g)) {
    const span = m[1].trim();
    if (DOC_SPAN.test(span)) add(span, 'code-span', '.');
  }

  return found;
}

/** The text between README's plugin heading and the next top-level section. */
function pluginSection(readme) {
  const start = readme.indexOf(PLUGIN_SECTION_HEADING);
  assert.notEqual(
    start,
    -1,
    `README.md no longer has a "${PLUGIN_SECTION_HEADING}" section — the front door's statement ` +
      'that an installed plugin runs in the host process has been removed or renamed',
  );
  const rest = readme.slice(start + PLUGIN_SECTION_HEADING.length);
  const end = rest.search(/^## /m);
  return rest.slice(0, end === -1 ? undefined : end);
}

function main() {
  let checked = 0;

  for (const docPath of DOCS) {
    const text = read(docPath);
    const refs = referencesIn(docPath, text);

    // (a) Every relative reference resolves to something that exists.
    const broken = refs
      .filter((ref) => !fs.existsSync(path.join(REPO, ref.target)))
      .map((ref) => `${docPath}: \`${ref.raw}\` (${ref.kind}) -> ${ref.target} does not exist`);
    assert.deepEqual(broken, [], `broken references in the front-door docs:\n  ${broken.join('\n  ')}`);
    checked += refs.length;

    // (b) THE CONTROL. Required targets are named independently of the document, so an extractor
    //     that has gone dormant fails here instead of passing with nothing to check.
    const seen = new Set(refs.map((ref) => ref.target));
    const missing = REQUIRED_REFERENCES[docPath].filter((target) => !seen.has(target));
    assert.deepEqual(
      missing,
      [],
      `${docPath} no longer references: ${missing.join(', ')} ` +
        `(found ${refs.length} references; if that number is 0 the extractor is broken, not the doc)`,
    );
  }

  // (c) README's plugin section still says the thing, and still routes the reader to both
  //     documents that explain it.
  const readme = read('README.md');
  const section = pluginSection(readme);
  for (const phrase of PLUGIN_SECTION_PHRASES) {
    assert.ok(
      section.includes(phrase),
      `README's "${PLUGIN_SECTION_HEADING}" section no longer contains "${phrase}" — a reader is ` +
        'again not told where an installed plugin actually runs',
    );
  }
  for (const link of PLUGIN_SECTION_LINKS) {
    assert.ok(section.includes(`(${link})`), `README's "${PLUGIN_SECTION_HEADING}" section no longer links ${link}`);
  }

  // (d) The quoted sentence is still SECURITY.md's, not a paraphrase README invented.
  assert.ok(
    read('SECURITY.md').includes(QUOTED_SENTENCE),
    `SECURITY.md no longer contains the sentence README quotes from it: "${QUOTED_SENTENCE}" — ` +
      'update README.md, SECURITY.md and this file together',
  );
  assert.ok(readme.includes(QUOTED_SENTENCE), `README.md no longer quotes SECURITY.md's "${QUOTED_SENTENCE}"`);

  console.log(
    `PASS test_doc_links_resolve (${checked} references resolved across ${DOCS.length} docs, ` +
      `${Object.values(REQUIRED_REFERENCES).flat().length} required targets present)`,
  );
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
