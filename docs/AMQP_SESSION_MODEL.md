# AMQP transport contract

- **Status:** Ratified 2026-08-19. AMQP is a formal **extension transport** with its own session
  semantics: the MCP specification defines no AMQP transport, so this page states what the
  transport promises. §6 is the normative contract, and named assertions in
  `testing/test_amqp_extension_contract.js` enforce it (§7).
- **Date:** 2026-08-16 (analysis); ratified 2026-08-19
- **Implementation:** the `@vibeforge-systems/amqp-mcp-transport` package, version 1.5.0, which
  `package.json` pins and `npm ci` installs from npm. `src/transports/amqp/amqp-transport.ts` adapts it to this server's
  configuration and logger, and the §6 pins run against the installed package.
- **Superseded in part:** the ratified [AMQP contract ADR](adr/ADR-amqp-2026-07-28-contract.md)
  supersedes §6.1, §6.4 and §6.6 **for MCP 2026-07-28 clients only**, once this server adopts
  `@vibeforge-systems/amqp-mcp-transport` 2.x. Until then, §6 is the whole contract the code is held to. §6 stays the
  contract for 2025-era clients after that, unedited.
- **Deciders:** maintainer
- **Related:** [AMQP](TRANSPORT_ARCHITECTURE.md#amqp) in the transport architecture,
  [AMQP](CLIENTS.md#amqp) in the client guide, and the
  [decision analysis](archive/AMQP_SESSION_MODEL_DECISION_ANALYSIS_2026-08.md) (archived) behind
  the ratification

## The question, compressed

MCP 2026-07-28 removes protocol-level sessions. The MCP specification defines no AMQP transport,
so that change decides nothing for this one, and AMQP has no protocol session to remove: every
request carries its own correlation context (`replyTo` and `correlationId`), and the identifier the
transport calls `sessionId` names the server's queue and never reaches the wire. This page states
AMQP's semantics as a contract of its own (§6), so that a change made to match a sessionless HTTP
transport cannot half-migrate AMQP. A half-migration that keys any reply path by the client's
JSON-RPC id sends one client's response to another, and §7.2 holds the guard against it. The
options weighed and the measurements behind the choice are in the
[decision analysis](archive/AMQP_SESSION_MODEL_DECISION_ANALYSIS_2026-08.md), archived.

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

1. **§6 is ratified.** The Status field above records the ratification. §6 is normative, and AMQP
   is a formal extension transport (Option 3 of the decision analysis).
2. **The existing AMQP suites stay as written.** Every assertion in
   `testing/test_amqp_transport.js`, `testing/test_amqp_health_recovery.js`,
   `testing/test_amqp_consumer_cancel.js` and `testing/test_amqp_broker_smoke.js` stands as it is;
   the pins in item 3 are a file of their own.

   **The cross-client leak guard is replaced, not deleted.**
   `testResponseRoutingRewritesIdAndAvoidsCollision` in `testing/test_amqp_transport.js` proves
   that two concurrent clients that both send `id: 1` each receive their own response at their own
   `replyTo`. A change that must edit it is presumed to be the half-migration this contract forbids,
   and amends this section first. A change that retires the transport's internal-id rewrite, such
   as serving each AMQP request on a server of its own, rewrites the guard in the new shape, and
   the rewritten suite still proves the same thing. A change that keeps any shared reply path keyed
   by the client's id, such as batching responses through one long-lived channel keyed by
   `message.id`, reopens the leak the guard exists to catch.

   The case `§7.2 the cross-client leak guard still exists` in
   `testing/test_amqp_extension_contract.js` enforces this item. It reads
   `testing/test_amqp_transport.js` and fails, with a message naming this section, if
   `testResponseRoutingRewritesIdAndAvoidsCollision` is deleted, is not called from that
   file's `main()`, carries fewer assertions than `LEAK_GUARD_ASSERTION_FLOOR` (nine), has any
   assertion replaced by one whose subject is a constant rather than a value the transport
   produced, or stops delivering two concurrent requests under two different correlation ids.

   It reads the guard's **structure, not its prose**. A search for the guard's name and its
   assertion messages would stay green when the guard is dropped from `main()` or when a check is
   replaced by `assert.ok(true, '<the same message>')`, since the message survives both edits, and
   would go red on a pure reword. Message text is free to change. Whether the guard exists, runs
   and still asserts about the transport may not change without amending this section. A change
   that weakens the leak guard turns a second suite red, and that suite says why.

3. **Additive pins.** `testing/test_amqp_extension_contract.js`, in the contract group
   (`testing/suites/contract.txt`, run by `npm run test:policy:contract`), pins §6. It dials no
   broker: it drives the transport through a mock channel in the style of
   `testing/test_amqp_transport.js`, and makes static assertions against the installed package's
   compiled declarations. It holds the no-prior-`initialize` case (§6.3) and the
   broadcast-notification case (§6.4) alongside the rest of §6:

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

   Each row's assertion fails when the behaviour it protects is broken by a plausible half-migration
   edit rather than by arbitrary damage: publishing the internal id instead of rewriting it back to
   the client's (which puts the endpoint-instance id on the wire), announcing the session id at
   endpoint start, attaching an `mcp-session-id` header to the reply, gating requests on a prior
   `initialize`, addressing a progress notification to the requester's `replyTo` (which also
   consumes the correlation its response needs), giving server-initiated requests their own
   `mcp.server-request.*` namespace, requeuing an oversize message, dead-lettering the drops, and
   binding the endpoint to its own notification namespace.

   **Deliberately not pinned, because a mock cannot honestly prove it:**
   - §6.1 _"Exactly one AMQP-enabled server may serve a given exchange."_ The double-answer is only
     observable with two processes and a real topic exchange — item 4 below.
   - §6.6 broker-side expiry. The queue arguments (`x-message-ttl`, `x-expires`) are pinned as
     _declared_; whether the broker honours them is the broker's behaviour — item 4 below.
   - §6.6 _"on endpoint recovery, in-flight requests are never answered."_ Adapter-level
     orchestration. `testing/test_amqp_transport.js` pins the per-attach transport/server
     replacement the property follows from (`recovery should request a distinct server per attach`),
     but nothing asserts the unanswered in-flight request directly.
   - §6.3 last-writer-wins on a second `initialize`. That state lives in the SDK `Server`, not in
     the transport; pinning it would be a test of the SDK.

4. **The broker-backed suite is outside the merge bar.** `testing/test_amqp_broker_smoke.js` runs
   against a real broker, and no merge-bar check starts one, so it runs only by hand, as
   [Tests that need a live service](../CONTRIBUTING.md#tests-that-need-a-live-service) describes.
   A suite of that kind is where the first three clauses under "Deliberately not pinned" can be
   tested; no suite asserts them.
5. **The transport architecture defers to §6.** The [AMQP](./TRANSPORT_ARCHITECTURE.md#amqp)
   section of [TRANSPORT_ARCHITECTURE.md](./TRANSPORT_ARCHITECTURE.md) names §6 as the authoritative
   statement of AMQP semantics, and its design summary describes the per-session servers.
6. **A sessionless HTTP rework leaves the AMQP path alone.** It changes nothing under
   `src/transports/amqp/`, and nothing in `sendViaAmqp()` or `broadcast()` in
   `src/runtime/notifications.ts` beyond the `http.sessions` iteration it removes. An HTTP-shaped
   edit that reaches the AMQP publish path fails the §6.2 and §6.4 cases above by name.

## 8. Operating notes

These notes describe `@vibeforge-systems/amqp-mcp-transport` 1.5.0, the version `package.json`
pins. Its wire format is that of 1.2.0, the version these notes were first written against, with
one addition in 1.5.0: a header on cancellations (below).

- **Connecting a client.** The server serves AMQP only when `TRANSPORT_MODE` selects `amqp` and
  `AMQP_ENABLED` is not off. A client needs the broker, the server's exchange and queue prefix, and
  a transport that sets both correlation properties on every request; [AMQP](CLIENTS.md#amqp) in
  the client guide gives the settings and a minimal client. The transport checks no token, so the
  broker's accounts are its access control
  ([The AMQP transport](SECURITY_MODEL.md#the-amqp-transport)).
- **What a client may call.** Every client on the exchange has one
  [permission level](SECURITY_MODEL.md#who-can-call-tools), the one `AMQP_MAX_LEVEL` sets: `use` by
  default, so scans and CMDB writes are served and plugin and credential management is refused. A refusal
  is a tool result with `isError: true` and the code `insufficient_scope`. `AMQP_MAX_LEVEL=manage` serves
  everything to whoever can publish to the exchange, and `look` serves only what is stored.
- **Names on the broker.** `AMQP_EXCHANGE` and `AMQP_QUEUE_PREFIX` set them, and
  [AMQP transport](ENVIRONMENT_VARIABLES.md#amqp-transport) gives their defaults along with the
  TTL, prefetch and recovery variables.
  - The exchange is a durable topic exchange named `<AMQP_EXCHANGE>.mcp.routing`. Clients publish
    requests to it under `mcp.request.<method>` and notifications under
    `mcp.client-notification.<method>`, and the server publishes its notifications under
    `mcp.server-notification.<method>`, each with the `/` in the method name replaced by `.`.
  - The server consumes from `<AMQP_QUEUE_PREFIX>.requests.<endpoint-instance id>`: one exclusive,
    auto-deleting queue bound to `mcp.request.#` and `mcp.client-notification.#`. The id is a
    random UUID minted with each transport, so the queue name changes when the server restarts and
    when recovery replaces the transport; a reconnect inside the transport keeps it. Clients never
    address this queue.
  - Each response goes to the reply queue the request names in `replyTo`.
- **One server per exchange.** Two AMQP-enabled servers on one exchange each receive and run every
  request, and both answer it (§6.1). Give each server its own `AMQP_EXCHANGE`.
- **A request without both correlation properties still runs.** The server executes a request that
  lacks `replyTo` or `correlationId`, with every effect of the call. Only its response is lost,
  because the transport has nowhere to publish it, and the server does not log the failed send.
  "Receive no response" in §6.2 means exactly that, not that the request is refused.
- **`notifications/cancelled` stops a correlated request only when the client runs 1.5.0 or
  later.**
  - **How a 1.5.0 client cancels.** It sets header `mcp-request-message-id` on the cancellation to
    the cancelled request's `correlationId`. The server matches that header, as an exact string,
    against the requests it has in flight, and aborts the one it names. When both messages carry
    `user_id`, they must be equal. The key is the one the transport's
    [BINDING §11 rule 5](https://github.com/VibeForge-Systems/amqp-mcp-transport/blob/main/docs/BINDING.md)
    defines, so a 2.x server matches it too.
  - **What is dropped.** A cancellation without the header (from a client older than 1.5.0, or from
    another implementation), or one naming no request in flight, is acked and dropped. The request
    then runs to completion and its response is still sent.
  - **Why this matters with older clients.** The MCP TypeScript SDK client sends this notification
    when a request times out or its caller aborts it. A client older than 1.5.0 that gives up on a
    `tools/call` therefore still gets the call's effects, so retry only a call that is safe to
    repeat.
  - **Requests that cannot be cancelled.** A request that lacks a correlation property cannot be
    cancelled at all: it has no `correlationId` to match, and a cancellation naming the client's own
    id is dropped.
- **Health.** `/health` reports the transport under `amqp`, with `connected` and the recovery
  loop's state under `amqp.recovery`. [Health checks](OPERATIONS.md#health-checks) covers the
  endpoint, and [AMQP](TROUBLESHOOTING.md#amqp) in the troubleshooting guide the errors met first.
