/** Longest error text kept from one activation failure. */
const FAILURE_MESSAGE_LIMIT = 300;
/** The code recorded for an error that carries no code of its own. */
const UNCLASSIFIED_ACTIVATION_CODE = 'ACTIVATION_FAILED';
/** The shape of the codes this codebase's errors carry: DIST_HASH_V1, ERR_SANDBOX_STARTUP_FAILED, ENOENT. */
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
/**
 * An absolute POSIX or Windows path, or a file: URL. It has to start a token, so the `/x` inside
 * `dist/x` or `https://host/x` is not one, and a relative path (`dist/x`, `./x`) is kept.
 */
const ABSOLUTE_PATH = /(?<![\w.~:/\\-])(?:file:\/\/)?(?:[A-Za-z]:)?[/\\][^\s'"`,;()<>[\]{}]+/g;

/**
 * An activation failure as a stable code and one bounded line of text.
 *
 * The text goes to the log, to the row's last_error and to the audit log, and the audit log is
 * returned to any client that can call mcp_od_registry_audit_log. So every absolute filesystem path
 * in it is replaced by `<path>`: an activation error can carry the install directory, and the
 * deployment's layout is not the client's to read. `unclassified` is the code for an error that has none.
 */
export function describeActivationFailure(
  error: unknown,
  unclassified = UNCLASSIFIED_ACTIVATION_CODE,
): { code: string; message: string } {
  const ownCode = error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  const code = typeof ownCode === 'string' && ERROR_CODE_PATTERN.test(ownCode) ? ownCode : unclassified;
  const text = (error instanceof Error ? error.message : String(error))
    .replace(ABSOLUTE_PATH, '<path>')
    .replace(/\s+/g, ' ')
    .trim();
  const message = text.length > FAILURE_MESSAGE_LIMIT ? `${text.slice(0, FAILURE_MESSAGE_LIMIT)}…` : text;
  return { code, message: message || code };
}
