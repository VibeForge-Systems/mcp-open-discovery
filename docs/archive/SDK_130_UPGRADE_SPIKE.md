# SDK 1.26.0 → 1.30.0 upgrade spike: `incoming.on is not a function`

> **Archived 2026-11-06.** Historical record, not maintained; it may not
> describe the current code. Its live content now lives in
> [TRANSPORT_ARCHITECTURE.md](../TRANSPORT_ARCHITECTURE.md#http) and its
> [Protocol Versions](../TRANSPORT_ARCHITECTURE.md#protocol-versions) and
> [Responses are server-sent events](../TRANSPORT_ARCHITECTURE.md#responses-are-server-sent-events)
> sections,
> [PLUGIN_AUTHORING.md](../PLUGIN_AUTHORING.md#tool-input-schemas) and
> [CONTRIBUTING.md](../../CONTRIBUTING.md#dependencies-and-pins). See the
> [archive index](README.md).

**Date:** 2026-08-16 · **Branch:** `spike/sdk-130-transport-breakage`

**Verdict:** root cause found and measured; the fix is small and ships on this
branch together with the version bump. The July upgrade attempt did not fail
because 1.30 changed the SDK's transport contract — the typings of
`StreamableHTTPServerTransport` are byte-identical between 1.26.0 and 1.30.0.
It failed because our stateless request path hands the SDK **synthetic HTTP
objects**, and the converter underneath the SDK stopped tolerating them
quietly. That path has in fact been answering a blank **500 on the current
1.26.0 pin all along**; 1.30 only made the same defect loud.

Everything below was measured, not inferred: two SDK installs
(1.26.0/1.30.0) were diffed and driven by a repro harness over real sockets,
and the branch was validated twice — in this worktree against the installed
1.26.0 tree, and in an isolated `npm ci` clone resolving exactly what this
branch's lockfile ships (1.30.0 + @hono/node-server 1.19.17).

---

## 1. What actually changed in the SDK

`dist/esm/server/streamableHttp.{js,d.ts}` — the class we import — is
**byte-identical** in 1.26.0 and 1.30.0. Since 1.26.0 it is a thin wrapper: it
converts Node's `IncomingMessage`/`ServerResponse` to Web-standard
`Request`/`Response` with `getRequestListener` from `@hono/node-server` and
delegates to `WebStandardStreamableHTTPServerTransport`. The only dependency
change between the two SDK versions is the accepted converter range:

|                            | SDK 1.26.0 | SDK 1.30.0                                                            |
| -------------------------- | ---------- | --------------------------------------------------------------------- |
| `@hono/node-server` range  | `^1.19.9`  | `^1.19.9 \|\| ^2.0.5`                                                 |
| fresh-install resolution   | 1.19.17    | 2.1.1                                                                 |
| **this branch's lockfile** | 1.19.17    | **1.19.17** (still satisfies the range, so `npm ci` does not move it) |

The hono converter is where `.on()` gets called on the request object:

- **hono 1.19.17** (today's lockfile): the request listener **eagerly** calls
  `incoming.on('end', …)` for every non-GET/HEAD request (drain bookkeeping).
  The call sits inside its try/catch, so a request object without `.on()`
  becomes a caught error and a **blank 500** written to the response.
- **hono 2.1.1** (fresh installs): the eager path no longer touches
  `incoming.on`, but the response-close cleanup calls `drainIncoming(incoming)`
  → `incoming.on('data', …)` **outside any try/catch**. On a request object
  without `.on()` that is an **uncaught exception** — measured:

  ```
  UNCAUGHT EXCEPTION: incoming.on is not a function
        at drainIncoming (@hono/node-server/dist/index.mjs:839)
  ```

  That is the July error, verbatim, and it fires _after_ the response — in a
  real deployment it kills the process, not the request.

Hypothesis check: "1.30 moves the transport from Node `IncomingMessage` to
Web-standard `Request`" is **not** what happened — that move happened _before_
1.26.0 (the Web-standard core plus hono wrapper is already the 1.26.0
architecture). 1.30.0 widened the converter range; the converter's major bump
changed how the pre-existing defect on our side surfaces.

## 2. Where our code violated the contract

`src/transports/core/streamable-http-transport.ts`, stateless one-shot branch
of `handlePostRequest` (pre-fix line numbers, commit `cbffb1b`):

1. **Lines 210–236** — a hand-built "initialize" request: a plain object
   `{ method: 'POST', headers: {…}, body: {…} }` played into a
   `createMockResponse()` (lines 107–153). No `.on()`, no `url`, no socket.
2. **Lines 239–248** — the real request forwarded as `{ ...request, headers: {…} }`.
   Spreading an `IncomingMessage` copies own enumerable properties only, so the
   **EventEmitter prototype is lost** — the copy has `headers` and `socket`
   but no `.on()`.

This worked when it was written (commit `5cfcfe9`) because the SDK then was
**1.12.1**, whose transport read only `req.headers`/`req.method` plus the
pre-parsed body. Commit `5f4863c` bumped 1.12.1 → 1.26.0 and crossed the hono
boundary; from that day every stateless one-shot POST to `/mcp` has answered a
blank 500. No suite covered the path, so it went unnoticed — the July 1.30
attempt was the first thing to make it loud.

Measured matrix (repro harness, real sockets, this repo's exact call shapes):

| Path                                                             | SDK 1.26.0 + hono 1.19.17                                    | SDK 1.30.0 + hono 2.1.1                                                                        |
| ---------------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| stateful initialize + follow-up (real req/res, parsedBody)       | 200 / 200                                                    | 200 / 200                                                                                      |
| synthetic initialize into mock response                          | resolves; hono writes 500 into the mock; no session assigned | resolves; 400 `Parse error … reading 'slice'` into the mock (no `url` on the fake); no session |
| stateless one-shot ping (old code: synthetic init + spread copy) | **500, blank**                                               | 400 `Server not initialized` **then uncaught `incoming.on is not a function`**                 |
| stateless one-shot ping (fixed code, below)                      | **200**                                                      | **200**                                                                                        |

The stateful session path (`sessions[id].handleRequest(request, response,
body)` with real objects) is contract-clean and works on both versions — the
breakage is confined to the stateless branch's synthetic objects.

## 3. The fix (ships on this branch)

The SDK has a documented stateless mode: construct the transport **without**
`sessionIdGenerator` and it answers a request directly — no initialize
handshake, no session id, no session validation. That removes the entire
reason the synthetic objects existed:

- `createSessionTransport(...)` builds stateless transports with `{}` options
  (note: the option is declared `sessionIdGenerator?: () => string`, so under
  `exactOptionalPropertyTypes` it must be _omitted_, not passed `undefined`).
- The stateless branch now hands the SDK the **real** `request`/`response`
  with the parsed body, after forcing
  `request.headers.accept = 'application/json, text/event-stream'` to keep the
  old tolerance for curl-style clients that omit the Accept pair.
- The synthetic initialize, the spread copy, and `createMockResponse()` are
  deleted (net −91 lines).

Measured on both converter majors: 200 with the JSON-RPC result for the id
sent, per-request server released after the response (no leak). One behavioral
caveat: hono **1.x** snapshots headers from `rawHeaders`, so the server-side
Accept override is invisible to it — an Accept-less client gets a descriptive
**406** under the shipped lockfile (previously: blank 500) and works fully
once the resolution moves to hono 2.x. Spec-compliant clients work everywhere.

Regression suite: `testing/test_stateless_http_post.js` (contract group),
asserting over a real socket that a one-shot POST with no session and no
initialize is answered 200 with its own id, and that the per-request server is
released. Teeth were proven by reverting the transport file to main and
watching the named assertion fail:

```
AssertionError: a stateless one-shot POST must be answered 200, got 500 (body: )
```

then pass with the fix restored — under the currently installed 1.26.0, i.e.
the fix does not depend on the version bump to be correct.

## 4. Second breakage found while validating: `registerTool` inputSchema strictness

Running the full policy set on 1.30.0 surfaced one more real change. 1.30's
`McpServer` normalizes tool schemas through a new `getZodSchemaObject`
(`dist/cjs/server/mcp.js:874`) that **throws**
`inputSchema must be a Zod schema or raw shape, received an unrecognized object`
where 1.26 silently registered the tool with _no schema at all_.

- Every real plugin in this repo passes zod raw shapes (verified:
  `plugins/src/*/src`; 79 tools register and pass the wire-format conformance
  check on 1.30).
- One test fixture (`testing/test_typed_policy_enforcements.js`,
  "valid typed plugin activates") passed a plain JSON-Schema object — fixed on
  this branch to the empty raw shape `{}`, valid on both versions.
- **Open ecosystem question (not resolved here):** a third-party marketplace
  plugin that passes a JSON-Schema object activates on 1.26 (silently
  unvalidated) and **fails activation** on 1.30. Decide separately whether the
  plugin loader should convert/tolerate that shape or the contract should
  require zod raw shapes explicitly (PLUGIN_AUTHORING.md is silent today).

## 5. Blast radius of the bump

- **Types:** of the six SDK modules the repo imports (`server/mcp.js`,
  `types.js`, `inMemory.js`, `client/index.js`, `server/streamableHttp.js`,
  `server/stdio.js`), three have changed `.d.ts` (`types`, `client/index`,
  `server/stdio`). `typecheck` and `typecheck:strict` are green against real
  1.30.0 typings (isolated clone) — zero repo-code type errors.
- **Runtime deltas** in the web-standard transport (all additive): SSE
  keep-alive comment frames every 15 s on open SSE streams (`: keepalive`,
  timers unref'd, tunable/disable-able via the new `keepAliveMs` option),
  resumable-stream bookkeeping, 404 on requests to a closed transport,
  `X-Accel-Buffering: no` on SSE responses, more `onerror` emissions, and
  request content-type parsed properly (`isJsonContentType`) instead of
  substring-matched. `LATEST_PROTOCOL_VERSION` is `2025-11-25` in both
  versions — no protocol movement.
- **Dependencies:** only the hono range widened; this branch's lockfile keeps
  `@hono/node-server` 1.19.17, so the shipped tree changes exactly one
  package. The hono 2.x behavior documented above becomes live whenever the
  lockfile is next regenerated; the fixed code is proven against both majors.
- **Validated on 1.30.0 in the isolated clone:** `typecheck`,
  `typecheck:strict`, all 13 smoke suites individually (health, oauth ×4,
  transport shutdown/manager/integration, per-session servers, config-env,
  AMQP ×3, stdio boot handshake — 79 tools over a real pipe), the
  conformance harness, and all five policy groups (one environmental failure:
  `test_gitignore_covers_symlinks` needs a `.git`, which the clone lacks; it
  passes in the worktree).

## 6. The advisories: already cleared, no payoff left in the bump

`.vibeforge/gates.yaml` documented two moderate advisories
(GHSA-frvp-7c67-39w9, `@hono/node-server` serve-static path traversal,
Windows-only) reachable through the SDK pin. Measured 2026-08-16:
`npm audit --no-offline` reports **0 vulnerabilities on the pre-branch
lockfile** — the fix landed upstream _inside_ the `^1.19.9` range the SDK
already allowed, and the lockfile's 1.19.17 is patched. The upgrade's security
payoff had therefore already happened without the upgrade; the gates.yaml
prose is corrected on this branch. What the bump buys instead: the ability to
track the SDK line again (1.26.0 → 1.30.0 was previously wedged shut by the
transport breakage), the stateless-path repair, and loud-instead-of-silent
schema validation at `registerTool`.

## 7. What was NOT verified

- The whole `test:smoke` / `test:ci` scripts were not run as single commands;
  every suite they contain was run individually in the isolated 1.30 clone
  instead.
- Behavior under `@hono/node-server` 2.x was verified for the transport
  harness paths and the fixed stateless path, but the full suite battery ran
  against the lockfile's hono 1.19.17 (what actually ships). If the lockfile
  is regenerated to hono 2.x, rerun the transport suites.
- SSE keep-alive frames were not exercised against real long-lived clients
  (Claude clients) — comments are legal SSE and eventsource parsers ignore
  them, but that is spec-reasoning, not a measurement.
- Third-party marketplace plugins with non-zod inputSchemas (section 4) —
  no such plugin exists in this repo to test against.
- Windows: GHSA-frvp-7c67-39w9 is Windows-only `serve-static` behavior; this
  repo neither uses `serve-static` nor runs the audit gate on Windows.

## 8. Follow-up: 1.30.0 → 1.32.1, and the hono 2.x open item closed

**Date: 2026-10-10.** The pin moved again, this time for an advisory rather
than for a feature: **GHSA-6qxp-vccf-f47h** (high) — "OAuth client could send
credentials to an authorization server chosen by the MCP server" — covers
`1.12.0 - 1.30.1`, so the exact pin at 1.30.0 was inside it and the
`vuln-scan` gate was blocking every push. 1.32.1 clears it. The pin stays
EXACT, for the reason §5 gives.

**What 1.32.1 widens, and what it does not.** Its declared ranges are
`zod: ^3.25 || ^4.0` and `@hono/node-server: ^1.19.9 || ^2.0.5` — the same
shape 1.30.0 carried, so the bump does **not** force zod 4. That matters here:
the discovery-claims seam injects flags into `config.inputSchema` and depends
on zod 3 object schemas STRIPPING unknown keys rather than refusing them, so a
forced zod 4 would have been a separate project.

**The §7 open item is now closed by measurement, not by reasoning.** §7 said:
"If the lockfile is regenerated to hono 2.x, rerun the transport suites." The
lockfile was regenerated in the same round and resolved
`@hono/node-server` **1.19.17 → 2.1.4** with `hono` **4.12.34 → 4.13.13**
(the latter also clearing a moderate advisory on `hono <= 4.13.6`). All
thirteen smoke suites were then run — `test_transport_manager`,
`test_transport_integration`, `test_transport_shutdown_releases_port`,
`test_per_session_servers`, the four OAuth suites and the three AMQP suites
among them — and all pass. The stateless-path repair §3 describes holds on
hono 2.x in the shipped tree, which is what §7 was waiting for.

**Validated on 1.32.1 in the worktree** (not an isolated clone this time,
because the advisory made the bump the shipping path rather than a spike):
the full `.vibeforge/gate.sh --stage push` — all sixteen checks, 109 suites —
green, including `typecheck`, `typecheck-strict`, `lint`, `ci-suite`,
`vuln-scan` (0 vulnerabilities) and `format`.

**Still not verified**, carried forward from §7: SSE keep-alive frames against
real long-lived clients, and third-party marketplace plugins with non-zod
inputSchemas (section 4) — no such plugin exists here to test against.
