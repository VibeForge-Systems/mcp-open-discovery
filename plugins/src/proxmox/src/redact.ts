/**
 * Removes the secrets a request carried from whatever came back.
 *
 * A server, or a proxy in front of it, can repeat a request in its answer: an error page that
 * quotes the headers is enough. The answer is quoted in tool results and in the server log, so the
 * secret would end up in both. A target that means to can still disguise what it was sent; this
 * covers the encodings a plain echo uses.
 *
 * The server chooses the answer, and with a login ticket one of the secrets too, so the work here is
 * bounded whatever they hold: each pass is one regular expression of literal strings, which never
 * looks at its own output, and text for an error is cut before it is searched.
 */

export const REDACTED = '[redacted]';

/** Below this length a value is likely to occur in ordinary data, and replacing it would damage it. */
export const MIN_LENGTH_IN_DATA = 8;

/** How much of a redacted text an error needs. The describe functions quote 200 characters. */
const ERROR_TEXT = 4096;

/** No encoding below makes one character longer than this, except non-ASCII in percent encoding. */
const LONGEST_ENCODING = 9;

// Tokens recognisable by their shape alone. An answer can hold a ticket nobody has seen yet.
const TICKET_SHAPES = /PVE(?::|%3A)[^\s"'<>;&,]+|PVEAPIToken=[^\s"'<>;,]+/gi;

function encodings(secret: string): string[] {
  const forms = new Set<string>([secret]);
  const add = (value: string): void => {
    forms.add(value);
    forms.add(value.replace(/%[0-9A-F]{2}/g, (byte) => byte.toLowerCase()));
  };
  try {
    const percent = encodeURIComponent(secret);
    add(percent);
    add(percent.replace(/%20/g, '+'));
    add(new URLSearchParams({ v: secret }).toString().slice(2));
  } catch {
    // A lone surrogate has no percent-encoding.
  }
  forms.add(JSON.stringify(secret).slice(1, -1));
  const html = secret.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  forms.add(html);
  forms.add(html.replace(/'/g, '&#39;'));
  forms.add(html.replace(/'/g, '&#x27;'));
  if (secret.length >= MIN_LENGTH_IN_DATA) {
    forms.add(Buffer.from(secret).toString('base64'));
  }
  return [...forms];
}

/** Matches every form of every secret, or nothing when there is none. */
function matcherFor(secrets: string[]): RegExp | null {
  // Longest first, or the plain form would break up a longer one that contains it.
  const forms = [...new Set(secrets.flatMap(encodings))].sort((left, right) => right.length - left.length);
  if (forms.length === 0) {
    return null;
  }
  // What an earlier pass wrote comes first and stays as it is, so that no secret matches inside it.
  return new RegExp([REDACTED, ...forms].map((form) => form.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')).join('|'), 'g');
}

/**
 * Rewrites JSON escapes the way JSON.stringify writes them. Some serialisers escape characters that
 * need none, such as an ampersand or an accented letter, and each has its own list.
 */
function normaliseJsonEscapes(text: string): string {
  return text.replace(/\\(?:u([0-9a-fA-F]{4})|([^]))/g, (whole, hex: string | undefined, other: string | undefined) => {
    if (hex !== undefined) {
      return JSON.stringify(String.fromCharCode(Number.parseInt(hex, 16))).slice(1, -1);
    }
    return other === '/' ? '/' : whole;
  });
}

function redactWith(text: string, matcher: RegExp | null): string {
  if (!matcher) {
    return text;
  }
  const redacted = text.replace(matcher, REDACTED);
  // The second pass is for escapes only, and is kept only when it finds something: text that merely
  // holds a backslash is passed on as it came.
  if (!redacted.includes('\\')) {
    return redacted;
  }
  const normalised = normaliseJsonEscapes(redacted);
  const again = normalised.replace(matcher, REDACTED);
  return again === normalised ? redacted : again;
}

/** For text that goes into an error: every secret, however short, and anything shaped like a ticket. */
export function redactForError(text: string, secrets: string[]): string {
  const present = secrets.filter(Boolean);
  const longest = Math.max(0, ...present.map((secret) => secret.length)) * LONGEST_ENCODING;
  const limit = ERROR_TEXT + 2 * longest;
  const cut = text.length > limit;

  let result = redactWith(cut ? text.slice(0, limit) : text, matcherFor(present)).replace(TICKET_SHAPES, REDACTED);
  if (cut) {
    // The cut may have gone through a secret, which then no longer matched. Drop what follows the
    // last match, as far back as a secret could reach.
    const lastMatch = result.lastIndexOf(REDACTED);
    const afterLastMatch = lastMatch < 0 ? 0 : lastMatch + REDACTED.length;
    result = `${result.slice(0, Math.max(afterLastMatch, result.length - longest))}…`;
  }
  return result;
}

/**
 * For the parsed body of a successful answer, which a tool returns as data: every string in it, the
 * names of fields included. After parsing, so that no number is touched and nothing stops being JSON.
 */
export function redactInData<T>(data: T, secrets: string[]): T {
  const matcher = matcherFor(secrets.filter((secret) => secret.length >= MIN_LENGTH_IN_DATA));
  if (!matcher) {
    return data;
  }
  const visit = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return redactWith(value, matcher);
    }
    if (Array.isArray(value)) {
      return value.map(visit);
    }
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [redactWith(name, matcher), visit(item)]));
    }
    return value;
  };
  return visit(data) as T;
}
