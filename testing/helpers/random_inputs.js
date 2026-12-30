'use strict';

// Random text for property tests. The numbers come from a seed, so a failure repeats: the suites print
// the seed, and TEST_SEED sets it.

/** A source of numbers from 0 up to 1 (mulberry32). */
function randomSource(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** What options, separators, shells and terminals give a meaning, and what looks like it but is not. */
const PIECES = [
  ...['-', '--', '-iL', '-oN', '--script=x', '-V', '-Dall', '=', '/etc/hosts', '../'],
  ...[' ', '\t', '\n', '\r', '\u00a0', '\u2028', '\u0000', ',', ';', '|', '&', '$(id)', '`', '"', "'", '\\', '%2d'],
  ...['\u2010', '\u2212', '\uff0d', '\u200b', '\u202e', 'é', '😀'],
  ...['a', 'host', '.example.com', '.', '0', '1', '255', '256', '65535', '65536', '4294967296', '/24', '/0'],
  ...[':', '::', '[', ']', '%eth0', 'udp:', 'tcp:', '192.0.2.1', '192.0.2.1-9', '2001:db8::1', '1.3.6.1'],
];

function randomInputs(seed) {
  const next = randomSource(seed);
  const upTo = (limit) => Math.floor(next() * limit);
  const oneOf = (list) => list[upTo(list.length)];
  const text = (most = 6) => Array.from({ length: upTo(most + 1) }, () => oneOf(PIECES)).join('');
  /** A valid text with something put into it, taken out of it, or nothing done to it. */
  const near = (valid) => {
    const base = oneOf(valid);
    const at = upTo(base.length + 1);
    return oneOf([base, base.slice(0, at) + oneOf(PIECES) + base.slice(at), base.slice(at), oneOf(PIECES) + base]);
  };
  return { next, upTo, oneOf, text, near, any: (valid) => (next() < 0.7 ? near(valid) : text()) };
}

const testSeed = () => Number(process.env.TEST_SEED) || Math.floor(Math.random() * 2 ** 32);

module.exports = { randomInputs, testSeed };
