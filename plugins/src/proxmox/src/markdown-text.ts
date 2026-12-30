// CANONICAL rendering of text this server did not write inside a markdown answer. This file is the
// single source of truth; the per-plugin plugins/src/<name>/src/markdown-text.ts copies are generated
// from it by plugins/scripts/sync-shared.js. Do NOT edit a copy directly: edit this file and run
// `node plugins/scripts/sync-shared.js`.
//
// Vendoring is OPT-IN per plugin: only a plugin that holds src/markdown-text.ts gets it.

const DEFAULT_MAX_LENGTH = 300;

/**
 * A plugin's or a catalogue's text as one line: line breaks become spaces, other control and invisible
 * characters are dropped, and a long value is cut. A description can then never start a line of its own,
 * so it cannot pass for another entry or a heading in what an operator or a model reads.
 */
export function inlineText(value: unknown, maxLength = DEFAULT_MAX_LENGTH): string {
  const raw = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);
  const cut = raw.length > maxLength ? `${raw.slice(0, maxLength)}…` : raw;
  return cut
    .replace(/[\s\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '')
    .trim();
}

/**
 * inlineText for a table cell or a list item, with the characters escaped that would make it more than
 * text: a pipe would end the cell, an opening bracket start a link or an image, and a less-than sign
 * HTML. The backslash is escaped with them, or one already in the value would undo the escape after it.
 */
export function tableCell(value: unknown, maxLength = DEFAULT_MAX_LENGTH): string {
  return inlineText(value, maxLength).replace(/[\\|<[]/g, '\\$&');
}

/**
 * Data as a block of JSON. In a fence nothing in it is a link, an image or HTML, and no text in it can
 * close the fence: JSON keeps a string on one line, behind its quote. Characters that are invisible or
 * that some readers take for a line break are written as JSON escapes, so the data is unchanged.
 */
export function jsonBlock(value: unknown): string {
  const json = (JSON.stringify(value, null, 2) ?? 'null').replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, (char) =>
    Array.from({ length: char.length }, (_, unit) => `\\u${char.charCodeAt(unit).toString(16).padStart(4, '0')}`).join(
      '',
    ),
  );
  return `\`\`\`json\n${json}\n\`\`\``;
}
