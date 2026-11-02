// CANONICAL boolean environment-variable parser. This file is the single source of truth; the
// per-plugin plugins/src/<name>/src/env-flag.ts copies are generated from it by
// plugins/scripts/sync-shared.js, and the host twin at src/runtime/env-flag.ts is held
// byte-identical to it by testing/test_env_flag_parsing.js. Do NOT edit a copy directly — edit
// this file, run `node plugins/scripts/sync-shared.js`, and copy it over the host twin.
//
// Vendoring is OPT-IN per plugin: only a plugin that reads a boolean variable holds
// src/env-flag.ts, so a plugin that reads none never gains this module and never re-blesses.

/**
 * ONE RULE FOR EVERY BOOLEAN VARIABLE.
 *
 *   on   1, true, yes, on
 *   off  0, false, no, off
 *   unset, or empty after trimming: the flag's own default
 *
 * Case-insensitive, surrounding whitespace ignored. ANYTHING ELSE THROWS, naming the variable and
 * the value. It does not fall back to the default, and it does not pick a side.
 *
 * WHY THROW. Four dialects used to coexist here, and the worst of them failed open:
 * `OAUTH_ENABLED === 'true'` read `1`, `yes`, `on` and `TRUE` as OFF, so `/mcp` went
 * unauthenticated on a deployment whose operator had followed the template's own advice that
 * "booleans accept 1/true/yes/on". Unifying the accepted words fixes that case. It does not fix
 * `OAUTH_ENABLED=ture`, or an install-template placeholder nobody filled in: any rule that maps an
 * unrecognised word to a default silently picks one side, and for a flag that enables a
 * protection the default is the unprotected side. For a flag that relaxes a protection the
 * mistake runs the other way. A value nobody can read is a question for the operator, not a
 * default to guess.
 *
 * WHY EMPTY MEANS THE DEFAULT, AND NOT OFF. An env file line `OAUTH_VALIDATE_ISSUER=` and a
 * compose `${VAR:-}` both mean "not set". Reading them as off would make an empty line DISABLE a
 * default-on protection, which is the fail-open this file exists to remove.
 *
 * `raw` is passed in rather than read as process.env[name], so each call site spells
 * `process.env.NAME` literally and a search for a variable's name finds where it is read. A
 * dynamic index is invisible to grep, including this repo's own test_env_docs_parity gate.
 */

const TRUTHY: ReadonlySet<string> = new Set(['1', 'true', 'yes', 'on']);
const FALSY: ReadonlySet<string> = new Set(['0', 'false', 'no', 'off']);

/**
 * Longest value quoted back in an error. Bounds how much of a value pasted into the wrong variable
 * reaches a log; it does not keep a short secret out of one.
 */
const MAX_QUOTED_VALUE = 40;

export const ENV_FLAG_ACCEPTED = 'on: 1, true, yes, on; off: 0, false, no, off (case-insensitive)';

export class EnvFlagError extends Error {
  readonly variable: string;
  /** The offending value, JSON-quoted and truncated to MAX_QUOTED_VALUE characters. */
  readonly quotedValue: string;

  constructor(variable: string, raw: string) {
    const quotedValue =
      raw.length > MAX_QUOTED_VALUE
        ? `${JSON.stringify(raw.slice(0, MAX_QUOTED_VALUE))}... (${raw.length} characters)`
        : JSON.stringify(raw);
    super(
      `${variable}=${quotedValue} is not a boolean. Accepted: ${ENV_FLAG_ACCEPTED}; unset or empty ` +
        'means its default. Refusing to guess which side was meant.',
    );
    this.name = 'EnvFlagError';
    this.variable = variable;
    this.quotedValue = quotedValue;
  }
}

/** Parse one boolean variable. Throws EnvFlagError on a value that is neither on nor off. */
export function parseEnvFlag(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) {
    return fallback;
  }
  const word = raw.trim().toLowerCase();
  if (word === '') {
    return fallback;
  }
  if (TRUTHY.has(word)) {
    return true;
  }
  if (FALSY.has(word)) {
    return false;
  }
  throw new EnvFlagError(name, raw);
}
