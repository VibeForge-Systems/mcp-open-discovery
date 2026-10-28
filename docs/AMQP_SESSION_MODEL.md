# AMQP session model under MCP 2026-07-28

- **Status:** Ratified 2026-08-19 — AMQP is a formal **extension transport** with its own session
  semantics (Option 3, §5). §6 is the normative contract and is now enforced by named assertions in
  `testing/test_amqp_extension_contract.js` (§7). No behaviour changed with the ratification: §6
  describes the code as it already is. Recall decision `01M0EDDDM9EN6S10WB8XC098Q2`, task
  `01KZ4YTT047P99SNM79HW2GHXD` (closed), spec-upgrade project.
- **Date:** 2026-08-16 (evidence); ratified 2026-08-19; pins landed 2026-08-23
- **Location update, 2026-10-22:** the transport this document describes moved out of this tree into
  the `amqp-mcp-transport` package (github.com/VibeForge-Systems/amqp-mcp-transport, 1.2.0), which this server
  installs as an ordinary dependency. The code moved unchanged in every respect §6 covers. Two
  consequences: §1's `transport.ts:<line>` citations describe the tree at `f6d7067` and are kept as
  the evidence record; and §6.5 is now held more strictly — the transport refuses an outbound request
  instead of publishing it onto its own queue. The pins in `testing/test_amqp_extension_contract.js`
  run against the installed package.
- **Supersession ratified, 2026-10-28:** [ADR-amqp-2026-07-28-contract.md](./adr/ADR-amqp-2026-07-28-contract.md)
  supersedes §6.1, §6.4 and §6.6 **for MCP 2026-07-28 clients only** (proposed 2026-10-25). §6 stays
  the contract for 2025-era clients, unedited. The superseding clauses take effect when this server
  adopts `amqp-mcp-transport` 2.x (Phase 3). Until then, §6 is the whole contract the code is held to,
  and nothing here changes.
- **Deciders:** maintainer
- **Related:** `3734ed6` (per-connection servers, SDK advisory), `7ba522f`
  (`amqp-routing-store-id-collision` fix, see
  [LAUNCH_READINESS_AUDIT_2026-07.md](./LAUNCH_READINESS_AUDIT_2026-07.md)),
  [SDK_130_UPGRADE_SPIKE.md](./SDK_130_UPGRADE_SPIKE.md) (on `spike/sdk-130-transport-breakage`;
  the stateless-HTTP repair this document costs options against),
  [TRANSPORT_ARCHITECTURE.md](./TRANSPORT_ARCHITECTURE.md)

## The question, compressed

MCP 2026-07-28 removes protocol-level sessions, and the planned HTTP rework follows it: the
streamable HTTP path goes sessionless. AMQP is this project's own transport — the MCP spec
defines no AMQP transport and therefore decides nothing for it. The three coherent answers:

1. **AMQP goes stateless like HTTP** — one server per request.
2. **AMQP keeps sessions** — it has native correlation (`replyTo`, `correlationId`) and sits
   outside the MCP transport spec.
3. **AMQP is formally documented as an extension transport** with its own session semantics.

The failure mode this document exists to prevent: someone later reads the sessionless HTTP
path, assumes house style, and half-migrates AMQP — landing in exactly the window where the
cross-client response leak (§2) was live.

**Recommendation (§5): Option 3.** The central finding driving it (§1): at the wire level AMQP
is _already_ sessionless per request — every message carries its own correlation context, and
the thing the code calls `sessionId` never appears on the wire, is never negotiated, and gates
nothing. The 2026-07-28 removal of protocol sessions removes nothing AMQP has. What remains
"session-shaped" is server-internal plumbing worth naming precisely, once, in a contract that
tests already embody — which is Option 3 and roughly one document more than Option 2.

## 1. Current behaviour, measured from the code

All references are to the current tree (`main` at `f6d7067`).
`src/transports/amqp/amqp-server-transport.ts` is cited as `transport.ts`.

### 1.1 What "session" means over AMQP: one per server endpoint, zero per client

`sessionId` is a server-side `randomUUID()` minted in the transport constructor
(`transport.ts:83`, `generateSessionId` in `amqp-utils.ts:88-90`). It is consumed in exactly
two places:

| Use                   | Where              | What it does                                        |
| --------------------- | ------------------ | --------------------------------------------------- |
| exclusive queue name  | `transport.ts:230` | `${queuePrefix}.requests.${sessionId}`              |
| internal-id namespace | `transport.ts:319` | `amqp-${sessionId}-${seq}` for response correlation |

No client ever sees it: it is not negotiated at `initialize`, not carried in any header or
property, and the response path rewrites the internal id back to the client's original id
before publishing (`transport.ts:357-366`), so even the id namespace never leaves the process.
It is an **endpoint-instance id**, not an MCP session id. (The SDK does read
`transport.sessionId` into handler `extra.sessionId`, but nothing in `src/` or `plugins/src/`
consumes `extra.sessionId` — verified by grep.)

**All AMQP clients share one endpoint.** Every client publishes requests to the topic exchange
`${exchange}.mcp.routing` under `mcp.request.<method>`; the server binds a single queue to
`mcp.request.#` and `mcp.client-notification.#` (`transport.ts:241-245`). One `McpServer`
instance per transport attach serves every AMQP client (`3734ed6` gave each _transport_ its own
server; AMQP is one transport, so AMQP clients still share one server by design).

**`initialize` is a courtesy, not a gate.** The transport forwards every valid JSON-RPC message
to `onmessage` with no initialization check. The SDK's "Server not initialized" rejection lives
only in the streamable HTTP transport
(`@modelcontextprotocol/sdk/dist/cjs/server/webStandardStreamableHttp.js:581`); the `Server`
class itself merely records `clientCapabilities`/`clientInfo` in `_oninitialize` and serves any
request regardless. Consequences observable today:

- A second client's `initialize` on the shared server is **last-writer-wins** for negotiated
  protocol version and client capabilities.
- A client that skips `initialize` entirely is still served (`tools/list` answers).
- `setProtocolVersion` on the transport stores the version and nothing ever reads it
  (`transport.ts:68,86-88`).

**State that hangs off the endpoint instance:**

| State                            | Keyed by            | Lifetime                                                                                 |
| -------------------------------- | ------------------- | ---------------------------------------------------------------------------------------- |
| `routingInfoStore` (correlation) | internal id         | per request; TTL-swept every 60 s at `messageTTL` (default 1 h) (`transport.ts:427-441`) |
| exclusive request queue          | `sessionId` in name | broker-side; `autoDelete`, `x-expires` 2 h default (`transport.ts:231-239`)              |
| the bound `McpServer` instance   | transport attach    | replaced on adapter-level recovery (`attachTransport`, `transport.ts:559-599`)           |

**Two distinct recovery layers with different session consequences:**

- _In-transport reconnect_ (`scheduleReconnect` → `connect()`, `transport.ts:394-425`): same
  instance, same `sessionId`, same queue name, `routingInfoStore` survives — a response to a
  pre-reconnect request can still reach its `replyTo` afterwards. The old connection is torn
  down first so the broker releases the exclusive queue (`transport.ts:194-206`; audit finding
  `amqp-connection-leak-on-reconnect`).
- _Adapter-level recovery_ (`NativeAmqpRuntimeAdapter`, after `ontransportclosed`): a **new**
  transport and a **new** server (`createTransport`/`attachTransport`) — new `sessionId`, new
  queue, correlation store gone. In-flight requests are never answered (clients time out), and
  the fresh server is uninitialized until some client happens to re-`initialize`, which — per
  the no-gate behaviour above — affects `getClientCapabilities()` but blocks nothing.

**One live endpoint per exchange, by construction.** A topic exchange copies each message to
every matching queue. Two AMQP-enabled server processes on one exchange would each receive
every request and both would answer to the same `replyTo`/`correlationId`. The current model is
single-server-per-exchange; the "session" is really "the one live endpoint on this exchange."

### 1.2 The exclusive-queue and correlation model

- **Queue:** `${queuePrefix}.requests.${sessionId}`, `durable: false`, `exclusive: true`,
  `autoDelete: true`, `x-message-ttl` 1 h, `x-expires` 2 h defaults (`transport.ts:230-239`).
  Manual ack; oversize, unparseable, or JSON-RPC-invalid messages are nacked without requeue
  (`transport.ts:295-310`) — dropped, no dead-letter exchange.
- **Correlation is per-request and AMQP-native.** Each request message carries the client's
  `replyTo` + `correlationId` properties. The transport rewrites the client-chosen JSON-RPC id
  to a globally unique internal id _before_ the server sees the message (`transport.ts:312-328`),
  stores `{correlationId, replyTo, originalId}` under it, and on response looks the entry up via
  `relatedRequestId` (echoed by the SDK), deletes it, rewrites the outbound id back, and
  `sendToQueue(replyTo, …, {correlationId})` (`transport.ts:340-367`). Requests that arrive
  without both properties are handed to the server but any response is unroutable and throws
  `'No routing info for related request …'`.
- **Notifications are broadcast, not addressed.** Server-originated notifications publish under
  `mcp.server-notification.<method>` (`amqp-utils.ts:72-86`), a namespace the server's own
  queue deliberately does not bind (self-loopback fix, `transport.ts:242-245`). There is no
  per-client notification path: `runtime/notifications.ts` routes by `sessionId` **only into
  `transports.http.sessions`** (`sendToSession`, `notifications.ts:20-23`) — the AMQP
  `sessionId` is unreachable from it; AMQP is reached solely via `sendViaAmqp`
  (`notifications.ts:57-77`), which `broadcast()` fans into. Per-session log levels are
  likewise HTTP-only; AMQP emission is gated by the process-wide default level
  (`runtime/logging.ts:62-73`). Progress notifications for a specific request are therefore
  also broadcast to every AMQP client, not routed to the requester's `replyTo` — `send()`
  ignores `relatedRequestId` for non-responses (`transport.ts:121-143`).
- **No server-initiated requests.** The adapter's `send` is typed `JsonRpcNotification`
  (`transport.ts:728`), and a server-published `request` would route under `mcp.request.#` —
  the namespace the server's own queue consumes, so it would loop back into `onmessage`.
  Sampling/elicitation over AMQP is structurally absent today.

## 2. The cross-client response leak, and what each option does to its fix

**The defect** (audit finding `amqp-routing-store-id-collision`, fixed in `7ba522f`): the
routing store was keyed by the **raw client-chosen JSON-RPC id**. Two concurrent clients using
overlapping ids (every client counts from 1) overwrote each other's entries, so a response was
published to the wrong client's `replyTo`/`correlationId` — cross-client response leakage on
any multi-client deployment. The fix is the internal-id rewrite described in §1.2.

**The test that pins it:** `testing/test_amqp_transport.js`,
`testResponseRoutingRewritesIdAndAvoidsCollision` — two mock clients both send `id: 1`; the
named assertions are `'internal ids must be unique across concurrent clients'`,
`'outbound id rewritten to original'`, and `'second outbound id rewritten to original'`, plus
the queue/correlationId pairings (`q1`/`c1`, `q2`/`c2`).

Per option:

- **Option 2 and Option 3 preserve the fix verbatim.** No mechanism changes; the pinned
  assertions keep running unmodified.
- **Option 1 retires the mechanism.** A _correct_ one-server-per-request implementation makes
  the collision structurally impossible — the correlation context travels with the single
  request its server instance ever handles, so there is no shared store to collide in. But the
  migration itself is the exposure: the pinned assertions above stop compiling against the new
  shape and must be **replaced, not deleted** — a rewritten suite must still prove that two
  concurrent clients using `id: 1` each get their own response at their own `replyTo`. A
  half-migration that keeps any shared reply path keyed by client id (for example, batching
  responses through one long-lived channel keyed by `message.id`) reintroduces the leak with
  the test that guarded it already gone. This is precisely the failure mode named in the task.

Adjacent and easy to conflate: `3734ed6` fixed the SDK-advisory-class leak (shared server
_across transports/sessions_). Within AMQP, all clients still share one server **by design** —
client capabilities and negotiated version are shared, last-writer-wins (§1.1). That is a known
property of the current model, not a defect regression; Option 1 is the only option that would
remove it.

## 3. Cost of each option against the planned HTTP rework

|                               | Option 1: stateless per request                                                          | Option 2: keep, informally | Option 3: extension transport, documented    |
| ----------------------------- | ---------------------------------------------------------------------------------------- | -------------------------- | -------------------------------------------- |
| Code                          | Large: per-message server construction + one-shot dispatch pump; adapter/recovery rework | None                       | None now                                     |
| Tests                         | Named assertions break (§4); replacements must re-prove the leak fix                     | None change                | None change; additive pins (§6)              |
| Functional change             | Real regressions, below                                                                  | None                       | None                                         |
| Guards against half-migration | N/A (it _is_ the migration)                                                              | Weakly — one memo          | Strongly — a normative contract tests embody |

**Option 1's real costs**, from the code rather than principle:

- `serverFactory.create()` replays the full plugin registration set (79 tools measured in the
  spike) **per message** — including for client notifications, which produce no response to pay
  for it. The HTTP rework pays this only for one-shot POSTs; AMQP would pay it on every message
  of every conversation.
- `notifications/cancelled` stops working. Today it can reach the in-flight request's server
  because the shared server is the one running the request; with per-request servers the
  cancellation lands on a fresh server that is running nothing.
- `getClientCapabilities()`/`getClientVersion()` are empty for every request (no `initialize`
  precedes it on that server instance) — anything that later branches on client capabilities
  is silently disabled for AMQP.
- The adapter's per-attach server model (`attachTransport`, recovery state machine) is rebuilt,
  churning a **live production path** (AMQP is enabled in production) for symmetry with a
  constraint — HTTP header sessions — that AMQP never had.

**What Option 1 buys:** per-client isolation on the shared server (§2 tail), and house-style
uniformity. Neither is currently demanded by anything in the tree.

**Interaction with the HTTP rework worth naming:** once HTTP is sessionless, `broadcast()`'s
only live listeners are stdio and AMQP — AMQP becomes the primary transport on which
`*/list_changed` notifications reach connected clients at all. That is an argument for keeping
AMQP's persistent-endpoint model, not flattening it to match the transport that is losing this
capability.

## 4. Which pinned assertions each option breaks

`testing/test_amqp_transport.js` and `testing/test_amqp_health_recovery.js` encode current
behaviour (plus `test_amqp_consumer_cancel.js` and the broker-gated `test_amqp_broker_smoke.js`):

**Option 1 breaks, in `test_amqp_transport.js`:**

- `testResponseRoutingRewritesIdAndAvoidsCollision` — all of it: `'both requests should reach
onmessage'` still holds, but `'internal ids must be unique across concurrent clients'`,
  `'outbound id rewritten to original'`, `'second outbound id rewritten to original'` pin the
  rewrite mechanism Option 1 deletes. Must be replaced by an equivalent two-clients-same-id
  proof against the new shape.
- `testInitialStartSchedulesBackgroundRecovery` — `'recovery should request a distinct server
per attach'`, `'each server must be bound to exactly one transport'`, `'attaches must not
reuse one server instance'`: servers are no longer per-attach when they are per-request.
- `testPermanentCloseTriggersBackgroundRecovery` — `'reconnect should request a distinct server
per attach'`, `'reconnect must not reuse one server instance'`: same reason.
- Unbroken: `testNotificationRoutingUsesServerNamespace`, `testServerDoesNotBindToOwnNotifications`,
  `testCloseSwallowsBrokerErrors`, `testReconnectClosesOldConnection`,
  `testReconnectSchedulingIsDeduped`, `testExplicitCloseNotifiesOnce` — queue, namespace, and
  connection mechanics are session-model-independent.

**Option 1 in `test_amqp_health_recovery.js`:** no named assertion breaks — `'AMQP should fail
initial start and recover in background'` and the `waiting`/`attempting`/`idle` health states
are connection-level and survive — but the `_transportFactory` stub contract it injects changes
shape with the adapter rework, so the file is touched even though its assertions are not.

**Option 1 in `test_amqp_broker_smoke.js`** (broker-gated, not in any script yet):
`'initialize should return a result'` and `'tools/list should return a result'` survive
textually, but the file's implicit premise — that `tools/list` on request 2 is served by the
server request 1 initialized — becomes false-but-invisible. Under Option 3 that same premise is
documented as _not_ part of the contract (requests are independently served; see §6).

**Options 2 and 3 break nothing.** Every assertion in all four files continues to run
unmodified. Option 3 additionally _adds_ pins (§7).

## 5. Recommendation

**Option 3: document AMQP as an extension transport with its own session semantics, and ratify
the contract in §6.** Reasoning:

1. **The spec change does not reach AMQP.** Protocol-level sessions are being removed from a
   mechanism (the HTTP `Mcp-Session-Id` handshake) AMQP never used. §1 shows the AMQP
   "session" is server-internal plumbing — queue identity and a correlation namespace —
   invisible on the wire. There is nothing to migrate; Option 1 would be movement without a
   destination, at the cost of §3 and the test exposure of §2.
2. **The named failure mode is best prevented by formality, not by choice alone.** Option 2
   makes the same choice as Option 3 but leaves it as a memo; the half-migration scenario
   involves someone _not reading_ loosely attached prose. Option 3 gives the difference a
   normative home that `test_amqp_broker_smoke.js` already embodies and that new pins (§7)
   will enforce, so a future sessionless-by-assumption edit fails a named assertion instead of
   shipping.
3. **The leak fix stays pinned.** Options 2/3 are the only options under which
   `testResponseRoutingRewritesIdAndAvoidsCollision` keeps guarding the exact mechanism that
   exists, with zero replacement risk.
4. **It keeps the honest upgrade path open and states it.** If per-client isolation on the
   shared server is ever actually required (client-capability branching, tenant separation),
   the correct implementation is **per-request server binding under this same wire contract**
   — the wire never carried the session, so the contract does not change — and explicitly
   _not_ an imitation of HTTP's removed header sessions. Writing that rider down now is what
   prevents the half-migration twice.

What Option 3 is _not_: it does not rename `sessionId` (the SDK surfaces it as
`extra.sessionId`; renaming is API churn for no wire effect). The documentation names it an
endpoint-instance id and moves on.

## 6. The extension contract (ratified 2026-08-19)

Normative statements of what the AMQP transport promises, all true of the current code:

1. **Endpoint, not session.** The server exposes one AMQP endpoint per process: an exclusive,
   auto-deleting request queue bound to `mcp.request.#` and `mcp.client-notification.#` on the
   topic exchange `${exchange}.mcp.routing`. Exactly one AMQP-enabled server may serve a given
   exchange.
2. **Per-request correlation.** Every request MUST carry `replyTo` and `correlationId` message
   properties. The response is published to `replyTo` with the same `correlationId` and the
   client's own JSON-RPC id. Requests without both properties receive no response.
3. **No protocol session.** `initialize` is answered like any request but gates nothing; a
   request is served regardless of any prior `initialize` on the endpoint. Clients MUST NOT
   assume negotiated state (protocol version, capabilities) persists on the server between
   requests, because the endpoint is shared and last-writer-wins.
4. **Notifications are broadcast.** Server-originated notifications (including
   `*/list_changed`, `notifications/message`, and progress) are published under
   `mcp.server-notification.<method>` to all subscribers; there is no per-client addressing.
   Client notifications publish under `mcp.client-notification.<method>`.
5. **No server-initiated requests.** Sampling and elicitation are not available over this
   transport.
6. **Delivery bounds.** Messages over the size limit (default 1 MiB) or failing JSON-RPC
   validation are dropped (nack, no requeue, no dead-letter). Requests older than the message
   TTL (default 1 h) and endpoint queues idle past the queue TTL (default 2 h) expire on the
   broker. On endpoint recovery, in-flight requests are never answered; clients own timeout
   and retry.

## 7. What must be true — status, and where each clause is now pinned

1. **Maintainer ratifies this document**, specifically §6 — **DONE 2026-08-19.** Recall decision
   `01M0EDDDM9EN6S10WB8XC098Q2`; task `01KZ4YTT047P99SNM79HW2GHXD` closed. §6 is normative from
   that date, and AMQP is a formal extension transport (Option 3).
2. **No existing test changes** — **HOLDS.** Every assertion in `test_amqp_transport.js`,
   `test_amqp_health_recovery.js`, `test_amqp_consumer_cancel.js` and `test_amqp_broker_smoke.js`
   still runs unmodified; the pins added below are a new file. This item is also **now enforced
   rather than merely stated**: the case `§7.2 the cross-client leak guard still exists` reads
   `testing/test_amqp_transport.js` and fails, with a message naming this section, if
   `testResponseRoutingRewritesIdAndAvoidsCollision` is deleted, is no longer called from that
   file's `main()`, falls below the nine assertions it carries today, has any assertion replaced by
   one whose subject is a constant rather than a value the transport produced, or stops delivering
   two concurrent requests under two different correlation ids.

   It reads the guard's **structure, not its prose**, and that distinction is load-bearing. The
   first version of this pin was a substring search for the guard's name and three of its assertion
   MESSAGES, which pointed the check the wrong way in both directions: it stayed green when the
   guard was dropped from `main()` and when its checks were replaced by
   `assert.ok(true, '<the same message>')` — the message literals survive both edits — and it went
   red on a pure reword, which is a change this project genuinely makes (commit `8e2e2b9`, on the
   branch that landed these pins, fixed the grammar of two assertion messages). Message text is now
   deliberately free to change; what may not change without amending this section is whether the
   guard exists, runs, and still asserts about the transport. A PR that weakens the leak guard
   turns a second suite red, and that suite says why.

3. **Additive pins land with the ratification** — **DONE 2026-08-23**, as
   `testing/test_amqp_extension_contract.js`, wired into the contract group
   (`testing/suites/contract.txt`, run by `npm run test:policy:contract`). It dials no broker: the
   transport is driven through a mock channel in the style of `test_amqp_transport.js`, plus static
   assertions against the compiled declarations in `dist-ts/` in the style of
   `test_ordering_contract.js`. Both pins this item asked for are in it — the no-prior-`initialize`
   case (§6.3) and the broadcast-notification case (§6.4) — alongside the rest of §6:

   | §6 clause                    | Case                                                             | Example named assertion                                                                              |
   | ---------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
   | 6.1 endpoint, not session    | `§6.1 endpoint is one exclusive queue with exactly two bindings` | `the endpoint binds exactly the request and client-notification namespaces, and nothing else (§6.1)` |
   | 6.2 per-request correlation  | `§6.2 sessionId never reaches the wire`                          | `sessionId must never appear on the wire (§6.2), but it is in <outbound surface>`                    |
   | 6.2                          | `§6.2 a response carries only per-request correlation`           | `no identifier beyond per-request correlation may ride on a response (§6.2)`                         |
   | 6.2                          | `§6.2 an uncorrelated request is never answered`                 | `a request without both replyTo and correlationId must not be answerable (§6.2)`                     |
   | 6.2                          | `§6.2 a routing entry is consumed exactly once`                  | `a routing entry must be consumed by exactly one response (§6.2)`                                    |
   | 6.3 no protocol session      | `§6.3 a request with no prior initialize is served`              | `a request with no prior initialize must be served (§6.3)`                                           |
   | 6.4 notifications broadcast  | `§6.4 notifications are broadcast, never addressed`              | `a progress notification must not be addressed to a replyTo (§6.4)`                                  |
   | 6.5 no server-initiated reqs | `§6.5 no server-initiated request path exists`                   | `the AMQP adapter must accept only notifications, never server-initiated requests (§6.5)`            |
   | 6.6 delivery bounds          | `§6.6 undeliverable messages are dropped, not requeued`          | `an undeliverable message must be dropped, never requeued (§6.6)`                                    |
   | 6.6                          | `§6.6 declared delivery bounds`                                  | `the endpoint queue must declare no dead-letter exchange (§6.6)`                                     |
   | this document                | `§6 the contract document still declares the clauses`            | `§6.4 must still be "Notifications are broadcast." — the assertions in this file cite it by number`  |

   Every row was verified by mutation on a scratch tree — the protected behaviour broken, the named
   assertion watched to fail, the tree restored. The mutations were chosen to be the plausible
   half-migration edits rather than arbitrary damage: publishing the internal id instead of
   rewriting it back to the client's (puts the endpoint-instance id on the wire), announcing the
   session id at endpoint start, attaching an `mcp-session-id` header to the reply, gating requests
   on a prior `initialize`, addressing a progress notification to the requester's `replyTo` (which
   also consumes the correlation its response needs), giving server-initiated requests their own
   `mcp.server-request.*` namespace, requeuing an oversize message, dead-lettering the drops, and
   binding the endpoint to its own notification namespace.

   **Deliberately not pinned, because a mock cannot honestly prove it:**
   - §6.1 _"Exactly one AMQP-enabled server may serve a given exchange."_ The double-answer is only
     observable with two processes and a real topic exchange — item 4 below.
   - §6.6 broker-side expiry. The queue arguments (`x-message-ttl`, `x-expires`) are pinned as
     _declared_; whether the broker honours them is the broker's behaviour — item 4 below.
   - §6.6 _"on endpoint recovery, in-flight requests are never answered."_ Adapter-level
     orchestration. `test_amqp_transport.js` pins the per-attach transport/server replacement the
     property follows from (`recovery should request a distinct server per attach`), but nothing
     asserts the unanswered in-flight request directly.
   - §6.3 last-writer-wins on a second `initialize`. That state lives in the SDK `Server`, not in
     the transport; pinning it would be a test of the SDK.

4. **`test_amqp_broker_smoke.js` becomes the contract's integration test** — **STILL OPEN**, via
   the compose-gated broker job tracked in
   [LAUNCH_READINESS_AUDIT_2026-07.md](./LAUNCH_READINESS_AUDIT_2026-07.md)
   (`smoke-tests-excluded-from-npm-test`, narrowed but open for exactly this file). It is where the
   three unpinned clauses above become testable.
5. **[TRANSPORT_ARCHITECTURE.md](./TRANSPORT_ARCHITECTURE.md) is updated** to link here for AMQP
   semantics — **STILL OPEN.** The change that landed the pins touched only `testing/` and this
   file, so the cross-link is unwritten and that document's "one server instance" design summary is
   still stale (it predates `3734ed6`, independently of this decision). Until it is written, a
   reader who starts from the transport overview does not learn that AMQP is an extension transport
   with a normative contract; the pins do not fix that, they only keep the contract true.
6. **The HTTP rework does not touch `src/transports/amqp/`** or `sendViaAmqp`/`broadcast` in
   `runtime/notifications.ts` beyond the `http.sessions` iteration it removes — **STILL OPEN**, and
   now partly self-defending: an HTTP-shaped edit that reaches the AMQP publish path fails the
   §6.2/§6.4 cases above by name.
