/** Longest text copied from outside this process into one log line, audit reason or message. */
export const LOG_TEXT_LIMIT = 300;

/**
 * Everything that can break a line, move a terminal's cursor or reorder what is displayed: the C0 and
 * C1 controls with DEL, the Unicode line separators, and the bidirectional controls.
 */
// eslint-disable-next-line no-control-regex -- removing them is the purpose
const UNSAFE_IN_A_LINE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g;

/** Whether text has a character that `logText` would replace, whitespace other than a space included. */
export function hasUnsafeText(text: string): boolean {
  return text.search(UNSAFE_IN_A_LINE) !== -1;
}

/**
 * Text that another party chose, as one bounded line: a plugin, a sandboxed process or an upstream
 * API must not be able to write a second line into this server's log.
 */
export function logText(value: unknown, max = LOG_TEXT_LIMIT): string {
  const text = typeof value === 'string' ? value : String(value);
  // Cut before the replace as well, so the work is bounded by `max` and not by the input.
  const flat = text
    .slice(0, max * 4)
    .replace(UNSAFE_IN_A_LINE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max || text.length > max * 4 ? `${flat.slice(0, max)}…` : flat;
}
