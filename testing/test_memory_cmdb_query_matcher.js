'use strict';

// mcp_od_memory_query selects keys with a wildcard pattern, and what that costs has to be bounded
// by the input lengths, whatever the pattern holds.
//
// Only '*' is a wildcard. Every other character matches itself, and the pattern may match anywhere
// in the key, so 'host' selects 'ci:host:1'. A '*' does not match a line terminator (LF, CR, U+2028,
// U+2029), because the regular expression the matcher used to build turned '*' into '.*', and '.'
// stops at those. The current matcher keeps that, so a pattern selects exactly the keys it did.
//
// WHAT IS CHECKED:
//   1. Named cases: regular-expression metacharacters are literals, stars may lead, trail, repeat or
//      stand alone, the match is unanchored and case-sensitive, and '*' stops at a line terminator.
//      Each expectation is also checked against the old regular-expression translation, kept below
//      as referenceMatcher, so none of them is invented.
//   2. A seeded differential run: thousands of random patterns over random keys, drawn from an
//      alphabet of metacharacters, stars, backslashes, line terminators and lone surrogates, must
//      select the same keys as referenceMatcher. Inputs stay small so the reference stays fast.
//   3. The pattern bound: 512 characters is accepted, 513 refused, by queryMemory and by the
//      tool's input schema.
//   4. The key bound: mcp_od_memory_set and mcp_od_memory_merge accept a key of 1,024 characters
//      and refuse one of 1,025, in the store and the schema. A longer key that is already stored
//      still reads and matches; only those two writes refuse it.
//   5. Timing, in a child process: patterns with many wildcards against keys that contain every
//      literal piece but do not match must each return within QUERY_BUDGET_MS, which a matcher whose
//      cost is not bounded by the input lengths exceeds. The child is killed after CHILD_TIMEOUT_MS,
//      so a matcher that does not return fails this suite instead of hanging the merge bar.
//   6. The work bound: 10,000 of the longest keys under a pattern with 255 wildcards is refused.
//
// Line terminators and non-ASCII code units are written as escapes, so none of them is invisible
// in this source.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

const REPO = path.resolve(__dirname, '..');
const DIST = path.join(REPO, 'plugins', 'src', 'memory-cmdb', 'dist');
const STORE = path.join(DIST, 'store.js');
const TYPES = path.join(DIST, 'types.js');

const QUERY_BUDGET_MS = 2000;
const CHILD_TIMEOUT_MS = 20000;

// The matcher before the current one, verbatim: escape every regular-expression metacharacter,
// turn each escaped '*' into '.*', and test without anchors. It is the reference for which keys a
// pattern selects, and it is only ever run here on inputs small enough to stay fast.
function referenceMatcher(pattern) {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const translated = escaped.replace(/\\\*/g, '.*');
  const regex = new RegExp(translated);
  return (key) => regex.test(key);
}

function referenceSelect(pattern, keys) {
  if (!pattern) {
    return [...keys].sort();
  }
  const matcher = referenceMatcher(pattern);
  return keys.filter((key) => matcher(key)).sort();
}

function selected(store, pattern) {
  return Object.keys(store.queryMemory(pattern, 1000).matches).sort();
}

function loadCorpus(store, keys) {
  store.clearMemory();
  // Straight into the store's memory: a write refuses some of these keys, and the matcher must not.
  const { cis } = globalThis.__MCP_OD_MEMORY_CMDB__;
  keys.forEach((key, index) => cis.set(key, { value: { index }, bytes: 1 }));
  assert.equal(store.queryMemory().count, keys.length);
}

const FIXED_KEYS = [
  'ci:host:1',
  'ci:host:10.0.0.1',
  'ci:hostname:web',
  'ci:service:http',
  'ci:network:10.0.0.0/24',
  'HOST:upper',
  'a.b',
  'axb',
  'a+b',
  'aab',
  'ab',
  'a?b',
  '^anchor$',
  'anchor',
  '{1,2}',
  'group(1)',
  'p|q',
  'p',
  'q',
  '[class]',
  'c',
  'back\\slash',
  'backslash',
  'star*key',
  'starXkey',
  'line\nbreak',
  'line break',
  'carriage\rreturn',
  'line\u2028sep',
  'para\u2029graph',
  'emoji:\ud83d\ude00',
];

const HOSTS = ['ci:host:1', 'ci:host:10.0.0.1', 'ci:hostname:web'];

const NAMED_CASES = [
  ['an unanchored literal, case-sensitive', 'host', HOSTS],
  ['a trailing star', 'ci:host:*', ['ci:host:1', 'ci:host:10.0.0.1']],
  ['a leading and a trailing star', '*host*', HOSTS],
  ['runs of stars', '**host***', HOSTS],
  ['a star between literals', 'ci:*host', HOSTS],
  ['two pieces matching inside the key', 'host*1', ['ci:host:1', 'ci:host:10.0.0.1']],
  ['two stars', 'ci:*:10.0.0.*', ['ci:host:10.0.0.1', 'ci:network:10.0.0.0/24']],
  ['a literal dot', 'a.b', ['a.b']],
  ['a literal plus', 'a+b', ['a+b']],
  ['a literal question mark', 'a?b', ['a?b']],
  ['literal anchors', '^anchor$', ['^anchor$']],
  ['literal braces', '{1,2}', ['{1,2}']],
  ['literal parentheses', '(1)', ['group(1)']],
  ['a literal bar', 'p|q', ['p|q']],
  ['literal brackets', '[class]', ['[class]']],
  ['a literal backslash', '\\', ['back\\slash']],
  ['a backslash before a star stays a backslash', 'back\\*', ['back\\slash']],
  ['a star in the pattern is always a wildcard', 'star*key', ['star*key', 'starXkey']],
  ['a star does not match a line feed', 'line*break', ['line break']],
  ['a literal line feed matches itself', 'line\nbreak', ['line\nbreak']],
  ['a star does not match a carriage return', 'carriage*return', []],
  ['a star does not match a line separator', 'line*sep', []],
  ['a star does not match a paragraph separator', 'para*graph', []],
  ['a lone surrogate matches as a code unit', '\ud83d', ['emoji:\ud83d\ude00']],
  ['only a star', '*', [...FIXED_KEYS]],
  ['only stars', '***', [...FIXED_KEYS]],
  ['no key matches', 'zzz', []],
];

function checkNamedCases(store) {
  loadCorpus(store, FIXED_KEYS);

  for (const [name, pattern, expected] of NAMED_CASES) {
    const want = [...expected].sort();
    assert.deepEqual(referenceSelect(pattern, FIXED_KEYS), want, `the expectation for "${name}" is wrong`);
    assert.deepEqual(selected(store, pattern), want, `${name}: ${JSON.stringify(pattern)}`);
  }

  // An empty pattern is no pattern: every key, and no pattern echoed back.
  const unfiltered = store.queryMemory('');
  assert.equal(unfiltered.count, FIXED_KEYS.length);
  assert.equal('pattern' in unfiltered, false);
  assert.equal(store.queryMemory(undefined).count, FIXED_KEYS.length);

  console.log(`  ok ${NAMED_CASES.length} named cases select what the old matcher selected`);
}

// mulberry32: a small seeded generator, so a failure names a seed that reproduces it.
function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = [
  'a',
  'b',
  'c',
  '.',
  '*',
  '\\',
  '+',
  '?',
  '(',
  ')',
  '[',
  ']',
  '|',
  '^',
  '$',
  '{',
  '}',
  ' ',
  '\n',
  '\r',
  '\u2028',
  '\u2029',
  '\u00e9',
  '\ud83d',
  '\ude00',
];

function randomString(random, maxLength, starWeight) {
  const length = Math.floor(random() * (maxLength + 1));
  let text = '';
  for (let i = 0; i < length; i += 1) {
    if (random() < starWeight) {
      text += '*';
    } else {
      // Most characters come from a three-letter core, so random patterns do match random keys.
      text += random() < 0.6 ? 'abc'[Math.floor(random() * 3)] : ALPHABET[Math.floor(random() * ALPHABET.length)];
    }
  }
  return text;
}

function checkDifferential(store) {
  const SEED = 0x51ed;
  const random = seededRandom(SEED);
  const keys = [...new Set(Array.from({ length: 200 }, () => randomString(random, 12, 0.05)))];
  loadCorpus(store, keys);

  const PATTERNS = 3000;
  let selections = 0;
  for (let i = 0; i < PATTERNS; i += 1) {
    const pattern = randomString(random, 8, 0.3);
    const want = referenceSelect(pattern, keys);
    selections += want.length;
    assert.deepEqual(
      selected(store, pattern),
      want,
      `pattern #${i} (seed ${SEED}) ${JSON.stringify(pattern)} selected different keys from the old matcher`,
    );
  }
  // A run where nothing ever matched would agree vacuously.
  assert.ok(selections > PATTERNS, `the random patterns selected only ${selections} keys in all`);

  console.log(`  ok ${PATTERNS} random patterns over ${keys.length} random keys select what the old matcher selected`);
}

function checkPatternBound(store) {
  loadCorpus(store, FIXED_KEYS);
  assert.throws(() => store.queryMemory('x'.repeat(513)), /pattern too long \(max 512 chars\)/);
  assert.equal(store.queryMemory('*'.repeat(512)).count, FIXED_KEYS.length);
  assert.equal(store.queryMemory('a*'.repeat(256)).count, 0);

  const { QueryMemoryInputShape } = require(TYPES);
  assert.equal(QueryMemoryInputShape.pattern.safeParse('x'.repeat(513)).success, false);
  assert.equal(QueryMemoryInputShape.pattern.safeParse('x'.repeat(512)).success, true);
  assert.equal(QueryMemoryInputShape.pattern.safeParse(undefined).success, true);

  console.log('  ok a pattern of 512 characters is accepted and one of 513 refused, by the store and the schema');
}

function checkKeyBound(store, dataDir) {
  store.clearMemory();
  const longest = 'k'.repeat(1024);
  const over = 'k'.repeat(1025);

  assert.equal(store.setMemoryValue(longest, { n: 1 }).key, longest);
  assert.deepEqual(store.mergeMemoryValue(longest, { m: 2 }).value, { n: 1, m: 2 });
  assert.throws(() => store.setMemoryValue(over, { n: 1 }), /key too long \(max 1024 chars\)/);
  assert.throws(() => store.mergeMemoryValue(over, { n: 1 }), /key too long \(max 1024 chars\)/);
  assert.equal(store.getMemoryValue(over).value, null, 'a refused write must store nothing');

  const { GetMemoryInputShape, MergeMemoryInputShape, SetMemoryInputShape } = require(TYPES);
  for (const [name, shape] of [
    ['set', SetMemoryInputShape],
    ['merge', MergeMemoryInputShape],
  ]) {
    assert.equal(shape.key.safeParse(longest).success, true, `${name} must accept a 1,024-character key`);
    assert.equal(shape.key.safeParse(over).success, false, `${name} must refuse a 1,025-character key`);
  }
  assert.equal(GetMemoryInputShape.key.safeParse('k'.repeat(5000)).success, true, 'reads are not bounded');

  // A key written before the bound existed stays readable and matchable.
  const legacy = 'ci:legacy:' + 'x'.repeat(5000);
  loadCorpus(store, ['ci:host:1']);
  const db = new Database(path.join(dataDir, 'mcp_memory.db'));
  db.prepare('INSERT INTO memory_store (ci_key, ci_data) VALUES (?, ?)').run(legacy, '{"index":0}');
  db.close();
  delete globalThis.__MCP_OD_MEMORY_CMDB__; // the next call reads the database, as a new process would
  assert.deepEqual(store.getMemoryValue(legacy).value, { index: 0 });
  assert.deepEqual(selected(store, 'ci:legacy:*x'), [legacy]);
  assert.throws(() => store.mergeMemoryValue(legacy, { n: 1 }), /key too long/);

  console.log('  ok set and merge accept a 1,024-character key and refuse 1,025; a longer stored key still reads');
}

// The most keys, each as long as allowed, under the most expensive pattern: refused in bounded time.
function checkWorkBound(store) {
  const keys = Array.from({ length: 10000 }, (_, i) => 'a'.repeat(1018) + 'b' + String(i).padStart(5, '0'));
  loadCorpus(store, keys);
  const started = Date.now();
  assert.throws(() => store.queryMemory('b*' + 'a*'.repeat(254) + 'a', 1), /too much work/);
  const ms = Date.now() - started;
  assert.ok(ms < 5000, `the refusal took ${ms} ms`);
  assert.equal(store.queryMemory('a*b*9', 1).count > 0, true, 'an ordinary pattern still answers');
  store.clearMemory();
  console.log(`  ok a query over 10,000 longest keys stops at its work limit: ${ms} ms`);
}

// Runs each timing case in a fresh store and prints one JSON line per case as it finishes.
const TIMING_CHILD = `
  const store = require(process.argv[1]);
  const cases = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  for (const { name, pattern, keys } of cases) {
    store.clearMemory();
    for (const key of keys) store.setMemoryValue(key, { probe: true });
    const started = process.hrtime.bigint();
    const { count } = store.queryMemory(pattern);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    console.log(JSON.stringify({ name, ms, count }));
  }
`;

function timingCases() {
  // Twelve literal pieces against a key that holds both letters, in the wrong order.
  const nested = Array(12).fill('a').join('*') + '*b';
  // The longest pattern accepted, 255 stars, against keys of 1,024 characters.
  const widest = 'a*'.repeat(255) + 'b';
  const wideKeys = Array.from({ length: 20 }, (_, i) => 'b' + 'a'.repeat(1023 - String(i).length) + i);
  return [
    {
      name: 'twelve pieces against a 1,001-character key',
      pattern: nested,
      keys: ['b' + 'a'.repeat(1000), 'a'.repeat(12) + 'b'],
      count: 1,
    },
    {
      name: 'a 511-character pattern against twenty 1,024-character keys',
      pattern: widest,
      keys: [...wideKeys, 'a'.repeat(255) + 'b'],
      count: 1,
    },
  ];
}

function checkTiming() {
  const cases = timingCases();
  for (const { pattern, keys } of cases) {
    assert.ok(pattern.length <= 512);
    assert.ok(keys.every((key) => key.length <= 1024));
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-memquery-timing-'));
  try {
    const run = spawnSync(process.execPath, ['-e', TIMING_CHILD, STORE], {
      input: JSON.stringify(cases),
      encoding: 'utf8',
      timeout: CHILD_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      env: {
        ...process.env,
        DATA_DIR: dir,
        MEMORY_DB_PATH: path.join(dir, 'mcp_memory.db'),
        MEMORY_AUTO_SAVE: 'false',
      },
    });

    const reported = String(run.stdout || '')
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line));

    if (run.error && run.error.code === 'ETIMEDOUT') {
      const unfinished = cases[reported.length];
      assert.fail(
        `mcp_od_memory_query had not returned after ${CHILD_TIMEOUT_MS} ms on "${unfinished.name}" ` +
          `(pattern of ${unfinished.pattern.length} characters); the child was killed. ` +
          `Finished before it: ${JSON.stringify(reported)}`,
      );
    }
    assert.equal(run.status, 0, `the timing child failed: ${String(run.stderr).slice(0, 2000)}`);
    assert.equal(reported.length, cases.length, `the timing child reported ${JSON.stringify(reported)}`);

    cases.forEach((expected, index) => {
      const { name, ms, count } = reported[index];
      assert.equal(name, expected.name);
      assert.equal(count, expected.count, `${name}: selected ${count} keys`);
      assert.ok(ms < QUERY_BUDGET_MS, `${name}: the query took ${ms.toFixed(1)} ms, over ${QUERY_BUDGET_MS} ms`);
      console.log(`  ok ${name}: ${ms.toFixed(1)} ms (budget ${QUERY_BUDGET_MS} ms)`);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  if (!fs.existsSync(STORE)) {
    throw new Error(`build the memory-cmdb plugin first: ${STORE} is missing`);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-memquery-'));
  const saved = {
    DATA_DIR: process.env.DATA_DIR,
    MEMORY_DB_PATH: process.env.MEMORY_DB_PATH,
    MEMORY_AUTO_SAVE: process.env.MEMORY_AUTO_SAVE,
  };
  process.env.DATA_DIR = dir;
  process.env.MEMORY_DB_PATH = path.join(dir, 'mcp_memory.db');
  process.env.MEMORY_AUTO_SAVE = 'false';

  // Every check runs, and each failure is named, so one failing bound cannot hide another.
  const failures = [];
  const check = (name, run) => {
    try {
      run();
    } catch (error) {
      failures.push(name);
      console.log(`  FAIL ${name}: ${error.message}`);
    }
  };

  try {
    const store = require(STORE);
    check('named cases', () => checkNamedCases(store));
    check('differential', () => checkDifferential(store));
    check('pattern bound', () => checkPatternBound(store));
    check('key bound', () => checkKeyBound(store, dir));
    check('work bound', () => checkWorkBound(store));
    check('timing', () => checkTiming());
    if (failures.length > 0) {
      console.log(`FAIL test_memory_cmdb_query_matcher (${failures.join(', ')})`);
      process.exitCode = 1;
    } else {
      console.log('PASS test_memory_cmdb_query_matcher');
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main();
