# Shared Sandbox Runtime — Design

> **Archived 2026-11-07.** Historical record, not maintained; it may not describe the current code.
> Its live content now lives in [PLUGIN_SANDBOX_DESIGN.md](../PLUGIN_SANDBOX_DESIGN.md),
> [PLUGIN_SANDBOXING.md](../PLUGIN_SANDBOXING.md) and [SECURITY_MODEL.md](../SECURITY_MODEL.md). See
> the [archive index](README.md).

**Status: BUILT AND ROUTING BY DEFAULT.** The mechanism exists — `src/sandbox/protocol.ts` (the IPC
contract), `src/sandbox/child-host.ts` (the process the permission model contains),
`src/sandbox/grants.ts` (the union grant, computed before spawn), `src/sandbox/schema-bridge.ts` and
`src/sandbox/supervisor.ts` (the host side) — and so does the wiring. `src/plugins/plugin-tier.ts`
decides the tier, `src/plugins/plugin-tier-runtime.ts` owns the supervisor and is the only thing
that reaches it, and `plugin-manager.ts` routes through both. **A deployment that configures nothing
now runs `prompts` and `openapi-bridge` in the child**; `MCPOD_SANDBOX_TIER=off` restores the old
behaviour, and the other three shared-tier plugins are opt-in or refused (see §4.1a).

The claim in the previous revision of this line — "nothing in production goes through a sandbox yet"
— is dead, and so is the bullet that called it "the only thing between the sandbox and being
useful". What replaced it is in [Still open after stage 4](#still-open-after-stage-4), which is now
a much shorter list of genuinely open things.

Sections that have been built say so and record what changed when they met the runtime; sections
that have not are still design.

Where this document and the code disagree, the code is the measurement and this document is the
thing that was wrong.

Companion to [PLUGIN_SANDBOXING.md](../PLUGIN_SANDBOXING.md), which states what the permission model
does and does not enforce, and carries the measurements. This document does not repeat them. It
specifies the **mechanism**: the contract between host and sandbox, and how four things that work
today keep working once a process boundary exists between them.

---

## 1. What problem this solves, and what it does not

The measured position (see the companion doc): seven built-in plugins can run under
`node --permission` needing nothing granted but their own directory. Three cannot be constrained by
any Node flag because running external binaries is their purpose. One needs `--allow-addons`.

Running each of those plugins as its own process costs a full Node runtime and its own copy of the
MCP SDK every time; running them together in one process with a union grant pays that once and a
fraction of a megabyte for each further co-tenant, and enforces the same boundary _against the
host_. So the design is one shared sandbox process, not one process per plugin.

**The figures are not repeated here.** They are measured on the shipped child by
`node scripts/measure-sandbox-rss.js` and tabulated once, under **Measured cost** in
`docs/PLUGIN_SANDBOXING.md` — with the projection across the five plugins the tier actually holds,
and why the probe this section was first argued from understated both halves of the comparison
without overturning it. This section carried its own copy of those numbers for as long as they were
wrong, and the copy is what made them hard to correct.

**Out of scope here:** the marketplace, the signature scheme, the MCP surface exposed to clients,
and the exec three — those are the step-4 container work.

---

## 2. Four things that already work, and must not stop

These are the constraints. Everything below is shaped by them.

| Behaviour                  | How it works today                                                                                                                                                                             |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Capture/replay**         | A plugin is loaded and captured **once**; the captured set is replayed onto every session's `McpServer`, because the SDK refuses to bind one server to multiple transports.                    |
| **Per-capability disable** | Persisted in `plugin_tools.is_enabled`. Gating a capability calls `handle?.disable()` / `handle?.enable()` on each live session's registration, and later sessions never receive it.           |
| **Deactivate**             | Withdraws a whole plugin's capabilities from live sessions by the same removal path.                                                                                                           |
| **Refusal classification** | `applyCapturedRegistrations` wraps every handler in `classifyRuntimeRefusals`, so a thrown `ERR_ACCESS_DENIED` becomes a structured `denied {code, permission, resource}` **once, centrally**. |

_Correction, and it matters for §6._ This table used to say disable calls `handle.remove()`. It does
not: `plugin-manager.ts` selects `handle?.disable` / `handle?.enable`, so a gated capability is
switched off in place and switched back on again without re-registering. `remove()` is what
DEACTIVATE uses. The distinction is the reason `test_sandbox_capability_gate.js` can re-enable a
capability at all, and the reason §6.1 has to talk about a handle that reports no failure while
`resources/templates/list` ignores the flag.

**All four rows are now pinned for a ROUTED plugin, not only an in-process one**, by
`testing/test_sandbox_routing_end_to_end.js`: capture/replay onto a session opened after activation
(and costing no further IPC), per-capability disable withdrawing from a live session for all three
kinds, deactivate withdrawing from every live session with the removal arithmetic asserted as
`capabilities x (template + sessions)`, and refusal classification arriving at the client as a
structured `denied` produced in the child.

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

**Both halves now reach a real client through the manager**, not only the supervisor. With a routed
plugin serving a connected session, SIGKILLing the child resolves the in-flight `tools/call` with
`isError` and the ratified code, carries no `denied` block (an operator who read it as a refusal
would grant a permission to fix a dead process), leaves `sandboxStatus()` reporting
`{running:false, pid:null}`, and makes the NEXT call say the same thing rather than quietly
succeeding in a fresh process. The host-tier plugins in the same server are unaffected.

### 3.6 Progress and notifications

Child→host notifications are forwarded to the sessions that should see them. `notifications/tools/
list_changed` is **not** forwarded verbatim: the host's advertised capability set is the host's
business (§5, §6), so the host emits its own after reconciling. Forwarding the child's directly
would let a compromised child announce capabilities the gate had disabled.

**BUILT, and the first sentence above is the half that changed.** Nothing is forwarded. There is no
child→host notification the host relays to a session, and progress is a **named non-goal** rather
than an unfinished piece: see below.

**The host COUNTS what it drops, and that is deliberate.** `installChildNotificationSinks` registers
three explicit handlers — tools, resources, prompts — whose entire body increments a counter.
Registering a handler that does nothing looks redundant; it is the opposite. An absence cannot be
watched, and `SandboxSupervisor.childListChangedCounts` turns "the host never relays the child's
announcements" into a number a suite can see move while the client's stays at zero. The tally is a
snapshot on read (a caller cannot corrupt the supervisor's own) and is monotonic across restarts.

**`fallbackNotificationHandler` is refused BY NAME, and the reason is one line of SDK behaviour.**
The SDK's `Protocol` routes the fallback FIRST for any method with no specific handler. A later
`notifications/progress` fallback — the obvious way to add progress plumbing — would therefore
silently opt this connection into forwarding `list_changed` as well, and nothing would report it.
The only admissible future mechanism is a `notifications/progress`-**specific**
`setNotificationHandler`. `testing/test_sandbox_list_changed_isolation.js` asserts the fallback is
unset and that exactly the three `list_changed` methods have handlers, precisely because that is a
one-line regression with no local symptom.

**A CLIENT LEARNS OF A LIST CHANGE TWO WAYS, and the suite had to be told about both.** The SDK's
own `sendToolListChanged()` on the session server it is attached to, and the host's
`publishToolsListChanged()` broadcast over the **managed transports** (`runtime/notifications.ts`).
An in-memory session has no managed transport, so the second path is invisible in a suite that only
opens `InMemoryTransport` pairs. Measured: wiring the supervisor's sinks straight into
`publishToolsListChanged()` produced no observable effect and the suite stayed green. It now
installs a synthetic managed transport and counts what reaches the wire, and that mutation reddens
it. Recorded because the same blind spot will catch the next suite that tries to test this.

**What a suite CANNOT assert, and why.** Not "the session saw exactly one `tools/list_changed`". The
SDK emits one notification per registration handle it touches, so a host-side sweep and re-apply
produces N per session all by itself — pre-existing, unrelated to the sandbox, and not a relay of
anything. The two assertable properties are `SandboxReconcileOutcome.published.<kind>` (the host's
own decision) and the decisive one: drive `supervisor.deactivate()`/`activate()` directly, behind
the manager's back, and the child announces 2N times while the client receives **nothing**.

**Where the host's own notification comes from after a restart (§4.3's other half).**
`reconcileAfterSandboxRestart(result)` walks the restart result and returns
`{reconciled, withdrawn, unchanged, published}`. A plugin whose advertisement CHANGED is swept and
re-activated through the same private funnel a first activation uses; a plugin that did not come
back is swept, marked inactive and audited — so `withholdReason` stops answering "deactivated" for a
still-listed tool; a plugin that came back unchanged is left alone and gets nothing. Then exactly
one host-built publish per kind whose sorted name list actually moved. Nothing is ever relayed.

`publishCapabilityListChanged` now decides from the CAPTURED set rather than from
`manifest.capabilities`, on both tiers, falling back to the manifest only when there was no server
to register onto. A manifest that over-declares therefore no longer provokes a `list_changed` for a
capability the plugin never registered.

**The down-vs-failed rule is settled.** A sandbox that is DOWN keeps its plugins listed and answers
`ERR_SANDBOX_OUTCOME_UNKNOWN` (§3.5) — the operator's view is "these capabilities exist and their
process is not there". A plugin that FAILED to come back after a restart is withdrawn. The two are
different states and a client can tell them apart.

---

## 4. Process lifecycle

### 4.1 Who starts it

The host starts **one** sandbox child, lazily, on the first activation of a plugin assigned to the
shared tier. A deployment with no such plugins never pays that child's resident cost at all.

**BUILT, and laziness is enforced rather than intended.** The supervisor is reached only through
`sandboxSupervisorIfBuilt()`, which never constructs; `sandboxStatus()` answers from sync getters;
`refreshSandboxGrants()` returns `null` when nothing has been built. Asking about the sandbox cannot
spawn one. Construction happens in exactly one place — the first `shared-sandbox` decision — behind
an in-flight guard, so two plugins activating concurrently cannot produce two children.

### 4.1a Which plugins actually route, and why the other three do not

`src/plugins/plugin-tier.ts` answers `host` or `shared-sandbox` from a manifest, a resolved root and
the environment, and returns a REASON with the answer. Six ordered rules; every `host` arm carries a
distinct string, because "this plugin is not sandboxed" has six different causes and four of them
are an operator's configuration while two are a property of the deployment.

| Plugin                      | Posture               | Why                                                                                                                                                                |
| --------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prompts`, `openapi-bridge` | **routed by default** | measured: zero `fs` imports in their `src/`. openapi-bridge's only reads are spec files, which is exactly what `derivedPaths` and `ensureGrantsCurrent` exist for. |
| `zabbix`                    | opt-in                | filesystem-clean, but it makes outbound TLS and the child does NOT inherit the host's `--use-system-ca`. Its failure mode is a first tool call, not an activation. |
| `credentials`, `proxmox`    | **refused by code**   | NOT for want of a write grant — see the paragraph below. One heap with no co-tenant isolation, and `MCP_CREDS_KEY` is withheld from the child.                     |

**`credentials` and `proxmox` are refused by code, and a missing write grant is not the reason.**
`buildNodeArgs` emits one `--allow-fs-write=` per computed write path (`src/sandbox/grants.ts:979`)
and `ComputeGrantsOptions.writePaths` is where a `$DATA_DIR` grant would go, so the write component
exists and is measured by `testing/test_sandbox_write_grant.js`. The criterion this refusal used to
carry — "when a write-grant component lands in `buildNodeArgs` and is measured" — has been MET, and
it unblocked neither plugin. Issuing a `$DATA_DIR` write path would not change the answer.

**Two properties of the tier block them, and neither is a flag.** The shared tier is ONE process
with no isolation between co-tenants (§9 of `docs/PLUGIN_SANDBOX_DESIGN.md`), so routing
`credentials` would put the decrypted credential store in the same heap as `openapi-bridge`, whose
job is parsing specifications somebody else wrote. And the child is never given `MCP_CREDS_KEY`:
`SANDBOX_ENV_WITHHELD` (`src/sandbox/grants.ts:473`) subtracts it from the whole union, for exactly
that reason — so a routed `credentials` could not decrypt a stored secret even with a write path,
and the only way to hand it the key is the thing the first property forbids.

**The remaining criterion is per-tenant isolation — the per-plugin process that is specified and not
built — and no grant, flag or env var inside the shared tier can stand in for it**
(`src/plugins/plugin-tier.ts:43-56`). Until then, naming either in `MCPOD_SANDBOX_TIER` throws a
named `SandboxTierUnsupportedError`, and `all` withholds both with a logged warning, rather than
defaulting them off, because a default-off flag still lets one
env-var typo take out credential storage on a live server. The measured outage is real and stands on
its own: under the shipped grant set a child returns `ERR_ACCESS_DENIED` for `mkdirSync`, for
`writeFileSync`, for reading `mcp_creds_store.json` and even for `existsSync($DATA_DIR)` — on node
v22.22.1 all four throw rather than returning a falsy answer — and both plugins touch that directory
on the CALL path, so it lands at first tool call rather than at a healthy-looking boot.

**Replicated verbatim** into: `SECURITY.md`, `docs/PLUGIN_SANDBOXING.md`

`testing/test_doc_replica_parity.js` reads that list rather than a hardcoded pair, pulls the block
out of every file named on it by the two markers above, and fails the build naming the copy that
diverged and the first line where it does. It exists because this paragraph is the one PR #108 left
stating a FALSE reason for a live security refusal — five restatements across this document,
`docs/PLUGIN_SANDBOXING.md` and `docs/ENVIRONMENT_VARIABLES.md` — and because the reason is the
kind a reader will otherwise "fix" by issuing the write path.

**What this gate does NOT cover, stated rather than left silent.** `docs/ENVIRONMENT_VARIABLES.md`
carries a short pointer instead of a copy, because `test_env_docs_parity.js` reads every
`[A-Z][A-Z0-9_]{3,}` token in that file as a documented environment variable and would flag
`SANDBOX_ENV_WITHHELD`, `ERR_ACCESS_DENIED` and `DATA_DIR_BLOCKED` as ghosts. `README.md` states the
refusal without giving a reason, so there is nothing there to drift. `SECURITY.md` was the real gap and is now closed: it
carries this block verbatim and is named on the declaration above, so the gate compares it too. Its
tier table keeps a short pointer rather than a fourth copy, because a table cell cannot hold the
block and a truncated copy is the drift this gate exists to catch. A tree-wide grep gate for the
phrase was considered and rejected: it would need day-one exemptions for
`testing/test_sandbox_write_grant.js`, `docs/PLUGIN_AUTHORING.md` and `src/sandbox/grants.ts`, all of
which discuss the write grant legitimately.

Rule 5 is the one worth reading twice: the tier admits `shared-sandbox` only when the root that will
be SENT to the child equals the root the grant was COMPUTED from. A plugin whose row resolves
through an extraction record instead — same name, different directory — is demoted to the host,
because routing it would produce an `ERR_ACCESS_DENIED` on `mcp-plugin.json` that reads like a
sandbox bug rather than like the configuration mismatch it is.

The flip to a routing default was held until `stopPluginSandbox()` was wired into `stopServer` and
into `startServer`'s failure path (§4.4). Before that, routing by default meant a startup failure
could leave a live child, and `main.ts` sets `process.exitCode` rather than calling `process.exit`,
so a clean `exit 1` would have become a permanent hang. That was **measured**, not argued: with
`MCPOD_SANDBOX_TIER` set, `test_conformance_harness.js` printed PASS and then sat for 25 minutes.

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
| `runtimePaths` | `dist-ts/src` and the child's **nine** packages — what it needs to load ITSELF     |

`runtimePaths` is still the largest of the three, and §9 already accepts that co-tenants are not
isolated from each other, so **every plugin in the tier can read the host build under `dist-ts/src`
and the nine packages the child loads.** That is a real weakening relative to what this section
originally described. It is not what `test_bundle_self_containment.js` measures — that suite loads a
bundle with `node -e`, so its harness needs no grant of its own — and it is the price of hosting
plugins in a Node process that itself has dependencies.

**It is no longer the whole of `node_modules`, and the narrowing is a measurement rather than a
guess.** It used to be `node_modules/*`: 263 installed packages, 82 MB, 7,295 files. The child's real
import graph is nine packages — `@modelcontextprotocol/sdk`, `adm-zip`, `ajv`, `ajv-formats`,
`fast-deep-equal`, `fast-uri`, `json-schema-traverse`, `zod`, `zod-to-json-schema` — taken by
spawning the shipped child under the production argv with a `require.cache` probe and driving it
through activation of all five tier bundles, `tools/list`, every tool of every one of them, every
prompt, and the refusal paths. 263 loaded modules; nine packages; the same nine whether the tier
holds the two that route by default or all five. `test_sandbox_runtime_packages.js` re-takes that
measurement and diffs it both ways, because the failure mode of a list that is too SHORT is a
refusal on an error branch hours after a healthy boot — the same hazard that keeps `zabbix` out of
the default tier. Vendoring the child with its own minimal `node_modules` is therefore **not needed**
and is not done.

_One more thing the runtime found:_ symlinks, and the first version of this paragraph was wrong in a
way that reads as right. The permission model checks the path the syscall opens, while the CommonJS
resolver reads through the unresolved path, so a symlinked `node_modules` — a git worktree, a
container bind mount — needs the alias granted as well as the target. "**Both** forms", which is
what this said, is sufficient for exactly ONE link. Chain two —
`node_modules -> nm_a -> nm_b -> <real>` — and the MIDDLE form is granted by neither end, which is
precisely the form `realpathSync` stats inside `toRealPath`/`Module._resolveFilename`. Measured: the
child dies in `node:fs` with ERR_ACCESS_DENIED before it can speak one MCP message, and because the
default now routes, that is not two lost plugins but a server that exits 1. `addPath` therefore
walks the WHOLE chain and grants **every** form along it, bounded at 40 hops to match the kernel's
own ELOOP limit. `test_sandbox_grants.js` builds a three-link chain, shows the two-ends grant being
refused, and shows the every-hop grant loading through it.

_And a fifth row the package narrowing added, which is where that narrowing stops:_ a grant BENEATH a
symlink does not let the resolver THROUGH it. `Module._resolveFilename → tryPackage → tryFile →
toRealPath → realpathSync` stats **every prefix** of the path it is resolving, so a link on the way
to a package must be named by a grant of its own — and only `<link>/*` names one. A bare
`--allow-fs-read=<link>` is resolved away and covers nothing it did not already cover. All measured
on node v22.22.1.

_And a sixth row, which is where the per-package narrowing actually stops:_ `X/*` names `X` **itself**
— **until another granted path's last component string-extends `X`'s**, and then it stops naming
`X`, while everything **under** `X` stays named. Measured with `L -> T` and a consumer calling
`require(L/f.js)`: `L/*` + `T/*` loads; adding an unrelated sibling grant still loads; adding a grant
for `<L>Z/*` is **refused at `L`**. It is the shared string, not the extra grant — the permission
model's radix tree splits at `L`, and the split node names nothing _of its own_, only its
descendants.

What that costs is **module resolution**, not reads, and the difference is worth stating precisely
because the natural misreading — "the link became unreadable" — would send the next person looking
for a leak that is not there. Holding the grants at `L/*`, `T/*`, `<L>Z/*` and varying only the API:
`require(L/f.js)` and `realpathSync(L/f.js)` are both refused **at `L`** (the fifth row: resolution
stats every prefix, and `L` is the prefix that just went unnamed), `readdirSync(L)` is refused
because it names `L` itself — but `readFileSync(L/f.js)` and `statSync(L/f.js)` on that identical
path **succeed**. Nor is the split about symlinks: an ordinary directory `D` with a granted `<D>Z/*`
splits the same way — `readdirSync(D)` refused at `D` — while `require`, `readFileSync` _and_
`realpathSync` through `D` all still work, because reaching a file under a real directory never needs
permission on the directory node. A **link** is simply the one shape whose resolution must stat that
node, which is what turns the lost permission into a dead child. `ajv`/`ajv-formats` and
`zod`/`zod-to-json-schema` are both such pairs inside `CHILD_RUNTIME_PACKAGES`.

**Four deployment shapes, and the list is not claimed to be closed — it is the four measured end to
end:**

| shape                                                                                                                               | what happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node_modules` an ordinary directory of ordinary directories (npm, `npm ci`, the shipped image)                                     | the per-package narrowing **holds completely**                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| entries linked into a store (**pnpm**, `npm link`)                                                                                  | the narrowing **does not hold**. The entry is a link the sixth row stops naming, and pnpm's transitive packages have no `node_modules/<name>` entry at all — their dependency edges are links _inside_ the store, which nothing derived from the nine names can reach. Measured: the per-package grant dies at boot on a tree pnpm installed. `addRuntimePackages` detects the linked entry and falls back to `node_modules/*` — the grant this narrowing replaced — and reports it |
| `node_modules` **itself** a symlink (bind mount, worktree)                                                                          | the alias hop keeps a whole-subtree grant and every package is reachable through **that spelling**; the real path stays narrowed                                                                                                                                                                                                                                                                                                                                                    |
| a symlink **above** `node_modules` — an **aliased repo root**, which is what a container bind mount of the app directory looks like | refused at the alias; the child does not boot. **Not addressed here and not a regression** — measured identical on `main`, whose wide `node_modules/*` grant is refused at the same `resource: <root>`. Only a grant of the root's _parent_ names it, and `computeSharedTierGrants` is never handed one                                                                                                                                                                             |

`SandboxGrantSet.runtimeAliasSubtrees` reports exactly which subtrees had to stay wide, and is empty
**only on the first shape**. Empty means the narrowing held; non-empty means it did not, and names
where. `--preserve-symlinks` closes shapes two and three — measured, it works — and is deliberately
not taken: it changes module identity for every plugin in the tier, which is a far larger blast
radius than a read grant on public package source.

_A grant nobody's manifest declares:_ if a `--permission` rollout ever covers `snmp` (out of scope
for this tier, but grant sets get copied), its load-time container detection reads `/.dockerenv`
and `/proc/1/cgroup`, and under `--permission` both reads **throw** instead of answering. Omit them
and detection degrades to `indeterminate` with a boot-time warning. The two `--allow-fs-read`
entries, and the `MCP_OD_SNMP_IN_CONTAINER` override that sidesteps the probes entirely, are
recorded with the measurements in [PLUGIN_SANDBOXING.md](../PLUGIN_SANDBOXING.md).

### 4.3 Crash detection and restart

The pipe closing is the signal; no heartbeat is needed for detection. Restart policy:

- restart with **backoff**, and after a small number of rapid failures stop and leave the plugins
  inactive rather than looping. A crash loop that silently re-serves is worse than a plugin that is
  visibly down.
- on restart the host re-issues `sandbox/activate` for each plugin that was active.
- **a restart is NOT transparent.** In-flight calls have already rejected (§3.5), and the host emits
  a capability-changed notification after re-activating. Pretending a restart didn't happen would
  mean a client's view silently diverged from the server's for the duration.

**BUILT, except the backoff.** There is no automatic respawn and no crash-loop protection,
deliberately (§3.5): a crash leaves the sandbox visibly down until something asks for a restart. The
two things that DO ask are `ensureSupervisor`'s crashed branch (a later activation finds a dead
child and calls `restart()`, never `start()`) and `refreshSandboxGrants()`, the operator lever for a
configuration change. Both funnel into the reconciliation in §3.6, serialised against each other by
a chain, and a reconciliation that fails swallows its own failure — it runs while some OTHER
plugin's activation is in flight, and a reconcile failure for Y must not throw out of X's
activation.

The ordering inside that path is load-bearing and is written into the code as such: the startup
claim is cleared BEFORE reconciling, because reconciling re-activates plugins, which re-enters
`produce()` and therefore `ensureSupervisor` — reconciling under the claim would have the re-entry
await its own caller. Measured under a deadline: SIGKILL the child, activate another routed plugin,
and the full crash → restart → reconcile → re-activate → re-enter cycle completes with a fresh child
and the session still served.

### 4.4 Shutdown

Host shuts the child **before** its own transports, so no session can receive a proxied call whose
child is already gone. Close the pipe, wait briefly, then `SIGKILL`. A sandboxed plugin refusing to
exit is not something the host should wait on indefinitely.

**BUILT.** `await stopPluginSandbox()` is `stopServer`'s first statement, and it is **above** the
`if (!managedTransports)` guard rather than inside the transport branch — `installProcessHandlers()`
runs before `startServer`, so a SIGTERM arriving during `createMcpServer()` reaches `stopServer`
with a child already spawned and no transports at all. Below the guard, that signal would return
without reaping anything. `startServer`'s body from `createMcpServer()` onward is wrapped so a
failed boot reaps too.

**The order is RECORDED, not merely performed.** `getLastShutdownTrace()` returns a copy of
`{sandbox, sandboxStoppedAt, transportsStoppedAt, hadManagedTransports}`, written in a `finally` so
a transport stop that throws still records that the child was already gone.

_And the trace is not how the order is TESTED._ Both events land in the same millisecond, so
comparing the two timestamps is not a measurement — confirmed by mutation: a reversed `stopServer`
still satisfies `sandboxStoppedAt <= transportsStoppedAt`.
`testing/test_sandbox_shutdown_ordering.js` wraps `stopConfiguredTransports` instead and records,
before delegating, whether the sandbox is still running and whether its process is still alive.

**Three things this section did not have, all of which the runtime forced.**

_A contained child must not hold its host's event loop open._ Measured: a spawned child contributes
four ref'd libuv handles (the `ChildProcess` plus three stdio sockets), so a host that finished its
own work did not exit — which is exactly why a routed suite printed PASS and then sat forever.
`SandboxSupervisor.detachChildFromEventLoop` unrefs all four after connect. This belongs beside
§3.5's no-retry/no-respawn as a **containment property**: the child does not get to decide how long
its host lives. It does not affect in-flight calls (an MCP request holds a ref'd `setTimeout` of its
own) and it leaves no orphan (the host exiting EOFs the pipe and `child-host` exits 0 on transport
close). Reaping is still the shutdown path's job; this only removes the child's veto over an exit
already decided on. `detachedFromEventLoop` is exposed and a warning fires if the SDK's shape moves,
because it reaches through the transport for a `ChildProcess` the SDK does not expose.

_Nulling the module handle is not a shutdown fence._ Three paths await a spawn —
`ensureSupervisor`'s construction branch, its crashed-restart branch, and `refreshSandboxGrants` — and
a stop landing inside one of those awaits would null the handle while a brand new child was still
coming up: a live process nothing points at. Each captures a `stopEpoch` before its await and reaps
the child it just created if the epoch moved, throwing rather than handing it out. A COUNTER and not
a sticky flag, because whatever cleared a sticky flag would be a way to defeat the fence, and a
later legitimate activation must still be able to construct.

_A signal can arrive while the child is still coming up._ Measured without a join: the host exited
cleanly and the child lived another **1261 ms**. `stopPluginSandbox` now joins a spawn in flight,
bounded by the same deadline; the startup's own fence does the reaping and the join only refuses to
return before it has happened. The join is bounded, so it is not a guarantee — spawn measures ~1.4 s
against a 2 s budget. The residual is covered by the unref above, not by the join.

**The budget, written down so the hole is visible.** `SHUTDOWN_TIMEOUT_MS` stays 10 000: 2 s for the
sandbox reap plus 5 s for HTTP, both bounded, leaving 3 s for AMQP's close, which is not bounded at
all. Raising the total to buy AMQP room would mask that rather than fix it. The 2 s sandbox bound is
chosen against the SDK's own ladder (`stdin.end()` → race 2 s → SIGTERM → race 2 s → SIGKILL with no
await after it): the host escalates around when the SDK would only be reaching for SIGTERM, and the
kill by pid is required rather than redundant. `stopPluginSandbox` never throws — every caller is on
a shutdown path, so a rejecting `stop()` counts as "not observed gone" and escalates.

**What shutdown deliberately does NOT wait for.** An in-flight reconciliation. Waiting on it would
make the host's shutdown depend on IPC into the very child being reaped — the thing this section
refuses. Its host-side half can still run against servers being torn down, where it degrades to the
same sweep it already performs when a re-activation fails.

**A shutdown is terminal, and the epoch counter alone did not make it so.** This section used to say
"the epoch fence makes an in-flight reconciliation unable to resurrect a child". That was measured
false and is corrected here and in the code. The counter fences a spawn that is _already in flight_
when the stop lands, because such a spawn captured the pre-stop value. It cannot fence a caller that
reaches `ensureSupervisor` _after_ the reap has finished: that caller reads the post-stop value and
compares it against itself. Reproduced against the real manager, supervisor and `node --permission`
child — a `manager.activate()` queued behind the lifecycle claim spawned a fresh child immediately
after the host logged "Plugin sandbox stopped", and `sandboxStatus()` then reported
`{running:true, pid:<new>, activePlugins:1}` with that pid alive. In the shipped binary the leak was
bounded (a resurrected child EOFs and dies when the host really exits, so the exposure is the
remaining shutdown — HTTP drain up to 5 s, AMQP unbounded — during which `/health` reports a fresh
pid); in any in-process embedder or suite that stops the server and keeps running it was permanent.
What closes it is a one-way latch, `sandboxShutdown`, set beside the epoch and cleared by nothing:
`ensureSupervisor` refuses outright once it is set, and `reapIfStoppedDuring` reaps anything that
gets past it. Nothing in this repository stops the sandbox and then legitimately wants it back —
`refreshSandboxGrants` and the crashed branch both use `restart()` — so the latch needs no escape
hatch, and an activation arriving after a shutdown gets `ERR_SANDBOX_SHUT_DOWN` instead of a child.

**Observability.** `/health` carries `{running, pid, activePlugins}` from sync getters. It refuses
`listChildTools()` by name: an unauthenticated probe must not be able to turn itself into a request
against the contained process. (That the pid is on an unauthenticated endpoint is a deliberate
exposure, noted in the open list below.)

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

### 5.1 Verdict on the load-bearing claim: it holds — and it holds THROUGH THE MANAGER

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

**And now the whole model is exercised through `plugin-manager`, not only through the supervisor.**
`supervisor.activate()` returns a `CapturedRegistrations` of exactly the shape the manager already
stores in `activeRegistrations` and replays through `applyCapturedRegistrations`, so the boundary
slots into the existing capture/replay model rather than replacing it. The manager's tier branch
lives in ONE private funnel (`activatePluginCapabilities`) that both activation paths pass through:
it verifies the bundle, produces the captured set on whichever tier was chosen, seeds the gate,
applies to the template, stores, fans out to live sessions and reconciles the capability rows.
`unregisterCaptured`, `applyCapturedRegistrations`, `applyTracked`, `attachSessionServer`,
`beginTracking` and `fanOutCaptured` were not modified.

`testing/test_sandbox_routing_end_to_end.js` asserts the consequence a suite can actually see: a
session opened AFTER a routed activation is served all three kinds from the child, and costs no
second `sandbox/activate` and not one more notification out of the child.

**What the routed path deliberately does NOT re-verify, recorded rather than left silent.**
`verifyPluginBundle` restores the manifest-version check, the dist-hash check for a non-builtin, the
dependency policy, the entry-path containment guard and the static scan — the checks that were
previously reachable only from inside `loadAndRegisterPlugin`, which the routed path never calls.
Two are not restored, and both omissions are compensated rather than accidental:

- `reconcileCapabilities` — the manager still reconciles capability rows against the CHILD's own
  advertisement after activation, which is better evidence than the manifest was;
- the `Module._load` runtime lint — an in-process lint of what a plugin requires. In the child,
  `--permission` supersedes it: the lint reports what a module asked for, the permission model
  refuses it.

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

**Co-tenants in the shared sandbox are not isolated from each other.** They share one JS heap and
one union grant, so a plugin in that child can monkey-patch another tenant's functions, read
whatever a co-tenant left in memory — including a secret `credentials` has just decrypted — and
read the others' bundle directories.

That is strictly weaker than one process per plugin, and it is accepted only because every tenant
is a first-party built-in whose source is in this repository. **It is not acceptable for anything
installed from the marketplace — and nothing installed is in this tier, for a reason that is not a
defence.** `PluginTierName` is exactly `'host' | 'shared-sandbox'`
(`src/plugins/plugin-tier.ts:67`) and `resolvePluginTier` demotes every non-builtin to the host
(`:264`), so **a plugin you install runs in the host process with no boundary at all** — every
escape the shared tier refuses is open to it. The per-plugin process that would give an untrusted
plugin its own heap is specified, not built, and is unrepresentable in the type until it is.

**Measured, and pinned in the direction that matters.**
`testing/test_sandbox_escape_containment.js` activates two synthetic plugins in one sandbox and has
the first read a file out of the second's bundle. It succeeds, and the suite ASSERTS that it
succeeds. An accepted weakness nobody re-measures is how a document starts lying about itself; this
way, isolating co-tenants reddens the build and names the files that then have to change.

**Replicated verbatim** into: `SECURITY.md`, `docs/PLUGIN_SANDBOXING.md`

`testing/test_doc_replica_parity.js` reads that list rather than a hardcoded triple, pulls the
block out of every file named on it by the two markers above, and fails the build naming the copy
that diverged and the first line where it does. A fourth copy comes under the gate by being listed
on that line and carrying the same markers; a copy that carries the markers without being listed
fails too, so the declaration cannot fall behind the tree. It exists because **two of the three
copies had drifted into being FALSE**, both in the present tense: this one said untrusted plugins
"get their own process" (`6b62b96:docs/PLUGIN_SANDBOX_DESIGN.md:782`), and `PLUGIN_SANDBOXING.md`
said "the design gives untrusted plugins their own process"
(`6b62b96:docs/PLUGIN_SANDBOXING.md:433-434`). `SECURITY.md` was the only correct copy — "untrusted
plugins are specified to get their own process" (`6b62b96:SECURITY.md:277`). Agreement between
copies was never what needed checking: here two of them agreed, and agreed on the wrong tense.

**What the second process would have cost, measured on the shipped child rather than argued.**
`node scripts/measure-sandbox-rss.js` weighs three tenants in one child against the same three as
separate children, and prices the marginal co-tenant; the table and the arithmetic are under
**Measured cost** in `docs/PLUGIN_SANDBOXING.md` and are deliberately not restated here. What is
load-bearing at this point in the argument is a property, not a number: the probe this section was
first argued from understated BOTH halves of the comparison, and understated the per-process half by
about half again as much as the shared half — so correcting it moved the totals and left the ratio
the decision rested on slightly better than it found it.

**And it is no longer hypothetical.** The default routes two plugins into one child, so `prompts`
and `openapi-bridge` are co-tenants on a server nobody configured. Both are first-party, which is
the condition this weakening was accepted under — but the condition is now load-bearing rather than
prospective, and adding a third tenant is the moment to re-read this section rather than the moment
to widen the list.

**The child's environment is an allowlist, not the host's — the exposure that needed no filesystem
access is closed in code.** `supervisor.ts` computes the child's environment with `selectChildEnv()`
rather than passing `process.env` to `StdioClientTransport`. The allowlist is the union of
`SANDBOX_ENV_ALLOWLIST` (what Node itself reads), `SHARED_TIER_PLUGIN_ENV_READS` (scanned from the
shared-tier bundles) and `deriveUpstreamAuthEnvVars` (the operator's config), minus
`SANDBOX_ENV_WITHHELD` applied to the whole union. `MCP_CREDS_KEY` — which
`plugins/src/credentials/src/creds-crypto.ts:51` decodes as the AES-256 master key for the
credential store — is in that withheld set, so a co-tenant can no longer decrypt the store without
reading a file. `NODE_OPTIONS` is withheld for a sharper reason: measured on v22.22.1, it can widen
the very permission model §8's argv computes. Underneath, `getDefaultEnvironment()` still
re-inherits `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM` and `USER`. Measured and pinned by
`testing/test_sandbox_child_env.js`. First recorded in `docs/PLUGIN_SANDBOX_TIER3_DESIGN.md:437` and
`:450`, whose `:452-453` instructed `SECURITY.md` to carry it.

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

### Closed since the previous revision

Three bullets that stood here are gone, and it is worth saying what happened to each rather than
deleting them quietly.

- ~~"Nothing is wired, and this is now the only thing between the sandbox and being useful."~~
  **Wired, and routing by default.** `plugin-manager.ts` routes shared-tier builtins through
  `plugin-tier.ts` and `plugin-tier-runtime.ts`; §3.6's list-changed reconciliation and §4.4's
  shutdown ordering both landed with it. The bullet's own argument — "a containment layer with no
  tenants passes every containment test there is" — is answered by
  `testing/test_sandbox_routing_end_to_end.js`, which measures the pid of the process that ran a
  handler and watches Node refuse that handler a file the host can read.
- ~~"The SDK the branch was measured against is not the one it declares."~~ **Closed.** `npm ci` has
  been run; `node_modules` holds 1.30.0, matching `package.json` and the lockfile. The whole sandbox
  group and the full CI suite pass on 1.30. Any note claiming these suites were only validated on
  1.26 is stale.
- ~~"§4.3's backoff and restart policy is not implemented."~~ **Partly: the restart is, the backoff
  is not, and the backoff is not wanted.** Restart is explicit and reconciled (§4.3); there is still
  no automatic respawn, deliberately (§3.5), so there is no crash loop to protect against. What
  moved is that the two explicit restart entry points now exist, are serialised, and reconcile.

### Repaired after the stage-4 review

Six defects were found by attacking this branch after it was built, five of them by DELETING a
mechanism and watching the whole sandbox group stay green. All six are fixed here, and each now has
a suite that reddens when the mechanism is removed again — the mutation is named in the suite so the
next person can re-run it rather than trust a comment.

- **A failed spawn discarded the child's stderr.** `forwardChildStderr` was attached only after
  `client.connect()` resolved, so an operator whose child could not start got
  `McpError: MCP error -32000: Connection closed` and an SDK stack naming neither the sandbox nor
  `MCPOD_SANDBOX_TIER`. Reproduced twice against the real binary (a partial build with
  `child-host.js` absent; a `node_modules` reached through a symlink chain), and newly reachable by
  every deployment now that the default routes. Stderr is now attached BEFORE connect — SDK 1.30's
  `StdioClientTransport` returns its PassThrough from the constructor for exactly this reason — and
  a failed start throws a `SandboxStartupError` quoting the child's last lines, the entry it tried,
  and `MCPOD_SANDBOX_TIER=off`.
- **`addPath` granted only the two ENDS of a symlink chain.** See §4.2a; the doc's own "both forms"
  wording was the bug written down.
- **`z.record` arguments were silently emptied.** `schema-bridge` tested `additionalProperties` only
  for `=== true`, so a schema-valued one fell through to `z.object({})`: the routed tool advertised
  `{properties:{}, additionalProperties:false}` where the in-process source advertised the record,
  and strip semantics DELETED every key of the argument before the call reached the plugin — with no
  `report()`. The converter's own header promises it degrades PERMISSIVELY and loudly; this degraded
  stricter and silently. Now `catchall`/`record`, and the round trip is byte-identical.
- **The supervisor's capability gate could stick permanently CLOSED.** The activation seed iterated
  `getDisabledCapabilities` and could only gate OFF, so re-enabling a capability while its routed
  plugin was deactivated left a tool the database called enabled, every client could see, and every
  call to which returned `ERR_SANDBOX_CAPABILITY_WITHHELD`. §6.1 says the database re-asserts every
  gate at activation; a seed that can only close is not re-asserting. It now seeds from the CAPTURED
  set in both directions.
- **A session that connected DURING an activation was silently degraded** — see the (now struck)
  entry below.
- **`stopPluginSandbox()` did not keep the sandbox stopped** — see §4.4.

And one found while repairing the others, which nothing had reported:

- **A gated suite had silently stopped running four of its checks.** `detachChildFromEventLoop`
  (new in this branch) unrefs the child and all three of its stdio sockets, which is right for a
  REQUEST — the SDK's per-request timeout is a ref'd timer — but a CLOSE has no such timer, so an
  in-process host awaiting `stop()` on an otherwise idle loop simply exits, mid-await, at code 0,
  printing nothing. `test_sandbox_supervisor.js` had been stopping dead after its tenth check ever
  since: the config-change restart, the replay-after-restart and BOTH halves of the §3.5 crash
  contract never ran, and `run-suites.js` reported the file as a pass because the exit code was 0.
  `stop()` now holds a ref'd timer for the duration of its (already bounded) close, and
  `testing/helpers/suite-completion.js` turns any future early exit into a failure that names the
  suite. Four checks disappearing from a gated suite is worse than four checks failing, because the
  report is identical to success.

### Still open after stage 4

- **The escape suite's headline, for the record.** 11 of 15 cases escape in-process; 11 of 11 of
  those are refused in the shared tier; 2 further cases (co-tenancy, `--allow-child-process`) are
  measured as open by design and asserted to stay that way until a document says otherwise. That
  sentence now describes the runtime of the two plugins the default routes — and of nothing else. A
  host-tier plugin is exactly as contained as it was before this work, which is to say not at all.
- **Three of the five shared-tier plugins are not routed, and two of them cannot be.**
  `credentials` and `proxmox` need per-tenant isolation, which this tier does not have; a write
  grant would not unblock them and §4.1a says why. They are refused by code rather than defaulted
  off, because a default-off flag still lets one env-var typo take out credential storage on a live
  server. `zabbix` is one env var away and its TLS behaviour under the child is **unmeasured** — the
  child does not inherit the host's `--use-system-ca`, so an internal CA the host trusts may be
  refused, and that lands at first tool call rather than at activation. `MCPOD_SANDBOX_TIER=all`
  routes it; that is the one value of the flag that can produce a first-call failure rather than an
  activation failure.
- **Resource templates cross as a string only.** The host rebuilds a `ResourceTemplate` around its
  proxy reader with `list: undefined`, so a sandboxed template can be matched and read but not
  enumerated or completed. Whether `list`/`complete` should become IPC calls is undecided. Related
  and measured: on SDK 1.30.0 `disable()` on a `RegisteredResourceTemplate` sets the flag and
  reports no failure, while `resources/templates/list` does not filter on it — so for a routed
  template the SUPERVISOR gate is the only thing that stops it being read. That is why the manager
  gates the supervisor for every kind every time, rather than only where a handle failed.
- **The supervisor SKIPS a resource advertising neither `uri` nor `uriTemplate`**
  (`supervisor.ts`, `sandboxCaptured`). That is a genuine host-vs-manifest divergence, and it is the
  reason §3.6's publish decision reads the captured set rather than the manifest. It is recorded
  rather than fixed.
- **`refreshSandboxGrants()` has no caller in production.** It is the operator lever and the
  configuration-reload seam, exercised only by suites. Not dead code — unwired, on purpose, until an
  admin tool or endpoint claims it.
- **`reconcileAfterSandboxRestart` takes no lifecycle claim** — now DEMONSTRATED rather than
  theoretical, and left for the maintainer. An operator `deactivate` landing inside the
  reconciliation's re-activation of the SAME plugin is reported as fully successful while the plugin
  keeps serving: the row goes to `inactive` and the audit says `registrationsRemoved: 12`, yet
  `activeRegistrations`, `routedIds`, the child's active list and every live session still hold the
  capabilities and clients can still call them. A SECOND deactivate clears it — `deactivateInner`
  has no already-inactive early return — but the operator has no reason to issue one, having been
  told it worked. Reachability is genuinely narrow: `capabilitiesChanged` is only populated when a
  plugin's advertisement differs across spawns, so the real-world trigger is a grant refresh or a
  crash across an `OPENAPI_BRIDGE_CONFIG` change. NOT fixed here because the safe fix is a
  held-set-aware wait and that is a change to the claim mechanism itself, which deserves its own
  review rather than a rider on this one. The original reasoning, unchanged: it runs from inside
  another plugin's claim, and queueing behind a SECOND plugin name from there is a deadlock the
  re-entrancy check cannot see (the held set is keyed by name and the operation waited on belongs to
  a different name). What bounds concurrency instead is that reconciliations are serialised against
  each other and both restart entry points are serialised by the startup claim. An operator
  `deactivate` racing a reconciliation of the SAME plugin is still theoretically interleavable. The
  safe fix, if one is wanted, is a held-set-aware wait — not naively wrapping the loop body.
- ~~**`runtimePaths`** (§4.2a) is a wider grant than this document originally claimed, and narrowing
  it is an unclaimed piece of work.~~ — **NARROWED.** `dist-ts/*` became `dist-ts/src/*`, and
  `node_modules/*` became the nine packages the child was measured to load. What is left of it is
  named in §4.2a and is not a rounding error: the nine packages are still readable by every tenant;
  a symlinked `node_modules` still forces its alias hop wide; **a store-linked `node_modules` (pnpm,
  `npm link`) is not narrowed at all** — it falls back to the grant this replaced, which is reported
  in `runtimeAliasSubtrees` rather than left to be discovered by a child that will not start; and
  four installed packages (`amqplib`, `axios`, `better-sqlite3`, `express`) are named by
  `dist-ts/src` files the child does not load today — if it ever does, it is refused them.
- **The sandbox child's pid is on the unauthenticated `/health` endpoint.** It is visible to anyone
  already on the box, but it is a new fact exposed to an anonymous prober. Dropping `pid` and
  keeping `{running, activePlugins}` would cost nothing operationally; keeping it is a decision the
  maintainer should make on purpose.
- ~~**A session server that connects to a transport BEFORE any plugin has registered its first tool
  can never receive one afterwards**~~ — **FIXED.** It was listed here as "pre-existing and
  unrelated to routing", and that understated it by about a factor of 40. A session that connects
  DURING an activation replays an `activeRegistrations` map the activating plugin is not in yet, so
  it connects having registered nothing of that plugin's kinds; `fanOutCaptured` reaches it moments
  later, the SDK throws, and the manager logs one warning and carries on — leaving that session
  silently degraded for its whole life. Routing widened the window from ~32 ms (a module import) to
  ~1.4 s (a child spawn plus `sandbox/activate`); measured, sessions attached anywhere inside it
  permanently answered `-32601 Method not found` for every kind the activating plugin was the sole
  provider of, and in the shipped set `prompts` is the only prompt provider and routes by default.
  The fix already existed in this branch on the wrong side of the boundary: `child-host.ts` primes
  all three kinds with a register-and-remove for exactly this SDK constraint. That mechanism now
  lives in `plugins/capability-priming.ts` and `attachSessionServer` calls it while the session is
  still disconnected. Bounded honestly: only kinds where the activating plugin is the SOLE provider
  were ever lost.

### Two pre-existing defects found while building this, and NOT fixed here

Neither is caused by the sandbox. Both are recorded because they were measured and would otherwise
be rediscovered.

- **Express 5 reports a FAILED bind through the listen callback.** `app.listen(port, host, cb)` does
  `once(cb)` and also `server.once('error', done)`, so an `EADDRINUSE` logs "HTTP transport
  listening", reports `started: true` and resolves the promise before `httpServer.on('error',
reject)` can fire. Measured with a holder process on the port: a completely healthy-looking boot,
  then `exit 0` with no listener. It should exit 1. The fix is to use `httpServer.once('listening',
…)` rather than express's callback, which changes boot semantics.
- **A server whose stdout/stderr READER has gone away does not exit on SIGTERM.** Destroy the
  parent's ends of the pipes, send SIGTERM, and the process spins for 30 s+ and needs SIGKILL.
  Reproduces identically with `MCPOD_SANDBOX_TIER=off`, so it is nothing to do with the sandbox —
  almost certainly EPIPE → uncaughtException → shutdown → log → EPIPE. It defeats the whole 10 s
  shutdown budget, and a dying log collector is a real scenario.
