// Reading what the Net-SNMP programs print.
//
// The programs run with `-On` and with no MIB files loaded (`-m ''`), whatever snmp.conf says. Then
// every line of a result starts with a numeric OID, and every text value is a quoted string in which
// a quote and a backslash are escaped. With MIBs loaded, a display hint prints text unquoted, and a
// device could put a line break and a second "OID = value" into one value.
import type { SnmpResponseItem } from './types';

const MAX_OID_LENGTH = 512;

/** `1.3.6.1.2.1.1.5.0`, with an optional leading dot. */
const NUMERIC_OID = /^\.?(?:0|[1-9]\d{0,9})(?:\.(?:0|[1-9]\d{0,9})){0,127}$/;
const MAX_ARC = 2 ** 32 - 1;
/** `sysName.0`, `SNMPv2-MIB::sysName.0` or `iso.3.6.1`. */
const NAMED_OID = /^(?:[A-Za-z][A-Za-z0-9-]{0,63}::)?[A-Za-z][A-Za-z0-9-]{0,63}(?:\.(?:0|[1-9]\d{0,9})){0,127}$/;

/**
 * Net-SNMP reduces `05` to `5` and wraps a number past 32 bits, and then answers for another OID than
 * the one written. Both are refused.
 */
export function isOid(value: string): boolean {
  return (
    value.length <= MAX_OID_LENGTH &&
    (NUMERIC_OID.test(value) || NAMED_OID.test(value)) &&
    value.split('.').every((arc) => !/^\d+$/.test(arc) || Number(arc) <= MAX_ARC)
  );
}

export function requireOid(value: string): string {
  if (!isOid(value)) {
    throw new Error(
      `Invalid OID ${JSON.stringify(value.slice(0, 80))}: use a numeric OID such as 1.3.6.1.2.1.1.5.0, or a name ` +
        'such as SNMPv2-MIB::sysName.0',
    );
  }
  return value;
}

/** The numeric form with a leading dot, or null when the OID is a name that needs a MIB. */
export function numericOid(value: string): string | null {
  const text = value.replace(/^iso(?=\.|$)/, '1');
  if (!NUMERIC_OID.test(text)) {
    return null;
  }
  return text.startsWith('.') ? text : `.${text}`;
}

function isWithin(oid: string, base: string): boolean {
  return oid === base || oid.startsWith(`${base}.`);
}

/** Whether the text, from `from` on, holds the quote that ends a string. Backslash escapes one character. */
function closesString(text: string, from: number): boolean {
  for (let index = from; index < text.length; index += 1) {
    if (text[index] === '\\') {
      index += 1;
    } else if (text[index] === '"') {
      return true;
    }
  }
  return false;
}

/** The OID a line starts with, and where its value starts. */
function readHead(line: string): { oid: string; valueAt: number } | null {
  const at = line.indexOf(' = ');
  if (at === -1 || at > MAX_OID_LENGTH || line[0] !== '.') {
    return null;
  }
  const oid = line.slice(0, at);
  return NUMERIC_OID.test(oid) ? { oid, valueAt: at + 3 } : null;
}

/** What an agent answers instead of a value. A device's own text is quoted, so it cannot pass for one. */
const NO_VALUE: ReadonlyArray<readonly [string, string]> = [
  ['No Such Object', 'noSuchObject'],
  ['No Such Instance', 'noSuchInstance'],
  ['No more variables', 'endOfMibView'],
];

/** The values among the items, without the answers that say there is none. */
export function presentOnly(items: SnmpResponseItem[]): SnmpResponseItem[] {
  return items.filter((item) => !NO_VALUE.some(([, type]) => type === item.type));
}

/** Text without its quotes and escapes, or null when it is not one whole quoted string. */
function unquoted(text: string): string | null {
  return /^"(?:[^"\\]|\\[^])*"$/.test(text) ? text.slice(1, -1).replace(/\\([^])/g, '$1') : null;
}

/**
 * A value of a column that holds text. Net-SNMP prints text with any byte outside ASCII as hex, so
 * hex that is readable UTF-8 is turned back. Anything else stays as it is.
 */
export function textOf(item: SnmpResponseItem): string {
  if (item.type !== 'Hex-STRING') {
    return item.value;
  }
  try {
    const bytes = Buffer.from(item.value.replace(/\s+/g, ''), 'hex');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\0+$/, '');
    // eslint-disable-next-line no-control-regex
    return text && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) ? text : item.value;
  } catch {
    return item.value;
  }
}

/** `STRING: "x"` becomes a type and a value. */
function readValue(text: string): { type: string; value: string } {
  const none = NO_VALUE.find(([sentence]) => text.startsWith(sentence));
  if (none) {
    return { type: none[1], value: text.trim() };
  }
  const bare = unquoted(text.trim());
  if (bare !== null) {
    return { type: 'STRING', value: bare };
  }
  const match = /^([A-Za-z][A-Za-z0-9-]{0,31}(?: [A-Za-z0-9-]{1,31})?):(?: |$)/.exec(text);
  if (!match?.[1]) {
    return { type: 'STRING', value: text.trim() };
  }
  const value = text.slice(match[0].length).trim();
  return { type: match[1], value: unquoted(value) ?? value };
}

/**
 * Every value in the output, in order.
 *
 * `within` lists the subtrees that were asked for; a value outside all of them is not an answer. It is
 * left out and counted in `dropped`. GETNEXT passes none, because its answer lies past what was asked.
 * When the output was cut off, the last value is incomplete and is left out too, which `truncated`
 * already tells the reader.
 */
export function parseVarbinds(
  output: string,
  within: readonly string[] | null,
  truncated = false,
): { items: SnmpResponseItem[]; dropped: number } {
  const items: Array<{ oid: string; lines: string[] }> = [];
  let current: { oid: string; lines: string[] } | null = null;
  let inString = false;

  for (const line of output.split(/\r?\n/)) {
    if (inString && current) {
      current.lines.push(line);
      inString = !closesString(line, 0);
      continue;
    }
    const head = readHead(line);
    if (head) {
      const text = line.slice(head.valueAt);
      current = { oid: head.oid, lines: [text] };
      items.push(current);
      const quote = /^(?:STRING: |BITS: |Opaque: )?"/.exec(text);
      inString = quote !== null && !closesString(text, quote[0].length);
      continue;
    }
    // Net-SNMP wraps a long hex value onto further lines.
    if (current && line.trim()) {
      current.lines.push(line);
    }
  }
  if (truncated) {
    items.pop();
  }

  const asked = items.filter((item) => within === null || within.some((base) => isWithin(item.oid, base)));
  return {
    dropped: items.length - asked.length,
    items: asked.map((item) => {
      const hex = item.lines[0]?.startsWith('Hex-STRING:');
      const text = hex ? item.lines.map((line) => line.trim()).join(' ') : item.lines.join('\n');
      return { oid: item.oid, ...readValue(text) };
    }),
  };
}
