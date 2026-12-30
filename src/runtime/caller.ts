// CANONICAL caller identity for audit records. This file is the single source of truth; the
// per-plugin plugins/src/<name>/src/caller.ts copies are generated from it by
// plugins/scripts/sync-shared.js. Do NOT edit the per-plugin copies directly — edit this file
// and run `node plugins/scripts/sync-shared.js`. Only plugins that hold a src/caller.ts vendor it.

/**
 * The part of the SDK's request `extra` this reads. Declared structurally so a plugin needs no
 * SDK type import, and so a host that hands over something else is simply "no identity".
 *
 * The OAuth middleware (src/runtime/oauth.ts attachCallerIdentity) sets authInfo from token
 * introspection: clientId, and extra.sub / extra.iss when the IdP returned them. Its `token` is a
 * fixed redaction marker and is never read here.
 */
export interface CallerExtra {
  authInfo?: {
    clientId?: unknown;
    extra?: Record<string, unknown> | undefined;
  };
}

/** Longest identifier kept in an actor; IdP subjects are UUIDs or short names, not documents. */
export const MAX_ACTOR_ID_LENGTH = 128;

/**
 * Bounded and printable, because an actor is echoed by mcp_od_registry_audit_log and into the
 * terminal of whoever reads a key's revocation. Control characters become U+FFFD rather than
 * being dropped, so a value that carried them still reads as tampered-with. Empty means absent.
 */
function cleanId(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim().replace(/\p{Cc}/gu, '�');
  if (!trimmed) {
    return undefined;
  }
  return trimmed.length > MAX_ACTOR_ID_LENGTH ? `${trimmed.slice(0, MAX_ACTOR_ID_LENGTH)}…` : trimmed;
}

/**
 * Who called this tool, as the actor string an audit record stores.
 *
 * - `oauth:<sub>` — an OAuth caller whose token introspection named a subject.
 * - `oauth-client:<clientId>` — an OAuth caller with no subject (a client-credentials token).
 * - `oauth:unidentified` — authenticated, but introspection named neither.
 * - `unauthenticated` — the request carried no identity: stdio, AMQP, or HTTP with OAuth off.
 * - `unknown` — this handler was given no request context at all, so it cannot say. A plugin routed
 *   through the sandbox is called with its arguments only, and must not claim "unauthenticated".
 */
export function actorFrom(extra: CallerExtra | undefined): string {
  if (!extra || typeof extra !== 'object') {
    return 'unknown';
  }
  const auth = extra.authInfo;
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
