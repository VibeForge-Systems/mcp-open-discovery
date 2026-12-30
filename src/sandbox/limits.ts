/**
 * HOW MUCH THE HOST ACCEPTS FROM THE SANDBOX CHILD.
 *
 * Fixed values, not settings: each is far above what the shipped plugins send, and a deployment that
 * needs more than one of them allows can run that plugin in the host (`MCPOD_SANDBOX_TIER`).
 * docs/PLUGIN_SANDBOXING.md#limits-on-what-the-child-sends lists them for operators.
 */

const MIB = 1024 * 1024;

/**
 * One protocol message, unparsed. The transport stops reading at this size and the host kills the
 * child. The SDK's own default is 10 MiB.
 */
export const SANDBOX_MAX_MESSAGE_BYTES = 24 * MIB;

/**
 * One tool result, resource or prompt that the host relays. Below the message limit, so an answer that
 * is merely too big is refused by name and the child survives it. openapi-bridge reads at most 8 MiB
 * from an upstream API and returns it twice, as text and as structured content.
 */
export const SANDBOX_MAX_RESULT_BYTES = 20 * MIB;

/** What one plugin may advertise. openapi-bridge makes at most 2000 tools from one specification. */
export const SANDBOX_MAX_TOOLS = 8192;
export const SANDBOX_MAX_RESOURCES = 1024;
export const SANDBOX_MAX_PROMPTS = 1024;

/** The longest capability name: what the MCP specification allows for a tool. */
export const SANDBOX_MAX_NAME_LENGTH = 128;
export const SANDBOX_MAX_TITLE_LENGTH = 1024;
export const SANDBOX_MAX_DESCRIPTION_LENGTH = 32 * 1024;
export const SANDBOX_MAX_URI_LENGTH = 2048;

/** One advertised schema, annotation set or metadata object. */
export const SANDBOX_MAX_SCHEMA_BYTES = MIB;

/** Expressions, such as `{id}`, in one advertised resource template. */
export const SANDBOX_MAX_TEMPLATE_EXPRESSIONS = 8;

/** How long a new child has to answer the MCP handshake. */
export const SANDBOX_HANDSHAKE_TIMEOUT_MS = 30_000;

/**
 * How long the clean-up after a failed activation waits for the child. Short, because it runs while the
 * server boots and the child may be the reason the activation failed.
 */
export const SANDBOX_RECOVERY_TIMEOUT_MS = 5_000;

/**
 * Whether a parsed JSON value takes more than `limit` bytes as text, near enough for a limit: strings
 * are counted unescaped, and every value costs at least two bytes.
 *
 * Iterative and stopping at the limit, so neither a deep nor a wide value can cost more than the limit
 * itself. `JSON.stringify` would build the whole text first, and overflows the stack on a deep value.
 */
export function jsonExceeds(value: unknown, limit: number): boolean {
  let size = 0;
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    size += 2;
    if (typeof current === 'string') {
      size += Buffer.byteLength(current);
    } else if (typeof current === 'number' || typeof current === 'boolean') {
      size += 2;
    } else if (Array.isArray(current)) {
      if (size + current.length * 2 > limit) {
        return true;
      }
      for (const item of current) {
        pending.push(item);
      }
    } else if (current !== null && typeof current === 'object') {
      for (const [key, item] of Object.entries(current)) {
        size += Buffer.byteLength(key) + 2;
        pending.push(item);
      }
    }
    if (size > limit) {
      return true;
    }
  }
  return false;
}
