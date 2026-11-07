# HTTP Client Compatibility

> **Archived 2026-11-06.** Historical record, not maintained; it may not
> describe the current code. Its live content now lives in
> [HTTP Client Compatibility](../TRANSPORT_ARCHITECTURE.md#http-client-compatibility)
> and [Protocol Versions](../TRANSPORT_ARCHITECTURE.md#protocol-versions), and
> its operator note in
> [SECURITY.md](../../SECURITY.md#security-model-and-operator-responsibilities).
> See the [archive index](README.md).

This document describes the compatibility surface of the HTTP transport as it exists today. The
goal is accuracy about what the typed runtime implements.

## What The HTTP Transport Supports

The HTTP transport under `src/transports/core/streamable-http-transport.ts` supports:

- `POST /mcp` initialization with MCP session creation
- `GET /mcp` and `DELETE /mcp` for an existing `mcp-session-id`
- stateless JSON-RPC POST requests, answered by a one-shot transport in the SDK's stateless mode
  when the caller omits a session ID
- a root endpoint at `/`
- a health endpoint at `/health`
- optional OAuth middleware around `/mcp`

## Practical Client Modes

### Session-Based Clients

This is the normal mode for IDEs or long-lived integrations.

1. `POST /mcp` with `initialize`, sending `Accept: application/json, text/event-stream`
2. read the returned `mcp-session-id`
3. reuse that header on later `POST`, `GET`, and `DELETE` requests

The `Accept` pair is required on the session path: without it the transport answers `406 Not
Acceptable` before a session is created.

### Stateless Clients

The runtime also supports one-off JSON-RPC POST requests without an explicit initialize step.

When the request body is JSON-RPC 2.0 and no session ID is provided, the HTTP transport builds a
one-shot transport in the SDK's stateless mode, answers the request directly with no initialize
handshake and no session ID, and closes it once the response is written. It also supplies the
`Accept: application/json, text/event-stream` pair such clients usually omit.

That makes simple clients and ad hoc smoke tests easier to run.

## Current Limitations

The runtime does not implement the following:

- configurable HTTP session TTL
- `Last-Event-ID` resumability
- Origin allowlist validation

None of these is configurable through the environment. The transport answers CORS with
`Access-Control-Allow-Origin: *`. This document will list each limitation as gone when the runtime
implements it.

## Compatibility Guidance

### Good Fit For The HTTP Transport

- local development via `npm run start:http`
- repo-local Docker usage via `npm run docker:up`
- IDE or agent integrations that keep and reuse `mcp-session-id`
- simple JSON-RPC POST clients that only need one-off calls

### Do Not Assume

- automatic session expiry behaviour driven by environment variables
- Origin validation of any kind

## Future Work

Session expiry and Origin validation would land in the typed runtime first, with this document and
`.env.example` updated together.
