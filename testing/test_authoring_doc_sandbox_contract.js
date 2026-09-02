'use strict';

// docs/PLUGIN_AUTHORING.md must keep telling a plugin author that their code may run in a shared
// sandbox child process, next to co-tenants, under read-only grants that refuse at first tool call.
//
// WHY A GREP AND NOT SOMETHING SMARTER. Because the failure this defends against is a person, not
// a regression. The file spent the whole life of the sandbox never mentioning it: no occurrence of
// "sandbox child", "co-tenant", "crash", "restart" or "retry" in 112 lines, and "process" only
// inside `child_process` at :89 naming a module the guard admits, never once saying where the
// plugin RUNS. Meanwhile the
// facts were written down in SECURITY.md and docs/PLUGIN_SANDBOXING.md — which authors do not read
// first. Nothing noticed, because there was nothing to notice with. The way that section leaves
// again is not a clever refactor; it is one well-meaning edit by someone tidying a doc they have
// not been told is load-bearing. A crude string floor survives that edit and a structural check
// does not, because a structural check is exactly what a rewrite rewrites.
//
// WHAT IT DELIBERATELY DOES NOT DO. It does not assert the doc is CORRECT, and it must not be read
// as saying so: the prose around these phrases can drift from the code and this file would still
// pass. It asserts only that the four load-bearing terms have not been deleted — the difference
// between a doc that is out of date and a doc that never raises the subject. Keeping the claim
// small is what keeps it true.
//
// THE CONTROLS. A grep suite fails silently by grepping nothing: a renamed doc, an empty read, a
// matcher that returns true for everything. So (1) a sentinel that is NOT in the file must be
// reported ABSENT, which is the only proof the matcher can still answer no; (2) the file must
// carry its own H1, so a stub containing just the four phrases does not pass; and (3) the required
// list is floored at a hard-coded count, so deleting entries from the list reddens rather than
// quietly shrinking what is enforced. The floor is a LITERAL on purpose — a count taken from the
// list it guards asserts nothing.
//
// This binds nothing, spawns nothing and touches no network: it reads one file.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DOC_PATH = path.join(__dirname, '..', 'docs', 'PLUGIN_AUTHORING.md');

// The doc's own title. Control (2): proves the file read is the authoring guide and not a stub or
// a stray file that happens to contain the phrases.
const DOC_HEADING = '# Plugin Authoring And Packaging';

// Control (1): must never appear in the doc. If a broken matcher starts answering "present" for
// everything, this is what says so.
const ABSENT_SENTINEL = 'PLUGIN_AUTHORING_GREP_CONTROL_SENTINEL';

// The four terms. Each one is a fact an author could not learn from this file before 2026-09-01,
// and each is the first word someone would delete while shortening the section.
const REQUIRED_PHRASES = [
  {
    phrase: 'child process',
    why: 'a routed built-in runs in the shared sandbox child, not in the server process (plugin-tier-runtime.ts:101)',
  },
  {
    phrase: 'co-tenant',
    why: 'the sandbox boundary is child-vs-host, never tenant-vs-tenant (grants.ts:591, child-host.ts:332)',
  },
  {
    phrase: 'ERR_ACCESS_DENIED',
    why: 'read-only grants refuse at first tool call, not at load (grants.ts:624-626, tool.types.ts:185)',
  },
  {
    phrase: 'MCPOD_SANDBOX_TIER',
    why: 'the variable that actually decides host vs shared-sandbox, absent from the flags list before',
  },
];

// Control (3). Hand-written, and NOT derived from REQUIRED_PHRASES.length — a count taken from the
// collection it checks cannot fail. Raise it when a term is added; lowering it is a deliberate act
// that has to be argued for in the commit that does it.
const REQUIRED_PHRASE_FLOOR = 4;

function main() {
  const text = fs.readFileSync(DOC_PATH, 'utf8');

  assert.ok(
    REQUIRED_PHRASES.length >= REQUIRED_PHRASE_FLOOR,
    `REQUIRED_PHRASES has been shortened to ${REQUIRED_PHRASES.length}; the floor is ${REQUIRED_PHRASE_FLOOR}. ` +
      'Deleting a term here silently un-enforces the section it guards.',
  );

  assert.ok(
    text.includes(DOC_HEADING),
    `${DOC_PATH} does not contain its own H1 (${DOC_HEADING}). This suite may be reading the wrong file, ` +
      'or the doc has been replaced by a stub.',
  );

  assert.ok(
    !text.includes(ABSENT_SENTINEL),
    `the control sentinel ${ABSENT_SENTINEL} appears in the doc. Either it was pasted in, or this suite ` +
      'can no longer tell present from absent and every assertion below is vacuous.',
  );

  const missing = REQUIRED_PHRASES.filter((entry) => !text.includes(entry.phrase));
  assert.equal(
    missing.length,
    0,
    'docs/PLUGIN_AUTHORING.md no longer mentions:\n' +
      missing.map((entry) => `  - "${entry.phrase}" — ${entry.why}`).join('\n') +
      '\nThese are not decoration. An author who cannot learn them from this file learns them from a ' +
      'production incident. If a term genuinely no longer applies, change the code first and say so here.',
  );

  console.log(`PASS test_authoring_doc_sandbox_contract (${REQUIRED_PHRASES.length} required terms present)`);
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
