/**
 * Who made a tool call, as the actor an audit record stores.
 *
 * The host's twin of plugins/scripts/caller-canonical.ts, which says what each form means. Plugins are
 * isolated bundles and cannot import this; testing/test_tool_levels.js holds the two together.
 */
interface CallerExtra {
  authInfo?: { clientId?: unknown; extra?: Record<string, unknown> | undefined } | undefined;
}

const MAX_ACTOR_ID_LENGTH = 128;

function cleanId(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim().replace(/\p{Cc}/gu, '\uFFFD');
  if (!trimmed) {
    return undefined;
  }
  return trimmed.length > MAX_ACTOR_ID_LENGTH ? `${trimmed.slice(0, MAX_ACTOR_ID_LENGTH)}…` : trimmed;
}

export function actorFrom(extra: unknown): string {
  if (!extra || typeof extra !== 'object') {
    return 'unknown';
  }
  const auth = (extra as CallerExtra).authInfo;
  if (!auth || typeof auth !== 'object') {
    return 'unauthenticated';
  }
  const sub = cleanId(auth.extra?.sub);
  if (sub) {
    return `oauth:${sub}`;
  }
  const clientId = cleanId(auth.clientId);
  return clientId ? `oauth-client:${clientId}` : 'oauth:unidentified';
}
