'use strict';

// Every ordered read must have declared WHICH ordering contract it carries.
//
// MCP 2026-07-28 asks for a DETERMINISTIC tool order, not a sorted one. Those are different
// claims, and on 2026-08-04 the difference was got wrong three times in a single day — once
// nearly filing a correct server as defective, once writing a test that failed a correct result,
// once avoided only by luck. Comments at each site were the mitigation that failed all three
// times, so this is the enforceable version.
//
// Two halves:
//
//   DISCOVERY. Every ORDER BY in the compiled plugin-db is found and matched against the registry
//   below. A new ordered query with no declared contract fails this suite. That is the real future
//   failure — not someone rewriting an existing sort, but someone adding one and nobody deciding
//   what it promises.
//
//   BEHAVIOUR. Each registered surface is exercised against the contract it declares, using the
//   vocabulary in helpers/ordering.js. Declaring 'sorted' and returning something merely stable
//   fails here, and so does the reverse.
//
// Deliberately NOT done: grepping testing/ for `.sort()`. Legitimate uses are everywhere —
// normalising a set before comparing it is correct and common — so that guard would be noise, and
// a noisy guard gets switched off, which is worse than no guard.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { assertDeterministic, assertSortedBy, assertRankedBy } = require('./helpers/ordering');

const REPO = path.resolve(__dirname, '..');
const DB_DIST = path.join(REPO, 'dist-ts', 'src', 'plugins', 'db');
const DB_FILE = path.join(DB_DIST, 'plugin-db.js');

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
 * The declared contract for every ordered read, keyed by its exact ORDER BY clause.
 *
 *   sorted        — the result is alphabetical by a stated key, and that IS the promise.
 *   deterministic — the result is the same every time but is NOT alphabetical. Asserting
 *                   sortedness against one of these fails a correct server.
 *   ranked        — ordered by a non-name key on purpose (newest first, builtins first).
 *
 * A clause appears here at most once even if two queries share it; the surfaces list names each.
 */
const CONTRACTS = [
  {
    clause: 'ORDER BY tool_name ASC, plugin_id ASC',
    surface: 'getActiveToolNames',
    contract: 'sorted',
    why: 'Feeds the /health tool count and registry stats. Alphabetical is the promise, and the plugin_id tiebreak makes it total — plugin_tools is UNIQUE(plugin_id, tool_name), so the name alone is not unique across plugins.',
  },
  {
    clause: 'ORDER BY is_builtin DESC, name ASC, id ASC',
    surface: 'getActivePlugins',
    contract: 'ranked',
    why: 'Governs boot activation order, and therefore the WIRE order of tools/list. Builtins deliberately come first, so this is NOT alphabetical and must never be asserted as such.',
  },
  {
    clause: "ORDER BY is_builtin DESC, name ASC, CASE lifecycle_state WHEN 'active' THEN 0 ELSE 1 END, id ASC",
    surface: 'getBootActivationPlugins',
    contract: 'ranked',
    why: 'The same read as getActivePlugins with the rows a boot recorded as error added, so a plugin that recovers registers in the same place. Within one name the version that serves is tried first, because the first one tried takes the names.',
  },
  {
    clause: 'ORDER BY is_builtin DESC, name ASC',
    surface: 'getAllPlugins',
    contract: 'ranked',
    why: 'The listing view. Same ranking as getActivePlugins so the two views of one table cannot disagree.',
  },
  {
    clause: 'ORDER BY plugin_id ASC, name ASC',
    surface: 'getCapabilityStates',
    contract: 'deterministic',
    why: 'Sorted WITHIN each kind, but emitted as a fixed tool/resource/prompt sequence. The flat array is therefore not alphabetical: "prompt" sorts before "tool" while prompts come last. This is the exact clause a test wrongly asserted as sorted.',
  },
  {
    clause: 'ORDER BY name ASC',
    surface: 'getDisabledCapabilities',
    contract: 'deterministic',
    why: 'Same shape as getCapabilityStates — alphabetical per kind, fixed kind sequence overall.',
  },
  {
    clause: 'ORDER BY installed_at DESC LIMIT 1',
    surface: 'getPluginByName',
    contract: 'ranked',
    why: 'Picks the most recently installed row when a name has several. A single-row pick, not a list order.',
  },
  {
    clause:
      "ORDER BY CASE lifecycle_state WHEN 'active' THEN 0 WHEN 'updating' THEN 1 WHEN 'error' THEN 2 WHEN 'inactive' THEN 3 ELSE 4 END, last_activated DESC, installed_at DESC, id ASC LIMIT 1",
    surface: 'getLastServedPlugin',
    contract: 'ranked',
    why: 'Picks the version update() replaces, and the one a new version takes its switched-off capabilities from: the one serving, else the one that served last, else one that was only installed. A single-row pick, not a list order.',
  },
  {
    clause:
      "ORDER BY CASE lifecycle_state WHEN 'active' THEN 0 WHEN 'error' THEN 1 ELSE 2 END, last_activated DESC, id ASC",
    surface: 'getReleaseReplacingBuiltin',
    contract: 'ranked',
    why: 'Picks the release a built-in is off for, which the boot log names: the one serving, then one that failed, then the one turned off that served last. A single-row pick, not a list order.',
  },
  {
    clause: 'ORDER BY id DESC LIMIT ?',
    surface: 'getAuditLog',
    contract: 'ranked',
    why: 'Newest entry first, by the id entries are written under, which also is the page cursor. Alphabetical would be meaningless.',
  },
  {
    clause: 'ORDER BY id ASC LIMIT ?',
    surface: 'pruneAuditLog (oldest)',
    contract: 'ranked',
    why: 'Picks the oldest audit entries to replace with a summary. Never returned to a caller.',
  },
  {
    clause: 'ORDER BY id DESC LIMIT 1',
    surface: 'pruneAuditLog (summary)',
    contract: 'ranked',
    why: 'Picks the one summary entry there is. A single-row pick, not a list order.',
  },
  {
    clause: 'ORDER BY is_active DESC, added_at ASC, id ASC',
    surface: 'listTrustedKeyRecords',
    contract: 'ranked',
    why: 'The trust-store listing. Keys that verify now come first, because they decide what installs; revoked keys follow; each group is oldest-added first, with the id as the tiebreak. Not alphabetical.',
  },
  {
    clause: 'ORDER BY name ASC, id ASC',
    surface: 'getNonBuiltinDistHashes',
    contract: 'sorted',
    why: 'Feeds the one read-only boot summary of non-built-in rows still recorded under a retired v1 dist hash. Alphabetical by name is the promise, so the operator reads the same list on every boot; id (name@version) breaks the tie between versions of one name.',
  },
];

/**
 * Every ORDER BY the compiled plugin-db actually issues.
 *
 * Reads STRING LITERALS, not raw source, so prose in a comment cannot be mistaken for a query. A
 * comment in this very file's source explains that a query "used to have no ORDER BY" — a naive
 * grep pulls that in and demands a contract for an English sentence. Same class of mistake as the
 * blessed-plugin builder scanning compiled output with a regex that does not skip comments.
 *
 * Comments are stripped first because a literal-extractor alone trips over the apostrophe in
 * "SQLite's": it opens a string that swallows the rest of the file.
 */
function discoverOrderedQueries() {
  const source = fs.readFileSync(DB_FILE, 'utf8');
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    // (?<!:) keeps the // of a URL inside a string literal from being read as a comment.
    .replace(/(?<!:)\/\/[^\n]*/g, ' ');
  const literals = withoutComments.match(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g) || [];

  const found = new Set();
  for (const literal of literals) {
    if (!/ORDER BY/i.test(literal)) {
      continue;
    }
    const clause = literal
      .replace(/^['"`]|['"`]$/g, '')
      .match(/ORDER BY.*/i)[0]
      .trim();
    found.add(clause.replace(/\s+/g, ' '));
  }
  return found;
}

function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-ordering-'));
  const { DATA_DIR, PLUGIN_DB_PATH, PLUGIN_TRUST_SHIPPED_KEYS } = process.env;
  const saved = { DATA_DIR, PLUGIN_DB_PATH, PLUGIN_TRUST_SHIPPED_KEYS };
  // The clauses order rows; a key the server ships with is not one, and is listed ahead of them.
  process.env.PLUGIN_TRUST_SHIPPED_KEYS = 'false';
  process.env.DATA_DIR = dir;
  process.env.PLUGIN_DB_PATH = path.join(dir, 'plugin_store.db');
  const purge = () => {
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(DB_DIST + path.sep)) delete require.cache[key];
    }
  };
  purge();
  try {
    return fn(require(DB_FILE));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    purge();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function seed(
  db,
  { id, name, tools, prompts = [], isBuiltin = 1, state = 'active', installedAt = '2026-01-01T00:00:00.000Z' },
) {
  db.insertPlugin({
    id,
    name,
    version: id.split('@')[1],
    manifest_json: JSON.stringify({ capabilities: { tools, prompts } }),
    dist_hash: 'sha256:test',
    bundle_size_bytes: 0,
    signature_data: null,
    signature_verified: 0,
    signer_key_id: null,
    signer_type: null,
    lifecycle_state: state,
    is_builtin: isBuiltin,
    installed_at: installedAt,
    installed_by: 'test',
    source_url: null,
    source_type: 'builtin',
    previous_version_id: null,
    update_pending: 0,
    manifest: { capabilities: { tools, resources: [], prompts } },
  });
  db.setPluginCapabilityActiveState(id, state === 'active');
}

function main() {
  const declared = new Map(CONTRACTS.map((entry) => [entry.clause, entry]));
  const found = discoverOrderedQueries();

  check('the scanner reads queries, not prose', () => {
    // A guard whose discovery silently finds nothing passes forever while checking nothing.
    assert.ok(found.size >= CONTRACTS.length, `discovery found only ${found.size} clauses — the scanner is broken`);
    for (const clause of found) {
      assert.match(clause, /^ORDER BY /, `not a query clause: ${clause}`);
      assert.doesNotMatch(clause, /whatever|used to|SQLite happens/i, `prose leaked into discovery: ${clause}`);
    }
  });

  check('every ordered query has a declared contract', () => {
    const undeclared = [...found].filter((clause) => !declared.has(clause));
    assert.deepEqual(
      undeclared,
      [],
      `a new ordered read must declare whether it is sorted, deterministic or ranked. ` +
        `Add it to CONTRACTS in this file: ${undeclared.join(' | ')}`,
    );
  });

  check('the registry has no stale entries', () => {
    // A contract for a query that no longer exists is worse than none: it reads as coverage.
    const orphaned = CONTRACTS.filter((entry) => !found.has(entry.clause)).map((entry) => entry.surface);
    assert.deepEqual(orphaned, [], `declared but no longer issued: ${orphaned.join(', ')}`);
  });

  check('every contract states which of the three it is, and why', () => {
    for (const entry of CONTRACTS) {
      assert.ok(
        ['sorted', 'deterministic', 'ranked'].includes(entry.contract),
        `${entry.surface}: unknown contract "${entry.contract}"`,
      );
      assert.ok(entry.why && entry.why.length > 40, `${entry.surface}: the reason must be written down, not implied`);
    }
  });

  // ---- behaviour: each surface exercised against the contract it declares -------------------

  check('getActiveToolNames is SORTED, as declared', () => {
    withDb((db) => {
      seed(db, { id: 'zeta@1.0.0', name: 'zeta', tools: ['t_zulu', 'r_alpha'] });
      seed(db, { id: 'alpha@1.0.0', name: 'alpha', tools: ['m_mike'] });
      assertSortedBy(db.getActiveToolNames(), (name) => name, 'getActiveToolNames');
      assertDeterministic(() => db.getActiveToolNames(), 'getActiveToolNames');
    });
  });

  check('getActivePlugins is RANKED (builtins first), and is NOT alphabetical', () => {
    withDb((db) => {
      seed(db, { id: 'aaa-third@1.0.0', name: 'aaa-third', tools: ['a'], isBuiltin: 0 });
      seed(db, { id: 'zzz-builtin@1.0.0', name: 'zzz-builtin', tools: ['z'], isBuiltin: 1 });
      const ids = assertDeterministic(() => db.getActivePlugins().map((p) => p.id), 'getActivePlugins');

      // The declared ranking: builtins before third-party, then by name.
      assert.deepEqual(ids, ['zzz-builtin@1.0.0', 'aaa-third@1.0.0']);
      // And the point of declaring it 'ranked': asserting sortedness here would FAIL a correct
      // result. This is the mistake, reproduced deliberately so the contract is not decorative.
      assert.throws(
        () => assertSortedBy(ids, (id) => id, 'wrong-contract'),
        /contract is sortedness/,
        'a ranked surface must fail a sortedness assertion — otherwise the distinction is fiction',
      );
    });
  });

  check('getBootActivationPlugins is RANKED like getActivePlugins, with the error rows in place', () => {
    withDb((db) => {
      seed(db, { id: 'aaa-third@1.0.0', name: 'aaa-third', tools: ['a'], isBuiltin: 0 });
      seed(db, { id: 'mmm-failed@1.0.0', name: 'mmm-failed', tools: ['m'], isBuiltin: 0, state: 'error' });
      seed(db, { id: 'nnn-off@1.0.0', name: 'nnn-off', tools: ['n'], isBuiltin: 0, state: 'inactive' });
      seed(db, { id: 'zzz-builtin@1.9.0', name: 'zzz-builtin', tools: ['z'], isBuiltin: 1 });
      // Sorts first as text, and must not go first: it failed because the other one serves.
      seed(db, { id: 'zzz-builtin@1.10.0', name: 'zzz-builtin', tools: ['z'], isBuiltin: 1, state: 'error' });
      const ids = assertDeterministic(() => db.getBootActivationPlugins().map((p) => p.id), 'getBootActivationPlugins');

      // Builtins first, then by name; the error row sits where it would if it were active, and an
      // inactive row is not tried at all.
      assert.deepEqual(ids, ['zzz-builtin@1.9.0', 'zzz-builtin@1.10.0', 'aaa-third@1.0.0', 'mmm-failed@1.0.0']);
      assert.throws(
        () => assertSortedBy(ids, (id) => id, 'wrong-contract'),
        /contract is sortedness/,
        'a ranked surface must fail a sortedness assertion — otherwise the distinction is fiction',
      );
      // And getActivePlugins still lists only what is active: update() reads it as "what is serving".
      assert.deepEqual(
        db.getActivePlugins().map((p) => p.id),
        ['zzz-builtin@1.9.0', 'aaa-third@1.0.0'],
      );
    });
  });

  check('getReleaseReplacingBuiltin is RANKED: serving, then failed, then turned off', () => {
    withDb((db) => {
      const pick = () =>
        assertDeterministic(() => db.getReleaseReplacingBuiltin('p')?.id, 'getReleaseReplacingBuiltin');
      seed(db, { id: 'p@1.0.0', name: 'p', isBuiltin: 1 });
      seed(db, { id: 'p@5.0.0', name: 'p', isBuiltin: 0, state: 'installed' });
      assert.equal(pick(), undefined, 'neither the built-in nor a release that never served');
      seed(db, { id: 'p@2.0.0', name: 'p', isBuiltin: 0, state: 'inactive' });
      assert.equal(pick(), undefined, 'turned off without ever having been activated');
      db.setPluginLifecycleState('p@2.0.0', 'active');
      db.setPluginLifecycleState('p@2.0.0', 'inactive');
      assert.equal(pick(), 'p@2.0.0');
      seed(db, { id: 'p@4.0.0', name: 'p', isBuiltin: 0, state: 'error' });
      assert.equal(pick(), 'p@4.0.0');
      seed(db, { id: 'p@3.0.0', name: 'p', isBuiltin: 0 });
      assert.equal(pick(), 'p@3.0.0');
    });
  });

  check('getLastServedPlugin is RANKED: what served, before what was only installed', () => {
    withDb((db) => {
      const pick = (except) =>
        assertDeterministic(() => db.getLastServedPlugin('p', except)?.id, 'getLastServedPlugin');
      assert.equal(pick(), undefined);
      seed(db, { id: 'p@9.0.0', name: 'p', isBuiltin: 0, state: 'installed', installedAt: '2026-09-01T00:00:00.000Z' });
      assert.equal(pick(), 'p@9.0.0');
      seed(db, { id: 'p@1.0.0', name: 'p', isBuiltin: 0, state: 'inactive' });
      assert.equal(pick(), 'p@1.0.0');
      seed(db, { id: 'p@2.0.0', name: 'p', isBuiltin: 0, state: 'error' });
      assert.equal(pick(), 'p@2.0.0');
      seed(db, { id: 'p@3.0.0', name: 'p', isBuiltin: 0, state: 'updating' });
      assert.equal(pick(), 'p@3.0.0');
      seed(db, { id: 'p@4.0.0', name: 'p', isBuiltin: 0 });
      assert.equal(pick(), 'p@4.0.0');
      assert.equal(pick('p@4.0.0'), 'p@3.0.0');
    });
  });

  check('getCapabilityStates is DETERMINISTIC but not alphabetical', () => {
    withDb((db) => {
      seed(db, { id: 'p@1.0.0', name: 'p', tools: ['t_one'], prompts: ['p_one'] });
      const keys = assertDeterministic(
        () => db.getCapabilityStates(['p@1.0.0']).map((c) => `${c.kind}:${c.name}`),
        'getCapabilityStates',
      );
      assert.deepEqual(keys, ['tool:t_one', 'prompt:p_one'], 'fixed kind sequence: tools before prompts');
      // 'prompt' sorts before 'tool', so the correct result is not alphabetical. Exactly the
      // assertion that was wrong in test_capability_visibility.js before it was fixed.
      assert.notDeepEqual(keys, [...keys].sort(), 'guard: this surface must genuinely not be alphabetical');
    });
  });

  check('getAuditLog is RANKED newest-first', () => {
    withDb((db) => {
      seed(db, { id: 'p@1.0.0', name: 'p', tools: ['t'] });
      db.auditLog('p@1.0.0', 'p', '1.0.0', 'activated', 'test');
      db.auditLog('p@1.0.0', 'p', '1.0.0', 'deactivated', 'test');
      const entries = db.getAuditLog('p@1.0.0', 10);
      assert.ok(entries.length >= 2, 'need at least two entries to have an order at all');
      assertRankedBy(entries, (a, b) => (a.occurred_at < b.occurred_at ? 1 : -1), 'getAuditLog');
    });
  });

  check('listTrustedKeyRecords is RANKED: active keys first, then oldest-added, and is NOT alphabetical', () => {
    withDb((db) => {
      // One key for every row: the ordering reads the dates, and the store refuses what is not a key.
      const { publicKey } = crypto.generateKeyPairSync('ed25519');
      const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
      const key = (id, addedAt) =>
        db.insertTrustedKey({
          id,
          key_type: 'enterprise',
          algorithm: 'Ed25519',
          public_key_pem: publicKeyPem,
          owner: null,
          enterprise_id: null,
          added_at: addedAt,
          added_by: 'test',
        });
      key('aaa-revoked', '2026-01-01T00:00:00.000Z');
      key('mmm-newer', '2026-03-01T00:00:00.000Z');
      key('zzz-older', '2026-02-01T00:00:00.000Z');
      db.revokeTrustedKey('aaa-revoked', 'ordering fixture', 'test');
      const ids = assertDeterministic(() => db.listTrustedKeyRecords().map((row) => row.id), 'listTrustedKeyRecords');

      assert.deepEqual(ids, ['zzz-older', 'mmm-newer', 'aaa-revoked']);
      assert.throws(
        () => assertSortedBy(ids, (id) => id, 'wrong-contract'),
        /contract is sortedness/,
        'a ranked surface must fail a sortedness assertion — otherwise the distinction is fiction',
      );
    });
  });

  check('assertDeterministic catches a genuinely unstable producer', () => {
    // The helper is the thing everything else leans on. If it passed against instability, every
    // determinism claim in the repo would be worthless.
    let call = 0;
    assert.throws(
      () => assertDeterministic(() => (call++ === 0 ? ['a', 'b'] : ['b', 'a']), 'unstable'),
      /two independent reads must agree/,
    );
  });

  if (failures > 0) {
    console.error(`FAIL test_ordering_contract (${failures} assertion(s) failed)`);
    process.exit(1);
  }
  console.log(`PASS test_ordering_contract (${found.size} ordered queries, all with declared contracts)`);
}

main();
