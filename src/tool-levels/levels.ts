/**
 * THE THREE PERMISSION LEVELS OF A TOOL CALL, and what each kind of caller is allowed.
 *
 *   look    what the server has stored, and its own status
 *   use     whatever touches the network or another system, or writes discovery data
 *   manage  plugins, capabilities, signing keys, stored credentials, and wiping the CMDB
 *
 * A higher level includes the lower ones. With OAuth on, the level is the highest scope in the token
 * of the request being served. A caller without a token gets what its transport allows.
 */
export const TOOL_LEVELS = ['look', 'use', 'manage'] as const;
export type ToolLevel = (typeof TOOL_LEVELS)[number];

/** The OAuth scope that carries each level. */
export const LEVEL_SCOPES: Readonly<Record<ToolLevel, string>> = {
  look: 'mcp:read',
  use: 'mcp:tools',
  manage: 'mcp:admin',
};

export function levelIncludes(held: ToolLevel | null, needed: ToolLevel): boolean {
  return held !== null && TOOL_LEVELS.indexOf(held) >= TOOL_LEVELS.indexOf(needed);
}

export function higherLevel(left: ToolLevel, right: ToolLevel): ToolLevel {
  return levelIncludes(left, right) ? left : right;
}

/** The highest level among a token's scopes, or null when it carries none of the three. */
export function levelFromScopes(scopes: readonly string[]): ToolLevel | null {
  return [...TOOL_LEVELS].reverse().find((level) => scopes.includes(LEVEL_SCOPES[level])) ?? null;
}

/** What callers without a token may do. */
export interface ToolLevelSettings {
  /** MCP_TOOL_LEVELS. Off, every accepted caller may call every tool. */
  enforced: boolean;
  /** AMQP_MAX_LEVEL. */
  amqp: ToolLevel;
  /** HTTP_UNAUTHENTICATED_LEVEL, or null when it is unset: see unauthenticatedHttpLevel. */
  httpUnauthenticated: ToolLevel | null;
}

export const DEFAULT_CALLER_LEVEL: ToolLevel = 'use';

export const DEFAULT_TOOL_LEVEL_SETTINGS: ToolLevelSettings = {
  enforced: true,
  amqp: DEFAULT_CALLER_LEVEL,
  httpUnauthenticated: null,
};

/**
 * The level of an HTTP caller while OAuth is off. HTTP_UNAUTHENTICATED_LEVEL is the answer for every
 * such caller once it is set. Unset, it is `use`, except for a caller on this host when the socket is
 * bound to loopback: that is somebody who can already run programs here, as with stdio.
 */
export function unauthenticatedHttpLevel(
  configured: ToolLevel | null,
  caller: { sameHost: boolean; bindIsLoopback: boolean },
): ToolLevel {
  return configured ?? (caller.sameHost && caller.bindIsLoopback ? 'manage' : DEFAULT_CALLER_LEVEL);
}

/**
 * A level setting, or null when it is unset or empty. Any other word stops the start: guessing would
 * give callers a level nobody chose.
 */
export function parseToolLevel(name: string, raw: string | undefined): ToolLevel | null {
  const value = raw?.trim().toLowerCase();
  if (!value) {
    return null;
  }
  const level = TOOL_LEVELS.find((candidate) => candidate === value);
  if (!level) {
    throw new Error(
      `Refusing to start: ${name}=${JSON.stringify(value.slice(0, 40))} is not a permission level. ` +
        `Accepted: ${TOOL_LEVELS.join(', ')}. Unset or empty means the default.`,
    );
  }
  return level;
}
