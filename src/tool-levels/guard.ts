import type { ToolCallGuard } from '../plugins/plugin-loader';
import { actorFrom, type CallerExtra } from '../runtime/caller';
import { createLogger } from '../utils';
import { RESULT_TYPE_COMPLETE } from '../types/tool.types';
import type { CallerLevel, CallerLevelSource } from './caller';
import { LEVEL_SCOPES, levelIncludes, type ToolLevel } from './levels';
import type { RequiredLevel } from './table';

const logger = createLogger('TOOL_LEVELS');

/** A refused call. Never the arguments: they can hold a secret. */
export interface RefusedCall {
  toolName: string;
  actor: string;
  needed: ToolLevel;
  caller: CallerLevel;
}

/** The setup step for each level in the realm scripts/keycloak-realm.js provisions. */
const REALM_GRANT: Readonly<Record<ToolLevel, { role: string; option: string }>> = {
  look: { role: 'mcp-viewer', option: '--grant-viewer' },
  use: { role: 'mcp-access', option: '--grant-user' },
  manage: { role: 'mcp-admin', option: '--grant-admin' },
};

function whoCanGiveIt(needed: ToolLevel, decidedBy: CallerLevel['decidedBy']): string {
  const { role, option } = REALM_GRANT[needed];
  switch (decidedBy) {
    case 'token':
      return (
        'The permission belongs to the account, and signing in again does not add it. In the Keycloak realm this ' +
        `project sets up it comes with the role ${role}, which whoever runs the sign-in can give with ` +
        `"node scripts/keycloak-realm.js provision ${option} NAME". ` +
        (needed === 'manage'
          ? 'Run "node scripts/keycloak-realm.js provision" once on a realm older than the permission levels, and ' +
            'again when an account that has the role is refused, because its app registered without the scope. '
          : '') +
        `Another provider has to put the scope ${LEVEL_SCOPES[needed]} in the account's tokens. The next token ` +
        'refresh picks it up.'
      );
    case 'http':
      return (
        'This server does not ask HTTP callers to sign in, so the setting HTTP_UNAUTHENTICATED_LEVEL decides what ' +
        `they may do. Whoever runs the server can set it to ${needed}.`
      );
    case 'amqp':
      return (
        'For callers on the message broker the setting AMQP_MAX_LEVEL decides. Whoever runs the server can set it ' +
        `to ${needed}.`
      );
    default:
      return 'The server could not tell who is calling.';
  }
}

export function refusalText({ toolName, needed, caller }: Omit<RefusedCall, 'actor'>): string {
  const held = caller.level ? `has "${caller.level}" (${LEVEL_SCOPES[caller.level]})` : 'has none';
  return (
    `${toolName} needs the permission "${needed}" (${LEVEL_SCOPES[needed]}), and this caller ${held}. ` +
    `${whoCanGiveIt(needed, caller.decidedBy)} See "Who can call tools" in docs/SECURITY_MODEL.md.`
  );
}

/** The tools already logged as uncheckable, per activation: every session registers them again. */
const reportedUncheckable = new WeakMap<RequiredLevel, Set<string>>();

/**
 * Stands in for a handler that is not a function. The SDK also takes an object with `createTask`, and
 * would call that past the check, so such a tool is refused for every level.
 */
function refuseUncheckable(toolName: string, requiredLevel: RequiredLevel): () => Promise<unknown> {
  const error = `${toolName} cannot run: its handler is not a function, and this server can check the permission of no other kind.`;
  const reported = reportedUncheckable.get(requiredLevel) ?? new Set<string>();
  if (!reported.has(toolName)) {
    reportedUncheckable.set(requiredLevel, reported.add(toolName));
    logger.warn('A tool is refused for every caller, because its handler is not a function', { tool: toolName });
  }
  return () =>
    Promise.resolve({ resultType: RESULT_TYPE_COMPLETE, isError: true, content: [{ type: 'text', text: error }] });
}

/**
 * The check in front of every tool handler of one plugin on one session server.
 *
 * A REFUSAL IS AN ORDINARY TOOL ERROR, never HTTP 403 with a challenge. A client answers a challenge by
 * signing in again, and signing in again cannot add a permission that depends on the account, so it
 * would do so for ever. The code a program can read is in structuredContent.
 */
export function createToolCallGuard(
  callerLevel: CallerLevelSource,
  requiredLevel: RequiredLevel,
  onRefused: (call: RefusedCall) => void,
): ToolCallGuard {
  return (toolName, handler, takesArguments) => {
    if (typeof handler !== 'function') {
      return refuseUncheckable(toolName, requiredLevel);
    }
    const original = handler as (...args: unknown[]) => unknown;
    return async function levelCheckedHandler(this: unknown, ...args: unknown[]): Promise<unknown> {
      const caller = callerLevel();
      const needed = requiredLevel(toolName, takesArguments ? args[0] : undefined);
      if (levelIncludes(caller.level, needed)) {
        return original.apply(this, args);
      }
      onRefused({
        toolName,
        actor: actorFrom(args[takesArguments ? 1 : 0] as CallerExtra | undefined),
        needed,
        caller,
      });
      const error = refusalText({ toolName, needed, caller });
      return {
        resultType: RESULT_TYPE_COMPLETE,
        isError: true,
        content: [{ type: 'text', text: error }],
        structuredContent: {
          error,
          code: 'insufficient_scope',
          required_level: needed,
          required_scope: LEVEL_SCOPES[needed],
          caller_level: caller.level,
        },
      };
    };
  };
}
