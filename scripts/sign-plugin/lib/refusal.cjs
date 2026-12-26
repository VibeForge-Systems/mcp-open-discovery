'use strict';

/** A refusal: something the person running the tool can act on. Reported without a stack trace. */
class Refusal extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

function refuse(message, code) {
  throw new Refusal(message, code);
}

/**
 * Text with nothing in it that a terminal obeys or that a reader cannot see: every control, formatting
 * and unassigned character except a line break becomes a \u escape. Inside JSON it stays the same value.
 */
function printable(value) {
  return String(value).replace(/[^\P{C}\n]/gu, (character) =>
    character
      .split('')
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
      .join(''),
  );
}

/** Untrusted text for the middle of a message: quoted, cut short and printable. */
function quote(value) {
  const text = String(value);
  return printable(JSON.stringify(text.length > 160 ? `${text.slice(0, 160)}…` : text));
}

module.exports = { Refusal, printable, quote, refuse };
