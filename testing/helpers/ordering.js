'use strict';

// Ordering assertions, deliberately split into three names.
//
// THE TRAP THIS EXISTS TO CLOSE. MCP 2026-07-28 says a server SHOULD return tools from tools/list
// in a DETERMINISTIC order. It does not say sorted, and the two are not the same claim. On
// 2026-08-04 that distinction was got wrong three times in one day:
//
//   - Live verification on .225 printed `wire order sorted: false` and it was nearly filed as a
//     defect. tools/list is grouped by plugin, not alphabetical — and identical across two boots,
//     which is exactly what conformance requires.
//   - A test asserted getCapabilityStates returned a globally alphabetical array. It does not and
//     must not: the contract is a fixed tool/resource/prompt sequence sorted WITHIN each kind, so
//     'prompt' sorting before 'tool' fails a CORRECT result.
//   - A third near-miss avoided only because that suite happened to be written around scrambled
//     insertion order rather than sortedness.
//
// Comments at each call site were the mitigation that failed all three times. So the fix is
// vocabulary: there is no generic assertOrdered() here. Reaching for an ordering assertion forces
// a choice between determinism, sortedness and ranking — and that choice is precisely the thing
// that keeps being made wrong.
//
// Pick with this question: if the underlying data changed, would the RIGHT answer still be
// alphabetical? If no, you want assertDeterministic.

const assert = require('node:assert/strict');

/**
 * The default for any wire order. Produces the value twice and requires the two to be identical.
 *
 * `produce` must build the value FROM SCRATCH each call — a fresh query, a fresh boot, a fresh
 * client. Passing a closure over an already-computed array asserts that an array equals itself,
 * which passes against a completely nondeterministic server.
 */
function assertDeterministic(produce, label) {
  const first = produce();
  const second = produce();
  assert.deepEqual(
    second,
    first,
    `${label}: two independent reads must agree. Determinism is the contract; sortedness is not.`,
  );
  return first;
}

/** Async twin of assertDeterministic, for producers that boot a server or drive a client. */
async function assertDeterministicAsync(produce, label) {
  const first = await produce();
  const second = await produce();
  assert.deepEqual(
    second,
    first,
    `${label}: two independent reads must agree. Determinism is the contract; sortedness is not.`,
  );
  return first;
}

/**
 * Only for surfaces whose contract genuinely IS sortedness — a query with a plain ORDER BY whose
 * whole purpose is an alphabetical read, such as getActiveToolNames.
 *
 * Takes an explicit keyFn so the sort key is stated rather than assumed. `list.sort()` on objects
 * compares "[object Object]" and passes on anything, which is the silent-pass version of this same
 * mistake.
 */
function assertSortedBy(list, keyFn, label) {
  const keys = list.map(keyFn);
  const expected = [...keys].sort();
  assert.deepEqual(
    keys,
    expected,
    `${label}: this surface's contract is sortedness. If the right answer is merely "the same every time", use assertDeterministic instead.`,
  );
  return list;
}

/**
 * For orders that are intentional but NOT alphabetical: newest-first audit entries, builtins
 * before third-party plugins, a fixed tool/resource/prompt sequence.
 *
 * Asserts the list is non-increasing under the supplied comparator. This is the shape that gets
 * mislabelled as unsorted — it is ordered, just not by name.
 */
function assertRankedBy(list, compare, label) {
  for (let i = 1; i < list.length; i += 1) {
    assert.ok(
      compare(list[i - 1], list[i]) <= 0,
      `${label}: entry ${i} breaks the declared ranking (${JSON.stringify(list[i - 1])} should not follow ${JSON.stringify(list[i])})`,
    );
  }
  return list;
}

module.exports = { assertDeterministic, assertDeterministicAsync, assertSortedBy, assertRankedBy };
