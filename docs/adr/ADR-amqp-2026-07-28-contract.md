# ADR: The AMQP contract under MCP 2026-07-28 — superseding AMQP_SESSION_MODEL §6.1, §6.4 and §6.6

- **Status:** Ratified 2026-10-28 by the maintainer; proposed 2026-10-25.
  - **At 1.0.0-beta.1:** not in effect. The server runs `@vibeforge-systems/amqp-mcp-transport`
    1.5.0, a 1.x release, and §6 of the
    [AMQP transport contract](../AMQP_SESSION_MODEL.md) governs every AMQP client.
  - **Changes now:** nothing. Ratifying this ADR changed no code and no test.
  - **Changes later:** the superseding clauses take effect for this server when it moves to
    `@vibeforge-systems/amqp-mcp-transport` 2.x on SDK v2 (the move to 2.x, §4.1).
  - **Until then:** [AMQP_SESSION_MODEL.md](../AMQP_SESSION_MODEL.md) §6 stays the contract the code
    is held to, and its pins stay green.
- **Date:** 2026-10-25 (proposed); ratified 2026-10-28
- **Deciders:** maintainer
- **Related:**
  - [AMQP_SESSION_MODEL.md](../AMQP_SESSION_MODEL.md), the AMQP transport contract this supersedes
    in part.
  - `amqp-mcp-transport`:
    [`docs/BINDING.md`](https://github.com/VibeForge-Systems/amqp-mcp-transport/blob/main/docs/BINDING.md),
    the draft binding specification that holds the normative wire text this ADR adopts;
    [`docs/history/REARCHITECTURE_PLAN_2026-07-28.md`](https://github.com/VibeForge-Systems/amqp-mcp-transport/blob/main/docs/history/REARCHITECTURE_PLAN_2026-07-28.md),
    whose §7 is the clause-by-clause analysis and §10 the decision list.
  - [TRANSPORT_ARCHITECTURE.md](../TRANSPORT_ARCHITECTURE.md).
  - `8e42353` (audit actor identity).
  - OASIS _MCP over AMQP 1.0_ and _JSON-RPC 2.0 over AMQP 1.0_, Committee Specification Draft 01 of
    each (CSD01).

## The question, compressed

§6 was ratified as a description of the code. It was a deliberate choice: AMQP became
an extension transport with its own semantics, so that the stateless HTTP rework could not
half-migrate it by accident. That reasoning was sound, and it still holds for every 2025-era client
this server has.

Two things have changed since then, and they make three clauses wrong for a 2026-07-28 client.

1. **MCP 2026-07-28 now constrains custom transports.** They MUST preserve the JSON-RPC format,
   the message patterns and the per-request metadata model.
   - Under the per-request model, progress and log messages belong to the request that caused them.
   - A server MUST NOT send `notifications/message` unless that request's `_meta` carries
     `io.modelcontextprotocol/logLevel`.
   - §6.4 ("notifications are broadcast") contradicts both requirements.
2. **The AMQP standard is now drafting itself.** OASIS CSD01 makes "any Server instance can serve
   any request" the normative AMQP deployment. §6.1 ("exactly one AMQP-enabled server may serve a
   given exchange") is the opposite.

The question: does this server adopt the 2026-07-28 AMQP binding for modern-era clients, and
supersede §6.1, §6.4 and §6.6 for that era, while §6 continues to govern the legacy era unchanged?

**Recommendation (§5): ratify.**

- Supersede §6.1, §6.4 and §6.6 **for the 2026-07-28 era only**, with the text in §3.
- Keep §6.2 and strengthen it.
- Keep §6.3 and §6.5. Each is now what the spec itself requires.
- Run this server as a **single instance** on the new binding. Scaling out is a separate
  decision, because this server's state is per-process (§4.2).
- Map the AMQP principal into `authInfo` as an **AMQP** identity, never as an OAuth one (§4.3).
- Keep the legacy era on §6 until the VS Code bridge and every other known 1.x client has migrated.

## 1. What 2026-07-28 changes that reaches the AMQP path

Each finding below was checked against the code at `1c92e1a` or against the spec text.

| Change                                                                                                                                 | Where it lands in this server                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No `initialize` and no protocol session. Every request carries `_meta` `protocolVersion` and `clientCapabilities`.                     | Nothing to change. §6.3 already serves a request with no prior `initialize`.                                                                                                                                                                                                                                                                                                                                                 |
| Request-scoped notifications. `notifications/message` only when the request's `_meta` carries `logLevel`.                              | `src/runtime/logging.ts` `emitLog()` sends a **server-wide**, unscoped `notifications/message` to every AMQP subscriber through `sendViaAmqp()`. A modern-era client has nowhere legal to receive it. Progress also broadcasts today; that is §6.4 as pinned.                                                                                                                                                                |
| `*/list_changed` and `resources/updated` arrive only on a `subscriptions/listen` stream.                                               | `src/runtime/notifications.ts` `broadcast()` → `sendViaAmqp()` publishes `*/list_changed` on the broadcast namespace. A modern-era client never sees it unless it is routed into its listen stream.                                                                                                                                                                                                                          |
| MRTR replaces server-to-client requests. `InputRequiredResult`, then a retry with `inputResponses` and `requestState`, under a new id. | §6.5's rule (no server-initiated request path) is now the spec's own design. Its consequence ("sampling and elicitation are not available") stops being true for modern clients: they can use both through MRTR, with no change to the transport.                                                                                                                                                                            |
| A custom transport that mirrors body fields into its envelope must define how mismatches are rejected.                                 | 1.x mirrors nothing. 2.x mirrors `method`, the tool name and the protocol version, and checks them all (BINDING §8).                                                                                                                                                                                                                                                                                                         |
| Cancellation is per binding. On AMQP it is a `notifications/cancelled`, and OASIS makes it a MUST on client timeout.                   | Over 1.2.0 a `notifications/cancelled` stops no correlated request: the transport hands the server each one under an internal id, and the cancellation names the client's id ([§8](../AMQP_SESSION_MODEL.md#8-operating-notes) of the AMQP transport contract). 2.x never rewrites the body (§3.2), which removes that mismatch. Under competing consumers a cancellation also needs the affinity mechanism in BINDING §6.4. |

## 2. Clause by clause

| §6 clause                    | Verdict                                  | Modern era (2026-07-28)                                                                                                                                | Legacy era (2025-11-25)                                                                                                       |
| ---------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| 6.1 Endpoint, not session    | **Supersede**                            | §3.1: a shared quorum request queue, served by competing consumers. This server runs N = 1 (§4.2).                                                     | Unchanged in substance. Legacy keys are bound to the same queue. With N = 1 that is observably the 1.x endpoint.              |
| 6.2 Per-request correlation  | **Keep, strengthen**                     | §3.2: `correlation_id` is the request's `message_id`. In-flight state is keyed by `(principal, message_id)`.                                           | Unchanged: `replyTo` and `correlationId`, echoed back.                                                                        |
| 6.3 No protocol session      | **Keep** (now the spec's own design)     | No `initialize` exists.                                                                                                                                | Unchanged.                                                                                                                    |
| 6.4 Notifications broadcast  | **Supersede; restrict for legacy**       | §3.3: request-scoped messages go to the requester only; list changes go on listen streams; there is no broadcast.                                      | `*/list_changed` stays broadcast. Progress and log messages move to the reply address; §3.3 explains why that change is safe. |
| 6.5 No server-initiated reqs | **Keep the rule; scope the consequence** | The rule stands. Sampling and elicitation become available through MRTR.                                                                               | Unchanged: not available.                                                                                                     |
| 6.6 Delivery bounds          | **Supersede**                            | §3.4: every undeliverable message gets an error reply when it can be addressed, plus a reasoned dead letter. Per-request deadlines. Redelivery policy. | Unchanged, except that the dead-letter fate applies to both eras on the shared queue (§3.4).                                  |

## 3. Superseding text (the 2026-07-28 era)

These clauses are stated here so that this server's contract stays readable on its own. The wire
detail lives in BINDING.md, and where the two differ, BINDING.md governs the wire.

### 3.1 (supersedes 6.1) A pool endpoint

- **The endpoint.** The server consumes modern-era requests from a durable **quorum** queue
  `{ns}.{svc}.requests`, bound to `req.{svc}.#` on topic exchange `{ns}.mcp`.
- **Pools.** Any number of instances MAY consume that queue as competing consumers, and each
  request is answered by exactly one of them. Whether this server runs more than one instance is
  decided separately (§4.2). Until then it runs one.
- **Client notifications.** These reach every instance through a per-instance control queue.
- **`sessionId`.** The transport has none in this era. `sessionId` is `undefined` and never appears
  on the wire.

### 3.2 (strengthens 6.2) Correlation by request identity

- Every message the server sends about a request goes only to that request's `reply_to`, with
  `correlation_id` set to that request's `message_id`, byte for byte.
- No structure is keyed by the client-chosen JSON-RPC `id`.
- The body is never rewritten. The 1.x internal-id rewrite becomes unnecessary because nothing
  correlates on the body id. It is replaced, not loosened.
- **The cross-client leak guard is rewritten in the new shape, not deleted.** It MUST still prove
  that two concurrent clients each sending `id: 1` receive only their own response. It must prove
  this on one instance, and on two instances once the two-instance broker job exists. This is the
  §7.2 rule in AMQP_SESSION_MODEL, carried forward.

### 3.3 (supersedes 6.4) Notifications are addressed

- **Request-scoped messages.** `notifications/progress` and `notifications/message` go to the
  reply address of the request that caused them. A server MUST NOT send `notifications/message`
  for a request that did not supply `logLevel`.
- **Server-wide log messages.** These have no modern-era destination and are not sent over AMQP in
  this era. Today `emitLog()` → `sendViaAmqp()` sends them; in this era that path goes to the
  legacy namespace only, or is removed.
- **List and resource changes.** These are published to the AMQP change-event bus and delivered
  only on `subscriptions/listen` streams, acknowledgement first. They are never sent on a broadcast
  namespace.
- **The legacy era.** `*/list_changed` keeps its broadcast namespace, `mcp.server-notification.*`.
  Progress and log messages move to the reply address.
  - This is a deliberate change from §6.4. Broadcast progress is visible to every connected client.
  - A 1.2.0 client passes a notification that arrives on its reply queue to the SDK unchanged, so
    it keeps working. The side effect is that the notification clears that request's
    transport-level timer early. The SDK's own request timeout still applies.
  - This must be verified against the VS Code bridge before the move to 2.x ships (§6, item 4).

### 3.4 (supersedes 6.6) Delivery bounds

- **Bounded size.** A message over the size limit (default 1 MiB), one that is not JSON or not
  JSON-RPC, or one whose mirrors disagree with its body, is answered with a JSON-RPC error when it
  carries `message_id` and `reply_to`. It is then **dead-lettered** with a reason. It is never
  dropped silently, and never requeued.
- **Bounded time.** Each request carries its deadline in `expiration`. The queue-wide 1 h message
  TTL no longer applies to modern-era requests.
- **Bounded retries.**
  - A message that keeps failing is dead-lettered after three deliveries.
  - A request redelivered after an instance failure is re-executed only if it is safe to repeat:
    any non-`tools/call` method, or a tool annotated `readOnlyHint` or `idempotentHint`.
  - Any other redelivered `tools/call` is refused with an error and not re-run.
  - This replaces "in-flight requests are never answered on recovery".
- **The dead-letter queue.** It is bounded by length and TTL, and it is evidence for operators. It
  is not a retry path.

## 4. Consequences for this server

### 4.1 Nothing changes until the move to 2.x

Ratifying this ADR moves no code. The modern era arrives when three things happen together:

1. this server moves to SDK v2, which it needs for HTTP anyway;
2. it moves its `@vibeforge-systems/amqp-mcp-transport` dependency, taken from npm since 1.4.0, to a
   2.x release;
3. it switches `createAmqpRuntime()` (`src/transports/amqp/amqp-transport.ts`) to the 2.x serving
   entry.

Until then, every §6 pin in `testing/test_amqp_extension_contract.js` stays as it is.

### 4.2 Single instance, and why a pool is a separate decision

The binding is conformant with N = 1. Running N ≥ 2 would also be conformant at the wire. It would
break this server's own semantics, because its state is per-process:

- **Per-process stores.** These are all local files:
  - the plugin registry, its signing-key trust store and its audit log
    (`src/plugins/db/plugin-db.ts`), and memory-cmdb (`plugins/src/memory-cmdb/src/store.ts`),
    which are `better-sqlite3` files;
  - the installed plugin bundles, unpacked under `<PLUGINS_ROOT>/.installed/`
    (`src/plugins/plugin-manager.ts` `EXTRACT_ROOT`);
  - the credential store, which is a JSON file (`plugins/src/credentials/src/creds-crypto.ts`).
  - A plugin installed through instance A would not exist on instance B, so `tools/list` would vary
    by instance. BINDING §4.1 forbids that.
- **Claim batches.** These are staged in-process (`src/discovery-claims/sink.ts`).
  - A batch opened on A and asserted on B finds nothing.
  - The failure is at least loud: the assert tool answers "Nothing staged in batch …", so it
    cannot report success having sent nothing.
  - It is still wrong behaviour. The batch id _selects_ a batch; it does not isolate one, as
    the review tool's own description says. A pool would add instance-dependence on top of that.
- **MRTR, when adopted.** A pool needs one `requestState` HMAC key shared by every instance.

Moving that state to Postgres, or an equivalent shared store, is its own project with its own risk.
It gets its own ADR if it is ever wanted.

### 4.3 Caller identity: an AMQP principal is not an OAuth principal

Handlers learn who called them from `extra.authInfo`, which `attachCallerIdentity()` sets on HTTP.
On AMQP today, `authInfo` is absent, so `actorFrom()` records `unauthenticated`.

The 2.x binding takes a broker-validated principal from `user_id` and hands it to the SDK as
`AuthInfo` (BINDING §9.2):
`{token: '[redacted]', clientId: user_id, scopes, extra: {sub: user_id, iss: 'amqp://…', transport: 'amqp'}}`.

**This interacts with `actorFrom()`, and it must be handled before the move to 2.x ships.** As written,
`actorFrom()` turns any `authInfo` with `extra.sub` into `oauth:<sub>`. An AMQP user `guest` would
therefore be audited as the OAuth subject `oauth:guest`. The audit record would be wrong, and it
would be wrong in the direction that misleads an investigator.

Required with the move to 2.x:

- `actorFrom()` gains an AMQP branch keyed on `authInfo.extra.transport === 'amqp'` and yielding
  `amqp:<user_id>`. The change goes in the canonical `plugins/scripts/caller-canonical.ts` and is
  synced to the per-plugin copies.
- `testing/test_audit_actor_identity.js` gains a case that pins it.
- `scopes` come from a server-side map from principal to scopes. An unmapped principal gets `[]`.
  This server's scope checks then decide, as they do for an HTTP token without the scope.

### 4.4 The pins are replaced, not deleted

`testing/test_amqp_extension_contract.js` follows the rule in AMQP_SESSION_MODEL §7.2. With the move
to 2.x:

- **§6.2, §6.3 and §6.5 cases:** stay, and run against the legacy era.
- **§6.1, §6.4 and §6.6 cases:** each gains a modern-era counterpart that asserts the superseding
  clause. The original case is then scoped to the legacy era rather than removed.
- **The `§6 the contract document still declares the clauses` case:** extended to require this ADR
  to exist with Status `Ratified`, and to name §6.1, §6.4 and §6.6 as superseded.

Every new case is mutation-verified, as the existing ones were. The new pins follow the pin list in
the connector's re-architecture plan. The ones that need this server rather than the package:

- Two clients each send `id: 1` concurrently, and each gets only its own response. This is the
  leak guard in its new shape.
- No `notifications/message` without `logLevel`, and no `emitLog()` output reaching a modern-era
  reply address.
- The existing broker smoke flow passes unchanged for a 1.x client.
- `actorFrom()` yields `amqp:<user>` for an AMQP principal, and never `oauth:…`.

## 5. Alternatives considered

1. **Keep §6 as is, and confine 2.x to deployments other than this server.**
   - Cheapest now.
   - Every 2026-07-28 client that reaches this server over AMQP would get broadcast progress and
     unscoped log messages. Both are spec violations, and the first is a cross-client disclosure.
   - The cost grows as clients move to the new protocol.
   - Rejected.
2. **Supersede all of §6.**
   - The legacy era has real clients, the VS Code bridge among them, and §6 describes exactly what
     they rely on.
   - Superseding it would turn a protocol upgrade into a forced client migration.
   - Rejected.
3. **Ratify, and move to a pool at once.**
   - This would claim AMQP's main operational advantage straight away.
   - It would make `tools/list` vary by instance until the stores move (§4.2). That is a
     correctness regression bought for a scaling benefit this server does not need today.
   - Rejected for now. It stays open as its own ADR.
4. **Ratify after OASIS CSD02.**
   - Comments from the CSD01 public review may change header names or the error code.
   - BINDING.md already lists those as open items, with a migration rule.
   - Nothing in this ADR depends on how they are resolved.
   - Waiting would only delay design work on the 2.x binding, which does not depend on them either.
   - Rejected.

## 6. What must be true to ratify, and to land

To ratify, both of these hold, and the Status field records the ratification:

1. The maintainer accepts §3 as the modern-era contract, and N = 1 (§4.2).
2. BINDING.md is merged as a draft in the connector repository.

To land, with the move to 2.x:

3. The `actorFrom()` AMQP branch and its pin (§4.3).
4. A check that the VS Code bridge, and any other known 1.x client, tolerates notifications on its
   reply queue (§3.3). If it does not, legacy-era progress stays on broadcast until that client is
   fixed, and this ADR records the exception.
5. The replaced pins (§4.4), mutation-verified.
6. AMQP_SESSION_MODEL's **Superseded in part** field names this ADR as ratified, from the
   ratification rather than from the move to 2.x. §6 itself is not edited: it stays the legacy-era
   contract, word for word, and its pins keep citing it.
