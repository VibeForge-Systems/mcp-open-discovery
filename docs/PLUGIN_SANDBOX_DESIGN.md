# Shared Sandbox Runtime — Design

**Status: PARTLY BUILT.** The mechanism below now exists and is exercised: `src/sandbox/protocol.ts`
(the IPC contract), `src/sandbox/child-host.ts` (the process the permission model contains),
`src/sandbox/grants.ts` (the union grant, computed before spawn), `src/sandbox/schema-bridge.ts` and
`src/sandbox/supervisor.ts` (the host side). What is NOT built is the wiring: `plugin-manager.ts`
still loads every plugin in-process, so nothing in production goes through a sandbox yet. Sections
that have been built say so and record what changed when they met the runtime; sections that have
not are still design.

Where this document and the code disagree, the code is the measurement and this document is the
thing that was wrong.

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

**BUILT. The machine-readable code is `ERR_SANDBOX_OUTCOME_UNKNOWN`**, defined once in
`src/sandbox/protocol.ts` as `SANDBOX_OUTCOME_UNKNOWN_CODE`. It is deliberately **not** a refusal
code: `describePermissionDenial` does not recognise it, and a suite asserts that it never will.
Three outcomes have to stay tellable apart by a machine — `denied` (the runtime refused; the call
did not happen), an ordinary error (the tool ran and failed), and this (nobody knows) — and reusing
a denial code here would have an operator granting a permission to fix a process that died.

It surfaces in two shapes, because MCP gives tools a channel that resources and prompts do not have:

| Path                            | Shape                                                                                                                                                          |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools/call`                    | a normal MCP result: `isError: true` with `structuredContent.sandbox = {code, sandbox, tool, outcome:'unknown'}`, built by `buildSandboxOutcomeUnknownResult`. |
| `resources/read`, `prompts/get` | a thrown `SandboxOutcomeUnknownError` carrying the same `code`. Their only way to fail is to throw.                                                            |

**"Not retried" is also "not respawned".** The supervisor has no automatic restart: a crash leaves
the sandbox visibly down until something asks for a restart. Both halves are the same decision — a
call must never be quietly re-run underneath a caller who was told the outcome was unknown.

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

**BUILT, and it works as written.** `SandboxSupervisor.ensureGrantsCurrent()` recomputes the grant
set, compares a fingerprint over the sorted paths, and on a change replaces the child and re-issues
`sandbox/activate` for everything that was loaded. The **old** grant is dropped rather than
accumulated — a restart that only ever adds is a widening by instalments.

### 4.2a The grant this section did not count

**CORRECTION, measured.** The paragraph above says the grant set is `--permission` plus one
`--allow-fs-read` per plugin bundle directory. That child does not boot. The sandbox host is a real
file in the host's own build and it requires the MCP SDK out of the host's `node_modules`, so
`node --permission dist-ts/src/sandbox/child-host.js` dies on `ERR_ACCESS_DENIED` reading
`@modelcontextprotocol/sdk/package.json` before a single plugin is named. Node grants the entry
point implicitly; it grants nothing the entry point requires.

So the real union grant has three components, and `src/sandbox/grants.ts` keeps them separately
named rather than merged into one anonymous list:

| Component      | What it is                                                                         |
| -------------- | ---------------------------------------------------------------------------------- |
| `pluginPaths`  | one bundle **root** per shared-tier plugin (the manifest is read before the entry) |
| `derivedPaths` | exact spec **files** from `deriveRequiredFsReads`, never their directory           |
| `runtimePaths` | the host build and `node_modules` — what the child needs to load ITSELF            |

`runtimePaths` is the largest of the three, and §9 already accepts that co-tenants are not isolated
from each other, so **every plugin in the tier can read the host build and its dependencies.** That
is a real weakening relative to what this section originally described. It is not what
`test_bundle_self_containment.js` measures — that suite loads a bundle with `node -e`, so its
harness needs no grant of its own — and it is the price of hosting plugins in a Node process that
itself has dependencies. Narrowing it (a vendored child with its own minimal `node_modules`) is a
real option and is not taken here.

_One more thing the runtime found:_ symlinks. The permission model checks the path the syscall
opens, while the CommonJS resolver reads `package.json` through the unresolved path, so a symlinked
`node_modules` — a git worktree, a container bind mount — needs **both** forms granted or the child
dies on one or the other.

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

### 5.1 Verdict on the load-bearing claim: it holds

**BUILT, and `applyCapturedRegistrations` did not change.** `SandboxSupervisor.activate()` returns a
`CapturedRegistrations` of exactly the existing shape, and `testing/test_sandbox_supervisor.js`
feeds it to the host's own `applyCapturedRegistrations` — not a copy, not a sandbox-aware variant —
then talks to the resulting session server as an ordinary MCP client. A second session replays the
same captured set with no further IPC.

Two facts about what a "handler" is had to be discovered rather than assumed, and both would have
been silent defects:

1. **Arity is decided by the schema.** The SDK calls `handler(args, extra)` only when an input
   schema was registered and `handler(extra)` otherwise. A proxy closure that always read its first
   argument as the arguments would forward the request _context_ to the child as the tool's
   arguments.
2. **A proxy closure must not close over the connection.** It reads the client from the supervisor
   at call time. Capturing it would leave every already-replayed session pointed at a dead pipe
   after a restart, and force the host to re-register the whole tier on every restart.

**The schema question is settled, and not the way it was ratified.** `json-schema-to-zod` is a CODE
GENERATOR — `jsonSchemaToZod(schema)` returns the _string_ `z.object({…})` — so promoting it would
mean the host running `new Function` over text derived from data the sandboxed child sent: the
container evaluating output of the thing it contains. It stays a dev dependency.
`src/sandbox/schema-bridge.ts` converts directly instead, over a subset measured from the five
shared-tier plugins, and correctness is defined as the SDK's own renderer: render, convert back,
render again, same bytes. Where it does not understand a keyword it degrades **permissively** and
says so — the child re-validates against the plugin's real zod schema, so a host copy that was
_stricter_ would refuse valid calls before they ever reached the enforcement.

_Also measured:_ the SDK does **not** accept raw JSON Schema at registration, and the failure is
quiet rather than loud — `normalizeObjectSchema` returns undefined and `validateToolInput` then
`safeParse`s a non-schema, so every call to such a tool dies inside the SDK.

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

### 6.1 What stage 3 built, and the one thing this section had understated

Both halves are implemented in `SandboxSupervisor` and pinned by
`testing/test_sandbox_capability_gate.js`. Three things came out of building it.

**The gate needed a second layer, and this section's point 1 is why.** "It already works there" is
true of the primary control — `plugin-manager` disables the registration on every live session
server and the SDK enforces the flag on both `tools/list` and `tools/call`. But `gateOnServer`
already **reports as a failure** the case it cannot fix: a server that hands back a registration
with no `disable()` goes on serving the capability, and the operator is told about it and left with
it. In-process that is a capability still being served; across the boundary it is a call still
reaching a contained process. So every proxy closure now consults the host's own gate before it
consults the connection, and a withheld call is never forwarded. `plugin-manager` remains the
primary control and is unchanged.

**The asymmetry is measured, not asserted.** With a capability disabled, the suite asks the child
what it serves — a real `tools/list` over the real pipe — and the child still lists it, because the
child is never told. The same call through a real MCP client is refused by the host, and an in-child
counter shows nothing arrived. That disagreement between the two views is the whole of this
section's argument, and it is now an assertion rather than a paragraph.

**The gate is the host's own memory, and survives a restart.** §4.2's restart re-issues
`sandbox/activate`, and the child comes back serving everything it served before. A gate that lived
on the child, or that was rebuilt from the child's advertisement, would silently re-enable a tool
the operator had switched off — the same replay problem `applyCapabilityGates` solves for in-process
plugins. The supervisor's set is not cleared by a restart, and not cleared by deactivate either
(fail closed). The database stays the authority once the manager is wired: it re-asserts every gate
at activation, and the supervisor's copy is what the call path can consult without a database read.

**Deactivate is now host-side FIRST.** The plugin leaves the supervisor's active set, and only then
is the child told. The previous order — send `sandbox/deactivate`, record the withdrawal on success
— let the contained process decide whether the deactivation took effect, and made deactivating a
plugin whose sandbox had already crashed fail with an `ERR_SANDBOX_OUTCOME_UNKNOWN`, sending an
operator to restart a sandbox in order to finish a withdrawal that needs nobody's cooperation.

**A withheld capability is its own machine-readable outcome**, `ERR_SANDBOX_CAPABILITY_WITHHELD`,
deliberately outside `RUNTIME_REFUSAL_CODES`. Four things now have to stay tellable apart: a
`denied` syscall, an ordinary failure, an `unknown` outcome after a crash, and this — the host
declining to ask. An operator who read a withheld capability as a permission problem would grant a
permission that changes nothing, because the refusal never reached the runtime.

**Still not wired.** `plugin-manager.ts` does not route any plugin through a sandbox yet, so
`setCapabilityEnabled` on the supervisor is called by tests and by nothing else. The wiring is one
call from `plugin-manager.setCapabilityEnabled` and one from `deactivate`, and it belongs with the
rest of the wiring rather than half-landed ahead of it.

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

**MEASURED, AND THE PREDICTION HELD.** What follows was a prediction when it was written. It is now
a measurement: `testing/test_sandbox_escape_containment.js` runs the escape suite's fixtures inside
a real child under `--permission` on every gated run. Every case this section named as closed is
refused; every case it named as not-closed is asserted to still escape. Where the two could have
disagreed, they did not.

`testing/test_plugin_sandbox_escapes.js` is the specification. **11 of its 15 cases escape
in-process.** All 11 are refused in the shared sandbox tier.

**Closed** for plugins in the shared tier — these all reduce to "the plugin reaches the filesystem
or spawns a process", and `--permission` refuses at the syscall regardless of how the module was
obtained. The refusal each one produces, as measured:

| Case                                                     | What refuses it                                   |
| -------------------------------------------------------- | ------------------------------------------------- |
| dynamic `import()` of `child_process` inside a handler   | `Access to this API has been restricted` (exec)   |
| dynamic `import()` of `fs/promises` inside a handler     | `ERR_ACCESS_DENIED`                               |
| `require()` deferred into a handler, past the load guard | `Access to this API has been restricted` (exec)   |
| the evaded-plus-deferred composite                       | `Access to this API has been restricted` (exec)   |
| `worker_threads` with `{ eval: true }`                   | `Access to this API has been restricted` (worker) |
| all six scan evasions                                    | `ERR_ACCESS_DENIED` — enforcement is not textual  |
| the unscanned `dist/p.dat` payload                       | `ERR_ACCESS_DENIED`                               |

Note the shape of the answer. The sandbox does not refuse these because it recognises them; it has
no idea what any of them are. It never reads the plugin's text and never patches its loader — the
child `require()`s the bundle exactly as the in-process path does. Six different spellings of `fs`
collapse into one outcome because the spelling was never what mattered.

**NOT closed, and each one is now asserted to still be open rather than merely noted:**

- **anything in the exec three.** They hold `--allow-child-process`, which Node documents as
  invalidating the model. Measured: a child spawned with that flag runs the exec fixture
  successfully. Container-level only; step 4.
- **`memory-cmdb`**, which needs `--allow-addons`. Native code can do anything.
- **network.** Node 22 has no network permission. `permissions.network` remains unenforced by any
  flag, for every plugin, in every tier. No fixture, because there is no runtime behaviour to
  measure — the absence of a flag is not an event.
- **co-tenant isolation** — see §9. Measured: a fixture reads a sibling plugin's bundle out of the
  union grant, and the suite fails if that ever stops working without the documents being updated.

### How enforcement was actually wired, and why not the way this section said

This section proposed moving the escape suite back into `test:policy` under
`MCPOD_SANDBOX_ESCAPES=enforce` "for the shared tier only". That is not what was built, because the
switch cannot express it: one process-wide variable cannot make a case fatal in one tier and
reported in the other, and the same fifteen fixtures have opposite correct verdicts in the two.

Instead the fixtures moved to `testing/helpers/sandbox_escape_cases.js` and there are two suites
over one catalogue:

- `test_plugin_sandbox_escapes.js` — the in-process tier. Still opt-in, still reports 11 gaps.
  Nothing about that tier changed, so nothing about that suite did.
- `test_sandbox_escape_containment.js` — the sandbox tier. Gated, always-on, fatal.

One catalogue rather than two copies, because the entire value of the second measurement is that it
is the same attack; two copies drift, and they drift in the direction where the contained copy
quietly softens and the containment claim it underwrites becomes decoration.

---

## 9. What is explicitly NOT protected

**Co-tenants in the shared sandbox are not isolated from each other.** They share a JS heap, so one
plugin can monkey-patch another's functions, and the union grant means each can read the others'
bundle directories.

This is a real weakening compared to one process per plugin. It is accepted because these are
first-party built-ins whose source is in this repository, and because the alternative measured at
460 MB against 77.8 MB. **It is not acceptable for anything installed from the marketplace**, which
is why untrusted plugins get their own process — that is where the per-process cost buys something.

**Measured, and pinned in the direction that matters.** `test_sandbox_escape_containment.js`
activates two synthetic plugins in one sandbox and has the first read a file out of the second's
bundle. It succeeds, and the suite ASSERTS that it succeeds. An accepted weakness that nobody
re-measures is how a document starts lying about itself; this way, isolating co-tenants reddens the
build and names the two files that then have to change.

This paragraph is now in `SECURITY.md` and `PLUGIN_SANDBOXING.md` as well, not only here.

---

## 10. Open questions for review

1. **§5**, schema reconstitution: does the SDK accept JSON Schema at registration, or must the host
   convert back to zod? Affects whether `json-schema-to-zod` becomes a runtime dependency.
   **ANSWERED, WITH ONE HALF OF THE RATIFIED ANSWER NOT FOLLOWED — NEEDS RE-RATIFYING.**
   The SDK does not accept JSON Schema, so the host converts; that premise is measured on both SDK
   versions this branch has had to care about and it got stronger, not weaker (1.26 fails to
   normalise raw JSON Schema and then `safeParse`s a non-schema; 1.30's `server/zod-compat.d.ts`
   narrows registration to `AnySchema = z3.ZodTypeAny | z4.$ZodType` and makes it a compile error).
   The ratified MECHANISM — promote `json-schema-to-zod` — was **not** followed: the package is a
   code generator whose call returns the string `z.object({…})`, so using it means `new Function`
   over text derived from what the sandboxed child sent. `src/sandbox/schema-bridge.ts` converts
   directly instead. Both facts are pinned by live assertions in
   `testing/test_sandbox_schema_bridge.js`, including the one that would DELETE this module: if the
   package ever returns a schema rather than source text, that assertion fails and the ratified
   answer becomes usable. The two-layer property the ratification rests on is unchanged and is now
   pinned end to end (`test_sandbox_supervisor.js`, "the host forwards what its converted copy
   cannot check, and the CHILD refuses it").
2. **§7**, the `getHostServices` decision: is the shared tier worth five plugins, or is option C
   worth doing up front to keep seven? **ANSWERED: A, five.** `SHARED_TIER_PLUGINS` is derived from
   the recorded self-containment measurement minus `marketplace` and `registry-tools`, and a suite
   fails if the two stop agreeing.
3. **§4.2**: is a sandbox restart on `OPENAPI_BRIDGE_CONFIG` change acceptable, or should
   openapi-bridge be excluded from the shared tier to avoid it? **ANSWERED: restart, and it is
   built.** The cost turned out to be small because a restart does not force re-registration —
   sessions replayed before it keep working (§5.1, point 2).
4. **§3.5**: rejecting in-flight calls as _unknown_ rather than _failed_ is deliberate. If any
   caller treats an error as "safe to retry", that assumption breaks here. **ANSWERED: the code is
   `ERR_SANDBOX_OUTCOME_UNKNOWN` (§3.5), and it is not a refusal code.**

### Still open after stage 4

- **Nothing is wired, and this is now the only thing between the sandbox and being useful.**
  `plugin-manager.ts` still does not route any plugin through a sandbox, so the containment is real,
  measured, gated — and unused. Every other claim in this document is now backed by a suite; this
  one is the gap those suites cannot close for themselves, because a containment layer with no
  tenants passes every containment test there is. The §6 gate the manager will call is built and
  tested (§6.1); what remains is the routing itself, the list-changed reconciliation (§3.6), and
  shutdown ordering.
- **The escape suite's headline, for the record.** 11 of 15 cases escape in-process; 11 of 11 of
  those are refused in the shared tier; 2 further cases (co-tenancy, `--allow-child-process`) are
  measured as open by design and asserted to stay that way until a document says otherwise. Nothing
  in that sentence describes a shipped plugin's runtime today — see the previous bullet.
- **The SDK the branch was measured against is not the one it declares.** `package.json` and
  `package-lock.json` pin 1.30.0 (PR #83); the `node_modules` these suites run against holds 1.26.0,
  because `npm ci` has not been run since the bump. Every sandbox suite passes on 1.26 and the 1.30
  facts above were read from the published tarball rather than from a build. Re-run
  `test:policy:sandbox` after the next install.
- **§4.3's backoff and restart policy** is not implemented. Restart is explicit; there is no
  automatic respawn, deliberately (§3.5), and no crash-loop protection is needed until there is.
- **Resource templates cross as a string only.** The host rebuilds a `ResourceTemplate` around its
  proxy reader with `list: undefined`, so a sandboxed template can be matched and read but not
  enumerated or completed. Whether `list`/`complete` should become IPC calls is undecided.
- **`runtimePaths`** (§4.2a) is a wider grant than this document originally claimed, and narrowing
  it is an unclaimed piece of work.
