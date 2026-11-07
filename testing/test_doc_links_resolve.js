'use strict';

// Every relative link in every live Markdown file resolves, anchors included; the documentation
// indexes list every live doc; and the FRONT DOOR still points at the two documents that say what
// installing a plugin does.
//
// WHY THIS EXISTS. Nothing compiles or runs documentation, so a rename in one directory turns a
// link in another into a 404 that no other check notices. Every live page gets the same mechanical
// guarantee: each relative link and each #anchor it uses lands, and the index a reader starts from
// lists it. README.md and docs/QUICK_REFERENCE.md, the two pages a new operator reads first, carry
// extra, named requirements.
//
// The front-door requirement that matters most: README's "How plugin code runs" section states
// that an installed plugin runs in the HOST PROCESS with no boundary, and links SECURITY.md and
// docs/PLUGIN_SANDBOXING.md, which explain the tier model rather than restate it. This file keeps
// that statement and those links from being removed or reworded into nothing.
//
// WHAT IS WALKED. Every *.md file under the repository root, found by walking the filesystem and
// leaving out every path git ignores (one `git ls-files --others --ignored --exclude-standard
// --directory`, run with the variables that locate a repository removed, so a hook's GIT_DIR cannot
// point it elsewhere). A page that is not committed yet is covered. A page git ignores is not
// walked, is required by no index, and counts as missing when a live page links to it, because it
// never reaches the pushed tree. A root with no .git (a copy or an export) has no ignore rules, and
// every file on disk counts. Also skipped:
//   - .git and node_modules, at any depth;
//   - dist-ts, coverage, data and .claude at the root: build output, local runtime data and agent
//     worktrees. None of them is documentation, and none exists on a fresh checkout;
//   - plugins/: plugin bundle sources. Their Markdown ships inside signed, hashed bundles and
//     changes only with a bundle rebuild, so it is out of scope for a documentation check;
//   - docs/archive/, except its index docs/archive/README.md. Archived records are frozen as they
//     last stood; their own links are not maintained and are not checked. A live page that links
//     INTO the archive is still checked, anchors included.
// .github/ is walked. Its issue and pull request templates are rendered inside an issue or pull
// request body, where a relative link resolves against that page's URL rather than the file, so a
// template may carry absolute URLs only.
//
// WHAT COUNTS AS A LINK. Inline links and images, [text](target "title") and [text](<target>);
// reference definitions, [id]: target; and href= and src= attributes on HTML tags. Ignored:
//   - YAML front matter;
//   - fenced code blocks. A fence opens only within three columns of the margin, or of the content
//     of the list item it sits in, so a ``` line inside an indented code block opens nothing;
//   - inline code spans. A span closes within its own block: one heading line, one table row, or
//     a paragraph, which ends at a blank line or at a line that starts a list item, a heading, a
//     table row or a block quote;
//   - HTML comments. A <!-- that starts a line runs to the next --> or to the end of the file, as
//     an HTML block does; one later in a line is a comment only if --> follows in the same block,
//     and is otherwise literal text.
// Targets with a URI scheme (https:, mailto:, tel: ...) and protocol-relative // targets are
// skipped. A target resolves against the linking file's directory, or against the repository root
// when it starts with /, after ?query is dropped and the path is percent-decoded. It must exist
// with that exact letter case, because GitHub is case-sensitive even where the local filesystem is
// not. A target inside node_modules/, a dist/ build directory, or the root's dist-ts/, coverage/,
// data/ or .claude/ fails even though it exists here: it exists only on the machine that built or
// ran the tree.
//
// ANCHORS. For target.md#frag, and for #frag within a .md file, frag must equal a heading slug or
// an explicit id="..." (any tag) or <a name="..."> in that file. The slug is GitHub's
// (github-slugger): the heading's rendered text, with code-span contents and link text kept and
// images, HTML tags and emphasis markers dropped and a few character entities decoded, is
// lowercased; every character that is not alphabetic (Unicode's Alphabetic property: letters,
// letter numbers such as Ⅳ, and the circled letters), a mark, a decimal digit, connector
// punctuation, a space or a hyphen is removed; and each space becomes a hyphen. A repeated slug
// gets -1, -2, ... in document order. ATX headings (also directly after a list item's marker or a
// block quote's >), setext headings and raw <h1>-<h6> elements count, in document order. Headings
// inside fenced code, HTML comments, HTML blocks and front matter do not.
//
// INDEX COVERAGE. docs/README.md must link every walked docs/**/*.md other than itself, the
// individual ADRs and the archive index (so docs/adr/README.md is required), every *.json under
// docs/ outside the archive, and the root policy files in ROOT_POLICY_DOCS, each of them exactly
// once. docs/archive/README.md is neither required nor forbidden there: the index lists live
// pages, and the archive holds records. docs/adr/README.md must link every docs/adr/*.md, and
// docs/archive/README.md every file in docs/archive/. The expectation comes from the filesystem,
// not from the index, so a page added without an index entry fails here.
//
// TWO INDEPENDENT SOURCES, WHICH IS THE WHOLE DESIGN. A link checker that derives everything from
// the document it is checking cannot fail usefully: break the extractor and it finds zero links,
// resolves zero of them, and passes. So each requirement is written down on the OTHER side:
//   - REQUIRED_REFERENCES is a hand-written list of targets each front-door document must be found
//     to reference. A dormant extractor fails it by finding nothing, and a deleted link fails it by
//     name. It doubles as the enforcement of the front door's security pointers; the two entries
//     that are load-bearing rather than incidental are SECURITY.md and docs/PLUGIN_SANDBOXING.md.
//   - Existence and index coverage are checked against the filesystem, which the documents do not
//     describe. MUST_WALK names files the walk has to find, so a walk that silently finds nothing
//     fails by name instead of checking nothing. With git in use, node_modules/ (ignored, and
//     present wherever the merge bar runs) must be reported ignored and be invisible to the tree,
//     so ignore rules that have stopped applying fail by name.
//   - The coverage computation has two controls of its own. MUST_INDEX names files each index is
//     required to link, so a coverage check that has stopped expecting anything fails by name; and
//     INDEX_FIXTURE is a miniature repository with an unindexed page, ADR and archived file, a page
//     listed twice and an ignored page, and the exact gaps expected in it.
//   - An anchor's expectation does come from a document (the target's headings), so the controls
//     for anchors are written here: FIXTURE is a miniature repository held in this file, with links
//     of every kind, links that must be ignored and broken ones, and the verdict expected for each;
//     SLUG_CASES pins heading texts to the slugs github-slugger gives them; and ANCHORED_LINKS
//     names real anchored links that must be found and verified, so anchor checking that has
//     stopped running fails by name.
//   - INDEX_MIN_LINKS is a hand-set floor on the links each index yields.
//
// Deliberately NOT asserted: a count of the links found. A count compared against the collection
// it was computed from cannot fail. The hand lists and the fixtures are the control instead.
//
// WHAT IT CANNOT SEE, said out loud:
//   1. EXTERNAL URLs. https:// targets are skipped. Asserting them means network access, and no
//      suite in testing/ dials the internet.
//   2. ANCHORS OUTSIDE MARKDOWN. A fragment on a target that is not a .md file (a JSON pointer, a
//      #L line link on source) is not checked; the target's existence is.
//   3. MARKDOWN THIS FILE DOES NOT PARSE. The scanner is not a full CommonMark parser. Some of its
//      gaps fail loudly: indented (four-space) code blocks and HTML blocks are read as prose, so a
//      broken link-shaped string inside one fails although GitHub renders it as text; a fence
//      inside a block quote is not recognised, with the same effect; and a heading inside a nested
//      list item, or a setext heading inside any list item, gets no anchor here, so a link to it
//      fails. Others can pass quietly: heading text that uses syntax beyond the rules above (an
//      HTML entity outside NAMED_ENTITIES, emphasis that starts inside a word) can slug
//      differently from GitHub, and an HTML block inside a list item or a block quote is not
//      recognised, so an ATX line inside it still gets an anchor here. A reference link [text][id]
//      whose id has no definition is not reported, because GitHub renders it as plain text.
//   4. CODE SPANS. Only the two front-door documents have their code spans checked, and only spans
//      that name a documentation file (see DOC_SPAN): `dist-ts/` appears as a code span in
//      QUICK_REFERENCE and is gitignored build output. Elsewhere a path written in backticks is not
//      a link and is not checked.
//   5. NON-MARKDOWN FILES. Doc paths cited in source comments, scripts and compose files are not
//      checked here.
//   6. THE WORKING TREE, NOT THE COMMIT. Existence is checked on disk, less what git ignores, so a
//      target that is neither ignored nor committed yet passes here and is missing from the pushed
//      tree until it is committed.
//   7. PLACEMENT. Index coverage asks that each page be linked from its index, and from
//      docs/README.md exactly once, not that it is listed under the right reader.
//
// ROOT OVERRIDE. `node testing/test_doc_links_resolve.js --root <dir>` checks the tree at <dir>
// instead of the repository this file sits in. It exists so the checks can be shown to fail on a
// mutated copy without editing a tracked file. Without it, the root is the directory above
// testing/.
//
// A NOTE FOR WHOEVER TURNS THIS RED BY EDITING SECURITY.md. The QUOTED_SENTENCE check below is a
// three-way parity: the sentence is written here, and must appear both in SECURITY.md (where it is
// the authority) and in README.md (where it is quoted). Rewording it in SECURITY.md alone leaves
// README attributing a sentence to a document that no longer contains it, which is the failure
// this catches. The fix is to update all three, not to delete the check.
//
// This reads every walked file and every Markdown file an anchored link points into, lists
// directories, and runs `git ls-files` once when the root has a .git. It binds nothing and touches
// no network.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const REPO = rootFromArgs(process.argv.slice(2));

/** The two front-door documents. Paths are repo-relative POSIX and are used as failure labels. */
const DOCS = ['README.md', 'docs/QUICK_REFERENCE.md'];

/**
 * Targets each front-door document must be found to reference, repo-root-relative.
 *
 * THE CONTROL. Written by hand on purpose: it is the independent enumeration that a broken
 * extractor cannot satisfy by finding nothing. SECURITY.md and docs/PLUGIN_SANDBOXING.md are here
 * because the front door pointing at them is the property being defended, not because they happen
 * to be linked today. README's documentation section hands the reader to the index, and its quick
 * start to the install and client pages, so docs/README.md, docs/INSTALL.md and docs/CLIENTS.md are
 * required for the same reason.
 */
const REQUIRED_REFERENCES = {
  'README.md': [
    'SECURITY.md',
    'docs/PLUGIN_SANDBOXING.md',
    'docs/QUICK_REFERENCE.md',
    'docs/ENVIRONMENT_VARIABLES.md',
    'docs/README.md',
    'docs/INSTALL.md',
    'docs/CLIENTS.md',
    'CONTRIBUTING.md',
    'CHANGELOG.md',
  ],
  'docs/QUICK_REFERENCE.md': ['SECURITY.md', 'docs/PLUGIN_SANDBOXING.md'],
};

/**
 * README's plugin section, and what it must still say.
 *
 * `host process` is the merge-bar phrase: it says where an installed plugin runs. The two links are
 * asserted here as well as in REQUIRED_REFERENCES because their presence SOMEWHERE in the file is
 * not the property — being reachable from the paragraph that warns you is.
 */
const PLUGIN_SECTION_HEADING = '### How plugin code runs';
const PLUGIN_SECTION_PHRASES = ['host process'];
const PLUGIN_SECTION_LINKS = ['SECURITY.md', 'docs/PLUGIN_SANDBOXING.md'];

/** SECURITY.md's sentence, quoted verbatim by README. See the header note. */
const QUOTED_SENTENCE = "Installing a plugin is equivalent to running its code as the server's user account.";

/** A code span is treated as a documentation reference only if it names a doc file. */
const DOC_SPAN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.(?:md|mmd)$/;

/** Directory names the walk never enters, at any depth. */
const SKIP_ANYWHERE = new Set(['.git', 'node_modules']);
/** Top-level directories the walk never enters. See the header for why each is out. */
const SKIP_AT_ROOT = new Set(['dist-ts', 'coverage', 'data', '.claude', 'plugins']);
/** Directories a link may not point into, because only a build or a run creates their contents. */
const LOCAL_ONLY_ANYWHERE = new Set(['node_modules', 'dist']);
const LOCAL_ONLY_AT_ROOT = new Set(['dist-ts', 'coverage', 'data', '.claude']);

const DOCS_INDEX = 'docs/README.md';
const ADR_DIR = 'docs/adr';
const ADR_INDEX = 'docs/adr/README.md';
const ARCHIVE_DIR = 'docs/archive';
const ARCHIVE_INDEX = 'docs/archive/README.md';

/** Root policy files the documentation index must link. An optional one is required once it exists. */
const ROOT_POLICY_DOCS = [
  { path: 'SECURITY.md' },
  { path: 'CONTRIBUTING.md' },
  { path: 'CHANGELOG.md' },
  { path: 'CODE_OF_CONDUCT.md' },
  { path: 'SUPPORT.md', optional: true },
];

/**
 * Files each index must be REQUIRED to link. THE CONTROL for index coverage: hand-written, so a
 * coverage computation that has stopped expecting anything (an empty required set, a mistyped
 * directory, a filter that matches nothing) fails by name rather than passing on every tree. The
 * archive index is deliberately absent from the documentation index's list; see the header.
 */
const MUST_INDEX = {
  'docs/README.md': [
    'docs/QUICK_REFERENCE.md',
    'docs/PLUGIN_SANDBOXING.md',
    'docs/adr/README.md',
    'docs/mcp-od-marketplace/specs/schemas/mcp-plugin.schema.v2.json',
    'SECURITY.md',
    'CONTRIBUTING.md',
  ],
  'docs/adr/README.md': ['docs/adr/ADR-amqp-2026-07-28-contract.md', 'docs/adr/ADR-memory-cmdb-encryption.md'],
  'docs/archive/README.md': ['docs/archive/BACKWARD_COMPATIBILITY.md', 'docs/archive/open_mcp_architecture.mmd'],
};

/**
 * Variables that tell git which repository, index or configuration to use. A hook exports some of
 * them; they are removed before git runs, so git finds the repository from the root it is run in.
 */
const GIT_LOCATION_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_PREFIX',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
];

/**
 * Files the walk must find. THE CONTROL for the walk: hand-written, so a walk that returns nothing
 * (or skips docs/, .github/ or the archive index) fails by name rather than checking nothing.
 */
const MUST_WALK = [
  'README.md',
  'SECURITY.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
  'docs/README.md',
  'docs/QUICK_REFERENCE.md',
  'docs/adr/README.md',
  'docs/archive/README.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
];

/**
 * Real anchored links that must be found AND verified against their target's headings. A broken
 * fragment extractor or an anchor check that no longer runs fails here by name. Each is chosen for
 * a resolution or slug rule: a same-file anchor, a cross-directory anchor, one two directories up,
 * an em dash and a comma that collapse to a double hyphen, and a code span whose own hyphens
 * survive.
 */
const ANCHORED_LINKS = [
  { from: 'README.md', raw: '#how-plugin-code-runs' },
  { from: 'docs/QUICK_REFERENCE.md', raw: '../SECURITY.md#security-model-and-operator-responsibilities' },
  { from: 'docs/archive/README.md', raw: '../../SECURITY.md#known-limitations' },
  {
    from: 'CONTRIBUTING.md',
    raw: 'docs/AMQP_SESSION_MODEL.md#7-what-must-be-true--status-and-where-each-clause-is-now-pinned',
  },
  { from: 'docs/KEYCLOAK_PRODUCTION.md', raw: '#why-not---optimized' },
];

/** Hand-set floors on the relative links each index yields; below today's counts on purpose. */
const INDEX_MIN_LINKS = { 'docs/README.md': 12, 'docs/adr/README.md': 2 };

/**
 * Heading Markdown and the anchor GitHub gives it. The slug half of each expectation was checked
 * against github-slugger 2.0.0; the plain-text half follows how GitHub renders the heading. The
 * fraction, superscript and circled digit pin "decimal digit": github-slugger removes every other
 * number except a letter number. The Roman numeral and the ideographic zero (letter numbers) and the
 * circled letter pin "alphabetic": github-slugger keeps all three, and none of them is in \p{L}.
 */
const SLUG_CASES = [
  ['How plugin code runs', 'how-plugin-code-runs'],
  [
    '7. What must be true — status, and where each clause is now pinned',
    '7-what-must-be-true--status-and-where-each-clause-is-now-pinned',
  ],
  ['Why not `--optimized`', 'why-not---optimized'],
  ['`MCPOD_SANDBOX_TIER`, _emphasis_ and **strong**', 'mcpod_sandbox_tier-emphasis-and-strong'],
  ['[Link text](OTHER.md) &amp; <em>tags</em>', 'link-text--tags'],
  ['__init__ and snake_case \\_kept\\_', 'init-and-snake_case-_kept_'],
  ['Café, naïve: 1.0.0-beta.1', 'café-naïve-100-beta1'],
  ['Features 🚀', 'features-'],
  ['Release ½ ² ①', 'release---'],
  ['Chapter Ⅳ, Ⓐ and 〇', 'chapter-ⅳ-ⓐ-and-〇'],
];
const SLUG_SEQUENCE = [
  ['Usage', 'Usage', 'Usage', 'Usage-1'],
  ['usage', 'usage-1', 'usage-2', 'usage-1-1'],
];

/**
 * A miniature repository, checked by the same code as the real one. Every line of README.md
 * exercises one extraction or masking rule; GUIDE.md exercises the heading rules. FIXTURE_IGNORED
 * plays the part of git's ignore rules.
 */
const FIXTURE = {
  'README.md': [
    '---',
    'title: front matter is not a heading',
    '---',
    '',
    '# Fixture #',
    '',
    'Inline [ok](docs/GUIDE.md), ![image](docs/img.png "title"), [angle](<docs/two words.md>)',
    'and [encoded](docs/two%20words.md?plain=1). A [wrapped',
    'link](docs/GUIDE.md#usage-1), [parens](docs/paren_(x).md), [rooted](/docs/GUIDE.md#guide), [self](#fixture).',
    '[![badge](https://example.com/badge.svg)](docs/GUIDE.md#setext-heading)',
    '[mail](mailto:docs@example.com) [cdn](//example.com/x.md)',
    'Not links: `[code](docs/missing-code.md)`, ``[double `tick`](docs/missing-double.md)``,',
    '\\[escaped](docs/missing-escaped.md).',
    '<!-- [commented](docs/missing-comment.md) -->',
    '<a href="docs/GUIDE.md#named">html</a> <img src="docs/missing.png"> <a href=\'docs/GUIDE.md#block-id\'>x</a>',
    '',
    '```md',
    '[fenced](docs/missing-fenced.md)',
    '```',
    '',
    '[def]: docs/GUIDE.md#usage-2 "Title"',
    '[^note]: A footnote, not a link definition.',
    '',
    'Broken: [gone](docs/GONE.md), [bad anchor](docs/GUIDE.md#nope), [no third](docs/GUIDE.md#usage-3),',
    '[fenced anchor](docs/GUIDE.md#fenced-heading), [case](docs/guide.md), [outside](../outside.md),',
    '[built](dist-ts/x.md), [empty]() and [bare](#).',
    '',
    '    indented code, where a fence line opens nothing:',
    '    ```',
    '',
    '[after indent](docs/GUIDE.md#raw-heading-1), and a literal <!-- that opens no comment:',
    '[after arrow](docs/GUIDE.md#listed-heading), [ignored](docs/PRIVATE.md), [ignored dir](build/notes.md),',
    '[html block](docs/GUIDE.md#inside-an-html-block), [unclosed](docs/GUIDE.md#after-an-unclosed-comment).',
    '',
    '- One ` backtick in this item',
    '- pairs with nothing in [the next](docs/GUIDE.md#raw-heading) ` item.',
    '',
    '| A ` cell | [in a row](docs/GUIDE.md#guide) |',
    '| -------- | ------------------------------- |',
    '| next `   | row                             |',
  ].join('\n'),
  'docs/GUIDE.md': [
    '# Guide',
    '',
    '## Usage',
    '',
    '## Usage',
    '',
    '## Usage',
    '',
    'Setext heading',
    '--------------',
    '',
    '---',
    '',
    '<a name="named"></a>',
    '<div id="block-id"></div>',
    '<!--',
    '## Commented heading',
    '-->',
    '',
    '~~~',
    '## Fenced heading',
    '~~~',
    '',
    '<div>',
    '## Inside an HTML block',
    '</div>',
    '',
    '<h2>Raw heading</h2>',
    '',
    '## Raw heading',
    '',
    '- ## Listed heading',
    '',
    '<!-- an unclosed comment that starts a line runs to the end of the file',
    '## After an unclosed comment',
  ].join('\n'),
  'docs/img.png': '',
  'docs/two words.md': '# Two',
  'docs/paren_(x).md': '# Paren',
  'dist-ts/x.md': '# Built',
  'docs/PRIVATE.md': '# Private, and ignored, so neither walked nor linkable [x](GONE.md)',
  'build/notes.md': '# Inside an ignored directory [x](GONE.md)',
  '.github/PULL_REQUEST_TEMPLATE.md': 'See [the guide](../docs/GUIDE.md) and [absolute](https://example.com/guide).',
};
const FIXTURE_IGNORED = ['docs/PRIVATE.md', 'build/'];

/** The verdict expected for every relative link in FIXTURE. Anything else found is a failure. */
const FIXTURE_VERDICTS = {
  'README.md': {
    ok: [
      'docs/GUIDE.md',
      'docs/img.png',
      'docs/two words.md',
      'docs/two%20words.md?plain=1',
      'docs/GUIDE.md#usage-1',
      'docs/paren_(x).md',
      '/docs/GUIDE.md#guide',
      '#fixture',
      'docs/GUIDE.md#setext-heading',
      'docs/GUIDE.md#named',
      'docs/GUIDE.md#block-id',
      'docs/GUIDE.md#usage-2',
      'docs/GUIDE.md#raw-heading-1',
      'docs/GUIDE.md#listed-heading',
      'docs/GUIDE.md#raw-heading',
      'docs/GUIDE.md#guide',
    ],
    broken: [
      'docs/missing.png',
      'docs/GONE.md',
      'docs/GUIDE.md#nope',
      'docs/GUIDE.md#usage-3',
      'docs/GUIDE.md#fenced-heading',
      'docs/guide.md',
      '../outside.md',
      'dist-ts/x.md',
      '',
      '#',
      'docs/PRIVATE.md',
      'build/notes.md',
      'docs/GUIDE.md#inside-an-html-block',
      'docs/GUIDE.md#after-an-unclosed-comment',
    ],
  },
  'docs/GUIDE.md': { ok: [], broken: [] },
  'docs/two words.md': { ok: [], broken: [] },
  'docs/paren_(x).md': { ok: [], broken: [] },
  '.github/PULL_REQUEST_TEMPLATE.md': { ok: [], broken: ['../docs/GUIDE.md'] },
};
const FIXTURE_ANCHORS = {
  'README.md': ['fixture'],
  'docs/GUIDE.md': [
    'guide',
    'usage',
    'usage-1',
    'usage-2',
    'setext-heading',
    'raw-heading',
    'raw-heading-1',
    'listed-heading',
    'named',
    'block-id',
  ],
};

/**
 * A miniature repository for index coverage, and the exact gaps expected in it: one unindexed page,
 * ADR and archived file, one page the documentation index lists twice, and an ignored page that no
 * index is required to link. The documentation index does not link the archive index, which is
 * not a gap. INDEX_FIXTURE_IGNORED plays the part of git's ignore rules.
 */
const INDEX_FIXTURE = {
  'README.md': '# Front door',
  'SECURITY.md': '# Security',
  'CONTRIBUTING.md': '# Contributing',
  'CHANGELOG.md': '# Changelog',
  'CODE_OF_CONDUCT.md': '# Conduct',
  'docs/README.md': [
    '# Documentation',
    '',
    '- [Front door](../README.md) and [quick](QUICK.md); [quick, again](QUICK.md#quick).',
    '- [Schema](schemas/plugin.json) and [decisions](adr/README.md).',
    '- [Security](../SECURITY.md), [contributing](../CONTRIBUTING.md), [changes](../CHANGELOG.md).',
    '- [Conduct](../CODE_OF_CONDUCT.md), and [this page](#documentation), which is not a listing.',
  ].join('\n'),
  'docs/QUICK.md': '# Quick',
  'docs/UNINDEXED.md': '# Unindexed',
  'docs/PRIVATE.md': '# Ignored',
  'docs/schemas/plugin.json': '{}',
  'docs/adr/README.md': '# Decisions\n\n[One](ADR-one.md)',
  'docs/adr/ADR-one.md': '# One',
  'docs/adr/ADR-unindexed.md': '# Unindexed',
  'docs/archive/README.md': '# Archive\n\n[Old](OLD.md)',
  'docs/archive/OLD.md': '# Old',
  'docs/archive/UNINDEXED.txt': 'unindexed',
};
const INDEX_FIXTURE_IGNORED = ['docs/PRIVATE.md'];
const INDEX_FIXTURE_GAPS = {
  'docs/README.md': { missing: ['docs/UNINDEXED.md'], repeated: ['docs/QUICK.md'] },
  'docs/adr/README.md': { missing: ['docs/adr/ADR-unindexed.md'], repeated: [] },
  'docs/archive/README.md': { missing: ['docs/archive/UNINDEXED.txt'], repeated: [] },
};

/** Character entities decoded in heading text and attribute values; numeric ones always are. */
const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  sect: '\u00a7',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  larr: '\u2190',
  rarr: '\u2192',
};

function rootFromArgs(args) {
  if (args.length === 0) return path.resolve(__dirname, '..');
  const inline = args.length === 1 ? /^--root=(.+)$/.exec(args[0]) : null;
  const value = inline ? inline[1] : args.length === 2 && args[0] === '--root' ? args[1] : null;
  const root = value ? path.resolve(value) : null;
  if (!root || !fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    console.error('usage: node testing/test_doc_links_resolve.js [--root <existing directory>]');
    process.exit(2);
  }
  return root;
}

// ---------------------------------------------------------------------------------------------
// The tree: a directory on disk, or an in-memory fixture. Paths are POSIX, root-relative, '' = root.
// A path in `ignored` (a file, or a directory with a trailing /) is left out of every listing, so
// the walk never finds it and a link to it does not resolve; isIgnored() says why.
// ---------------------------------------------------------------------------------------------

/**
 * What git ignores under root, as a set of root-relative paths (directories end in /), or null when
 * root has no .git. Untracked files only: a tracked file is never ignored, whatever .gitignore says.
 */
function gitIgnored(root) {
  if (!fs.existsSync(path.join(root, '.git'))) return null;
  const env = { ...process.env };
  for (const key of GIT_LOCATION_VARS) delete env[key];
  let listing;
  try {
    listing = execFileSync('git', ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], {
      cwd: root,
      env,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw new Error(
      `${root} has a .git, but \`git ls-files\` failed, so the files git ignores cannot be told apart ` +
        `from the files it commits: ${String(error.stderr || error.message).trim()}`,
    );
  }
  return new Set(listing.split('\0').filter(Boolean));
}

/** Queries over a set of ignored paths, in the shape gitIgnored() returns. */
function ignoredBy(ignored) {
  /** The entry `name` inside dirRel is itself ignored. */
  const entryIgnored = (dirRel, name, isDir) => ignored.has(`${dirRel ? `${dirRel}/` : ''}${name}${isDir ? '/' : ''}`);
  /** rel, a file or a directory, is ignored itself or sits under an ignored directory. */
  const isIgnored = (rel) => {
    const parts = rel.split('/');
    for (let i = 1; i <= parts.length; i += 1) {
      const prefix = parts.slice(0, i).join('/');
      if (ignored.has(`${prefix}/`) || (i === parts.length && ignored.has(prefix))) return true;
    }
    return false;
  };
  /** A directory listing without its ignored entries. Both trees list through this. */
  const listing = (dirRel, entries) =>
    entries && new Map([...entries].filter(([name, e]) => !entryIgnored(dirRel, name, e.dir)));
  return { isIgnored, listing };
}

function diskTree(root, ignored = null) {
  const listings = new Map();
  const rules = ignoredBy(ignored ?? new Set());
  return {
    cache: new Map(),
    ignoreRules: ignored ? 'git' : 'none',
    isIgnored: rules.isIgnored,
    list(dirRel) {
      if (!listings.has(dirRel)) {
        let entries = null;
        try {
          entries = rules.listing(
            dirRel,
            fs
              .readdirSync(path.join(root, ...dirRel.split('/')), { withFileTypes: true })
              .map((e) => [e.name, { name: e.name, dir: e.isDirectory(), file: e.isFile() }]),
          );
        } catch {
          entries = null;
        }
        listings.set(dirRel, entries);
      }
      return listings.get(dirRel);
    },
    read: (rel) => fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8'),
  };
}

function memoryTree(files, ignored = []) {
  const rules = ignoredBy(new Set(ignored));
  const dirs = new Map([['', new Map()]]);
  for (const rel of Object.keys(files)) {
    let dir = '';
    rel.split('/').forEach((name, i, parts) => {
      const isFile = i === parts.length - 1;
      dirs.get(dir).set(name, { name, dir: !isFile, file: isFile });
      dir = dir ? `${dir}/${name}` : name;
      if (!isFile && !dirs.has(dir)) dirs.set(dir, new Map());
    });
  }
  return {
    cache: new Map(),
    ignoreRules: 'fixture',
    isIgnored: rules.isIgnored,
    list: (dirRel) => rules.listing(dirRel, dirs.get(dirRel)) ?? null,
    read: (rel) => files[rel],
  };
}

/** 'file', 'dir', 'other' or null. Matches each path segment by exact name, so case counts. */
function lookup(tree, rel) {
  if (rel === '') return 'dir';
  let dir = '';
  const parts = rel.split('/');
  for (let i = 0; i < parts.length; i += 1) {
    const hit = tree.list(dir)?.get(parts[i]);
    if (!hit) return null;
    if (i === parts.length - 1) return hit.dir ? 'dir' : hit.file ? 'file' : 'other';
    if (!hit.dir) return null;
    dir = dir ? `${dir}/${parts[i]}` : parts[i];
  }
  return null;
}

/** Files under dirRel whose name matches `wanted`, honouring the walk's skips and the archive rule. */
function walk(tree, dirRel, wanted, out = []) {
  const entries = tree.list(dirRel);
  if (!entries) return out;
  for (const name of [...entries.keys()].sort()) {
    const entry = entries.get(name);
    const rel = dirRel ? `${dirRel}/${name}` : name;
    if (entry.dir) {
      if (SKIP_ANYWHERE.has(name) || (dirRel === '' && SKIP_AT_ROOT.has(name))) continue;
      if (rel === ARCHIVE_DIR) {
        if (wanted.test(path.posix.basename(ARCHIVE_INDEX)) && lookup(tree, ARCHIVE_INDEX) === 'file') {
          out.push(ARCHIVE_INDEX);
        }
        continue;
      }
      walk(tree, rel, wanted, out);
    } else if (entry.file && wanted.test(name)) {
      out.push(rel);
    }
  }
  return out;
}

/** The regular files directly inside dirRel, as root-relative paths. */
function filesIn(tree, dirRel) {
  const entries = tree.list(dirRel);
  if (!entries) return [];
  return [...entries.values()]
    .filter((e) => e.file && !e.name.startsWith('.'))
    .map((e) => `${dirRel}/${e.name}`)
    .sort();
}

// ---------------------------------------------------------------------------------------------
// Markdown: masking, link extraction, headings and slugs.
// ---------------------------------------------------------------------------------------------

/** Columns of leading whitespace, a tab advancing to the next multiple of four. */
function columnsOf(line) {
  let column = 0;
  for (const c of line) {
    if (c === ' ') column += 1;
    else if (c === '\t') column += 4 - (column % 4);
    else break;
  }
  return column;
}

function isEscaped(text, index) {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) slashes += 1;
  return slashes % 2 === 1;
}

/** Replace ranges with spaces, keeping newlines so line numbers survive. */
function blankRanges(text, ranges) {
  let out = '';
  let pos = 0;
  for (const { start, end } of ranges) {
    out += text.slice(pos, start) + text.slice(start, end).replace(/[^\n]/g, ' ');
    pos = end;
  }
  return out + text.slice(pos);
}

/** A line that is one block on its own: an ATX heading or a table row. */
const ONE_LINE_BLOCK = /^(?: {0,3}#{1,6}(?:[ \t]|$)|[ \t]*\|)/;
/** A line that starts a new block, ending the paragraph above it. */
const NEW_BLOCK = /^(?:[ \t]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)| {0,3}#{1,6}(?:[ \t]|$)|[ \t]*\|)/;
const QUOTED = /^ {0,3}>/;

/**
 * Where the inline content that `at` sits in ends: the end of a heading line or a table row, or
 * else the end of the paragraph, which stops at a blank line or a line that starts a list item, a
 * heading, a table row or (outside a block quote) a block quote. A code span or an inline comment
 * cannot run past it.
 */
function inlineLimit(text, at) {
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  let end = text.indexOf('\n', at);
  if (end === -1) return text.length;
  const first = text.slice(lineStart, end);
  if (ONE_LINE_BLOCK.test(first)) return end;
  const quoted = QUOTED.test(first);
  for (;;) {
    const next = text.indexOf('\n', end + 1);
    const line = text.slice(end + 1, next === -1 ? text.length : next);
    if (/^[ \t]*$/.test(line) || NEW_BLOCK.test(line) || (!quoted && QUOTED.test(line))) return end;
    if (next === -1) return text.length;
    end = next;
  }
}

/**
 * Code spans and HTML comments, in the order they open (the first to open wins, as in CommonMark).
 * A code span closes on the next backtick run of the same length within its block (see
 * inlineLimit). A comment that starts a line is an HTML block and runs to the next --> or the end
 * of the text; one later in a line needs a --> within its block, or it is literal text.
 */
function scanInline(text) {
  const codes = [];
  const comments = [];
  const token = /`+|<!--/g;
  let m;
  while ((m = token.exec(text))) {
    const start = m.index;
    if (m[0] === '<!--') {
      const lineStart = text.lastIndexOf('\n', start - 1) + 1;
      const block = /^ {0,3}$/.test(text.slice(lineStart, start));
      const close = text.indexOf('-->', start + 4);
      if (!block && (close === -1 || close + 3 > inlineLimit(text, start))) {
        token.lastIndex = start + 4;
        continue;
      }
      const end = close === -1 ? text.length : close + 3;
      comments.push({ start, end });
      token.lastIndex = end;
      continue;
    }
    if (isEscaped(text, start)) {
      token.lastIndex = start + 1;
      continue;
    }
    const width = m[0].length;
    const limit = inlineLimit(text, start);
    const run = /`+/g;
    run.lastIndex = start + width;
    let close = null;
    for (let r = run.exec(text); r && r.index < limit; r = run.exec(text)) {
      if (r[0].length === width) {
        close = r;
        break;
      }
    }
    if (!close) {
      token.lastIndex = start + width;
      continue;
    }
    let content = text.slice(start + width, close.index).replace(/\n/g, ' ');
    if (content.length > 1 && content.startsWith(' ') && content.endsWith(' ') && /[^ ]/.test(content)) {
      content = content.slice(1, -1);
    }
    codes.push({ start, end: close.index + width, content });
    token.lastIndex = close.index + width;
  }
  return { codes, comments };
}

/**
 * Blank front matter and fenced code blocks, then find code spans and comments.
 * `prose` has all four blanked and is what links are read from; `headingSource` keeps code spans,
 * whose contents are part of a heading's text.
 */
function maskMarkdown(source) {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  if (/^---[ \t]*$/.test(lines[0])) {
    const end = lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line));
    if (end !== -1) lines.fill('', 0, end + 1);
  }
  // A fence opens within three columns of the margin, or of the content column of the innermost
  // list item the line sits in (`items`); deeper than that, the line is indented code or the
  // continuation of a paragraph, and a ``` in it opens nothing.
  let fence = null;
  const items = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (fence) {
      const close = /^[ \t]*(`+|~+)[ \t]*$/.exec(lines[i]);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      lines[i] = '';
      continue;
    }
    if (/^[ \t]*$/.test(lines[i])) continue;
    const indent = columnsOf(lines[i]);
    while (items.length > 0 && indent < items[items.length - 1]) items.pop();
    if (indent - (items[items.length - 1] ?? 0) > 3) continue;
    let rest = lines[i].replace(/^[ \t]+/, '');
    const marker = /^(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)/.exec(rest);
    if (marker) {
      const after = rest.slice(marker[0].length);
      const gap = columnsOf(after);
      if (gap > 4) {
        items.push(indent + marker[0].length + 1);
        continue;
      }
      items.push(indent + marker[0].length + Math.max(gap, 1));
      rest = after.replace(/^[ \t]+/, '');
    }
    const open = /^(`{3,}|~{3,})(.*)$/.exec(rest);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = open[1];
      lines[i] = '';
    }
  }
  const text = lines.join('\n');
  const { codes, comments } = scanInline(text);
  return {
    prose: blankRanges(
      text,
      [...codes, ...comments].sort((a, b) => a.start - b.start),
    ),
    headingSource: blankRanges(text, comments),
    codes,
  };
}

/**
 * The destination of an inline link whose `(` is just before `from`, or null if what follows is
 * not a link destination plus optional title plus `)`.
 */
function parseDestination(text, from) {
  const skip = (i) => {
    const m = /[ \t]*(?:\n[ \t]*)?/y;
    m.lastIndex = i;
    m.exec(text);
    return m.lastIndex;
  };
  let i = skip(from);
  let raw;
  if (text[i] === '<') {
    const end = text.indexOf('>', i + 1);
    const newline = text.indexOf('\n', i + 1);
    if (end === -1 || (newline !== -1 && newline < end)) return null;
    raw = text.slice(i + 1, end);
    if (/(?:^|[^\\])</.test(raw)) return null;
    i = end + 1;
  } else {
    let depth = 0;
    let j = i;
    for (; j < text.length; j += 1) {
      const c = text[j];
      if (c === '\\' && /[!-/:-@[-`{-~]/.test(text[j + 1] ?? '')) {
        j += 1;
      } else if (c <= ' ') {
        break;
      } else if (c === '(') {
        depth += 1;
      } else if (c === ')') {
        if (depth === 0) break;
        depth -= 1;
      }
    }
    if (depth !== 0) return null;
    raw = text.slice(i, j);
    i = j;
  }
  const afterDestination = i;
  i = skip(i);
  if (i > afterDestination && (text[i] === '"' || text[i] === "'" || text[i] === '(')) {
    const closer = text[i] === '(' ? ')' : text[i];
    let j = i + 1;
    while (j < text.length && text[j] !== closer) j += text[j] === '\\' ? 2 : 1;
    if (j >= text.length || /\n[ \t]*\n/.test(text.slice(i, j))) return null;
    i = skip(j + 1);
  }
  if (text[i] !== ')') return null;
  return { raw: raw.replace(/\\([!-/:-@[-`{-~])/g, '$1'), end: i + 1 };
}

function decodeEntity(whole, body) {
  if (body[0] === '#') {
    const codePoint = /^#x/i.test(body) ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : whole;
  }
  return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : whole;
}
const ENTITY = /&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z]+);/g;

/** Every link-shaped reference in masked prose: {raw, kind, at}. Also collects explicit anchors. */
function linksIn(prose) {
  const links = [];
  const ids = [];

  // Inline links and images. A bracket stack, so `[![badge](img)](target)` yields both, and an
  // escaped `\[` opens nothing. A link (not an image) deactivates the openers before it, because
  // links do not nest.
  let openers = [];
  const blankAhead = /[ \t]*(?:\n|$)/y;
  for (let i = 0; i < prose.length; i += 1) {
    const c = prose[i];
    if (c === '\\') {
      i += 1;
    } else if (c === '\n') {
      blankAhead.lastIndex = i + 1;
      if (blankAhead.test(prose)) openers = [];
    } else if (c === '[') {
      openers.push({ at: i, image: i > 0 && prose[i - 1] === '!' && !isEscaped(prose, i - 1) });
    } else if (c === ']' && openers.length > 0) {
      const opener = openers.pop();
      if (prose[i + 1] !== '(') continue;
      const destination = parseDestination(prose, i + 2);
      if (!destination) continue;
      links.push({ raw: destination.raw, kind: opener.image ? 'image' : 'link', at: opener.at });
      if (!opener.image) openers = openers.filter((o) => o.image);
      i = destination.end - 1;
    }
  }

  // Reference definitions. `[^label]:` is a footnote, not a definition.
  const definition = /^[ \t]*(?:>[ \t]*)*\[((?:[^\\\]\n]|\\.)+)\]:[ \t]*(?:\n[ \t]*)?(<[^<>\n]*>|\S+)/gm;
  for (const m of prose.matchAll(definition)) {
    if (m[1].startsWith('^') || !/\S/.test(m[1]) || isEscaped(prose, m.index + m[0].indexOf('['))) continue;
    const raw = m[2].startsWith('<') ? m[2].slice(1, -1) : m[2];
    links.push({ raw: raw.replace(/\\([!-/:-@[-`{-~])/g, '$1'), kind: 'definition', at: m.index });
  }

  // HTML: href= and src= are links; id= on any tag and name= on <a> are anchors.
  const tag = /<([A-Za-z][A-Za-z0-9-]*)(\s[^<>]*?)?\/?>/g;
  const attribute = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (const t of prose.matchAll(tag)) {
    const tagName = t[1].toLowerCase();
    for (const a of (t[2] ?? '').matchAll(attribute)) {
      const name = a[1].toLowerCase();
      const value = (a[2] ?? a[3] ?? a[4]).replace(ENTITY, decodeEntity);
      if (name === 'href' || name === 'src') links.push({ raw: value, kind: 'html', at: t.index });
      else if (name === 'id' || (name === 'name' && tagName === 'a')) ids.push(value);
    }
  }

  return { links, ids };
}

/** CommonMark's block-level tag names: a line opening or closing one of these starts an HTML block. */
const HTML_BLOCK_TAGS = new Set(
  (
    'address article aside base basefont blockquote body caption center col colgroup dd details ' +
    'dialog dir div dl dt fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 ' +
    'head header hr html iframe legend li link main menu menuitem nav noframes ol optgroup option p ' +
    'param search section summary table tbody td tfoot th thead title tr track ul'
  ).split(' '),
);
/** A line holding one complete open or closing tag and nothing else. */
const LONE_TAG_LINE =
  /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][-A-Za-z0-9_:.]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>|<\/[A-Za-z][A-Za-z0-9-]*\s*>)[ \t]*$/;
const BLANK_LINE = /^[ \t]*$/;

/**
 * How an HTML block that starts on this line ends: BLANK_LINE, a closing-tag pattern, or null when
 * the line starts none. A lone tag of any other name starts one only outside a paragraph.
 */
function htmlBlockEnd(line, inParagraph) {
  const tag = /^ {0,3}<(\/?)([A-Za-z][A-Za-z0-9-]*)(?=[\s/>]|$)/.exec(line);
  if (!tag) return null;
  const name = tag[2].toLowerCase();
  if (!tag[1] && /^(?:pre|script|style|textarea)$/.test(name)) return new RegExp(`</${name}\\s*>`, 'i');
  if (HTML_BLOCK_TAGS.has(name)) return BLANK_LINE;
  return !inParagraph && LONE_TAG_LINE.test(line) ? BLANK_LINE : null;
}

/**
 * Raw heading texts in document order: ATX at any level (also after a list item's marker or a block
 * quote's >), setext under a top-level paragraph, and raw <h1>-<h6> elements. `prose` is the same
 * text with code spans blanked, and is where raw heading elements are looked for.
 */
function headingsIn(source, prose = source) {
  const found = [];
  let paragraph = [];
  let plain = false;
  let html = null;
  let at = 0;
  const startsBlock = /^(?: {0,3}(?:[-+*](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|>|\||<))/;
  for (const line of source.split('\n')) {
    const lineAt = at;
    at += line.length + 1;
    if (html) {
      if (html === BLANK_LINE ? BLANK_LINE.test(line) : html.test(line)) html = null;
      paragraph = [];
      continue;
    }
    if (BLANK_LINE.test(line)) {
      paragraph = [];
      continue;
    }
    const opened = htmlBlockEnd(line, paragraph.length > 0);
    if (opened) {
      html = opened !== BLANK_LINE && opened.test(line.replace(/^ {0,3}<[A-Za-z]+/, '')) ? null : opened;
      paragraph = [];
      continue;
    }
    const atx = /^(?: {0,3}(?:>[ \t]?|(?:[-+*]|\d{1,9}[.)])[ \t]+))* {0,3}#{1,6}(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
    if (atx) {
      const content = (atx[1] ?? '').trim();
      found.push({ at: lineAt, raw: /^#+$/.test(content) ? '' : content.replace(/[ \t]+#+$/, '') });
      paragraph = [];
      continue;
    }
    if (paragraph.length > 0 && plain && /^ {0,3}(?:=+|-+)[ \t]*$/.test(line)) {
      found.push({ at: lineAt, raw: paragraph.map((l) => l.trim()).join('\n') });
      paragraph = [];
      continue;
    }
    if (/^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line)) {
      paragraph = [];
      continue;
    }
    const block = startsBlock.test(line);
    if (paragraph.length === 0 || block) {
      paragraph = [];
      plain = !block && !/^(?: {4}|\t)/.test(line);
    }
    paragraph.push(line);
  }
  for (const m of prose.matchAll(/<h([1-6])(?=[\s>])[^>]*>([\s\S]*?)<\/h\1\s*>/gi)) {
    const inner = m.index + m[0].indexOf('>') + 1;
    found.push({ at: m.index, raw: source.slice(inner, inner + m[2].length).trim() });
  }
  return found.sort((a, b) => a.at - b.at).map((heading) => heading.raw);
}

/** A heading's Markdown reduced to the text GitHub renders for it. See the header's ANCHORS. */
function headingPlainText(raw) {
  const { codes } = scanInline(raw);
  const contents = [];
  let text = '';
  let pos = 0;
  for (const code of codes) {
    text += `${raw.slice(pos, code.start)}\uE000${contents.length}\uE001`;
    contents.push(code.content);
    pos = code.end;
  }
  text += raw.slice(pos);
  text = text
    .replace(/\\([!-/:-@[-`{-~])/g, (_, ch) => String.fromCharCode(0xe100 + ch.charCodeAt(0)))
    .replace(/!\[[^\]]*\](?:\((?:[^()]|\([^()]*\))*\)|\[[^\]]*\])/g, '')
    .replace(/\[([^\]]*)\](?:\((?:[^()]|\([^()]*\))*\)|\[[^\]]*\])/g, '$1')
    .replace(/<([A-Za-z][A-Za-z0-9+.-]*:[^<>\s]*)>/g, '$1')
    .replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g, '')
    .replace(ENTITY, decodeEntity);
  const emphasis = /(^|[^\p{L}\p{N}_])(_{1,3})(?=\S)(.*?\S)\2(?![\p{L}\p{N}_])/u;
  for (let previous = ''; previous !== text;) {
    previous = text;
    text = text.replace(emphasis, '$1$3');
  }
  return text
    .replace(/[\ue100-\ue17f]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xe100))
    .replace(/\uE000(\d+)\uE001/g, (_, n) => contents[Number(n)]);
}

/** github-slugger's slug of plain text. */
function slug(text) {
  return text
    .toLowerCase()
    .replace(/[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

/** github-slugger's de-duplication: the second "x" is x-1, and so on, in call order. */
function slugger() {
  const seen = Object.create(null);
  return (text) => {
    const base = slug(text);
    let result = base;
    while (Object.prototype.hasOwnProperty.call(seen, result)) {
      seen[base] += 1;
      result = `${base}-${seen[base]}`;
    }
    seen[result] = 0;
    return result;
  };
}

/** Everything this file needs from one Markdown file, cached per tree. */
function parse(tree, rel) {
  if (!tree.cache.has(rel)) {
    const masked = maskMarkdown(tree.read(rel));
    const lineStarts = [0, ...[...masked.prose.matchAll(/\n/g)].map((m) => m.index + 1)];
    const lineOf = (at) => {
      let lo = 0;
      let hi = lineStarts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid] <= at) lo = mid;
        else hi = mid - 1;
      }
      return lo + 1;
    };
    const { links, ids } = linksIn(masked.prose);
    const next = slugger();
    const slugs = headingsIn(masked.headingSource, masked.prose).map((raw) => next(headingPlainText(raw)));
    tree.cache.set(rel, {
      links: links.sort((a, b) => a.at - b.at).map((link) => ({ ...link, line: lineOf(link.at) })),
      codes: masked.codes,
      anchors: [...slugs, ...ids],
    });
  }
  return tree.cache.get(rel);
}

// ---------------------------------------------------------------------------------------------
// Resolving and judging one link.
// ---------------------------------------------------------------------------------------------

function isExternal(raw) {
  return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw) || raw.startsWith('//');
}

function isTemplate(rel) {
  return /^\.github\/(?:ISSUE_TEMPLATE\/|PULL_REQUEST_TEMPLATE(?:\.md$|\/))/i.test(rel);
}

function localOnly(target) {
  const parts = target.split('/');
  if (LOCAL_ONLY_AT_ROOT.has(parts[0])) return parts[0];
  return parts.find((part) => LOCAL_ONLY_ANYWHERE.has(part)) ?? null;
}

/** {target, fragment} for a relative link, or {problem} when it cannot be resolved at all. */
function resolveLink(fromRel, raw) {
  if (raw.trim() === '') return { problem: 'is an empty link target' };
  const hash = raw.indexOf('#');
  const pathPart = (hash === -1 ? raw : raw.slice(0, hash)).replace(/\?.*$/s, '');
  let decoded;
  let fragment;
  try {
    decoded = decodeURIComponent(pathPart);
    fragment = hash === -1 ? undefined : decodeURIComponent(raw.slice(hash + 1));
  } catch {
    return { problem: 'is not valid percent-encoding' };
  }
  let target = fromRel;
  if (decoded !== '') {
    const joined = decoded.startsWith('/') ? decoded.slice(1) : path.posix.join(path.posix.dirname(fromRel), decoded);
    target = path.posix.normalize(joined).replace(/\/+$/, '');
    if (target === '.') target = '';
  }
  if (target === '..' || target.startsWith('../')) return { target, problem: 'resolves outside the repository' };
  return { target, fragment };
}

/** The verdict on one relative link: {target, fragment, problem, anchorChecked}. */
function judge(tree, fromRel, raw) {
  const resolved = resolveLink(fromRel, raw);
  if (resolved.problem) return resolved;
  if (isTemplate(fromRel)) {
    return {
      ...resolved,
      problem:
        'is a relative link in an issue or pull request template, which GitHub renders in the issue or ' +
        'pull request body, where it does not resolve to the file: use an absolute URL',
    };
  }
  const { target, fragment } = resolved;
  const local = localOnly(target);
  if (local) return { ...resolved, problem: `points into ${local}/, which only a build or a run creates` };
  const kind = lookup(tree, target);
  if (!kind && tree.isIgnored(target)) {
    return { ...resolved, problem: `-> ${target} is ignored by git, so it never reaches the pushed tree` };
  }
  if (!kind) return { ...resolved, problem: `-> ${target} does not exist (letter case included)` };
  if (fragment === undefined) return resolved;
  if (fragment === '') return { ...resolved, problem: 'has an empty #fragment' };
  if (kind !== 'file' || !/\.md$/i.test(target)) return resolved;
  if (!parse(tree, target).anchors.includes(fragment)) {
    return { ...resolved, problem: `#${fragment} matches no heading or explicit id in ${target}` };
  }
  return { ...resolved, anchorChecked: true };
}

/** Every relative link in rel with its verdict, plus a line label for failures. */
function judgeFile(tree, rel) {
  return parse(tree, rel)
    .links.filter((link) => !isExternal(link.raw))
    .map((link) => ({ ...link, from: rel, ...judge(tree, rel, link.raw) }));
}

/** How many links in rel point at each root-relative path, whether or not it exists. */
function linkCounts(tree, rel) {
  const counts = new Map();
  for (const link of parse(tree, rel).links) {
    if (isExternal(link.raw)) continue;
    const { target, problem } = resolveLink(rel, link.raw);
    if (!problem) counts.set(target, (counts.get(target) ?? 0) + 1);
  }
  return counts;
}

/**
 * For each index: the files it is required to link (from the tree, never from the index), those it
 * does not link, and, for the documentation index, those it links more than once. A same-file
 * #anchor points at the index itself, which no index is required to link, so it is never counted.
 */
function indexGaps(tree, walked) {
  const policy = ROOT_POLICY_DOCS.filter((d) => !d.optional || lookup(tree, d.path) === 'file').map((d) => d.path);
  const required = {
    [DOCS_INDEX]: [
      ...walked.filter(
        (rel) =>
          rel.startsWith('docs/') &&
          rel !== DOCS_INDEX &&
          rel !== ARCHIVE_INDEX &&
          !(path.posix.dirname(rel) === ADR_DIR && rel !== ADR_INDEX),
      ),
      ...walk(tree, 'docs', /\.json$/i),
      ...policy,
    ],
    [ADR_INDEX]: filesIn(tree, ADR_DIR).filter((rel) => rel !== ADR_INDEX && rel.endsWith('.md')),
    [ARCHIVE_INDEX]: filesIn(tree, ARCHIVE_DIR).filter((rel) => rel !== ARCHIVE_INDEX),
  };
  const gaps = {};
  for (const [index, wanted] of Object.entries(required)) {
    const counts = lookup(tree, index) === 'file' ? linkCounts(tree, index) : new Map();
    gaps[index] = {
      required: wanted,
      missing: wanted.filter((rel) => !counts.has(rel)),
      repeated: index === DOCS_INDEX ? wanted.filter((rel) => counts.get(rel) > 1) : [],
    };
  }
  return gaps;
}

/**
 * Every relative reference in one front-door document, as {target, raw, kind}.
 *
 * Link targets resolve against the DOCUMENT's directory, which is how Markdown itself resolves
 * them; code spans resolve against the repo root, which is how both files actually write them
 * (`docs/ENVIRONMENT_VARIABLES.md` appears inside docs/).
 */
function referencesIn(tree, docPath) {
  const parsed = parse(tree, docPath);
  const found = [];
  for (const link of parsed.links) {
    if (isExternal(link.raw) || link.raw.startsWith('#')) continue;
    const { target, problem } = resolveLink(docPath, link.raw);
    if (!problem) found.push({ target, raw: link.raw, kind: link.kind });
  }
  for (const code of parsed.codes) {
    const span = code.content.trim();
    if (DOC_SPAN.test(span)) found.push({ target: path.posix.normalize(span), raw: span, kind: 'code-span' });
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

const describe = (v) => `${v.from}:${v.line}: \`${v.raw}\` (${v.kind}) ${v.problem}`;

// ---------------------------------------------------------------------------------------------
// The checks.
// ---------------------------------------------------------------------------------------------

/** THE CONTROLS that do not depend on the real docs: the slug rules and the fixture tree. */
function checkControls() {
  for (const [heading, expected] of SLUG_CASES) {
    assert.equal(slug(headingPlainText(heading)), expected, `slug of heading "${heading}"`);
  }
  const next = slugger();
  assert.deepEqual(SLUG_SEQUENCE[0].map(next), SLUG_SEQUENCE[1], 'github-slugger de-duplication sequence');

  const fixture = memoryTree(FIXTURE, FIXTURE_IGNORED);
  const fixtureMarkdown = walk(fixture, '', /\.md$/i);
  assert.deepEqual(
    [...fixtureMarkdown].sort(),
    Object.keys(FIXTURE_VERDICTS).sort(),
    'the walk over FIXTURE found a different set of Markdown files (dist-ts/ and the ignored paths ' +
      'must be skipped)',
  );
  for (const [rel, expected] of Object.entries(FIXTURE_VERDICTS)) {
    const verdicts = judgeFile(fixture, rel);
    const got = {
      ok: verdicts.filter((v) => !v.problem).map((v) => v.raw),
      broken: verdicts.filter((v) => v.problem).map((v) => v.raw),
    };
    assert.deepEqual(
      { ok: got.ok.sort(), broken: got.broken.sort() },
      { ok: [...expected.ok].sort(), broken: [...expected.broken].sort() },
      `FIXTURE ${rel}: the link scanner or the link check has changed behaviour — the real docs ` +
        'cannot be trusted to show it, so this miniature tree does',
    );
  }
  for (const [rel, expected] of Object.entries(FIXTURE_ANCHORS)) {
    assert.deepEqual(parse(fixture, rel).anchors, expected, `FIXTURE ${rel}: heading anchors`);
  }

  const indexFixture = memoryTree(INDEX_FIXTURE, INDEX_FIXTURE_IGNORED);
  const gaps = indexGaps(indexFixture, walk(indexFixture, '', /\.md$/i));
  assert.deepEqual(
    Object.fromEntries(Object.entries(gaps).map(([index, g]) => [index, { missing: g.missing, repeated: g.repeated }])),
    INDEX_FIXTURE_GAPS,
    'INDEX_FIXTURE: the index coverage check has changed behaviour — it no longer finds exactly the ' +
      'unindexed, repeated and ignored files this miniature tree holds',
  );
}

function main() {
  checkControls();
  const tree = diskTree(REPO, gitIgnored(REPO));

  // (0) THE CONTROL for the ignore rules on the real tree: node_modules/ is ignored by .gitignore
  //     and exists wherever the merge bar runs, so with git in use it must be reported ignored and
  //     be invisible to the tree. Ignore rules that have stopped applying fail here by name.
  if (
    tree.ignoreRules === 'git' &&
    fs.statSync(path.join(REPO, 'node_modules'), { throwIfNoEntry: false })?.isDirectory()
  ) {
    assert.ok(
      tree.isIgnored('node_modules') && lookup(tree, 'node_modules') === null,
      'git ignores node_modules/, but the tree still lists it: gitIgnored() or the ignore filter is broken',
    );
  }

  // (a) The walk finds the files it must, and none it must not.
  const walked = walk(tree, '', /\.md$/i);
  const notWalked = MUST_WALK.filter((rel) => !walked.includes(rel));
  assert.deepEqual(
    notWalked,
    [],
    `the Markdown walk did not find: ${notWalked.join(', ')} (it found ${walked.length} files)`,
  );
  const outOfScope = walked.filter(
    (rel) => rel.startsWith('plugins/') || (rel.startsWith(`${ARCHIVE_DIR}/`) && rel !== ARCHIVE_INDEX),
  );
  assert.deepEqual(outOfScope, [], 'the walk entered plugin bundle sources or archived records');

  // (b) Every relative link in every walked file resolves, and every #anchor on a .md target lands.
  const verdicts = walked.flatMap((rel) => judgeFile(tree, rel));
  const broken = verdicts.filter((v) => v.problem).map(describe);
  assert.deepEqual(broken, [], `broken links in live docs:\n  ${broken.join('\n  ')}`);
  const anchorsChecked = verdicts.filter((v) => v.anchorChecked);

  // (c) THE CONTROL for anchors on real docs: these must have been found and verified.
  const verified = new Set(anchorsChecked.map((v) => `${v.from} ${v.raw}`));
  const unverified = ANCHORED_LINKS.filter((l) => !verified.has(`${l.from} ${l.raw}`)).map(
    (l) => `${l.from}: ${l.raw}`,
  );
  assert.deepEqual(
    unverified,
    [],
    `these anchored links were not found and verified (an edited doc means updating ANCHORED_LINKS; ` +
      `${anchorsChecked.length} anchors were verified in total, and 0 means the anchor check is broken):\n  ` +
      unverified.join('\n  '),
  );

  // (d) The indexes are complete. The expectation is the filesystem; the index is what is checked.
  for (const index of [DOCS_INDEX, ADR_INDEX]) {
    assert.equal(lookup(tree, index), 'file', `${index} is missing`);
    const yielded = parse(tree, index).links.filter((l) => !isExternal(l.raw)).length;
    assert.ok(
      yielded >= INDEX_MIN_LINKS[index],
      `${index} yields ${yielded} relative links, below the floor of ${INDEX_MIN_LINKS[index]}: ` +
        'the index was emptied or the link scanner is broken',
    );
  }
  let indexed = 0;
  const gaps = indexGaps(tree, walked);
  assert.deepEqual(Object.keys(gaps).sort(), Object.keys(MUST_INDEX).sort(), 'every index has a MUST_INDEX entry');
  for (const [index, { required, missing, repeated }] of Object.entries(gaps)) {
    assert.equal(lookup(tree, index), 'file', `${index} is missing, and ${required.length} files need it`);
    const unexpected = MUST_INDEX[index].filter((rel) => !required.includes(rel));
    assert.deepEqual(
      unexpected,
      [],
      `the coverage check no longer requires ${index} to link: ${unexpected.join(', ')} — the walk, ` +
        'filesIn() or the required-set filter is broken, or MUST_INDEX names a file that has moved',
    );
    assert.deepEqual(missing, [], `${index} does not link: ${missing.join(', ')}`);
    assert.deepEqual(
      repeated,
      [],
      `${index} links each of these more than once; list a page once, under the reader it serves: ` +
        repeated.join(', '),
    );
    indexed += required.length;
  }

  // (e) The front door: every relative reference resolves, code spans naming a doc included.
  let checked = 0;
  for (const docPath of DOCS) {
    const refs = referencesIn(tree, docPath);
    const missingTargets = refs
      .filter((ref) => !lookup(tree, ref.target))
      .map((ref) => `${docPath}: \`${ref.raw}\` (${ref.kind}) -> ${ref.target} does not exist`);
    assert.deepEqual(missingTargets, [], `broken references in the front-door docs:\n  ${missingTargets.join('\n  ')}`);
    checked += refs.length;

    // (f) THE CONTROL. Required targets are named independently of the document, so an extractor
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

  // (g) README's plugin section still says the thing, and still routes the reader to both
  //     documents that explain it.
  const readme = tree.read('README.md');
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

  // (h) The quoted sentence is still SECURITY.md's, not a paraphrase README invented.
  assert.ok(
    tree.read('SECURITY.md').includes(QUOTED_SENTENCE),
    `SECURITY.md no longer contains the sentence README quotes from it: "${QUOTED_SENTENCE}" — ` +
      'update README.md, SECURITY.md and this file together',
  );
  assert.ok(readme.includes(QUOTED_SENTENCE), `README.md no longer quotes SECURITY.md's "${QUOTED_SENTENCE}"`);

  console.log(
    `PASS test_doc_links_resolve (${verdicts.length} relative links and ${anchorsChecked.length} anchors ` +
      `resolved across ${walked.length} docs; ${indexed} index entries present; ${checked} front-door ` +
      `references and ${Object.values(REQUIRED_REFERENCES).flat().length} required targets present; ` +
      `ignore rules: ${tree.ignoreRules === 'git' ? 'git' : 'none, the root has no .git'})`,
  );
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
