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

/** inlineText for a table cell: a pipe cannot end the cell, nor a backslash undo that. */
export function tableCell(value: unknown, maxLength = DEFAULT_MAX_LENGTH): string {
  return inlineText(value, maxLength).replace(/[\\|]/g, '\\$&');
}
