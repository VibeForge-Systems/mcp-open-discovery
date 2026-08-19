# Shared Sandbox Runtime — Design

**Status: DESIGN. None of this is built.** No code in this repository implements a child-process
plugin host today; plugins are `require()`d into the server process. This document exists to be
disagreed with before that changes.

Companion to [PLUGIN_SANDBOXING.md](./PLUGIN_SANDBOXING.md), which states what the permission model
does and does not enforce, and carries the measurements. This document does not repeat them. It
specifies the **mechanism**: the contract between host and sandbox, and how four things that work
today keep working once a process boundary exists between them.

---

## 1. What problem this solves, and what it does not

The measured position (see the companion doc): seven built-in plugins can run under
`node --permission` needing nothing granted but their own directory. Three cannot be constrained by
any Node flag because running external binaries is their purpose. One needs `--allow-addons`.

Running the seven as separate processes costs **460 MB**; running them together in one process with
a union grant costs **77.8 MB** and enforces the same boundary _against the host_. So the design is
one shared sandbox process, not one process per plugin.

**Out of scope here:** the marketplace, the signature scheme, the MCP surface exposed to clients,
and the exec three — those are the step-4 container work.

---

## 2. Four things that already work, and must not stop

These are the constraints. Everything below is shaped by them.

| Behaviour                  | How it works today                                                                                                                                                                             |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Capture/replay**         | A plugin is loaded and captured **once**; the captured set is replayed onto every session's `McpServer`, because the SDK refuses to bind one server to multiple transports.                    |
| **Per-capability disable** | Persisted in `plugin_tools.is_enabled`. Gating a capability calls `handle.remove()` on each live session's registration, and later sessions never receive it.                                  |
| **Deactivate**             | Withdraws a whole plugin's capabilities from live sessions by the same removal path.                                                                                                           |
| **Refusal classification** | `applyCapturedRegistrations` wraps every handler in `classifyRuntimeRefusals`, so a thrown `ERR_ACCESS_DENIED` becomes a structured `denied {code, permission, resource}` **once, centrally**. |

### The crux

`CapturedRegistrations` is:

```ts
tools: Array<{ name: string; config: unknown; handler: unknown }>;
```

`handler` is a **live JavaScript function reference**. Replay works today because the host and the
plugin share a heap. Across a process boundary that reference cannot cross. **This single fact
drives most of the design below.**

---

## 3. The IPC contract

### 3.1 Reuse MCP verbatim; do not invent a wire format

The sandbox child runs an `McpServer` over **stdio**, exactly as this project's existing
`TRANSPORT_MODE=stdio` path already does — `StdioServerTransport` is constructed at
`src/transports/core/transport-manager.ts:153`. The host holds an MCP **client** connected to it.

This is deliberate. The message shapes for `tools/list`, `tools/call`, `resources/*`, `prompts/*`,
`notifications/*` and progress are already specified, already implemented by the SDK on both sides,
and already tested by `test_conformance_harness.js`. Inventing a bespoke protocol would mean
re-deriving framing, request correlation and error encoding that MCP has settled.

**stdio, not a socket**, for three reasons: the child's grant set need not include a socket path or
a filesystem entry for one; stdio is inherited at spawn so there is no bind/connect race; and the
pipe closing is itself the crash signal (§4.3).

### 3.2 Where this departs from MCP

Two departures, both host→child, both administrative:

| Message              | Direction    | Purpose                                                                                                        |
| -------------------- | ------------ | -------------------------------------------------------------------------------------------------------------- |
| `sandbox/activate`   | host → child | Load a plugin bundle from a path already inside the grant set, run `createPlugin`, return the capability list. |
| `sandbox/deactivate` | host → child | Drop a plugin's registrations inside the child.                                                                |

These are namespaced under `sandbox/` so they cannot be confused with MCP methods. They exist
because MCP has no concept of a server loading new capability providers at runtime — that is this
project's plugin lifecycle, not part of the protocol.

**`sandbox/activate` carries a path, never code.** The child reads the bundle itself, from a
directory in its own grant. A host that shipped plugin _source_ over the pipe would make the
permission model meaningless: whatever the child was granted would be irrelevant if the host could
hand it arbitrary code to run.

### 3.3 Errors, and the `denied` classification

A permission refusal must arrive at the client as the structured `denied {code, permission,
resource}` that `buildErrorResponse` produces today — not flattened back into prose. That was the
whole point of the classification work; a boundary that undid it would be a regression disguised as
a security improvement.

MCP tool results carry `structuredContent`, which is JSON. `denied` is already a plain object of
strings. **It crosses as ordinary `structuredContent` with no special handling**, and that is the
argument for putting it there rather than in a side channel.

The failure mode to avoid is an _exception_ crossing the boundary, because a thrown `Error` does not
serialize — `err.code`, `err.permission` and `err.resource` are lost the moment it becomes a
JSON-RPC error string. Hence:

### 3.4 Classification happens in the CHILD, exactly once

**Decision: `classifyRuntimeRefusals` moves into the sandbox child. The host does not re-classify.**

The refusal is thrown by the child's syscall, in the child's process. It must be converted to a
structured result _there_, while `err.code` still exists as a live property. By the time anything
reaches the host it is already a normal MCP tool result with `structuredContent.denied` populated.

The host must therefore **not** wrap proxied handlers in `classifyRuntimeRefusals` again. Doing so
would be harmless-looking and wrong: an already-classified result is not an exception, so the host
wrapper would never fire, and its presence would imply a protection that isn't operating there.

_Consequence:_ plugins running **in the host** (the exec three, and see §7) keep the host-side
wrapper. The two paths are not symmetric, and the code should say so where the wrapper is installed.

_But the wrapper's other half stays host-side either way._ The same wrapper also **logs** every
failed tool call — a returned `{isError: true}` at `warn`, an escaping throw at `error`. That half is
about the operator seeing failures, not about classification, and it must keep running over proxied
results: the child cannot write to the host's log, and a result that arrives already classified is
still a failure nobody has been told about. Moving classification into the child does not move this.

### 3.5 In-flight calls when the child dies

Every proxied `tools/call` is a pending promise in the host. When the pipe closes:

- **every** pending call rejects — with an error naming the sandbox and stating the call's outcome
  is _unknown_, not that it failed;
- the host does **not** retry. A tool that had already executed a side effect before the crash would
  execute it twice, and the host cannot know whether it had. Reporting an uncertain outcome
  truthfully is better than silently doubling one.

### 3.6 Progress and notifications

Child→host notifications are forwarded to the sessions that should see them. `notifications/tools/
list_changed` is **not** forwarded verbatim: the host's advertised capability set is the host's
business (§5, §6), so the host emits its own after reconciling. Forwarding the child's directly
would let a compromised child announce capabilities the gate had disabled.

---

## 4. Process lifecycle

### 4.1 Who starts it

The host starts **one** sandbox child, lazily, on the first activation of a plugin assigned to the
shared tier. A deployment with no such plugins never pays the 77.8 MB.

### 4.2 The grant set, and when it can be known

The child is spawned with `--permission` plus one `--allow-fs-read` per plugin bundle directory —
the union grant. **Grants are fixed at spawn: Node cannot widen a running process's permissions.**

This collides with a fact from PR #60: **openapi-bridge's filesystem grant is derived at
activation** from `OPENAPI_BRIDGE_CONFIG`, because a `url:` spec needs no file read while a `file:`
spec needs one specific path.

**Decision: compute the union grant before spawn by reading configuration, not by activating.**
`deriveRequiredFsReads(config)` is a pure function of parsed config and already exists. The host
calls it for every shared-tier plugin, unions the results with the bundle directories, and spawns.

_Consequence:_ changing `OPENAPI_BRIDGE_CONFIG` to point at a new `file:` spec requires a sandbox
**restart**, not just a plugin reactivation. That is an acceptable cost and must be documented; the
alternative — granting a directory wide enough to cover any future spec — is exactly the
over-granting `deriveRequiredFsReads` exists to prevent.

_A grant nobody's manifest declares:_ if a `--permission` rollout ever covers `snmp` (out of scope
for this tier, but grant sets get copied), its load-time container detection reads `/.dockerenv`
and `/proc/1/cgroup`, and under `--permission` both reads **throw** instead of answering. Omit them
and detection degrades to `indeterminate` with a boot-time warning. The two `--allow-fs-read`
entries, and the `MCP_OD_SNMP_IN_CONTAINER` override that sidesteps the probes entirely, are
recorded with the measurements in [PLUGIN_SANDBOXING.md](./PLUGIN_SANDBOXING.md).

### 4.3 Crash detection and restart

The pipe closing is the signal; no heartbeat is needed for detection. Restart policy:

- restart with **backoff**, and after a small number of rapid failures stop and leave the plugins
  inactive rather than looping. A crash loop that silently re-serves is worse than a plugin that is
  visibly down.
- on restart the host re-issues `sandbox/activate` for each plugin that was active.
- **a restart is NOT transparent.** In-flight calls have already rejected (§3.5), and the host emits
  a capability-changed notification after re-activating. Pretending a restart didn't happen would
  mean a client's view silently diverged from the server's for the duration.

### 4.4 Shutdown

Host shuts the child **before** its own transports, so no session can receive a proxied call whose
child is already gone. Close the pipe, wait briefly, then `SIGKILL`. A sandboxed plugin refusing to
exit is not something the host should wait on indefinitely.

---

## 5. Capture/replay across the boundary

Today: capture once, replay onto each session server, because one `McpServer` cannot serve many
transports.

**That model survives — what changes is what a "handler" is.**

- The host asks the child, **once per plugin activation**, for its capability list
  (`sandbox/activate` returns it). The child is **not** consulted per session; a new session costs
  no IPC.
- The host stores, per capability, its `name` and `config` (description, input schema) — plain data
  it received over the wire — and **synthesizes a handler**: a host-side function that forwards
  `tools/call` to the child and returns the result.
- Replay onto each new session server is then exactly what it is today: registering `{name, config,
handler}` on an `McpServer`. `CapturedRegistrations` keeps its shape. The handler is simply a
  proxy closure instead of the plugin's own function.

This is the part worth reviewing hardest, because it is the load-bearing claim: **`applyCaptured
Registrations` does not need to change.** If that turns out to be false, the blast radius is larger
than this document assumes.

_Open question for review:_ input schemas cross as JSON Schema, but the in-process path registers
zod objects. The host must reconstitute something the SDK accepts. `zod-to-json-schema` is already a
dependency in one direction; the reverse (`json-schema-to-zod`) is present as a **dev** dependency.
Whether the SDK accepts raw JSON Schema at registration, or the host must convert, is unresolved
here and should be settled before implementation.

---

## 6. Per-capability disable and deactivate

**Decision: the gate stays HOST-SIDE. The child is never told a capability is disabled.**

Two reasons, and the second is the point of the boundary:

1. **It already works there.** Disable is persisted in `plugin_tools.is_enabled` and applied by
   removing the registration from each live session. That path is host-side today and is unaffected
   by where the handler's body lives.
2. **A child-side gate would be enforced by the thing being contained.** If a compromised plugin
   could serve a capability the operator disabled, the gate would be advisory — the exact property
   this project spent its effort removing from the sandbox story. A host that refuses to proxy
   cannot be talked out of it by the child.

Deactivate works the same way: the host removes the registrations, then sends `sandbox/deactivate`
so the child stops holding the plugin. **The host-side removal is what makes it true**; the child
message is housekeeping. If the child ignored it, no capability would be served regardless.

---

## 7. The problem that may change this plan: `getHostServices`

`marketplace` and `registry-tools` receive the host's `pluginManager` and `pluginDb` **by reference**
(PR #57). That is what removed their `--allow-addons` requirement and put them in the constrainable
seven.

**A child process cannot be handed a live object reference.** So one of three things must happen,
and this is the decision most likely to move the architecture:

| Option                                   | Effect                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Keep both in the host**             | Shared tier drops to five plugins. They lose sandbox protection but keep working exactly as now. Simplest, and honest.                                                                                                                                                                                  |
| **B. Make the injection an IPC call**    | Child gets a stub whose methods round-trip to the host. Keeps seven in the tier — but hands a sandboxed plugin an RPC channel to the plugin manager, including `install` and `activate`. **A compromised `registry-tools` could install a plugin.** That is a worse boundary than the one being bought. |
| **C. Narrow the injected surface first** | Reduce what those two actually need to a small read-mostly interface, then do B over that. More work, and the right answer if the tier is worth seven.                                                                                                                                                  |

**Recommendation: A for the first implementation**, with C as the follow-up if the two plugins are
worth moving. B as specified is rejected: proxying `install`/`activate` into a sandbox would let a
contained plugin escape by installing an uncontained one.

_This changes the headline number._ Five plugins in the shared tier, not seven. The memory case is
unaffected — the cost is one process either way — but the coverage claim must be stated as five
until C lands, and `PLUGIN_SANDBOXING.md` must not say seven are sandboxed when five are.

---

## 8. What this closes in the escape suite, and what it does not

`testing/test_plugin_sandbox_escapes.js` is the specification. **11 of its 15 cases escape today.**

**Closed** for plugins in the shared tier — these all reduce to "the plugin reaches the filesystem
or spawns a process", and `--permission` refuses at the syscall regardless of how the module was
obtained:

- dynamic `import()` of `fs`/`child_process` inside a handler
- `require()` deferred into a handler, after the load-time guard is gone
- `worker_threads` (Node blocks worker creation under `--permission`)
- all six scan evasions — irrelevant once enforcement is not textual
- the unscanned-extension payload — same

**NOT closed:**

- **anything in the exec three.** They hold `--allow-child-process`, which Node documents as
  invalidating the model. Container-level only; step 4.
- **`memory-cmdb`**, which needs `--allow-addons`. Native code can do anything.
- **network.** Node 22 has no network permission. `permissions.network` remains unenforced by any
  flag, for every plugin, in every tier.
- **co-tenant isolation** — see below.

The suite should move back into `test:policy` and run with `MCPOD_SANDBOX_ESCAPES=enforce` **for the
shared tier only** once this is built. Enabling it globally would fail on cases the design never
claimed to close.

---

## 9. What is explicitly NOT protected

**Co-tenants in the shared sandbox are not isolated from each other.** They share a JS heap, so one
plugin can monkey-patch another's functions, and the union grant means each can read the others'
bundle directories.

This is a real weakening compared to one process per plugin. It is accepted because these are
first-party built-ins whose source is in this repository, and because the alternative measured at
460 MB against 77.8 MB. **It is not acceptable for anything installed from the marketplace**, which
is why untrusted plugins get their own process — that is where the per-process cost buys something.

This paragraph belongs in `SECURITY.md` too, not only here.

---

## 10. Open questions for review

1. **§5**, schema reconstitution: does the SDK accept JSON Schema at registration, or must the host
   convert back to zod? Affects whether `json-schema-to-zod` becomes a runtime dependency.
2. **§7**, the `getHostServices` decision: is the shared tier worth five plugins, or is option C
   worth doing up front to keep seven?
3. **§4.2**: is a sandbox restart on `OPENAPI_BRIDGE_CONFIG` change acceptable, or should
   openapi-bridge be excluded from the shared tier to avoid it?
4. **§3.5**: rejecting in-flight calls as _unknown_ rather than _failed_ is deliberate. If any
   caller treats an error as "safe to retry", that assumption breaks here.
