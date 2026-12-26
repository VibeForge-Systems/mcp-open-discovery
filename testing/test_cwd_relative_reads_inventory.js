'use strict';

// EVERY PLACE THE CODE ASSUMES WHAT THE WORKING DIRECTORY IS.
//
// The server used to be correct only when launched with cwd = its app root (the systemd unit sets
// WorkingDirectory; the container sets WORKDIR; the dev tree runs npm scripts from the repo root).
// A handful of reads resolved paths against process.cwd() and worked only because every launcher
// happened to agree, and the one launcher the project does not control, an MCP client spawning a
// stdio server from an arbitrary directory, did not: it got a server with no plugins. The host
// now resolves its own tree from src/runtime/app-root.ts, and the checks at the bottom of this
// file hold it there. Plugin bundles still carry the anchors recorded below. An inventory of them
// was taken by hand on 2026-08-01 and was stale within two weeks, because nothing failed when the
// set changed.
//
// This suite is the inventory, kept honest by being executable. Every process.cwd() path anchor
// in src/ and plugins/src/*/src/ must appear in CWD_ANCHOR_ALLOWLIST below, classified as one of:
//
//   'app-tree-read'           reads a file out of the application tree via cwd. The load-bearing
//                             class: these are the sites that break the day a launcher stops
//                             running the process from the install root.
//   'app-tree-read-fallback'  the same read, but only on a path that executes when host services
//                             are NOT injected (PR #57 demoted the host-adapter dist-ts requires
//                             to warned fallbacks — it did not delete them, and a code path that
//                             exists is a code path that runs somewhere).
//   'env-default'             cwd is only the DEFAULT for an env-overridable location (DATA_DIR,
//                             PLUGINS_ROOT, MEMORY_DB_PATH, PLUGIN_STAGING_DIR). Deployments
//                             override these; the systemd unit runs with a read-only cwd and
//                             points DATA_DIR at /var/lib.
//   'not-a-read'              cwd is used for something other than filesystem access.
//
// ADVISORY BY DESIGN, ENUMERATED BY FORCE. A cwd-relative read from the application tree is
// legitimate — this is not a style rule and adding one is allowed. What is not allowed is adding
// one SILENTLY: a new anchor fails this suite until it is deliberately recorded here with a
// classification, and a recorded anchor that disappears fails the other way until its entry is
// deleted (the record being stale is exactly how the 2026-08-01 inventory rotted). Same
// both-directions shape as test_bundle_self_containment.js uses for grants.
//
// THE SCAN READS LOGICAL LINES, NOT PHYSICAL ONES, and it learned that the hard way. It used to
// match line by line. During PR #89's prettier sweep the formatter wrapped snmp's anchor across
// four physical lines —
//
//     const cwdParts = process
//       .cwd()
//       .split(/[\\/]+/)
//       .filter(Boolean);
//
// — after which `process.cwd(` sat on no single line and the matcher could not see it. That run
// went red on the STALE-ENTRY direction, which is the teeth working; but had the anchor been NEW
// rather than recorded, a wrapped chain would have entered the tree UNSEEN. The workaround at the
// time was to keep snmp's call on one line and ask future authors to leave it there. A scanner you
// have to format around is a hostage, not a gate — the same formatting-evasion shape this project
// exists to eliminate — so the file is now UNWRAPPED before matching: physical lines are re-joined
// into the one line prettier would have printed at infinite width (tight after `(`/`[` and before
// a leading `.`/`)`/`]`/`,`/`;`, dropping the trailing comma prettier adds ahead of a wrapped
// closer, one space otherwise), carrying a map back to the source line so every reported
// file:line stays exact. unwrapSource is pinned by synthetic fixtures below rather than trusted,
// because a detector nobody tests is the one that quietly stops detecting.
//
// THE HOSTAGE IS STILL STANDING, and this suite no longer needs it. plugins/src/snmp/src/tools.ts
// still splits its anchor into `const cwd = process.cwd();` plus a comment asking authors not to
// reflow it, and the entry below still records that two-statement shape. Removing the comment is a
// plugins/src/ edit, and tsc emits comments, so dist/tools.js changes bytes and mcp-plugin.json's
// dist.hash goes stale with it — a plugin rebuild, which is why the removal did not ride along with
// the detector fix. Whoever picks it up: delete both comment lines, fold the two statements back
// into one `const cwdParts = process.cwd().split(/[\\/]+/).filter(Boolean);` however prettier wants
// to wrap it, and update that entry's pattern to the unwrapped one-line form. Checked against a
// scratch copy of the tree: this suite stays green on the four-line wrapped shape.
//
// THE SCAN IS A TEXTUAL PROXY, and says so: it matches `process.cwd(` and fs calls handed a
// relative string literal. Aliasing (`const cwd = process.cwd`) would evade it, and so would a
// comment wedged into the middle of a chain (`process // note` then `.cwd()`), which unwrapping
// joins but does not strip; both are code review problems, not one more regex. One known cwd
// dependence is NOT in this list because no literal anchors it: openapi-bridge resolves an
// operator-supplied relative `spec.file` against cwd (plugins/src/openapi-bridge/src/config.ts
// documents why, and deriveRequiredFsReads turns it into an explicit grant), so it is already
// enumerated where it matters.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

/**
 * One entry per process.cwd() occurrence. `pattern` is a substring of the UNWRAPPED source that
 * must CONTAIN the anchor it records — precise enough to pin one occurrence in `file`, so two
 * anchors in the same file get two entries. Write it as the single line prettier would print at
 * infinite width; how the source happens to be wrapped today is not part of the record, and
 * rewrapping it must never change this list. Line numbers are deliberately not used: they churn
 * with every unrelated edit.
 */
const CWD_ANCHOR_ALLOWLIST = [
  // --- host: none of its reads depend on the working directory ---
  //
  // The host's app-tree reads (builtin sources, schema.sql, the dependency allowlist, the
  // validation script's manifest and zip) and its DATA_DIR / PLUGINS_ROOT defaults all resolve from
  // src/runtime/app-root.ts, which derives the app root from its own __dirname. Until that change,
  // this block recorded nine anchors here, and the first four were why a stdio client launched
  // from `/` got a server with no plugins (testing/test_foreign_cwd_boot.js). The one host entry
  // left reports the cwd in an error message and reads nothing.
  {
    file: 'src/plugins/plugin-registry.ts',
    pattern: 'const cwd = process.cwd()',
    kind: 'not-a-read',
    why: 'named in the "no built-in plugins" refusal so an operator can see it was NOT consulted',
  },

  // --- plugins: host-build requires that survive only as no-injection fallbacks (PR #57) ---
  {
    file: 'plugins/src/marketplace/src/host-adapter.ts',
    pattern: "process.cwd(), 'dist-ts', 'src', 'plugins', 'db', 'plugin-db.js'",
    kind: 'app-tree-read-fallback',
    why: 'require()d only when pluginDb was not injected; warns, then reaches into the host build',
  },
  {
    file: 'plugins/src/marketplace/src/host-adapter.ts',
    pattern: "process.cwd(), 'dist-ts', 'src', 'plugins', 'plugin-manager.js'",
    kind: 'app-tree-read-fallback',
    why: 'require()d only when pluginManager was not injected',
  },
  {
    file: 'plugins/src/registry-tools/src/host-adapter.ts',
    pattern: "process.cwd(), 'dist-ts', 'src', 'plugins', 'plugin-manager.js'",
    kind: 'app-tree-read-fallback',
    why: 'require()d only when pluginManager was not injected',
  },
  {
    file: 'plugins/src/registry-tools/src/host-adapter.ts',
    pattern: "process.cwd(), 'dist-ts', 'src', 'plugins', 'db', 'plugin-db.js'",
    kind: 'app-tree-read-fallback',
    why: 'require()d only when pluginDb was not injected',
  },

  // --- cwd as the default for an env-overridable location: plugin bundles only ---
  //
  // These are unreachable from a server boot: startServer() publishes the resolved DATA_DIR and
  // PLUGINS_ROOT into the environment before any plugin activates (pinRuntimeRoots in
  // src/runtime/app-root.ts), so the cwd branch runs only when a bundle is loaded by something that
  // did not boot the host. Folding them onto the app root would mean rebuilding and re-hashing each
  // bundle for a branch the server no longer takes.
  {
    file: 'plugins/src/credentials/src/creds-crypto.ts',
    pattern: "process.env.DATA_DIR || path.join(process.cwd(), 'data')",
    kind: 'env-default',
    why: 'DATA_DIR default for the credential store; systemd overrides to /var/lib',
  },
  {
    file: 'plugins/src/proxmox/src/creds-crypto.ts',
    pattern: "process.env.DATA_DIR || path.join(process.cwd(), 'data')",
    kind: 'env-default',
    why: 'DATA_DIR default for the credential store (vendored twin of the credentials copy)',
  },
  {
    file: 'plugins/src/marketplace/src/index.ts',
    pattern: "process.env.DATA_DIR || path.join(process.cwd(), 'data')",
    kind: 'env-default',
    why: 'DATA_DIR default for plugin_extractions',
  },
  {
    file: 'plugins/src/marketplace/src/index.ts',
    pattern: "process.env.PLUGINS_ROOT || path.join(process.cwd(), 'plugins')",
    kind: 'env-default',
    why: 'PLUGINS_ROOT default handed to the verify child process env',
  },
  {
    file: 'plugins/src/memory-cmdb/src/store.ts',
    pattern: "path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'mcp_memory.db')",
    kind: 'env-default',
    why: 'memory DB location default (MEMORY_DB_PATH, then DATA_DIR, then cwd/data)',
  },
  {
    file: 'plugins/src/memory-cmdb/src/store.ts',
    pattern: "path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'))",
    kind: 'env-default',
    why: 'directory of the one file the import reads — the same DATA_DIR default, resolved',
  },

  // --- cwd used for something other than filesystem access ---
  {
    file: 'plugins/src/snmp/src/tools.ts',
    pattern: 'const cwd = process.cwd()',
    kind: 'not-a-read',
    why: 'compose project name derived from the cwd basename; COMPOSE_PROJECT_NAME overrides',
  },
];

/**
 * fs calls handed a relative string LITERAL resolve against cwd too, without ever mentioning
 * process.cwd(). None exist today; one that appears must be recorded here the same way (or, far
 * more likely, anchored to __dirname / an env-derived root instead).
 */
const RELATIVE_LITERAL_ALLOWLIST = [];

const KNOWN_KINDS = new Set(['app-tree-read', 'app-tree-read-fallback', 'env-default', 'not-a-read']);

const SCAN_ROOTS = ['src', ...listPluginSourceRoots()];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-ts']);
// Both detectors run over UNWRAPPED text (see unwrapSource), so `\s*` here spans what used to be a
// line break. Both are global: one physical line may carry more than one anchor.
const CWD_ANCHOR_RE = /process\s*\.\s*cwd\s*\(/g;
// fs read-ish call handed a string literal that is not absolute (posix `/…` or windows `C:\…`)
// and not a template hole. `require(` is absent on purpose: require('./x') is module-relative.
const RELATIVE_LITERAL_RE =
  /\b(?:readFileSync|readFile|createReadStream|readdirSync|readdir|statSync|lstatSync|existsSync|openSync|accessSync|realpathSync)\s*\(\s*(['"`])(?!\/)(?![A-Za-z]:[\\/])(?!\$\{)/g;

// A physical line is re-joined tight after one of these openers …
const JOIN_TIGHT_AFTER = new Set(['(', '[']);
// … and tight before one of these continuation characters. Anything else gets a single space.
// `{`/`}` are in neither on purpose: prettier's one-line form of an object literal is spaced
// (`{ a: 1 }`), and a block brace reads as a word boundary too.
const JOIN_TIGHT_BEFORE = new Set(['.', ')', ']', ',', ';']);
const TRAILING_COMMA_CLOSERS = new Set([')', ']', '}']);
const EXCERPT_RADIUS = 100;

function listPluginSourceRoots() {
  const base = path.join(REPO_ROOT, 'plugins', 'src');
  return fs
    .readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join('plugins', 'src', entry.name, 'src'))
    .filter((rel) => fs.existsSync(path.join(REPO_ROOT, rel)))
    .sort();
}

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) {
        yield* walk(path.join(dir, entry.name));
      }
    } else if (/\.(?:ts|js|cjs|mjs)$/.test(entry.name)) {
      yield path.join(dir, entry.name);
    }
  }
}

/**
 * Re-join a file's physical lines into the single logical line prettier would have printed with
 * infinite width, keeping a map from the joined text back to the source line each character came
 * from. Blank lines contribute nothing. Returns { text, spans } where spans are ascending and
 * non-overlapping: { start, end, line, source }.
 *
 * The join rules are prettier's own wrapping rules read backwards, so an unwrapped line is byte
 * for byte what an author would have typed had the line fitted — which is what makes the allowlist
 * patterns below independent of formatting.
 */
function unwrapSource(source) {
  const lines = source.split('\n');
  let text = '';
  const spans = [];

  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (trimmed === '') {
      continue;
    }
    if (text !== '') {
      const next = trimmed[0];
      // prettier adds a trailing comma before a wrapped closer; the one-line form has none.
      if (text.endsWith(',') && TRAILING_COMMA_CLOSERS.has(next)) {
        text = text.slice(0, -1);
        spans[spans.length - 1].end -= 1;
      }
      const previous = text[text.length - 1];
      if (!JOIN_TIGHT_AFTER.has(previous) && !JOIN_TIGHT_BEFORE.has(next)) {
        text += ' ';
      }
    }
    spans.push({ start: text.length, end: text.length + trimmed.length, line: index + 1, source: trimmed });
    text += trimmed;
  }

  return { text, spans };
}

/** The span (hence the source line) an unwrapped-text offset came from. */
function spanFor(spans, index) {
  let low = 0;
  let high = spans.length - 1;
  let found = { start: 0, end: 0, line: 1, source: '' };
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (spans[mid].start <= index) {
      found = spans[mid];
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

/** Unwrapped text around a match, clipped to the nearest statement boundaries, for error messages. */
function excerptAround(text, start, end) {
  let from = Math.max(0, start - EXCERPT_RADIUS);
  let to = Math.min(text.length, end + EXCERPT_RADIUS);
  const previousStatement = text.lastIndexOf(';', start);
  if (previousStatement >= from) {
    from = previousStatement + 1;
  }
  const nextStatement = text.indexOf(';', end);
  if (nextStatement !== -1 && nextStatement + 1 <= to) {
    to = nextStatement + 1;
  }
  return `${from > 0 ? '…' : ''}${text.slice(from, to).trim()}${to < text.length ? '…' : ''}`;
}

/** Every match of `re` in one file's unwrapped text, each carrying the source line it started on. */
function collect(relative, unwrapped, spans, re, into) {
  for (const match of unwrapped.matchAll(re)) {
    const start = match.index;
    const end = start + match[0].length;
    const span = spanFor(spans, start);
    into.push({
      file: relative,
      line: span.line,
      text: span.source,
      unwrapped,
      start,
      end,
      excerpt: excerptAround(unwrapped, start, end),
      acrossLines: end > span.end,
    });
  }
}

/**
 * Does `pattern` occur in this hit's unwrapped file text at a position that CONTAINS the hit? The
 * containment is the point: an entry does not merely sit near an anchor, it spells the anchor out,
 * so one recorded read can never excuse a different unrecorded one that happens to share a line.
 */
function recordSpansMatch(hit, pattern) {
  for (let at = hit.unwrapped.indexOf(pattern); at !== -1; at = hit.unwrapped.indexOf(pattern, at + 1)) {
    if (at <= hit.start && at + pattern.length >= hit.end) {
      return true;
    }
  }
  return false;
}

/** { file (repo-relative, forward slashes), line, text, excerpt, … } per match, per detector. */
function scan() {
  const cwdAnchors = [];
  const relativeLiterals = [];
  let filesScanned = 0;

  for (const root of SCAN_ROOTS) {
    for (const absolute of walk(path.join(REPO_ROOT, root))) {
      filesScanned += 1;
      const relative = path.relative(REPO_ROOT, absolute).split(path.sep).join('/');
      const { text, spans } = unwrapSource(fs.readFileSync(absolute, 'utf8'));
      collect(relative, text, spans, CWD_ANCHOR_RE, cwdAnchors);
      collect(relative, text, spans, RELATIVE_LITERAL_RE, relativeLiterals);
    }
  }

  return { cwdAnchors, relativeLiterals, filesScanned };
}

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

function assertBothDirections(occurrences, allowlist, what) {
  // Direction 1: every occurrence the scan found is recorded. Wrapping it over more lines does not
  // hide it: the pattern is matched against the unwrapped text, not the physical line.
  for (const hit of occurrences) {
    const entry = allowlist.find(
      (candidate) => candidate.file === hit.file && recordSpansMatch(hit, candidate.pattern),
    );
    assert.ok(
      entry,
      `UNLISTED ${what} at ${hit.file}:${hit.line}: \`${hit.text}\` (unwrapped: \`${hit.excerpt}\`). ` +
        `If this read is meant to exist, record it in this suite's allowlist with a kind and a why — ` +
        `the point is that the set is enumerated and changes to it are deliberate, not that the read ` +
        `is forbidden. Write the pattern as the single line prettier would print at infinite width.`,
    );
  }

  // Direction 2: every recorded entry still matches something. A stale entry means the inventory
  // has drifted from the code — the exact failure mode that made the hand-kept list worthless.
  for (const entry of allowlist) {
    const matched = occurrences.some((hit) => hit.file === entry.file && recordSpansMatch(hit, entry.pattern));
    assert.ok(
      matched,
      `STALE ENTRY for ${entry.file}: pattern \`${entry.pattern}\` no longer spans any ${what} there. ` +
        `If the read was removed or reshaped, delete or update this entry so the inventory stays true. ` +
        `Reformatting alone should never reach this: patterns match the unwrapped source.`,
    );
  }
}

/**
 * The detector's own fixtures. Every shape here is one prettier actually produces, and every one
 * of them defeated the line-by-line matcher this replaced: the first two by splitting `process
 * .cwd(` itself, the rest by spreading the recorded pattern over lines so a correctly recorded
 * anchor reported as UNLISTED. `wrapped` says the single-line form on `contains` appears on no
 * physical line of `source` — which is what makes the fixture cover the hole rather than decorate
 * it, and is asserted, so a future edit cannot flatten one back into a trivial case unnoticed.
 */
const DETECTOR_FIXTURES = [
  {
    what: 'a plain single-line anchor, which the line-by-line matcher could already see',
    source: "const root = path.join(process.cwd(), 'plugins');",
    line: 1,
    contains: "path.join(process.cwd(), 'plugins')",
    wrapped: false,
  },
  {
    what: 'a call chain broken before every dot — the PR #89 snmp shape',
    source: [
      'function projectName() {',
      '  const parts = process',
      '    .cwd()',
      "    .split('/')",
      '    .filter(Boolean);',
      '  return parts.at(-1);',
      '}',
    ].join('\n'),
    line: 2,
    contains: "process.cwd().split('/').filter(Boolean)",
    wrapped: true,
  },
  {
    what: 'an argument list exploded one per line, trailing comma and all',
    source: ['const schema = path.join(', '  process.cwd(),', "  'src',", "  'schema.sql',", ');'].join('\n'),
    line: 2,
    contains: "path.join(process.cwd(), 'src', 'schema.sql')",
    wrapped: true,
  },
  {
    what: 'an object literal spread over lines, whose one-line form prettier writes bracket-spaced',
    source: ['const options = {', '  cwd: process.cwd(),', '  shell: false,', '};'].join('\n'),
    line: 2,
    contains: 'const options = { cwd: process.cwd(), shell: false }',
    wrapped: true,
  },
  {
    what: 'an env default wrapped after the || it falls back through',
    source: ['const dataDir =', '  process.env.DATA_DIR ||', "  path.join(process.cwd(), 'data');"].join('\n'),
    line: 3,
    contains: "process.env.DATA_DIR || path.join(process.cwd(), 'data')",
    wrapped: true,
  },
];

function main() {
  const { cwdAnchors, relativeLiterals, filesScanned } = scan();

  check('the scan actually covered the source trees', () => {
    // A wrong root would make every allowlist entry report stale at once; this names the real
    // problem first instead.
    assert.ok(filesScanned >= 40, `only ${filesScanned} files scanned — SCAN_ROOTS is not finding the source trees`);
  });

  check('the detector reads logical lines: every shape prettier wraps is seen, at its true line', () => {
    for (const fixture of DETECTOR_FIXTURES) {
      const { text, spans } = unwrapSource(fixture.source);
      const hits = [];
      collect('fixture.ts', text, spans, CWD_ANCHOR_RE, hits);

      assert.equal(hits.length, 1, `${fixture.what}: expected one anchor, found ${hits.length} in \`${text}\``);
      assert.equal(
        hits[0].line,
        fixture.line,
        `${fixture.what}: anchor reported at line ${hits[0].line}, but the source writes it on line ${fixture.line} — ` +
          `a scanner that names the wrong line is barely better than one that misses`,
      );
      assert.ok(
        recordSpansMatch(hits[0], fixture.contains),
        `${fixture.what}: unwrapped to \`${text}\`, in which \`${fixture.contains}\` does not span the anchor`,
      );
    }
  });

  check('the wrapped fixtures are exactly the shapes a line-by-line matcher misses', () => {
    // Without this, a later edit could quietly reflow a fixture onto one line and the check above
    // would keep passing while covering nothing.
    for (const fixture of DETECTOR_FIXTURES) {
      const onOnePhysicalLine = fixture.source.split('\n').some((line) => line.includes(fixture.contains));
      assert.equal(
        onOnePhysicalLine,
        !fixture.wrapped,
        `${fixture.what}: \`${fixture.contains}\` is ${onOnePhysicalLine ? '' : 'not '}on a physical line, ` +
          `which contradicts wrapped: ${fixture.wrapped}`,
      );
    }

    const anchorSplitAcrossLines = DETECTOR_FIXTURES.filter(
      (fixture) => !fixture.source.split('\n').some((line) => /process\s*\.\s*cwd\s*\(/.test(line)),
    );
    assert.ok(
      anchorSplitAcrossLines.length >= 1,
      'no fixture splits the `process.cwd(` token itself across physical lines — the PR #89 shape, ' +
        'where the anchor was invisible rather than merely misclassified, is no longer covered',
    );
  });

  check('every allowlist entry is well-formed', () => {
    for (const entry of CWD_ANCHOR_ALLOWLIST) {
      assert.ok(KNOWN_KINDS.has(entry.kind), `${entry.file}: unknown kind '${entry.kind}'`);
      assert.ok(entry.pattern.length >= 12, `${entry.file}: pattern \`${entry.pattern}\` is too short to pin one line`);
      assert.ok(
        fs.existsSync(path.join(REPO_ROOT, entry.file)),
        `${entry.file} is recorded but does not exist — the file was moved or deleted; move or delete its entries`,
      );
    }
  });

  check('every process.cwd() anchor is recorded, and every record still matches (both directions)', () => {
    assertBothDirections(cwdAnchors, CWD_ANCHOR_ALLOWLIST, 'process.cwd() path anchor');
  });

  check('no fs call takes a relative string literal outside the recorded set', () => {
    assertBothDirections(relativeLiterals, RELATIVE_LITERAL_ALLOWLIST, 'relative-literal fs call');
  });

  check('no unconditional app-tree read depends on the working directory', () => {
    // This set used to be five host files, and the launch contract (systemd WorkingDirectory,
    // container WORKDIR, "run it from the repo root") was argued from it. It is empty now: the host
    // finds its tree through src/runtime/app-root.ts, and the server starts correctly from any
    // directory. An entry here would bring that contract back, so it fails until somebody decides
    // to, and re-reads the deployment docs and README "Connect a client" first.
    const files = Array.from(
      new Set(CWD_ANCHOR_ALLOWLIST.filter((entry) => entry.kind === 'app-tree-read').map((entry) => entry.file)),
    ).sort();
    assert.deepEqual(files, []);
  });

  check('the host reads nothing through the working directory', () => {
    // Narrower than the check above and deliberately so: an env DEFAULT under src/ is also a cwd
    // dependence, of the kind that put plugin_store.db under whichever directory a client happened
    // to launch from. The host's only remaining anchor is a value it reports in an error message.
    const hostReads = CWD_ANCHOR_ALLOWLIST.filter(
      (entry) => entry.file.startsWith('src/') && entry.kind !== 'not-a-read',
    );
    assert.deepEqual(
      hostReads.map((entry) => `${entry.file} (${entry.kind})`),
      [],
      'a host path anchored on process.cwd() is back; resolve it through src/runtime/app-root.ts instead',
    );
  });

  if (failures > 0) {
    console.error(`FAIL test_cwd_relative_reads_inventory (${failures} check(s) failed)`);
    process.exit(1);
  }

  const tally = { 'app-tree-read': 0, 'app-tree-read-fallback': 0, 'env-default': 0, 'not-a-read': 0 };
  for (const entry of CWD_ANCHOR_ALLOWLIST) {
    tally[entry.kind] += 1;
  }
  const acrossLines = cwdAnchors.filter((hit) => hit.acrossLines).length;
  console.log(
    `PASS test_cwd_relative_reads_inventory (${CWD_ANCHOR_ALLOWLIST.length} cwd anchors: ` +
      `${tally['app-tree-read']} app-tree reads, ${tally['app-tree-read-fallback']} injection fallbacks, ` +
      `${tally['env-default']} env-overridable defaults, ${tally['not-a-read']} non-read; ` +
      `${acrossLines} written across more than one physical line)`,
  );
}

main();
