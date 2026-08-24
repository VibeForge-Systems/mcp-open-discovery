/**
 * INSTALL THE SDK'S tools/resources/prompts REQUEST HANDLERS WHILE A SERVER IS STILL DISCONNECTED.
 *
 * THE SDK WART THIS EXISTS FOR. `McpServer.registerTool` lazily calls `setToolRequestHandlers()`,
 * which calls `Server.registerCapabilities()`, which throws
 * `Cannot register capabilities after connecting to transport` once a transport is attached.
 * `registerResource` and `registerPrompt` have the same shape. So the FIRST registration of a given
 * KIND on a server must happen before that server connects, or it throws — and the throw is per
 * kind, not per server: a server that has already registered a tool can register more tools after
 * connecting, but not its first prompt.
 *
 * WHO NEEDS IT, AND WHY BOTH ENDS OF THE BOUNDARY DO.
 *
 *   THE CHILD (`child-host.ts`) is connected first and activated afterwards — activation arrives
 *     OVER the connection — so without this its first plugin load always failed.
 *   THE HOST'S SESSION SERVERS looked exempt, because `createSessionServer` replays the already
 *     active plugins before connecting. They are not. A session that connects DURING an
 *     activation replays an `activeRegistrations` map the new plugin is not in yet, so it connects
 *     having registered nothing of that kind; `fanOutCaptured` then reaches it moments later and
 *     the SDK throws. Measured on a routed activation: sessions attaching anywhere inside the
 *     ~1.4 s window permanently lacked every kind the activating plugin was the SOLE provider of —
 *     `prompts/list` answered -32601 for the rest of the session's life, while the manager logged
 *     one warning and carried on. Routing did not create that window; it widened it from ~32 ms
 *     (a module import) to ~1.4 s (a child spawn plus `sandbox/activate`), which is a factor of
 *     ~40 and well past "unrelated to routing".
 *
 * WHY THIS IS SAFE ON A SERVER THAT WILL SERVE CLIENTS. `remove()` deletes the entry, leaves the
 * kind's handlers initialised and its capability declared, and its list-changed notification is a
 * no-op while disconnected. Nothing is left registered, so nothing is listable and nothing is
 * callable — the only trace is that the server can now accept a first registration of each kind
 * after it has connected.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

/** The three capability kinds, spelled as this module reports them. */
type PrimedKind = 'tool' | 'resource' | 'prompt';

/**
 * The name registered and immediately removed.
 *
 * Deliberately unmistakable: if it ever turns up in a `tools/list`, a `remove()` did not happen and
 * this file is the place to look.
 */
export const CAPABILITY_PRIMING_NAME = '__mcpod_capability_priming__';

/**
 * PRIMING IS A REPAIR, NOT A PRECONDITION, SO IT MUST NEVER BE THE THING THAT FAILS.
 *
 * `attachSessionServer` calls this before it replays anything, and a throw here would take the
 * whole session down — turning "this session might miss a capability kind" into "this session does
 * not exist". Found the honest way: `test_plugin_deactivate_unregisters.js` attaches a deliberately
 * obstinate session server whose every `remove()` throws, and the first version of this function
 * propagated that straight out of `attachSessionServer`.
 *
 * So each kind is primed independently, and a failure is REPORTED rather than swallowed: the
 * returned array names the kinds that could not be primed, and the caller logs it. Swallowing would
 * be the worse error — the defect this exists to prevent is itself silent, and a silent fix for a
 * silent defect leaves nothing to look at. The BEHAVIOURAL check lives elsewhere and is not
 * satisfied by this function merely returning: `test_sandbox_routing_repairs.js` attaches a session
 * mid-activation and asserts it can list all three kinds afterwards.
 */
export function primeCapabilityHandlers(server: McpServer): PrimedKind[] {
  const unprimed: PrimedKind[] = [];
  const prime = (kind: PrimedKind, register: () => { remove: () => void }): void => {
    try {
      register().remove();
    } catch {
      unprimed.push(kind);
    }
  };
  prime('tool', () =>
    server.registerTool(CAPABILITY_PRIMING_NAME, { description: CAPABILITY_PRIMING_NAME }, () => ({ content: [] })),
  );
  prime('resource', () =>
    server.registerResource(CAPABILITY_PRIMING_NAME, `mcpod://${CAPABILITY_PRIMING_NAME}`, {}, () => ({
      contents: [],
    })),
  );
  prime('prompt', () =>
    server.registerPrompt(CAPABILITY_PRIMING_NAME, { description: CAPABILITY_PRIMING_NAME }, () => ({ messages: [] })),
  );
  return unprimed;
}
