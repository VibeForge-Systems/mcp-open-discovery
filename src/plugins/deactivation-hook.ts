/**
 * The optional second half of a plugin's entry: `deactivatePlugin()`, exported beside `createPlugin`.
 *
 * The server process and the sandbox child both load plugins, so the lookup and the time limit are
 * here once and each calls them.
 */

/** How long the server waits for one hook, on every occasion that runs it. */
export const DEACTIVATION_HOOK_TIMEOUT_MS = 5000;

export type DeactivationHook = () => unknown;

/** The hook an entry exports, directly or on its default export as `createPlugin` can be. */
export function extractDeactivationHook(moduleExports: Record<string, unknown>): DeactivationHook | null {
  const defaultExport = moduleExports.default as { deactivatePlugin?: unknown } | undefined;
  for (const candidate of [moduleExports.deactivatePlugin, defaultExport?.deactivatePlugin]) {
    if (typeof candidate === 'function') {
      return candidate as DeactivationHook;
    }
  }
  return null;
}

/**
 * Run one hook and say what went wrong, or null when nothing did. Never rejects: a plugin must not be
 * able to keep itself active by failing here.
 *
 * The limit bounds the wait, not the hook. One that is still running keeps running, and one that never
 * yields holds the process it runs in.
 */
export async function runDeactivationHook(
  hook: DeactivationHook,
  timeoutMs = DEACTIVATION_HOOK_TIMEOUT_MS,
): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(`it did not finish within ${timeoutMs} ms`), timeoutMs);
  });
  const run = (async () => {
    try {
      await hook();
      return null;
    } catch (error) {
      return describeThrown(error);
    }
  })();
  try {
    return await Promise.race([run, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A plugin can throw anything, an object whose conversion to text throws among them. */
function describeThrown(error: unknown): string {
  try {
    return error instanceof Error ? String(error.message) : String(error);
  } catch {
    return 'it threw a value that has no text';
  }
}
