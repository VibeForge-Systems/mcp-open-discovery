# MCP Open Discovery 3.0 — Public Launch Readiness Audit

> **Archived 2026-11-06.** Historical record, not maintained; it may not describe the current code.
> Its live content now lives in [Known limitations](../../SECURITY.md#known-limitations) and
> [Before the signature is checked](../../SECURITY.md#before-the-signature-is-checked) in
> SECURITY.md, in [PLUGIN_OPERATIONS.md](../PLUGIN_OPERATIONS.md), in
> [Bundle Layout](../PLUGIN_AUTHORING.md#bundle-layout) and
> [What The Installer Refuses](../PLUGIN_AUTHORING.md#what-the-installer-refuses) in
> PLUGIN_AUTHORING.md, in
> [Plugin archive expansion limits](../ENVIRONMENT_VARIABLES.md#plugin-archive-expansion-limits), in
> [Not provided](../TRANSPORT_ARCHITECTURE.md#not-provided), in
> [Tests that need a live service](../../CONTRIBUTING.md#tests-that-need-a-live-service), and in the
> [CHANGELOG's security entries](../../CHANGELOG.md#security). See the [archive index](README.md).
>
> **Reconciliation.** All nine P0 entries and all authentication findings were closed in the tree
> this record was archived from (2026-11). The record was not reconciled entry by entry: some
> entries without a `Status:` line were fixed and some were not, so read none of them as a
> statement about the current code. The statements of record for current behaviour are
> [SECURITY.md](../../SECURITY.md) and [docs/PLUGIN_SANDBOXING.md](../PLUGIN_SANDBOXING.md).

> **SNAPSHOT — July 2026. Not a live tracker, and not the state of the code you are reading.**
> This document records what an audit found at HEAD `5cfcfe9` in July 2026. Entries carry a
> `Status:` line only where a remediation round wrote one; the nine **P0-blocker** entries below
> carry none, so all nine read as open. At least three of them are not: the auth bypasses the
> verdict names are closed in the shipped code, with the evidence immediately under the verdict.
> The other six have not been reconciled here and are unknown rather than open. Do not read an
> un-annotated finding in this file as a present-day disclosure. The statements of record for what is and
> is not defended TODAY are `SECURITY.md` and `docs/PLUGIN_SANDBOXING.md`, both of which are kept
> against the code by suites on the merge bar. Last reconciled against the source: **2026-09-02**,
> and only for the three auth findings above.

_Forensic architectural + code audit for public GitHub release. Baseline: single-commit repo HEAD 5cfcfe9, v3.0.0-alpha.1._

## Verdict

**This paragraph is the July 2026 verdict and is preserved as written. It is not the state of the repository today** — see the snapshot notice above. As of 2026-09-02 the three auth bypasses it names are CLOSED in the shipped code, verified against the source rather than against a tracker:

- `oauth-bypass-mcp-mount` — `src/runtime/oauth.ts:288-311` matches the absolute path from `request.originalUrl` and no longer carries `'/'` in the skip set, with the reason in a comment at the site.
- `health-leaks-oauth-client-secret` — `buildHealthResponse` (`src/transports/core/transport-manager.ts:89-108`) builds the OAuth block from an explicit three-field allowlist and never assigns `config.oauth`.
- `oauth-dev-token-backdoor` — the `mcp_` branch is gated on `OAUTH_ALLOW_DEV_TOKENS` (`src/runtime/oauth.ts:243`), off by default and no longer keyed off `NODE_ENV`.

The original July verdict follows, unedited: _Not launch-ready as-is. 9 P0 blockers and 20 launch-blocking issues, including exploitable auth bypasses (OAuth skipped on /mcp, /health leaks the client secret, a dev-token admin backdoor), plugin-integrity bypasses, committed secrets, and a clean-clone build that crashes the server on start. None are architecturally fatal — the typed runtime + plugin model is sound; these are finishable defects._

## Summary

| Severity   | Count |
| ---------- | ----- |
| P0-blocker | 9     |
| P1-high    | 53    |
| P2-medium  | 33    |
| P3-low     | 15    |

The P1 count has grown from the original 37 as remediation rounds found new defects in the code they were fixing. Those are recorded as their own entries rather than folded into the finding that surfaced them, so that "37 findings, N resolved" never reads as progress it is not. Entries added after the baseline audit are marked in place.

5 findings were adversarially **refuted** (not real): lockfile-manifest-out-of-sync, docker-strips-plugin-dist, readme-quickstart-typecheck-breaks, amqp-enabled-default-no-broker, activate-alreadyactive-loads-but-cap-scan-only-on-active.

### Standing rule for this document

**No finding may be marked RESOLVED while its own Impact line still reproduces.** Where a fix closes part of a finding, the entry is NARROWED to what actually closed and a new entry is opened for the remainder — see `dist-hash-format-defects` (four → three) and `update-registers-new-before-removing-old-duplicate-name-on-install` (NARROWED). Where a RESOLVED entry's supporting prose is later found to be wrong, the correction is recorded **in that entry** rather than silently edited — see the round-5 corrections under `dist-hash-decompression-bomb`. Four consecutive rounds shipped security comments that overstated what the code did; this rule is the response to that, not a formality.

## Findings

### P0-blocker

#### `builtin-plugin-dist-missing-clean-build` — Built-in plugins have no dist/ after a clean clone + documented build, so the server crashes on startup

- **Category:** build-release | **Launch-blocking:** yes
- **Location:** `package.json:8`
- **Impact:** A user who follows README/QUICK_REFERENCE (`npm install` then `npm run build:ts` / `npm start`) gets a server that crashes at boot because the ten built-in plugins can't load. The core value proposition (built-in discovery tools) is entirely unavailable from the documented build path. This is the single most launch-breaking build gap.
- **Fix:** Add an aggregate `build:plugins` script that runs all ten `build:plugin:*` (or a loop over `plugins/src/*/tsconfig.json`), make `build` run it (e.g. `build: npm run build:ts && npm run build:plugins`), and document it. Alternatively change the loader/manifests to load built-ins from the `dist-ts/plugins/src/<name>/src/` output the main build already produces. Verify end-to-end that `git clean -fdx && npm install && npm run build && npm start` boots with all plugins active.

#### `typescript-undeclared-toolchain` — TypeScript compiler undeclared in manifest; every build/test/typecheck script depends on it transitively

- **Category:** dependency-supply-chain | **Launch-blocking:** yes
- **Location:** `package.json:8`
- **Impact:** `npx tsc` resolves only because typescript is hoisted through unrelated packages. Any dedupe/version change to mcp-types or @duplojs/zod-to-typescript silently changes or removes the compiler; a future `npm i typescript@x` conflict or removal of json-schema-to-zod breaks all builds. The pinned 5.5.4 is dictated by a third party, not the project — the project cannot control its own compiler version. First-run `npm install && npm run typecheck` (README Quick Start) is at the mercy of hoisting.
- **Fix:** Add `typescript` (pin the intended version, e.g. `"typescript": "5.5.4"` or a supported ^5.x) to devDependencies and regenerate the lockfile so it is a first-class, self-controlled dependency.

#### `quickref-untracked-plan-links` — QUICK_REFERENCE.md links three untracked internal roadmap docs (uncommitted edit) that point at a personal GitHub account and unpublished packages

- **Category:** docs-accuracy | **Launch-blocking:** yes
- **Location:** `docs/QUICK_REFERENCE.md:74`
- **Impact:** A public README-linked doc either ships broken links or sends readers to internal planning documents under a personal GitHub account and to packages that were never published — undermining the 'VibeForge Systems' branding and enterprise-quality claim at launch.
- **Fix:** Do not commit the Architecture Plans section. Revert the uncommitted docs/QUICK_REFERENCE.md:74-78 edit, and keep EDGE_RUNTIME_PLAN.md / CONTROL_PLANE_PLAN.md / REUSABLE_MCP_EDGE_LIBRARY_PLAN.md out of the public tree (add to .gitignore or move to a private planning repo). If any public roadmap is desired, rewrite it under the vibeforgesystems org with no personal-account references.
- **Status:** **RESOLVED.** The edit was never committed. None of the three planning documents is in this repository, and nothing in `docs/QUICK_REFERENCE.md` or `README.md` links to them.

#### `security-md-stale-broken-refs` — SECURITY.md is a stale internal go-public checklist with broken file references and no working disclosure channel

- **Category:** docs-accuracy | **Launch-blocking:** yes
- **Location:** `SECURITY.md:6`
- **Impact:** GitHub surfaces SECURITY.md as the security policy. Publishing this file gives no real reporting path, references nonexistent files (reads as abandoned), states a false safe-default claim, and publicly implies the repo has leaked credentials — all damaging to an enterprise launch.
- **Fix:** Replace SECURITY.md wholesale with a real vulnerability-disclosure policy: supported versions, a private reporting channel (security email or GitHub private advisory URL), and expected response SLA. Remove the internal checklist, broken file refs, and the false ZABBIX_PASSWORD placeholder claim.

#### `add-signing-key-self-trust-anchor` — Any MCP caller can inject a trusted signing key, defeating signature enforcement entirely

- **Category:** security | **Launch-blocking:** yes
- **Location:** `plugins/src/registry-tools/src/index.ts:178`
- **Impact:** The signed-plugin trust model is fully bypassable. Even with REQUIRE_SIGNATURES=true (the only fail-closed posture), an attacker who can call this tool adds their own public key, signs their own malicious plugin's dist.hash with the matching private key, and passes `verifySignatures`. Signature enforcement provides zero assurance because the trust anchor is caller-controllable. Arbitrary remote code load follows via install/update from URL.
- **Fix:** Remove `mcp_od_registry_add_signing_key` from the MCP-exposed tool surface, or gate it behind an out-of-band admin authorization that is not reachable by ordinary MCP clients (e.g. a signed bootstrap key, a config-file-only trust store, or an env-provisioned key list). Trust anchors must never be mutable through the same channel that consumes them.

#### `entry-path-escapes-hash-coverage` — manifest.entry has no containment check and can point outside the hash-verified dist/ directory

- **Category:** security | **Launch-blocking:** yes
- **Location:** `src/plugins/plugin-loader.ts:368`
- **Impact:** A manifest declaring `entry: "../evil.js"` (or any path outside dist/) executes an un-hashed, un-scanned, un-signed file while presenting a benign, correctly-hashed dist/. Because extraction of a zip can place arbitrary files outside dist/ (zip entries are extracted wholesale via AdmZip.extractAllTo, local-import.ts:71) and those files are not hash-covered, an attacker ships a signed/valid dist/ and an out-of-tree entry containing the real payload. All integrity, static-scan, and signature guarantees are bypassed.
- **Fix:** After resolving entryPath, assert it is contained within the plugin root AND within dist/ (e.g. `path.resolve(entryPath).startsWith(path.resolve(rootDir,'dist')+path.sep)`), reject `..` segments in manifest.entry, and require the entry file to be one of the hash-covered dist files.

#### `oauth-bypass-mcp-mount` — OAuth middleware is fully bypassed on /mcp due to mount-prefix stripping

- **Category:** security | **Launch-blocking:** yes
- **Location:** `src/runtime/oauth.ts:194`
- **Impact:** With OAUTH_ENABLED=true the entire MCP tool/resource surface (including plugin install-from-URL, credential retrieval, network scanning) is reachable unauthenticated. OAuth provides zero protection for its only intended endpoint. Anyone deploying with OAuth on believes they are protected but are not.
- **Fix:** Do not put '/' in the skip set (it collides with the stripped mount path). Either mount the middleware at app root and match absolute paths, or drop '/' and '/health' etc. from effectiveSkipPaths since those routes are outside the mcpPath mount. Add a regression test that a tokenless POST /mcp returns 401 when OAUTH_ENABLED=true.

#### `health-leaks-oauth-client-secret` — Unauthenticated /health endpoint leaks OAuth clientId and clientSecret

- **Category:** security | **Launch-blocking:** yes
- **Location:** `src/transports/core/transport-manager.ts:86`
- **Impact:** Any unauthenticated caller of GET /health retrieves the OAuth resource-server client secret and introspection endpoint, enabling token introspection abuse / impersonation of the resource server against the auth server.
- **Fix:** Build the health payload with an explicit allowlist of non-sensitive fields (e.g. `{ enabled: config.oauth.enabled, realm: config.oauth.realm }`), never spread or assign the whole config.oauth object. Also scrub getTransportStatus (transport-manager.ts:198).

#### `oauth-dev-token-backdoor` — mcp_ dev-token backdoor accepts any token as full-scope admin when NODE_ENV != production

- **Category:** security | **Launch-blocking:** yes
- **Location:** `src/runtime/oauth.ts:141`
- **Impact:** Trivial authentication bypass: a caller sends any token prefixed 'mcp_' and receives full mcp:read/mcp:tools/mcp:resources access. Combined with easy misconfiguration (introspection endpoint is optional/commented in .env.example), this is a wide-open admin path.
- **Fix:** Remove the dev-token branch entirely, or gate it behind an explicit opt-in env flag (e.g. OAUTH_ALLOW_DEV_TOKENS=true) that is off by default and loudly warns; never key security behavior off NODE_ENV alone. Fail closed (401) when OAuth is enabled but no introspection endpoint is configured.

### P1-high

#### `no-files-allowlist-junk-ships-on-publish` — No files allowlist / .npmignore: npm publish would ship .env.example, internal docs, testing, and committed dist-ts

- **Category:** build-release | **Launch-blocking:** no
- **Location:** `package.json:5`
- **Impact:** If this is ever `npm publish`ed (repository/homepage/bugs fields at package.json:54-70 suggest a public package), it ships a bloated tarball plus internal-only material. Even if publish isn't intended imminently, the absence of `private: true` means an accidental `npm publish` leaks internal docs and the `.env.example` credential-shaped values. Ambiguous packaging intent for a launch.
- **Fix:** Decide publish intent. If not a registry package, add `"private": true`. If it is, add a `files` allowlist (e.g. `["dist-ts/", "plugins/", "docs/mcp-od-marketplace/specs/schemas/", "README.md", "LICENSE", "NOTICE"]`), add `types`, and add a `prepublishOnly` build so the shipped `dist-ts` is freshly built rather than the committed copy.

#### `committed-dist-ts-304-files` — 304-file dist-ts/ build output is committed and not gitignored -> stale-artifact and diff-noise risk

- **Category:** build-release | **Launch-blocking:** no
- **Location:** `.gitignore:29`
- **Impact:** Repo bloat and a correctness footgun: reviewers/users may run the stale committed `dist-ts` rather than a fresh build, and PRs carry hundreds of generated-file diffs that obscure real changes. Contradicts the repo's own REPO_EXTRACTION_CHECKLIST guidance to rebuild rather than commit dist-ts. Standard practice for a public TS repo is to gitignore build output.
- **Fix:** Add `dist-ts/` to .gitignore, `git rm -r --cached dist-ts`, and ensure the documented flow builds it (build script + Docker builder already do). Keep the committed copy only if there is a deliberate reason (e.g. zero-build consumers), and if so document it and add a CI check that the committed output matches a fresh build.

#### `no-ci-workflows` — No CI whatsoever (.github/ absent) for an enterprise-quality public launch

- **Category:** build-release | **Launch-blocking:** no
- **Location:** `package.json:16`
- **Impact:** A public 'enterprise quality' repo with zero CI means the clean-clone build breakage (findings above) and any future regressions land unnoticed; external contributors get no PR validation. The build gaps in this audit would have been caught by a single `npm install && npm run build && npm test` CI job on a clean runner.
- **Fix:** Add a `.github/workflows/ci.yml` that on push/PR does `npm ci`, `npm run build`, `npm run build:plugins` (once it exists), `npm run typecheck:strict`, and `npm test` on a clean matrix (Node 24), plus a Docker build job. This alone surfaces the two P0 build gaps.

#### `no-linter-formatter-config` — No linter or formatter configured for an 'enterprise quality' TypeScript codebase

- **Category:** code-quality | **Launch-blocking:** no
- **Location:** `package.json:6`
- **Impact:** An enterprise-quality public repo with no linting has no automated guard against unused vars, unsafe patterns, floating promises, or style drift. Contributors have no `npm run lint`. Combined with the non-strict core tsconfig (strict:false) and no CI, nothing enforces code hygiene. This is the single biggest code-quality gap for a public launch that claims enterprise quality.
- **Fix:** Add eslint (with @typescript-eslint, and ideally eslint-plugin-import + no-floating-promises via typed linting) and prettier as devDependencies, commit an eslint.config.js + .prettierrc, add `lint`/`format:check` npm scripts, and gate them in CI. Enforce `no-explicit-any`/`no-restricted-syntax` for the cast patterns noted below.

#### `http-transport-console-stdout-logging` — HTTP transport logs to stdout via console.log, corrupting the stdio JSON-RPC stream

- **Category:** code-quality | **Launch-blocking:** no
- **Location:** `src/transports/core/streamable-http-transport.ts:34`
- **Impact:** Inconsistent logging pattern with a real correctness hazard: when stdio and http transports run together, HTTP info/debug lines emitted to stdout interleave with and corrupt the stdio MCP protocol stream, breaking stdio clients. Also fragments the logging story an enterprise reviewer expects to be uniform.
- **Fix:** Delete the local log() in streamable-http-transport.ts and use `createLogger('HTTP')` from src/utils/logger.ts (which is stderr-only). Same for the raw console.warn calls in src/plugins/plugin-loader.ts:202,267 — route them through the shared logger.

#### `zip-dist-hash-empty-on-wrapped-archive` — computeDistHashFromZip returns the empty-set hash for archives with a top-level directory prefix, bypassing integrity

- **Category:** correctness | **Launch-blocking:** yes
- **Location:** `src/plugins/integrity/hash-utils.ts:74`
- **Impact:** The zip-level integrity gate is defeated for any archive that wraps its contents in a top-level folder — a normal, common zip layout. An attacker declares dist.hash = the empty-set sha256 and ships arbitrary code under `<root>/dist/`; local-import accepts it. (A second dist-hash check runs at activate time over the extracted dir and would catch content mismatch there, but the install path stores the bundle and the two checks are silently inconsistent, and any code path that trusts the local-import result alone is exposed.)
- **Fix:** Make computeDistHashFromZip aware of the rootPrefix (hash entries under `${rootPrefix}/dist/`), or normalize the archive to a canonical no-prefix layout before hashing. Additionally, treat an empty hashed-file set as an error rather than producing the empty-string digest.

#### `parseint-nan-unguarded-config` — All numeric env config uses Number.parseInt/parseFloat with no NaN guard, silently producing NaN config values

- **Category:** correctness | **Launch-blocking:** no
- **Location:** `src/server.ts:62`
- **Impact:** A malformed numeric env var (typo, empty-after-trim, non-numeric) yields NaN which propagates silently. port=NaN passed to app.listen (streamable-http-transport.ts:319) causes Node to bind an OS-assigned random port (listen(NaN) coerces to 0) so the server comes up on an unpredictable port and the hardcoded healthcheck on 6270 fails. amqp.reconnectDelay=NaN passes validateAmqpConfig (the `< 1000` check is false for NaN, amqp-utils.ts:113) then setTimeout(fn, NaN) fires immediately, producing a tight reconnect loop. recoveryBackoffMultiplier=NaN makes recoveryDelay NaN -> setTimeout(NaN) busy-loop recovery.
- **Fix:** Add a parseIntOr(envValue, default) helper that rejects NaN and falls back to the documented default (and clamps port to 1-65535). Apply to every numeric env field in createAppConfig. Have validateAmqpConfig also reject NaN (Number.isFinite checks) instead of only `< threshold` comparisons.

#### `amqp-connection-leak-on-reconnect` — AMQP reconnect creates a new connection without closing the old one; leaks connections and self-deadlocks on the exclusive queue

- **Category:** correctness | **Launch-blocking:** no
- **Location:** `src/transports/amqp/amqp-server-transport.ts:313`
- **Impact:** On a channel error where the old connection survives, the new connect() calls assertQueue for the identically-named exclusive queue which the still-alive old connection owns -> RESOURCE_LOCKED (406) -> connect() throws -> caught at 317 -> scheduleReconnect again, looping while orphaning the previous amqplib connection object each attempt (unbounded fd/socket + broker-side connection leak until maxReconnectAttempts, default 10, then the transport gives up).
- **Fix:** In connect() (or before scheduleReconnect fires), best-effort close the existing this.channel/this.connection (with try/catch) before creating new ones. Consider regenerating sessionId per reconnect so the exclusive queue name differs, or use a non-exclusive queue.

#### `amqp-notification-self-loopback` — Server consumes its own outbound notifications: queue bound to mcp.notification.# while server publishes mcp.notification.* to the same exchange

- **Category:** correctness | **Launch-blocking:** no
- **Location:** `src/transports/amqp/amqp-server-transport.ts:198`
- **Impact:** Every server-initiated notification (e.g. notifications/tools/list_changed from plugin activate/deactivate, and every log notification via logAndNotify -> sendViaAmqp) is delivered back to the server as an inbound message the McpServer must parse/route. Best case wasted round-trips; realistically the server processes notification frames it never should receive, and multiple server instances on one exchange cross-consume each other's notifications and requests. Notification volume is proportional to log traffic, so this scales with activity.
- **Fix:** Do not bind the consumer queue to mcp.notification.# on the outbound exchange; server-originated notifications should be published to a separate exchange/routing space that the server's own request queue does not subscribe to, or exclude self-published messages (e.g. by a producer id header check on consume).

#### `amqp-routing-store-id-collision` — AMQP routing-info store keyed by raw JSON-RPC id collides across concurrent clients, misrouting responses

- **Category:** correctness | **Launch-blocking:** no
- **Location:** `src/transports/amqp/amqp-server-transport.ts:233`
- **Impact:** Under concurrent AMQP clients using overlapping request ids, the second request's routing info overwrites the first's; the first client's response is either sent to the wrong client's replyTo/correlationId or the entry is consumed by the wrong response. Cross-client response leakage / lost responses in any multi-client AMQP deployment.
- **Fix:** Key routingInfoStore by a globally-unique key (e.g. correlationId, or `${replyTo}:${id}`) rather than the bare JSON-RPC id, and correlate responses back using that same composite key.

#### `shutdown-hang-no-timeout-http-close` — Graceful shutdown can hang forever: HTTP server.close() awaited with no timeout and no connection teardown; stdio transport never closed

- **Category:** correctness | **Launch-blocking:** yes
- **Location:** `src/transports/core/streamable-http-transport.ts:337`
- **Impact:** On SIGTERM with any active SSE/keep-alive HTTP client, `server.close()`'s callback never fires -> `await stopStreamableHttpTransport` never resolves -> shutdown() never reaches process.exit -> the process hangs until the orchestrator SIGKILLs it (Docker/K8s 10s grace then hard kill). stdio deployments also rely solely on process.exit since the stdio transport is never closed.
- **Fix:** In stopStreamableHttpTransport, iterate `runtime.sessions` and close each transport, call `runtime.server.closeAllConnections()` (Node 18.2+), and wrap server.close() in a Promise.race with a bounded timeout. Add an overall shutdown watchdog timeout in installProcessHandlers.shutdown that force-exits after N seconds. Close managed.stdioTransport in stopConfiguredTransports.

#### `shutdown-exitcode-corruption-amqp-close-throws` — Clean SIGTERM exits with code 1 when AMQP channel/connection close() throws on an already-dead broker

- **Category:** correctness | **Launch-blocking:** no
- **Location:** `src/transports/amqp/amqp-server-transport.ts:149`
- **Impact:** A perfectly normal shutdown where the AMQP broker went away first (very common: broker and server torn down together in compose/K8s) results in a non-zero exit code, which orchestrators and CI interpret as a crash/failure. Confuses restart policies and health signals.
- **Fix:** Wrap channel.close() and connection.close() in individual try/catch (best-effort) inside AmqpServerTransport.close(), or have NativeAmqpRuntimeAdapter.stop() catch and log. Shutdown teardown failures should not change the exit code of an intentional shutdown.

#### `http-stateless-transport-leak` — Stateless HTTP request path leaks a connected transport per request (never closed) and forges a stale-protocol initialize

- **Category:** correctness | **Launch-blocking:** no
- **Location:** `src/transports/core/streamable-http-transport.ts:168`
- **Impact:** Every non-session, non-initialize JSON-RPC POST to /mcp (the BACKWARD_COMPATIBILITY stateless path) creates and connects a StreamableHTTPServerTransport that is never closed -> steady memory/handle growth under stateless clients (a documented supported mode). Also each connect() rebinds the shared McpServer's transport (see shared-server finding). Denial-of-service via unbounded transport accumulation from unauthenticated-shaped stateless calls.
- **Fix:** close() the throwaway transport in a finally after handling the stateless request. Reconsider the forged-initialize design; at minimum negotiate a current protocolVersion. Prefer per-session-or-reject over silently creating disposable connected transports.

#### `types-node-undeclared` — @types/node undeclared but required by tsconfig; resolved only via @types/amqplib transitive wildcard

- **Category:** dependency-supply-chain | **Launch-blocking:** no
- **Location:** `package.json:76`
- **Impact:** Type-checking / build depends on an undeclared, unpinned (`*`) transitive @types/node. A new @types/node major (e.g. type changes for a future Node) can break the build with no manifest change. @types/amqplib sitting in production dependencies also ships dev-only type packages to consumers of the published package.
- **Fix:** Add `@types/node` to devDependencies pinned to the target Node major (e.g. `^24` matching the Docker runtime). Move `@types/amqplib` from dependencies to devDependencies.

#### `docker-no-lockfile-install` — Docker image builds with `npm install` and no lockfile — non-reproducible, unpinned image builds

- **Category:** dependency-supply-chain | **Launch-blocking:** no
- **Location:** `docker/Dockerfile:5`
- **Impact:** Every image build can pull different transitive versions (including a different typescript, a different @types/node major, or a compromised/yanked transitive), so the published Docker image is not reproducible and not auditable — a supply-chain integrity gap for a public enterprise release.
- **Fix:** COPY both package.json and package-lock.json, then `RUN npm ci` (requires a correct, in-sync lockfile — see lockfile-manifest-out-of-sync). This pins the entire tree by integrity hash.

#### `typescript-only-transitive-via-mcp-types` — TypeScript compiler is not a declared dependency; it is pulled in only transitively through the prod dep mcp-types

- **Category:** dependency-supply-chain | **Launch-blocking:** no
- **Location:** `package.json:74`
- **Impact:** Fragile, non-obvious build toolchain: the pinned compiler version is an implementation detail of an unrelated runtime library. A future `mcp-types` release that drops or upgrades `@duplojs/zod-to-typescript` breaks all builds/tests/deploys with a confusing 'tsc not found' or a surprise compiler-version behavior change. Not a today-blocker (it resolves), but a latent supply-chain trap unacceptable for an 'enterprise quality' release.
- **Fix:** Declare `typescript` explicitly in devDependencies pinned to the intended version (e.g. `~5.5.4` or a chosen 5.x), and consider whether `mcp-types` (which drags a full compiler into the prod tree) belongs in dependencies at all.

#### `keycloak-hardcoded-client-secret` — Real OAuth client secret committed in Keycloak realm JSON

- **Category:** docker-deploy | **Launch-blocking:** yes
- **Location:** `docker/keycloak-realm.json:30`
- **Impact:** Anyone cloning the public repo obtains a working client secret for the shipped OAuth lab. Any deployment that imports this realm as-is (the compose `oauth` profile mounts it at docker/compose.yml:91) authenticates a confidential client with a publicly-known secret, defeating client authentication. It is also a real credential that will live forever in git history.
- **Fix:** Replace the literal secret with a placeholder (e.g. `${CLIENT_SECRET}` substitution or `change_me`) and generate a real one at import/first-boot. Document that operators must rotate it. Since it is already committed, treat it as burned and never reuse this value.
- **Status:** **RESOLVED.** `docker/keycloak-realm.json` takes the client secret from `${MCP_OAUTH_CLIENT_SECRET}` and the realm user's password from `${MCP_REALM_USER_PASSWORD}`; no literal credential remains in the realm files. The burned value was removed from the tree in May 2026 and from the repository's history before it was published, so it cannot be recovered from a clone. A Keycloak that imported the original realm keeps that secret in its own database until it is regenerated there: re-importing the corrected file does not replace it.

#### `weak-default-creds-compose-keycloak` — Weak/default credentials as shipped defaults across compose and realm files

- **Category:** docker-deploy | **Launch-blocking:** yes
- **Location:** `docker/compose.yml:34`
- **Impact:** Every credential resolves to a working weak default when `docker compose up` is run with no .env overrides, and each service is bound to the host. A developer following the README who runs the stack exposes admin/admin Keycloak and mcp/discovery RabbitMQ on their host/LAN. For a public 'enterprise quality' launch this is the out-of-the-box posture reviewers will see first.
- **Fix:** Require credentials via env with no working defaults (fail-fast if unset) for anything host-published, or clearly gate the whole stack as 'LOCAL LAB ONLY — not for exposure' in bold in README and bind published ports to 127.0.0.1. At minimum remove `admin/admin` and the change_me secret defaults.

#### `zabbix-agent-privileged-dockersock` — Default-shipped zabbix-agent runs privileged, pid:host, mounts docker.sock and host /proc /sys /dev

- **Category:** docker-deploy | **Launch-blocking:** yes
- **Location:** `docker/compose.yml:285`
- **Impact:** A privileged container with the host Docker socket and host PID namespace is effectively host-root: any compromise of the zabbix-agent (or its lab image) escalates to full host control. Shipping this in the default public compose file (under the `zabbix` profile, but present in the canonical stack README points users to) is a serious security anti-pattern reviewers will flag immediately.
- **Fix:** Drop `privileged: true`, `pid: host`, and the docker.sock mount unless a specific monitored metric requires them; scope to read-only bind mounts of only what's needed. Move this heavy lab agent to a clearly-separated `*.lab.yml` override with a warning, not the primary compose.yml.

#### `no-lockfile-npm-install` — Docker build copies package.json only and runs npm install — non-reproducible images

- **Category:** docker-deploy | **Launch-blocking:** no
- **Location:** `docker/Dockerfile:17`
- **Impact:** Every image build resolves dependency versions afresh from the registry, so two builds of the same commit can ship different dependency (and compiler) versions. This breaks reproducibility and supply-chain integrity guarantees expected of an enterprise release, and means a transitive upstream change can silently alter or break the published image.
- **Fix:** `COPY package.json package-lock.json ./` and `RUN npm ci` in the builder stage. Ensure typescript and @types/node are declared in package.json so the lockfile pins them (per known findings).

#### `env-doc-vars-never-read` — ENVIRONMENT_VARIABLES.md documents env vars that are never read by any code (DEBUG_REGISTRY, PLUGIN_TRUSTED_KEY_IDS)

- **Category:** docs-accuracy | **Launch-blocking:** no
- **Location:** `docs/ENVIRONMENT_VARIABLES.md:165`
- **Impact:** Operators who set DEBUG_REGISTRY, PLUGIN_TRUSTED_KEY_IDS, or STRICT_SBOM expecting the documented behavior get silent no-ops. For PLUGIN_TRUSTED_KEY_IDS this is security-relevant: the doc implies configurable trust anchors that the runtime does not honor.
- **Fix:** Either implement the reads or remove these vars from ENVIRONMENT_VARIABLES.md (and .env.example). For STRICT_SBOM, clarify it is display-only / not enforced. Cross-check the full env list in the doc against actual `process.env` reads in src/ and plugins/src/.

#### `plugin-deactivate-no-op-on-connected-clients` — deactivate and uninstall do not remove tools from already-connected sessions

- **Status:** **RESOLVED** in PR #23 (`fix/unregister-tools-on-deactivate`). The prescribed fix was implemented as written: `applyCapturedRegistrations` now keeps the `RegisteredTool`/`RegisteredResource`/`RegisteredPrompt` handles per server and `.remove()` is called on deactivate and uninstall. A registration that hands back no removal handle is now reported as a failure rather than silently counted as removed. Guarded by `testing/test_plugin_deactivate_unregisters.js`, which asserts removal against real MCP clients over InMemoryTransport (including a session that attaches mid-fan-out, and resources sharing a name across URIs) rather than by inspecting server internals. That test ran nowhere until it was wired into `test:policy` alongside the adm-zip 0.6.0 bump — the regression could have returned unnoticed in the interim.
- **Category:** correctness / security | **Launch-blocking:** no
- **Location:** `src/plugins/plugin-manager.ts` (`unregisterCapturedFrom`), `src/plugins/plugin-loader.ts` (`applyCapturedRegistrations`)
- **Impact:** `McpServer` exposes no `unregisterTool` / `unregisterResource` / `unregisterPrompt`; the SDK's only removal path is the `RegisteredTool` handle returned by `registerTool`, which `applyCapturedRegistrations` discards. Every branch of the unregister loop is therefore skipped, so `mcp_od_registry_deactivate` and `uninstall` leave a plugin's tools registered and callable on the template and on every live session until each client reconnects. `uninstall` additionally deletes the extracted plugin files while the handler closures remain live. Both are treated as security controls.
- **Fix:** capture the `RegisteredTool` (and resource/prompt) handles in `applyCapturedRegistrations`, store them per server alongside `activeRegistrations`, and call `.remove()` on deactivate. Predates the per-session server work and is unchanged by it.

#### `stateless-post-rebuilds-server` — every session-less POST constructs a full server

- **Category:** performance | **Launch-blocking:** no
- **Location:** `src/transports/core/streamable-http-transport.ts` (stateless branch)
- **Impact:** per-connection servers are required — one `McpServer` may bind to exactly one transport — so the stateless one-shot path now builds a server and replays every active plugin registration (~79 tools plus resources and prompts) on each request, where it previously reused the shared instance. Correct, but materially more work per stateless call.
- **Fix:** pool and reuse servers for the stateless path, or keep a small ready set, provided each in-flight request still holds its own.

#### `extraction-journal-docs-public` — Internal extraction/migration work-logs are linked from the public README as canonical documentation and disclose possibly-unfixed bugs and lab credentials

- **Category:** docs-accuracy | **Launch-blocking:** no
- **Location:** `README.md:144`
- **Impact:** Public readers of an 'enterprise quality' launch see internal migration journals that read as unfinished, expose lab credentials, and publicly enumerate runtime bugs (which may or may not be fixed) — a poor first impression and a possible bug-admission surface.
- **Fix:** Remove the three extraction-journal links from README.md:144-146 and move those docs out of the public tree (or rewrite as concise user-facing docs). Verify the two runtime bugs in TESTING_MIGRATION_DECISION.md:161-167 are actually fixed before any related claim ships.

#### `readme-launch-stale-future-tense` — README uses pre-publication future-tense placeholders ('will publish', 'Planned source repository') and mid-migration framing

- **Category:** docs-accuracy | **Launch-blocking:** yes
- **Location:** `README.md:5`
- **Impact:** The very first content a visitor reads on the public repo contradicts the fact that the repo is now published, and frames the product as mid-migration rather than a finished release — directly undercutting the enterprise-quality launch positioning.
- **Fix:** Flip README.md:5 and :8 to present tense ('is the canonical home' / 'Source repository:'). Remove or soften mid-migration language (README.md:12, :81, :157-166) so the README reads as a shipped 3.0 product rather than an in-progress extraction.

#### `missing-community-metadata` — No CONTRIBUTING, CODE_OF_CONDUCT, CHANGELOG, or .github/ — standard files a public enterprise repo needs

- **Category:** docs-accuracy | **Launch-blocking:** no
- **Location:** `README.md:134`
- **Impact:** A public repo announced as enterprise-quality with no contribution guide, no code of conduct, no changelog, and no issue templates signals an immature project and gives contributors no path to engage or report issues properly.
- **Fix:** Add CONTRIBUTING.md, CODE_OF_CONDUCT.md, CHANGELOG.md (seeded with 3.0.0-alpha.1), and a .github/ with issue/PR templates (and ideally a CI workflow). Link CONTRIBUTING and CHANGELOG from the README.

#### `security-md-no-disclosure-contact` — SECURITY.md has no working vulnerability-disclosure contact

- **Category:** licensing | **Launch-blocking:** yes
- **Location:** `SECURITY.md:42`
- **Impact:** A public repo with no actionable security-reporting channel means researchers cannot responsibly disclose vulnerabilities in a networked discovery server that handles credentials; GitHub also flags repos whose SECURITY.md lacks a contact. This is a core OSS-launch legal/governance artifact.
- **Fix:** Replace SECURITY.md with a real policy: a concrete disclosure channel (a monitored email address and/or 'Report a vulnerability' via GitHub Private Security Advisories), a supported-versions table, and expected response SLA. Remove the internal pre-publish checklist content.

#### `payload-signature-caller-supplied-key` — Payload signature verification uses a caller-supplied public key, so payloadSignatureVerified is meaningless

- **Category:** security | **Launch-blocking:** no
- **Location:** `src/plugins/plugin-manager.ts:248`
- **Impact:** `payloadSignatureVerified: true` proves only that the attacker's own key signed the attacker's own bundle — it is security theater. Operators or downstream logic that treat this flag as a trust signal are misled into believing a payload was verified against a trusted authority.
- **Fix:** Verify payload signatures only against keys resolved from the trusted-key store (getTrustedSigningKey), not against a key supplied in the same install request. Drop the caller-supplied publicKey path or clearly label its result as unverified/self-attested.

#### `signature-enforcement-unusable-when-enabled` — REQUIRE_SIGNATURES=true bricks all installs out-of-the-box because the trusted-key store is empty by default

- **Category:** security | **Launch-blocking:** no
- **Location:** `src/plugins/db/plugin-db.ts:70`
- **Impact:** The enterprise signed-plugin story is inert by default (advisory-only, signature_verified persisted as 0) and self-defeating when turned on: enabling enforcement without also provisioning VIBEFORGE_PUBLIC_KEY_PEM and signing the 10 built-in plugins causes startup bootstrap to throw on the first built-in install. There is no working, documented signed-install configuration.
- **Fix:** Ship a real default trust anchor (or exempt is_builtin plugins from signature enforcement), and add a first-run check that REQUIRE_SIGNATURES=true has at least one trusted key. Sign the built-in plugins as part of the build so enforcement is usable.

#### `committed-keycloak-client-secret` — Keycloak client secret and user passwords committed in docker/keycloak-realm.json

- **Category:** security | **Launch-blocking:** yes
- **Location:** `docker/keycloak-realm.json:30`
- **Impact:** These are lab/demo realm imports, but publishing them (a) bakes a fixed, publicly-known client secret into the default OAuth stack so any deployment reusing this realm has a guessable secret, and (b) exposes an internal ServiceNow tenant hostname. If this secret was ever used against a live auth server it is now burned.
- **Fix:** Replace committed secret/password values with placeholders (e.g. ${OAUTH_CLIENT_SECRET}) resolved from env at import time, or clearly mark the realm as ephemeral-lab-only and generate the secret at container start. Remove the internal ServiceNow redirectUri. Rotate the secret if it was ever real.
- **Status:** **RESOLVED** together with `keycloak-hardcoded-client-secret` and `keycloak-realm-realorg-redirect`: secret and passwords are env-substituted, and the ServiceNow redirect URI is gone. Both were removed from history as well as from the tree before publication.

#### `credentials-aes-cbc-no-mac` — Credentials plugin uses AES-256-CBC without authentication (no MAC/GCM) and world-readable key file

- **Category:** security | **Launch-blocking:** no
- **Location:** `plugins/src/credentials/src/store.ts:46`
- **Impact:** CBC-without-MAC permits padding-oracle/bit-flipping tampering of stored credentials; the on-disk key has no filesystem protection so any local user or a path-traversal read discloses it. The get tool then hands full plaintext secrets to any MCP caller (and, given the OAuth bypass above, potentially unauthenticated callers).
- **Fix:** Switch to AES-256-GCM (authenticated) and store the auth tag; write the key file, store, and audit log with mode 0600 (fs.writeFileSync(..., { mode: 0o600 })) and chmod the data dir 0700. Consider not returning raw secrets in tool responses by default.

#### `memory-cmdb-regex-injection-redos` — memory-cmdb query builds a RegExp from unvalidated user pattern (ReDoS / regex injection)

- **Category:** security | **Launch-blocking:** no
- **Location:** `plugins/src/memory-cmdb/src/store.ts:242`
- **Impact:** A single crafted query pattern can pin a CPU core and hang the server (denial of service). Because the RegExp is caller-controlled it is also a regex-injection primitive.
- **Fix:** Escape regex metacharacters in the user input and only translate the glob `*` yourself, or use a non-regex glob matcher. Cap pattern length and consider running matching with a bounded-time engine (e.g. re2) or a manual substring/glob implementation.

#### `memory-cmdb-arbitrary-file-read` — migrate_from_filesystem reads and parses an arbitrary caller-supplied file path

- **Category:** security | **Launch-blocking:** no
- **Location:** `plugins/src/memory-cmdb/src/store.ts:314`
- **Impact:** An MCP caller can read any JSON-parseable file on the host (e.g. ../../data/mcp_creds_store.json, /etc/*, other users' files) into memory, then read it back via mcp_od_memory_get — arbitrary local file disclosure / path traversal.
- **Fix:** Confine oldDataPath under a fixed data directory: resolve it and verify the resolved path starts with the allowed base dir; reject absolute paths and `..` segments. Better, drop the free-path parameter and migrate only from the known default location.

#### `zip-slip-plugin-extract` — Plugin/marketplace zip extraction is vulnerable to path traversal (zip-slip)

- **Status:** **RESOLVED — FOR ENTRY-NAME TRAVERSAL ONLY.** Scope is stated narrowly on purpose. What is closed: an archive ENTRY NAME that traverses (`../../evil.js`), is absolute (`/etc/passwd`), is drive-absolute or drive-RELATIVE (`C:/x`, `C:evil.js`), uses a backslash separator, or is empty. `assertSafeZipEntry` rejects all of those before extraction. The added hole found during the adm-zip 0.6.0 bump: the guard used to fold `\` to `/` purely to run its traversal check and then discard the folded form, so `dist\index.js` was ALLOWED — and because the dist-hash marker `/(?:^|\/)dist\//` matches the RAW name while adm-zip's `Utils.canonical` folds `\` to `/` at extraction, an archive carrying both `dist/index.js` and `dist\index.js` hashed byte-identically to the benign one yet extracted the attacker's bytes over `<root>/dist/index.js` (last entry wins under `overwrite=true`). That is a full integrity bypass with a valid signature: reproduced end to end, then closed by rejecting any literal backslash, plus any `X:`-prefixed name and the empty name. Verified against all 11 committed built-in archives — 7,080 entries, none affected. Guarded by `testing/test_plugin_security.js`. **Round 5 found the same bypass through a THIRD spelling** — `DIST/index.js` versus `dist/index.js`, which is hash-invisible for the same reason and collides on a case-insensitive filesystem. Closed the same way (reject, never rewrite) and filed as `dist-marker-case-collision`. The containment probe in that suite was also re-nested: it extracted into `<parent>/root` while its fixture traverses `../../`, so the escape landed in the GRANDPARENT, which `readdirSync(parent)` never enumerated — the probe was unfalsifiable for the fixture it was paired with.
- **NOT closed by this finding:** the Impact line below says "arbitrary file write on the host", and that outcome remained ACHIEVABLE by a different route long after this entry was marked resolved — through the MANIFEST rather than through entry names. See `install-dir-traversal-via-manifest-name` below, which is where that half is tracked. One finding's status must not be read as vouching for a different hole; this entry covers entry names and nothing else.
- **Category:** security | **Launch-blocking:** no
- **Location:** `src/plugins/marketplace/local-import.ts:71`
- **Impact:** An attacker who can call mcp_od_store_install / mcp_od_registry_install with a crafted zip (or URL) can write files outside the temp extraction root — arbitrary file write on the host, potentially overwriting code that later executes.
- **Fix:** Before extraction, validate every entry: reject entries whose normalized join escapes tempRoot (path.resolve(tempRoot, entryName).startsWith(tempRoot + path.sep)); reject absolute paths and `..`. Extract entries individually with this guard rather than extractAllTo, or upgrade/replace adm-zip with a hardened extractor.

#### `install-dir-traversal-via-manifest-name` — The plugin install directory is built from an unvalidated manifest.name/version, so a benign-looking archive writes anywhere on the host

- **Status:** **RESOLVED.** Closed by validating manifest identity at the single choke point where untrusted bytes become a manifest object (`importPluginFromDirectory` and `importPluginFromFile` in `src/plugins/marketplace/local-import.ts`, both immediately after the `manifestVersion` check), plus a containment assert at both filesystem sinks (`assertContainedIn` on the install target in `plugin-manager.install()`, and on the builtin-source lookup in `findBuiltinPluginRoot`). New module `src/plugins/manifest-identity.ts` is the one definition of the id, imported by `plugin-manager.ts` and `plugin-registry.ts` so the two id constructions cannot drift. Constraints mirror the published schema (`^[a-z0-9-_]+$` / max 100; `^\d+\.\d+\.\d+(-[0-9A-Za-z-.]+)?$` / max 64) and an anti-drift test asserts code and schema agree.
- **Evidence (reproduced before the fix, on the branch build):** a zip whose entry names are ALL benign — passing every `assertSafeZipEntry` check — carrying `manifest.name = "../../VICTIM/pwned"` and a dist hash that genuinely matches, installed with **no error**, returned `pluginId: "../../VICTIM/pwned@1.0.0"`, wrote `dist/index.js` and `mcp-plugin.json` into `<pluginsRoot>/../../VICTIM/pwned@1.0.0/`, left `plugins/.installed/` EMPTY, and recorded a `plugins` row keyed on the traversing id. After the fix the same archive is rejected with `Invalid plugin manifest name: "../../VICTIM/pwned"`, no `VICTIM` directory exists, and `getAllPlugins()` is empty — the containment assert sits before `insertPlugin`, so a rejected install leaves no row. `manifest.version` alone is equally sufficient (it pops the trailing `@version` component); both halves are covered.
- **Why it was reachable without a signature:** `requireSignatures` is false for a local-file source unless `REQUIRE_SIGNATURES`/`PLUGIN_REQUIRE_SIGNED` is set — only URL sources are fail-closed — and `source` on both `mcp_od_registry_install` and `mcp_od_store_install` is an unvalidated `z.string()`.
- **Category:** security | **Launch-blocking:** no
- **Location:** `src/plugins/plugin-manager.ts` (`pluginId`, `install` install-target join, `findBuiltinPluginRoot`); `src/plugins/marketplace/local-import.ts`
- **Impact:** Arbitrary file write outside `plugins/.installed` by any caller who can reach an install tool, with no signature required and every zip-slip entry-name check passing. `findBuiltinPluginRoot` was the read-side twin: it joined an unvalidated name onto `plugins/src` and whatever it returned became the directory `loadAndRegisterPlugin` executes code from.
- **Guarded by:** `testing/test_manifest_identity.js` (in `npm run test:policy`) — the end-to-end exploit, a non-regression table over all 11 committed builtins on both the source and archive sides, the code/schema anti-drift check, a rejection-vector table, and containment unit tests.
- **Residual:** `copyDirectory` writes through a pre-existing symlink at `plugins/.installed/<id>`, since `path.resolve` does not resolve symlinks. Not creatable by a plugin archive (`copyDirectory` reads each entry's kind with `lstat` and throws `SYMLINK_IN_BUNDLE` on a link, so an archive carrying one is refused outright; at the time of this audit it instead dropped such entries silently, via an `isFile`/`isDirectory` type filter), so it requires prior local filesystem write — already game over.

#### `dist-hash-decompression-bomb` — an unauthenticated plugin bundle expanded without bound at three sinks: hashing, extraction, and the manifest read

- **Status:** **RESOLVED.** Note the history, because the first fix was wrong in an instructive way and this entry carried a RESOLVED status while its own Impact line was still achievable.
  - **Round 1 (insufficient).** Added declared-size limits in `src/plugins/integrity/archive-limits.ts` — `assertArchiveWithinLimits` reading `entry.header.size` from the central directory, plus a post-`getData()` `assertEntryWithinLimits`. It rested on the premise that adm-zip 0.6.0 caps inflate output at the declared size. **That premise is false at the one value that matters.** `node_modules/adm-zip/methods/inflater.js:5` reads `version >= 15 && expectedLength > 0 ? { maxOutputLength: expectedLength } : {}` — an entry declaring **0** gets `{}` and inflates UNBOUNDED. So a bomb declared 0 sailed past the cheap pass, `getData()` materialised the whole payload, and `assertEntryWithinLimits` could only object to a Buffer that already existed.
  - **Round 2 (the fix).** The bound is now OURS and is enforced by zlib **before it can allocate more than the limit**. `readEntryBounded` / `createArchiveBudget` in `archive-limits.ts` take the entry's raw compressed bytes (`getCompressedData()`, a zero-copy view whose length `Buffer.slice` clamps to the real archive — the one length an attacker cannot inflate) and pass **our** remaining budget as `maxOutputLength`. `entry.header.size` is never read on the path. The cumulative total is pushed DOWN into each entry's bound rather than summed afterwards, so no arrangement of per-entry sizes can exceed it. `assertArchiveWithinLimits` is kept and DEMOTED in the code to a cheap fast path; `assertEntryWithinLimits` is deleted.
  - **Round 5 (three corrections to the above, all prose or scope, none reopening the finding).**
    1. _"Before the output buffer is allocated" was false and is now corrected in the code and here._ `zlibBufferSync` accumulates output chunks and throws once their running total passes `maxOutputLength`, so up to `limit` bytes **are** allocated. What is prevented is _exceeding_ the limit, not allocating at all — which is exactly why the per-entry cap has to be a number a host can survive rather than merely "smaller than the bomb".
    2. _The quoted memory figures were derived, not measured, and were low by a factor of two._ Measured peak RSS driving a max-budget hostile archive through the real import path, varying only the per-entry cap: 10 MiB → 120,868 KB; 30 MiB → 194,572 KB; **64 MiB (default) → 262,052 KB**. Peak scales with the per-entry cap and is flat in the entry count (60 MiB ×4 and ×10 both ≈258 MB), confirming the one-entry-live bound. `scripts/install_ubuntu.sh` now sets `MemoryMax=1G` against that measured 262 MB.
    3. _`PLUGIN_MAX_ARCHIVE_TOTAL_BYTES` bounded 2× what it documented._ One import inflated every `dist/` entry to hash it and then inflated the same bytes again to extract them, against two independent budgets — a real 512 MiB per-import ceiling described as 256 MiB. One budget is now created in `importPluginFromFile` and threaded through both sinks. Guarded by `testOneBudgetSpansHashingAndExtraction`.
    4. _The entry-COUNT claim in the round-2 note ("which nothing else enforces") is superseded._ The count bound is now applied at three places — `openArchiveBounded` (before materialisation), `assertArchiveWithinLimits`, and `extractArchiveBounded` — and counts directory records. See `archive-entry-count-flood` below.
  - All three sinks now read through it: hashing (`computeDistHashFromZip`), extraction (`extractArchiveBounded` replaces `zip.extractAllTo`, which could not be bounded from outside because it calls `entry.getData()` internally), and the manifest read in `local-import.ts` (`PLUGIN_MAX_MANIFEST_BYTES`, default 4 MiB).
  - **The hash value is unchanged.** `readEntryBounded` returns byte-identical output to `getData()` — verified over all 7,077 non-directory entries of the 11 committed builtins, read both as `new AdmZip(path)` and `new AdmZip(readFileSync(path))` (14,154 comparisons, all CRCs checked). Worth recording precisely, because the loose version of this claim is how the round-1 error survived: those builtins are 7,070 DEFLATED entries plus 7 STORED ones that are all zero-length, so the sweep never enters the STORED decode branch at all. Counting the method field and calling that "both methods covered" would be the same indirect reasoning again — the branch matrix in `test_archive_bomb_bounds.js` covers non-empty STORED and every lying-declared-size combination explicitly, and the sweep asserts the builtin STORED count is still zero so the note cannot go stale silently. `GOLDEN_DIST_HASH` holds, and all 11 builtins still hash to the value in their own committed manifests.
- **Evidence — reproduced on the branch's own compiled build (adm-zip 0.6.0, node v22.22.1), then blocked:**

  | sink                                | bundle                                                                                                                    | before                                                                                                                                                                                   | after                                                                                      |
  | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
  | hashing (`computeDistHashFromZip`)  | 1,043,885 B, one `dist/` deflate entry declaring **0**, real 1 GiB                                                        | threw only _after_ expanding: peak RSS **2,190,968 KB**; under `systemd-run -p MemoryMax=1200M -p MemorySwapMax=0` **SIGKILL, exit 137**, no output                                      | refused in 168 ms, peak RSS **138,884 KB**, exit 0 — and exit 0 under the same 1200 MB cap |
  | extraction (`importPluginFromFile`) | 783,417 B: honest tiny `dist/` whose hash genuinely matches the manifest, plus a declared-**0** 768 MiB bomb in `assets/` | **`error = null`**, **805,306,607 bytes written to disk**, peak RSS 1,666,116 KB                                                                                                         | rejected, **239 bytes** on disk, peak RSS 141,964 KB                                       |
  | manifest read (`local-import.ts`)   | 917,484 B, `mcp-plugin.json` declaring **0**, real 900 MiB                                                                | `Cannot create a string longer than 0x1fffffe8 characters` — V8's limit firing _after_ the 900 MiB Buffer existed; peak RSS **1,935,892 KB**, **SIGKILL exit 137** under the 1200 MB cap | rejected with a manifest-size error, peak RSS **74,740 KB**, exit 0                        |

  The extraction row is the important one: the archive is not merely un-hashed, it is _correctly_ hashed. Nothing outside `dist/` is covered by the integrity hash, so a bundle with a self-consistent manifest carries an arbitrary payload past it.

- **Why adm-zip 0.6.0 does not cover it:** 0.6.0 fixed the FORGED-declared-size variant (GHSA-xcpc-8h2w-3j85 / CVE-2026-39244), where allocation was driven eagerly by the header's claimed size. It does not bound a genuine high-ratio bomb, and — the round-1 error — its own inflate cap is **disabled** whenever the declared size is 0. A dependency's internal cap was never a sound thing to build on; the bound has to be one this repo passes in.
- **Why it is pre-authentication:** for an `http(s)` source, `loadInstallArtifact` writes the bundle to a temp file and calls `importPluginFromFile` (`plugin-manager.ts`), which reads the manifest, computes the dist hash and extracts — all strictly BEFORE `verifySignatures(manifest)` in `install()`. The only other bound on that path is `PLUGIN_MAX_DOWNLOAD_BYTES` (default 50 MiB), which is on the COMPRESSED bundle.
- **Category:** security | **Launch-blocking:** no
- **Location:** `src/plugins/integrity/archive-limits.ts`; `src/plugins/integrity/hash-utils.ts` (`computeDistHashFromZip`); `src/plugins/marketplace/local-import.ts` (manifest read and extraction sink)
- **Impact:** Unauthenticated remote denial of service — memory exhaustion and disk exhaustion — from a plugin bundle well inside every size limit on the path.
- **Guarded by:** `testing/test_archive_bomb_bounds.js` (in `npm run test:policy`) — the declared-size-0 form at every sink, including an out-of-process RSS assertion and, where cgroups are available, an exit-137 regression under `systemd-run -p MemoryMax=1200M`; the cumulative-budget mid-stream stop; byte-identity over all 7,077 builtin entries; and extraction parity against `extractAllTo` (paths, bytes, mode, mtime). Plus `testing/test_integrity_dist_hash.js` — `testGoldenHashOnRealArchive` now pins `GOLDEN_DIST_HASH` for an all-declared-0 fixture, `testGenuineDecompressionBombIsRejected`, and `testLegitimateArchivesAreNotOverRejected`.
- **Residual:** none of the original Impact reproduces. The temp-directory accumulation this entry filed as residual is closed in round 5 — see `plugin-staging-litter-and-leak` below, where the scope turned out to be wider than "the failure path". Peak RSS for an accepted worst case is bounded but LARGE (262 MB at defaults, measured); `MemoryMax=1G` is the backstop, and an operator who raises `PLUGIN_MAX_ARCHIVE_ENTRY_BYTES` must raise it too.

#### `plugin-staging-litter-and-leak` — every plugin import stranded its extraction directory, on failure AND on success, with no cleanup anywhere in the codebase

- **Status:** **RESOLVED.**
- **Category:** security | **Launch-blocking:** no
- **Location:** `src/plugins/marketplace/local-import.ts` (`importPluginFromFile`); `src/plugins/plugin-manager.ts` (`loadInstallArtifact` URL branch, `install`); new `src/plugins/marketplace/staging.ts`
- **Impact:** Unauthenticated remote disk exhaustion. A ~16 KB request stranded up to `PLUGIN_MAX_ARCHIVE_TOTAL_BYTES` (256 MiB default) of extracted bytes, and the cost ACCUMULATED across sequential attempts — N rejected requests cost N × 256 MiB, with nothing reclaiming them short of a restart.
- **Evidence — reproduced on the branch's own compiled build before the fix:**
  - `extractArchiveBounded` refused a 612,884-byte archive (ten declared-0 60 MiB entries) at `assets/blob4.bin` and left **251,658,264 bytes across 6 files**, with the target directory surviving.
  - Three REJECTED `importPluginFromFile` calls left **3** `mcpod-plugin-*` directories (12,601,081 bytes at a shrunk 8 MiB budget); a fourth, CLEAN, **SUCCEEDING** import left a fourth. The success path leaked too, so a healthy marketplace leaked one directory per install.
  - `grep -rn 'fs.rm\|rmSync\|rmdir' src/plugins/` returned **nothing**. There was no cleanup to have failed.
  - `loadInstallArtifact`'s `mcpod-remote-*` download directory was a second, independent leak on every network install, success or failure.
- **The fix, and why it is shaped this way.** Cleanup is a `cleanup()` closure returned by whichever function performed the `mkdtemp`, carried on `LocalImportResult`/`InstalledArtifact` and invoked from a `finally` in `install()`. **Ownership had to travel with the value** because `extractedPath` is sometimes OWNED and sometimes BORROWED: `importPluginFromDirectory` returns the _caller's own directory_, which `install()` then records as the permanent extraction root and the plugin executes from forever after. A `finally { rm(artifact.extractedPath) }` — or the `bundle.byteLength > 0` heuristic `install()` already uses to decide whether to copy — would `rm -rf` the operator's plugin source on a directory install and in-repo source under `plugins/src/` on the builtin bootstrap. There is no undo for that; it is the single highest-risk edit in this round, and it is why the no-op is chosen at the site that knows it created nothing rather than inferred at the sink.
- **Staging moved off `/tmp`.** `PrivateTmp=yes` in the unit makes `/tmp` a per-unit tmpfs, so staging there consumed RAM invisible to `df` on a unit that had no `MemoryMax`. Staging is now `<DATA_DIR>/plugin-staging` (`PLUGIN_STAGING_DIR`), which under `ProtectSystem=strict` is the one writable volume. That trade **requires** the boot sweep, because `try/finally` does not survive SIGKILL and OOM-kill is this process's documented failure mode; `PrivateTmp` used to reclaim orphans accidentally, and a persistent directory removes that accident. `sweepStagingRoot()` runs at `bootstrapBuiltinPlugins`.
- **Guarded by:** `testing/test_plugin_staging_cleanup.js` (in `npm run test:policy`) — partial-write release, three sequential failures, the SUCCESS path, the remote download directory over a real loopback HTTP server on both outcomes, the boot sweep (including that it leaves operator files alone), a 32-iteration soak asserting the cost is FLAT rather than merely smaller, and the containment guard refusing `/`, siblings, the staging root, `$HOME` and out-of-root symlinks. Four of its tests exist specifically to catch the borrowed-path deletion: directory install must not delete its source (asserted together with the extraction record still resolving to it), the same on the throw path, builtin bootstrap must leave `plugins/src/net-utils` intact, and the guard must still delete a real staging directory so the refusals are not passing on a no-op.
- **Verified by mutation:** removing the failure-path cleanup, making `cleanup()` a no-op, wiring `install()` to `rm(artifact.extractedPath)`, dropping the containment assert, and restoring the remote-directory leak each turn this suite red.
- **Residual — stated because it is NOT fixed by this:** there is no mutex, semaphore or queue on `install()`. Cleanup stops ACCUMULATION across sequential attempts; K simultaneous attempts still peak at K × `PLUGIN_MAX_ARCHIVE_TOTAL_BYTES` of transient staging and K × ~262 MB RSS. Filed as `plugin-install-no-concurrency-limit`.

#### `uninstall-never-reclaims-extraction` — uninstall deleted the row that says where the bytes are and left the bytes; and the on-disk half of the dist hash had no budget at all

- **Status:** **RESOLVED.**
- **Category:** security | **Launch-blocking:** no
- **Location:** `src/plugins/plugin-manager.ts` (`uninstall`, new `reclaimExtractionDirectory`); `src/plugins/db/plugin-db.ts` (`deletePlugin`, new `deleteExtractionRecords`); `src/plugins/integrity/hash-utils.ts` (`collectOrderedFiles`, `computeDistHashDetailed`); `src/plugins/integrity/archive-limits.ts` (`ArchiveBudget.charge`); `src/plugins/marketplace/staging.ts` (`realpathNearestExisting` exported)
- **Impact:** Permanent disk retention per install/uninstall cycle at the full extracted size of the plugin, plus an unbounded read of a directory tree on a path that the archive path has bounded since `dist-hash-decompression-bomb`.
- **Two defects, one commit, because the fix for the first is unsafe without the containment primitive the second half needed anyway.**
- **(a) The leak.** `uninstall()` called `unregisterCaptured` and `deletePlugin` and nothing else. `deletePlugin` runs `DELETE FROM plugins`, which takes the `plugin_extractions` row with it — so the ONLY record of where the extracted tree lives was deleted while the tree itself stayed under `plugins/.installed/<id>` forever. Nothing else reclaims it: there is no sweep of the install root, and reinstalling the same id copies OVER that directory rather than replacing it, so files from an uninstalled version outlive it too.
- **The delete is containment-checked, and that is the load-bearing half — not defence against a tampered database.** `extraction_path` is a plain `TEXT` column that legitimately holds a path OUTSIDE the install root TODAY: `install()` records the CALLER'S OWN directory whenever the source was a directory rather than an archive (`bundle.byteLength === 0`), which is the builtin/dev path and any `install('/srv/my-plugin')`. An unchecked `fs.rm(row.extraction_path, { recursive: true, force: true })` therefore deletes the operator's plugin source on an ordinary uninstall, before anyone reaches for the database as an attack surface. Same shape as `staging.ts`'s `removeStagingDir`: resolve BOTH sides through `realpathNearestExisting` (now exported rather than copied), decide with `assertContainedIn` on the RESOLVED paths, delete only what survives. A refusal is logged and recorded in the audit detail (`extractionReclaimed: 'not-owned'`), never thrown — throwing would make directory-installed plugins un-uninstallable.
- **(b) The unbounded walk.** `computeDistHashFromZip` has taken an `ArchiveBudget` since `dist-hash-decompression-bomb`; `computeDistHashDetailed` — the same digest over a DIRECTORY — walked the tree and `readFileSync`'d every file against no bound of any kind. Reached from `importPluginFromDirectory` (so a directory install got none of the archive path's protection) and from `plugin-loader`'s `verifyDistHash` (so an archive got it only until its bytes reached disk). Now bounded by the SAME budget type and the same refusal (`ARCHIVE_LIMIT_CODE`, naming `PLUGIN_MAX_ARCHIVE_ENTRY_BYTES`/`PLUGIN_MAX_ARCHIVE_TOTAL_BYTES`), via a new `ArchiveBudget.charge(bytes, name)` for content that is not a zip entry. The charge is made from `stat()` DURING the walk, so an oversized tree is refused with **zero files opened** rather than after the bytes are in memory; file COUNT is bounded through the existing `assertExtractableEntryCount`, because a million empty files spends no budget bytes at all.
- **Guarded by:** `testing/test_uninstall_reclaims_extraction.js` and `testing/test_ondisk_dist_hash_bounds.js`, both in `npm run test:policy:integrity`. The uninstall suite asserts the directory and rows are gone after an archive install; that a poisoned `extraction_path` pointing outside the root is refused with a synthetic bystander tree left byte-intact; that a symlinked path COMPONENT cannot smuggle the delete out; that a directory install's source survives (the catastrophic-edit case, driven through the product rather than by poking the DB); and that a symlinked `PLUGINS_ROOT` still reclaims — the fail-closed direction that already bit staging. The hash suite counts the real `fs.readFileSync`/`fs.statSync` calls the compiled module makes, so "it threw" cannot pass for "it stopped early", and pins the digest of an accepted tree against an independently computed value.
- **Verified by mutation:** dropping the reclaim leaves the directory (`uninstall must remove the extraction directory … still exists`); replacing the checked delete with a bare `fs.rm` DELETES the bystander file; a lexical containment check lets the symlinked component through; a lexical ROOT refuses the legitimate symlinked-`PLUGINS_ROOT` reclaim; and removing the budget charge hashes a 5 MiB tree under a 2 MiB limit without complaint.
- **Corrected finding — the orphaned ROW was not real.** `plugin_extractions.plugin_id` declares `ON DELETE CASCADE` and `getDb()` execs a schema containing `PRAGMA foreign_keys=ON`, so the row already went with the plugins row; measured, not assumed. Only the DIRECTORY survived. `deleteExtractionRecords` is kept as belt-and-braces so the guarantee does not depend on a per-CONNECTION pragma, and the test says plainly that its row assertion is a regression guard rather than evidence of the fix.
- **Residual — NOT fixed here:** nothing reclaims extraction directories stranded by uninstalls that ran BEFORE this fix, and `update()` deactivates the previous version rather than uninstalling it, so a superseded version's directory survives an update. Both want a sweep of the install root at bootstrap, in the shape of `sweepStagingRoot()`; deliberately out of scope for this change because a sweep that rm -rf's directories under `plugins/.installed` races a concurrent `install()` and needs its own reproduction and guards. Filed as `install-root-never-swept` — **now RESOLVED, see below.**

#### `install-root-never-swept` — nothing reclaimed the install root, every update leaked a directory, and the sweep that fixes it races install()

- **Status:** **RESOLVED** — first version corrected in review; three defects it introduced (a permanent strand on `update()`'s deferred reclaim, a boot that could fail on a claim write, and a claim that gave less exclusion than it claimed) are recorded inline below rather than in a separate entry, because each one is a correction to a paragraph of this entry.
- **Category:** security | **Launch-blocking:** no
- **Location:** new `src/plugins/directory-claims.ts`; `src/plugins/plugin-manager.ts` (new `sweepExtractionRoot`, `performInstall`, `update`, `reclaimExtractionDirectory`); `src/plugins/plugin-registry.ts` (`bootstrapBuiltinPlugins`); `src/plugins/marketplace/staging.ts` (`createStagingDir`, `removeStagingDir`, `sweepStagingRoot`); `src/plugins/db/plugin-db.ts` (new `getAllExtractionPaths`)
- **Impact:** Permanent disk retention on the one volume `ProtectSystem=strict` + `ReadWritePaths=${DATA_DIR}` leaves writable — up to `PLUGIN_MAX_ARCHIVE_TOTAL_BYTES` (256 MiB) per stranded tree, and one more per upgrade forever. Plus the race below, which is data destruction rather than retention.
- **The two strands.** (1) Uninstalls that ran before `uninstall-never-reclaims-extraction` left their tree under `plugins/.installed/<id>` with the row that named it already deleted; nothing has ever removed them, and a reinstall of the same id copies OVER the directory rather than replacing it, so they are not even reused. (2) `update()` installs the new version under a new id (`name@version`) and DEACTIVATES the old one, so every upgrade stranded exactly one more. `sweepExtractionRoot()` runs at `bootstrapBuiltinPlugins` next to the staging sweep and closes (1); `update()` now reclaims the version it superseded and drops its extraction rows, closing (2).
- **THE RACE IS THE ACTUAL ENGINEERING PROBLEM, and it was not hypothetical.** A boot-time `rm -rf` under the install root races `install()`, which has no concurrency control at all (`plugin-install-no-concurrency-limit`), and `Restart=on-failure` makes "a process is booting and sweeping" and "another process is mid-install" routine simultaneous states. Addressed with a cross-process claim: one claim file per directory NAME under the root, carrying pid/hostname/token, published by writing the record to a private temp file and `link(2)`ing it into place. Every delete — the sweep's, `uninstall()`'s and `update()`'s reclaims — happens while HOLDING that name's claim, and `performInstall` holds it across the plugins row, the copy and the extraction record. The database reconcile in the sweep is the second, independent guard, read fresh under the claim.
- **NARROWED, NOT CLOSED — and the first version of this entry said "closed", which was measurably wrong.** What the claim buys is that a HEALTHY, LIVE holder is never overridden: that is the failure that was destroying live imports, and it is now excluded. What it does not buy is mutual exclusion in the mutex sense. Two windows were measured in the first implementation and are fixed; the third is inherent and is stated rather than papered over.
  - **The 0-byte window (fixed).** `open(file, 'wx')` publishes the NAME before the record is written. A second process that read the file inside that window got an unparseable record, called the claim stale and broke it: measured, **both processes returned `true` for the same name**. The record is now `link(2)`ed into place fully written, so the claim file is never visible empty, and an unreadable record is judged by the file's own age (`CLAIM_INCOMPLETE_GRACE_MS`, 60 s) instead of being assumed to be debris.
  - **`takeOver` (removed).** The option broke a live claim unconditionally. Its only caller was `createStagingDir`, which `mkdtemp`'d the directory and claimed it AFTERWARDS — so a boot sweep could list the still-unclaimed directory, take the claim, begin deleting, and then have its claim broken by the import that owned the directory. Reproduced as a live import's staging directory being destroyed. `createStagingDir` now claims the name BEFORE anything creates it, which removes the window rather than narrowing it, and no caller can override a live holder any more.
  - **The stale-break (residual, documented).** Breaking a claim is a `rename(2)` aside, so of N processes that judge the same claim stale exactly ONE removes it and the rest re-read — a stale-break can no longer end with two live claims because one process's delete landed after another's create. What remains is the check-then-act between reading a record and renaming it: a third process can take the name in that gap and have its LIVE claim renamed aside. That is detected by token comparison and put back, but the restore is best-effort. Reaching it requires a claim that is ALREADY stale (a SIGKILLed holder, or a 15-minute-old record) plus three processes and precise timing. Stated in the header of `directory-claims.ts` as the thing not to build on.
- **A claim nobody can break would be worse than the leak**, because `try/finally` does not survive SIGKILL and OOM-kill is this process's documented failure mode. A claim is stale when its record has been unreadable for longer than `CLAIM_INCOMPLETE_GRACE_MS`, when the holder's pid is gone on the same host (signal 0; `EPERM` counts as ALIVE, so pid reuse can only produce the harmless answer), or after `CLAIM_STALE_AFTER_MS` (15 min) — the fallback for a container restart, which changes `os.hostname()` and makes the pid unattributable. Claim files whose directory is gone, and publish/break temporaries older than the stale window, are pruned by the same sweeps, so they cannot become the leak in miniature.
- **NEITHER SWEEP MAY FAIL A BOOT, and the first version of this change made that possible.** Both sweeps run from `bootstrapBuiltinPlugins`, which `server.ts` awaits with nothing between it and the startup promise. Taking a claim WRITES (`<root>/.claims` and a file in it), so a read-only or full volume turned a disk-space problem into a server that does not start — reproduced as `EACCES: permission denied, mkdir '<root>/.claims'` propagating out of both sweeps with a mode 0555 root. Before this change `sweepStagingRoot()` had NO throw path at all, so the control added to fix a leak was strictly worse than the leak. Every fallible call in both sweeps is now individually contained; a candidate whose claim cannot be written is SKIPPED, never deleted unclaimed, and `bootstrapBuiltinPlugins` carries a second-line `try/catch` around each sweep.
- **The same race already shipped in `sweepStagingRoot()`, and it was live.** That sweep is a blind prefix delete run by every booting process against directories other processes are actively writing into, and a staging directory has no database row to reconcile against, so the prefix match WAS the whole control. Reproduced end to end with a boot sweep run while an import is held mid-`copyDirectory`: `ENOENT: no such file or directory, copyfile '<staging>/mcpod-plugin-X6o16Z/dist/index.js' -> '<install root>/race-probe@1.0.0/dist/index.js'`. `createStagingDir` now generates the name, claims it, and only then creates the directory; `removeStagingDir` releases the claim after the delete. This is why the claim primitive is shared rather than local to the install root: for staging it is the ONLY available guard.
- **A second defect found while narrowing the reclaim, and fixed here:** `reclaimExtractionDirectory` decided with `assertContainedIn` alone, which accepts a poisoned `extraction_path` naming a DIFFERENT plugin's directory — it really is inside the root. Uninstalling `attacker-probe` with its column pointed at `victim-probe`'s directory deleted every file of a still-installed, still-active plugin. The resolved path must now equal `<EXTRACT_ROOT>/<id>` exactly, which is the same "reconcile against the database" rule the sweep follows, stated for one id.
- **`in-use` HAD TO BECOME A DEFERRAL, because for `update()` it was a permanent strand.** A reclaim that cannot take the claim reports `in-use` and leaves the bytes for the next boot's sweep. For `uninstall()` that costs nothing: the plugins row and every extraction row are already gone, so nothing accounts for the directory and the sweep takes it. For `update()` it was a lie — `update()` DEACTIVATES the previous version, so its plugins row survives, the sweep read the directory as still accounted for, and skipped it on every boot forever. Measured: with the claim held by a second process across one `update()`, two consecutive sweeps reclaimed **0** with the holder long dead. Two changes make the deferral real: `update()` now drops the superseded extraction rows whether the reclaim removed the bytes or deferred them (never when it was REFUSED as not-owned — those rows name the operator's own directory), and the sweep's reconcile protects a directory when the database says where those bytes are (an extraction row resolving to it, or a plugins row that still has a current extraction record) rather than on the mere existence of a plugins row.
- **Guarded by:** `testing/test_install_root_sweep.js` (in `npm run test:policy:integrity`) — orphan reclaimed while operator files and dotfiles survive; an installed plugin (active AND merely staged) left alone with an orphan beside it so a sweep of 0 cannot pass; a poisoned `extraction_path` outside the root refused through `update()` with a synthetic bystander left byte-intact; the same column pointed at another plugin's directory refused; a symlink planted in the install root not followed; `update()` leaving exactly the new version; a DEFERRED `update()` reclaim (forced by a second process holding the claim) reclaimed by the next boot instead of stranded; both sweeps surviving a claim that cannot be written, with the candidates left intact rather than deleted unclaimed; the claim primitive itself — a claim mid-publication honoured, old debris still breakable, a live claim not overridable by any caller — and the ordering property that a staging directory is claimed before it exists; plus the two races, each with a child stopped INSIDE a real fs call and handed off through files rather than sleeps.
- **Verified by mutation:** sweep that never deletes → `both orphans must be reclaimed, got 0`; sweep without the DB reconcile → `only the orphan may be reclaimed, got 3`; containment without the ownership equality → `uninstalling one plugin must not delete a DIFFERENT installed plugin directory`; `update()` without the reclaim → `update must leave exactly the new version behind in the install root`; staging sweep ignoring claims → `a boot sweep must reclaim nothing while an import is live, took 1`, and with that assertion relaxed the import itself dies on the ENOENT quoted above; `install()` without its claim → `the database and the install root must agree: 1 row(s), directory present=false`, the corrupted installation the claim exists to prevent; claims never expiring → `only the stale-claimed orphan may be reclaimed, got 0`. And for the three defects above: `update()` keeping its rows on a deferral, or the sweep reconciling on the plugins row alone, each → `a deferred update reclaim must be reclaimed by the next boot sweep, got 0`; either sweep propagating a claim failure → `the staging sweep must not throw: EEXIST … mkdir '<root>/.claims'` / `the install-root sweep must not throw: …`; an unreadable record treated as debris → `a claim file that is being written must be honoured, not read as debris and broken`; `takeOver` restored → `no caller may override a live holder's claim, whatever options it passes`; `createStagingDir` back to mkdtemp-then-claim → `a staging directory must be claimed BEFORE it exists, or a sweep can see it unclaimed`.
- **Behaviour changes worth naming.** An `install()` whose id is claimed by an in-flight uninstall/install now FAILS FAST (`... is busy: an uninstall is already in flight`) rather than interleaving. After `update()`, the superseded version's row survives with its bytes and extraction rows gone, so re-activating that older id now fails with `No plugin root available` instead of loading — an undocumented rollback-by-activation that cannot coexist with reclaiming the directory it depended on; that is now also true when the reclaim was DEFERRED, since the rows go either way. A staging directory's name is generated here rather than by `mkdtemp`, so it carries 24 hex characters instead of mkdtemp's 6.
- **Fixture correction in an existing suite.** `test_plugin_staging_cleanup.js` built its "SIGKILL orphans" by calling `createStagingDir` in the live test process, which is no longer an orphan by construction — the sweep honours a live holder's claim, which is the whole fix. Those fixtures now create the directories in a child that exits, and assert its pid is gone, which is what the comment always claimed they were.
- **Residual:** a directory whose plugins row is stuck in `uninstalling` (a crash between `setPluginLifecycleState` and `deletePlugin`) keeps its extraction record, is protected by the reconcile and is never reclaimed. Deliberate — "never delete a directory belonging to a plugin that is still installed" is the stronger property — and the row, not the sweep, is the thing to fix. The stale-break window described above is the second: the claim is a narrowing, not a mutex, and nothing may be built on it that is unsafe when two processes act at once. `plugin-install-no-concurrency-limit` also remains open: the claim serialises operations on the SAME plugin id, and is not a bound on how many different installs may run at once.

#### `archive-entry-count-flood` — the only entry-count bound detonated the bomb it existed to catch

- **Status:** **RESOLVED.**
- **Category:** security | **Launch-blocking:** no
- **Location:** `src/plugins/integrity/archive-limits.ts` (`openArchiveBounded`, `assertArchiveWithinLimits`, `extractArchiveBounded`); `src/plugins/marketplace/local-import.ts`
- **Impact:** Unauthenticated remote memory exhaustion from an archive that is tiny and contains almost no data — the cost is entirely in the number of central-directory records.
- **Evidence:** `assertArchiveWithinLimits` carried the only entry-count bound, and its own **first statement** was `zip.getEntries()`. adm-zip 0.6.0 defaults `readEntries: false`, so the constructor parses only the EOCD trailer — measured on a 60,000-entry archive: constructor +0 KB / 1 ms, `getEntryCount()` +0 KB / 0 ms, `getEntries()` **+507,192 KB / 2,080 ms**. At 150,000 entries (a **14,627,878-byte** ZIP64 archive) the unbounded shape cost **1,500,404 KB peak RSS / 5,392 ms**, and under `systemd-run -p MemoryMax=1200M` it **aborted on a V8 heap OOM**. Post-fix the same archive is refused in **1 ms at 83,032 KB**, and exits 0 under the cap.
- **A second, separate bypass in the same bound:** `assertArchiveWithinLimits` filtered `!entry.isDirectory` before comparing to the limit, and `extractArchiveBounded`'s directory branch `continue`d before charging the budget. Reproduced: 6,000 `d<i>/` entries plus one 1-byte file **passed** a limit of 2,000, consumed **1 byte** of budget and created **6,002 filesystem objects**. The central directory does not distinguish files from directories, so neither may the count.
- **The fix is a FACTORY, not an assert.** `openArchiveBounded(buffer, what)` owns construction and applies the bound via `getEntryCount()` — the sole accessor that does not call `readEntries()`. There is exactly one `new AdmZip(<untrusted>)` in production code (`local-import.ts`), but **six** entry-materialising sites across three files, three of them in separately-exported functions taking a pre-built zip; a free-standing assert is a convention a future caller can skip, a factory is structural.
- **It reads the field adm-zip allocates on, and that distinction is load-bearing.** adm-zip sizes its entry array from the EOCD's **this-volume** count (`new Array(mainHeader.diskEntries)`), not the total-entries field beside it. Measured with 20,000 real records and a forged EOCD: `vol=20000 tot=1` → `getEntryCount()` 20000 and 20,000 entries parsed, while a total-entries reader sees **1** and waves it through; `vol=1 tot=20000` → 1 entry at +0 KB. A hand-rolled parser following the obvious reading of "the total-entries field" would have been confidently wrong on exactly the attack it was written for. Asking adm-zip what it is about to allocate cannot disagree with adm-zip.
- **A small lie is self-limiting**, which is what makes the declared count sound as an upper bound on WORK: `readEntries()` bounds its own loop by the same field, so records present beyond the declared count are never read, allocated, hashed or extracted. It remains an **early reject, never a licence to trust** — the count bound caps object count and syscalls; `readEntryBounded`/`createArchiveBudget` cap expansion. Collapsing them restores the original CVE.
- **Guarded by:** `testing/test_archive_entry_count.js` (in `npm run test:policy`) — the 150,000-entry flood asserted on COST (RSS delta and wall time, because "it throws" was also true of a check placed after the allocation) and under a 1200 MB cgroup cap; the vol/tot discrimination fixture; a five-shape EOCD matrix (classic, 40 KB comment, 65,535-byte comment, ZIP64, ZIP64+comment) plus four malformed forms asserted to fail **at construction**; the masked-sentinel case; an ordering regression that spies on every materialising accessor; the 6,000-directory reproducer at all three sites; and a headroom check over all 11 builtins.
- **Compatibility, measured:** worst builtin declared count is **969** (`memory-cmdb@1.0.0.zip`, 20.6× headroom), and all 11 carry **zero** directory records because the producer uses `addLocalFile`. So counting directories costs first-party archives nothing. It is a real behaviour change for third-party archives built with `zip -r`/Info-ZIP/GUI tools, which emit a record per directory and roughly double their counted entries — documented in `docs/ENVIRONMENT_VARIABLES.md`.
- **Residual:** `PLUGIN_MAX_ARCHIVE_ENTRIES` is capped at **65535** because that is the ZIP64 escape sentinel a classic EOCD holds; a limit above it would let the sentinel through the pre-flight as a literal count. Separately, `importPluginFromDirectory` has **no entry-count bound at all** — `computeDistHash(distDir)` walks the filesystem with no cap on file count, so a directory install with a million files is the same denial of service through a different door. Not closed here; recorded as the honest remaining gap in the count story.

#### `marketplace-verify-arbitrary-file-oracle` — `mcp_od_store_verify` read any file the service could reach and returned its sha256

- **Status:** **RESOLVED.**
- **Category:** security | **Launch-blocking:** no
- **Location:** `plugins/src/marketplace/src/index.ts` (the `mcp_od_store_verify` handler); new `plugins/src/marketplace/src/path-safety.ts`
- **Impact:** Arbitrary-file **confirmation oracle**. A caller learns the sha256 of any file the server process can read — credentials files, key material, `/etc/shadow` on a misconfigured host — by planting paths in a plugin manifest and reading the `mismatches` array of the tool's own response.
- **Evidence:** the handler passed attacker-controlled `manifest.dist.checksums.files[].path` through `.replace(/^dist\//, '').replace(/^\.\//, '')` and then `path.join(distDir, …)`, read the file and returned `{ path, declared, actual }` where `actual` is the digest. Reproduced live: `dist/../SECRET.txt` resolved out of the dist directory to a planted file and its sha256 came back. Normalising a prefix is not containment.
- **The amplifier, and why it outlives this fix:** `signature-verifier.ts` signs **only** `manifest.dist.hash` (`Buffer.from(distHash, 'utf8')`). The checksum `path` entries are outside the signature payload entirely, so they can be rewritten on a **genuinely signed, genuinely trusted** plugin without invalidating anything. Widening the signature payload is a hash-format change and out of scope here; containment at the sink is not. Filed as `signature-covers-only-dist-hash`.
- **Guarded by:** `testing/test_marketplace_verify_containment.js` (in `npm run test:policy`) — six traversal shapes refused, five legitimate checksum paths still accepted (the guard must not make the tool report false failures), the plugin's copy of `assertContainedIn` pinned against the core guard on nine vectors, and an assertion that the COMPILED handler invokes the guard before the read.
- **Residual:** the guard is a deliberate second copy of `src/plugins/manifest-identity.ts`'s, because the marketplace plugin compiles with `rootDir: ./src` and is vendored into its own zip. A test pins the two together; that is the honest arrangement, not an ideal one. Note the precedent: the plugin's copy of the _hashing_ code had already drifted from the core (dotfile handling) before anyone noticed.

#### `marketplace-signature-readout-from-archive` — the operator's only signature check read a file the plugin itself shipped

- **Status:** **RESOLVED.**
- **Category:** security | **Launch-blocking:** no
- **Location:** `plugins/src/marketplace/src/index.ts` (`mcp_od_store_verify`, `mcp_od_store_show`, `mcp_od_store_security_report`); `plugins/src/marketplace/src/host-adapter.ts`; new `plugins/src/marketplace/src/install-lock.ts`
- **Impact:** **Signature forgery by file drop.** All three tools read `<extractionRoot>/install.lock.json` and echoed `lock.signatureVerified` / `lock.signerKeyId` back as the plugin's signature status — `report.signature.lockVerified` in verify, the whole `lock` object in show, and `summary.unsignedPlugins` in the security report. **Nothing in this repository has ever written that file**; those three reads were its only references anywhere in the tree. The extraction root _is_ the extracted archive, so the file came from the plugin under audit. A plugin shipping `{"signatureVerified": true, "signerKeyId": "vibeforge-primary-v1"}` in its own zip was reported as signed by the first-party key, by the tool an operator runs specifically to find out whether it is signed.
- **Evidence:** reproduced end to end against the compiled handlers, a real sqlite plugin row with `signature_verified = 0`, and a real forged file on disk. Pre-fix, `mcp_od_store_verify` returned `{"lockVerified":true,"lockSignerKeyId":"vibeforge-primary-v1"}` and `mcp_od_store_security_report` returned `{"unsignedPlugins":0,...}` with `"lockVerified":true` on the forger. No signature, no key, no verification — a string in a file the attacker wrote.
- **The fix:** read the truthful source, which already existed and was never consulted — the `signature_verified` / `signer_key_id` columns on the `plugins` table, written from `verifySignatures()` during install (`src/plugins/plugin-manager.ts`), reached through the host adapter exactly as `getAuditLog` already is. Every readout now carries `source: 'database'`. The adapter's `getPlugin` short-circuited to a raw cast whenever the row had a `manifest_json` key, which typed away the very columns that hold the answer; it now projects every field explicitly and fails **closed** (anything that is not `true`/`1`/`'1'` reports unverified).
- **What happens to a lock file that is present:** it is **not** silently ignored — a file nothing writes, appearing in an extraction root, is a signal. `inspectInstallLock` reports it as `absent` / `unexpected` / `unreadable` / `tampering`, where `tampering` means its claims contradict the database row (overstating, understating, or naming a different signer are one event). Verify pushes it into `issues`; the security report counts `pluginsWithUnexpectedInstallLock` and `pluginsWithContradictoryInstallLock`. Claims are reported as `claimed*` fields beside the database verdict, never as a result, and the file's own text is summarised (sha256 + size) rather than rendered back at the operator. The read is bounded at 64 KiB — this path reads a file an attacker chose the size of.
- **Guarded by:** `testing/test_marketplace_signature_provenance.js` (in `npm run test:policy`) — drives the **compiled** handlers (what the zip ships) against a real database and a real extraction directory: the forgery must not read as signed in any of the three tools; a genuinely verified row must still read as signed with its key id (so the fix is not a constant `false`); a lock file that understates a signed row cannot talk the verdict down; an unparseable one is still surfaced; and the compiled bundle must no longer construct the lock path itself. Teeth verified by reverting the change and rebuilding: 11 of 12 assertions fail, headed by `the response must not carry an affirmative signature verdict`.
- **Residual:** with `REQUIRE_SIGNATURES` off and no trusted keys seeded, `signature_verified` is `0` for every plugin including the builtins, so the honest report is "nothing is signed" — see `signature-enforcement-unusable-when-enabled`. That is a true statement about this deployment where the old one was a forgeable guess.

#### `archive-limit-env-escape-hatch` — the archive limits could be disabled, or silently misparsed, through an env var

- **Status:** **RESOLVED.**
- **Category:** security | **Launch-blocking:** no
- **Location:** `src/plugins/integrity/archive-limits.ts` (`parseLimit`)
- **Impact:** The bound that `dist-hash-decompression-bomb` exists to establish was removable by a single environment variable, and mistyping the same variable bricked all plugin installs with a message that named neither the variable nor the unit.
- **Evidence, both reproduced:** `PLUGIN_MAX_ARCHIVE_ENTRY_BYTES=8589934592` was **accepted** — an 8 GiB per-entry allowance restores the unbounded inflate, i.e. the original CVE with extra steps. `PLUGIN_MAX_ARCHIVE_ENTRY_BYTES=64MiB` parsed to **64** (`Number.parseInt` stops at the first non-digit) and every install failed with `entry dist/a.js exceeds the 64-byte budget`.
- **The fix:** decimal digits only (no suffixes, no hex, no exponent, no negatives), a floor of 1, and a per-knob ceiling — 512 MiB / 2 GiB / 65535 / 64 MiB. Out-of-range values are **refused rather than clamped**, because clamping lets an operator believe a limit is in force at a value it is not. Every limit-exceeded message now names the variable and states that the value is a byte count.
- **Also:** all four variables are now documented in `docs/ENVIRONMENT_VARIABLES.md`, `scripts/server.env.template` and `.env.example`, and added to the `SECURITY_RELEVANT` list in `testing/test_env_template_parity.js` — that gate's own rule is that anything which grants or removes a security guarantee must be present, and it ran green with these absent only because the list is hand-curated.
- **Guarded by:** `testLimitEnvIsValidatedAndCapped` in `testing/test_archive_bomb_bounds.js`, plus `test_env_template_parity.js` and `test_env_docs_parity.js`.

#### `dist-marker-case-collision` — a `DIST/` entry was invisible to the integrity hash and collided with the hashed `dist/` file on a case-insensitive filesystem

- **Status:** **RESOLVED.**
- **Category:** security | **Launch-blocking:** no
- **Location:** `src/plugins/marketplace/local-import.ts` (`assertNoCaseCollidingEntries`); premise in `src/plugins/integrity/hash-utils.ts`
- **Impact:** Same family as the `dist\index.js` backslash bypass: an archive hashes identically to a benign one while extraction writes attacker bytes over the hashed path. On macOS and Windows (case-insensitive by default) the two names are ONE file and the unhashed entry wins.
- **Evidence:** `{dist/index.js: benign}` and `{dist/index.js: benign, DIST/index.js: EVIL}` both hash to `sha256:18d96289990d2f9a0c604e05621b5e5564ba2bed92f01909bd0931af95971012`, and extraction writes both names. The dist marker `/(?:^|\/)dist\//` is case-sensitive.
- **The fix:** REJECT the archive, exactly as the backslash case was closed, rather than folding case in the marker. Folding would silently change _which bytes are hashed_, and a path that differs from the one the signature covered is the thing the backslash finding warned about. Free on conforming input: all **7,080** entries across the 11 committed builtins were scanned and contain zero case collisions.
- **Bounding note kept honest:** even unfixed this was a failed-install denial of service rather than execution for non-builtins, because `plugin-loader` re-hashes on disk. It is closed anyway because the _class_ is the integrity bypass, not the current blast radius.
- **Guarded by:** `testCaseCollidingShadowEntryRejected` in `testing/test_plugin_security.js`, which asserts the bypass premise still holds (so a future hash change that closes it differently is noticed here) and re-scans all 11 builtins for collisions so "rejecting is free" cannot go stale.

#### `dist-hash-locale-sensitivity` — the integrity hash depended on the host's locale, at four sites including the producer

- **Status:** **RESOLVED.** Previously recorded as defect 4 of `dist-hash-format-defects` and deferred there as needing a coordinated republish. It did not: the deferral rested on the assumption that fixing it moves the committed hashes, and measurement showed the opposite for the comparator actually chosen.
- **Category:** security | **Launch-blocking:** no
- **Location:** new `src/plugins/integrity/path-order.ts`; `src/plugins/integrity/hash-utils.ts` (both sort sites); `plugins/scripts/build-blessed-plugins.js` (the PRODUCER); `plugins/src/marketplace/src/hash-utils.ts` (the fourth site, backing `mcp_od_store_verify`)
- **Impact:** A verifier on a `cs_CZ`/`et_EE`/`lt_LT`/`lv_LV`/`sk_SK`/`th_TH`/`tr_TR` host computes a different digest from the publisher's and rejects a plugin that is fine — and `mcp_od_store_verify` reports an integrity failure on a healthy install. Producer/verifier divergence with no useful symptom.
- **Evidence:** measured over all 11 committed builtin archives under `LC_ALL` ∈ {en_US, cs_CZ, et_EE, tr_TR, lt_LT, lv_LV, sk_SK, th_TH, C}, bare `localeCompare` produced **five distinct digests** for nine artifacts and **six** for `memory-cmdb`.
- **THERE ARE FOUR SORT SITES, not three.** The fourth is a second, independent copy of the hashing code shipped inside the marketplace plugin. Fixing only the three obvious ones would have left `mcp_od_store_verify` reporting false failures on exactly the hosts this finding is about.
- **Why a pinned collator and NOT byte-wise.** Byte-wise is the obvious dependency-free answer and is the one option that is **not** safe: measured, it moves **all 11** committed hashes (`credentials 56fd5206b7c499b0 → 3d8d854f5bf75ae3`, `memory-cmdb d33ab82e743277af → 43f35b3db83757fb`, and so on). The cause is not exotic scripts but **case**: vendored `node_modules` carries `LICENSE` beside `index.cjs`, ICU collates case-insensitively at primary strength so `index.cjs` sorts first, byte-wise puts `LICENSE` first. Punctuation diverges too (ICU orders `_` before `.`). `new Intl.Collator('en-US')` reproduces **all 11 committed digests exactly** and is invariant to `LC_ALL` — so the fix has zero blast radius: no artifact invalidated, nothing resigned, every already-published plugin still verifies.
- **The one artifact that legitimately changed** is `marketplace@1.0.0.zip` and `plugins/src/marketplace/mcp-plugin.json`, because fixing the fourth site changes the marketplace plugin's own source and therefore its own content (611 → 614 files: `path-safety.{js,d.ts,js.map}` from the containment fix). That is an ordinary source-change rebuild of one plugin, not a hash-format migration of eleven. The other 20 of 22 committed manifests are byte-identical before and after.
- **Guarded by:** `testing/test_dist_hash_path_order.js` (in `npm run test:policy`) — every committed archive and source tree hashed against its OWN embedded manifest value (nothing pinned the real artifacts before: `GOLDEN_DIST_HASH` covers a synthetic fixture whose names were chosen so byte and locale order agree, and the builtins were checked only by a shape regex); a nine-locale invariance matrix; a test asserting byte-wise WOULD move all 11, so the "simplification" cannot be made silently; all four sites ordering the real 1,007-path corpus identically; a check that no bare `localeCompare` remains at any site; and the comparator's ordering contract plus totality over a shuffled corpus.
- **Residual — ICU/CLDR drift, measured but checked on one Node only.** `Intl.Collator('en-US')` still reads ICU collation tables, which can move between Node builds. The committed-artifact pin above runs only where the local bar runs — node v22.22.1 (full-ICU); GitHub Actions is disabled for this repository, so nothing runs it on node 24 or any other build (see the NOT COVERED block at the top of `.vibeforge/gates.yaml`). A collation change that reorders a real plugin path therefore surfaces on whoever upgrades first rather than going red anywhere. A Node built with `small-icu` resolves `'en-US'` to a stub and could collate differently; nothing in the repo enforces full-ICU on an operator's runtime.

#### `signature-covers-only-dist-hash` — the plugin signature vouches for one string, while the manifest carries other security-relevant fields

- **Status:** **OPEN.** Recorded rather than fixed: widening the payload changes what a signature covers and invalidates every already-signed plugin, which cannot ride along with a containment fix.
- **Category:** security | **Launch-blocking:** no
- **Location:** `src/plugins/integrity/signature-verifier.ts:11`
- **Impact:** `Buffer.from(distHash, 'utf8')` is the whole signed payload, and `distHash` covers `dist/**` only (`collectOrderedFiles` in `src/plugins/integrity/hash-utils.ts`), while `mcp-plugin.json` is a SIBLING of `dist/`. Everything else in the manifest — **`permissions`**, `dist.checksums.files[].path`, `entry`, `capabilities`, `name`, `version`, `build.bundledRuntimeDependencies` — can be rewritten on a genuinely signed, genuinely trusted plugin without invalidating the signature. `permissions` is listed first because it is the field an operator is most likely to READ as attested: SECURITY.md tells them to require signatures for third-party plugins, and the four booleans that describe what a plugin intends to do are outside both the hash and the signature. Measured: flipping all four leaves the dist hash byte-identical and the signature verifying (`testing/test_signature_covers_dist_hash_only.js`). The `mcp_od_store_verify` oracle above was reachable this way; the next such field will be too.
- **Note:** nothing is signed today (no `signatures` field at all in any of the 22 committed manifests — the 11 `plugins/src/*/mcp-plugin.json` and the copy of each carried inside the 11 bundles under `plugins/builtin/`, which is the population the "20 of 22" above counts — the repo is private, no tags, no releases, not on npm, no key material in the tree, `trusted_signing_keys` seeded only by an operator), so the migration cost is currently zero. It will not stay zero.

#### `producer-verifier-dotfile-divergence` — the producer and one verifier disagree about whether dotfiles are hashed

- **Status:** **OPEN.**
- **Category:** security | **Launch-blocking:** no
- **Location:** `plugins/scripts/build-blessed-plugins.js:35` and `plugins/src/marketplace/src/hash-utils.ts:15` (both skip `entry.startsWith('.')`) versus `src/plugins/integrity/hash-utils.ts` `collectOrderedFiles` and `computeDistHashFromZip` (both do not)
- **Impact:** A dist tree containing any dotfile hashes differently producer-vs-verifier, so the plugin fails import with a bare hash-mismatch message that points at nothing. Latent today — zero dotfiles across all 11 dists and all 11 zips — and it will bite the first time someone ships a `.keep`.
- **Why it is filed here rather than fixed:** it is the same class of producer/verifier drift the locale finding was about, but closing it changes which bytes are hashed for any tree containing a dotfile, which is a hash-format change.
- **Guarded by:** `testMarketplaceCopyMatchesTheCore` in `testing/test_dist_hash_path_order.js` asserts the two agree on every real dist AND asserts the dotfile divergence is still present — so closing it turns that test red and forces this entry to be updated rather than left stale.

#### `plugin-install-no-concurrency-limit` — nothing bounds simultaneous installs

- **Status:** **OPEN.**
- **Category:** security | **Launch-blocking:** no
- **Location:** `src/plugins/plugin-manager.ts` (`install`); reachable from `mcp_od_store_install` and `mcp_od_registry_install`
- **Impact:** There is no mutex, semaphore or queue on `install()`. The staging cleanup above stops accumulation across SEQUENTIAL attempts; K simultaneous attempts still peak at K × `PLUGIN_MAX_ARCHIVE_TOTAL_BYTES` of transient staging disk and K × ~262 MB RSS. The per-request bounds hold; their product does not.
- **Explicitly not implied fixed** by `plugin-staging-litter-and-leak`, which is why it has its own entry.
- **Narrowed, not closed, by `install-root-never-swept`:** installs now take a per-plugin-id claim, so two operations on the SAME id (install/install, install/uninstall, install/sweep) are serialised and the loser is refused. K simultaneous installs of K DIFFERENT plugins are still unbounded, which is what this entry is about.

#### `dist-hash-format-defects` — Three open defects in the dist-hash format itself, each needing a coordinated republish

- **Status:** **OPEN — NARROWED from four to three.** Defect 4 (`localeCompare`) is **CLOSED** and moved to its own entry, `dist-hash-locale-sensitivity` above. It was deferred here on the assumption that fixing it moves the committed hashes; measurement showed that is true only of a _byte-wise_ comparator, while a collator pinned to `en-US` reproduces all 11 committed digests exactly. The deferral was reasoning about the wrong fix, and the remaining three are re-checked below rather than inherited.
- Recorded here because they are demonstrated-live defects and a code comment is not a backlog. Each of the remaining three genuinely requires a hash-FORMAT change, which would invalidate every already-signed plugin, so none can ride along with a dependency bump or a containment fix. `testing/test_integrity_dist_hash.js` points at this entry rather than restating them.
- **Category:** security | **Launch-blocking:** no
- **Location:** `src/plugins/integrity/hash-utils.ts`; producer side `plugins/scripts/build-blessed-plugins.js:149`
- **The four:**
  1. **`buildHashHex` has no length framing, so it is not injective.** It concatenates `relativePath + '\n' + content` with nothing delimiting the boundary, so `{a.js: 'b.js\nY'}` and `{a.js: '', b.js: 'Y'}` produce the SAME digest. Two different dist trees with one hash is a signature that vouches for content it never covered. Fix: frame each field with its byte length (or hash a canonical length-prefixed encoding).
  2. **The dist marker matches `/dist/` at ANY depth.** `/(?:^|\/)dist\//` folds a vendored `node_modules/<x>/dist/...` into the zip-side hash, while the on-disk `computeDistHash` walks only the top-level `dist/` directory. The two functions therefore disagree about what the hash covers for the same plugin. Fix: anchor the marker to the archive root (or to the single detected root prefix).
  3. **Nothing outside `dist/` is hashed, yet everything in the archive is extracted.** Extraction lands the whole archive on Node's `require()` resolution path, so un-hashed, un-signed files sit next to the hashed ones and can be loaded. Related to `entry-path-escapes-hash-coverage` above, but distinct: that one is about `manifest.entry` pointing out of `dist/`; this is about the extracted content itself being outside hash coverage regardless of `entry`. **Partially mitigated, not closed:** `extractArchiveBounded` now bounds how much such content can be, and the case-collision and backslash rejections close the two known ways an un-hashed entry can _overwrite_ a hashed one — but un-hashed content still lands on the require() path, which is the defect.
  4. ~~**Both sort orders use `localeCompare`.**~~ **CLOSED** — see `dist-hash-locale-sensitivity`. Retained as a numbered entry so the cross-references in `testing/test_integrity_dist_hash.js` and prior rounds' notes still resolve, and so the count in this heading is auditable against the four originally filed.

#### `green-tests-that-assert-nothing` — four security tests printed a pass while covering nothing, and one asserted the bug

- **Status:** **RESOLVED** for the five instances found; the CLASS is recurring and is the reason this entry exists.
- **Category:** testing | **Launch-blocking:** no
- **Impact:** A guard with a green test that does not exercise it is indistinguishable from a guard that was deleted. Every instance below was found by _mutation_ — reverting the guard and observing the suite stay green — not by reading the test.
- **The five, and what each actually failed to cover:**
  1. **`testFindBuiltinRootIsNotAnEscape`** (`test_manifest_identity.js`) printed `ok builtin-root lookup cannot escape plugins/src` while **never calling `findBuiltinPluginRoot`** — it asserted on `assertContainedIn` instead, which is a different function. Reverting `findBuiltinPluginRoot` to a bare `path.join` left every suite green. Fixed by exporting the function and calling it, including the must-not-over-reject case.
  2. **`assert.equal(landed, 5)`** (`test_archive_bomb_bounds.js`) **required 20 MiB of litter to REMAIN on disk** after the budget fired, and its comment called that "the proof that the CUMULATIVE bound fired". It was a green test asserting the `plugin-staging-litter-and-leak` bug. Mid-stream is now re-witnessed through the entry NAMED IN THE ERROR, and the partial write is documented as expected-and-released rather than demanded.
  3. **`testExtractionSinkWritesNothing`** used a **single** oversized entry, which is refused on its own first read before anything else has landed — so it never exercised the multi-entry case and could not have detected that a mid-stream refusal strands everything already written. Now six entries against a scaled total.
  4. **`testLegitimateArchivesAreNotOverRejected`** asserted only `/^sha256:[a-f0-9]{64}$/` over the 11 builtins — a shape regex that passes on any drifted value, leaving the branch's central claim ("no committed artifact moves") with no standing guard. Now compares against the `dist.hash` inside each archive's own `mcp-plugin.json`.
  5. **The containment probe** in `test_plugin_security.js` extracted to `<parent>/root` while its fixture uses `../../evil.js`, which lands in the **grandparent** that `readdirSync(parent)` never enumerates — and its own falsifiability check planted a file one level up, at a depth the fixture never reaches. Now nested three levels, asserted by realpath containment over every file actually written, and falsified at the depth the fixture traverses.
- **Also closed:** the extraction-sink declared-size fast path had zero coverage (deleting `assertArchiveWithinLimits` from before the extract left five suites green, because `extractArchiveBounded` independently refuses the same archives). `testDeclaredSizeFastPathIsStillWired` now pins what that call uniquely does — refusing an honestly-declared oversized entry _without inflating_, observable in the message.
- **Structural mitigation:** a new `security-suites-wired` gate asserts every security regression suite is present in `testing/` **and** reachable from `test:policy`. This repo had already shipped a suite that ran nowhere (`test_plugin_deactivate_unregisters.js`, until the adm-zip bump); a check that a test is wired is cheaper than discovering later that it never ran.

#### `install-from-url-no-verification` — Install-from-URL loads and can auto-activate remote code with signatures off by default

- **Category:** security | **Launch-blocking:** no
- **Location:** `src/plugins/plugin-manager.ts:242`
- **Impact:** With default config, an MCP caller can install and activate an arbitrary remote plugin bundle that executes in-process. The 'signature verification' is security theater because the verifying key is attacker-provided. Combined with the OAuth bypass this is remote code execution.
- **Fix:** Default REQUIRE_SIGNATURES on for network installs; verify signatures ONLY against keys in trusted_signing_keys, never a caller-supplied publicKey. Add max download size, content-type/zip validation, and require explicit operator confirmation for autoActivate on network sources.

#### `registry-add-signing-key-trust-injection` — mcp_od_registry_add_signing_key lets a caller inject their own trust anchor

- **Category:** security | **Launch-blocking:** no
- **Location:** `plugins/src/registry-tools/src/index.ts:178`
- **Impact:** Any MCP caller who can invoke this tool adds their own signing key as trusted, after which they can sign malicious plugins that pass verifySignatures even when REQUIRE_SIGNATURES is enabled — defeating the entire signed-plugin security model.
- **Fix:** Do not expose trusted-key insertion as a general MCP tool. Restrict trust-anchor management to an out-of-band admin channel (env/CLI/file provisioning), or require a separate privileged scope and operator confirmation. At minimum gate it behind an explicit env flag that is off by default.

#### `no-plugin-tool-tests` — Zero test coverage for all 65+ plugin tool handlers — the primary product surface is untested

- **Category:** test-coverage | **Launch-blocking:** yes
- **Location:** `testing/helpers/typed_plugin_harness.js:34`
- **Impact:** The entire discovery tool surface (the reason the product exists) ships with no behavioral tests. Regressions in sanitizeHost, buildSnmpArgs credential handling, proxmox path interpolation, credential AES encrypt/decrypt, memory-cmdb regex query, etc. would pass CI silently. For an enterprise launch this is the single largest coverage gap.
- **Fix:** Add per-plugin handler tests that invoke handlers via captureTypedPlugin(...).findTool(name).handler(args): at minimum assert (a) valid input returns expected content shape, (b) invalid/malicious input (leading-dash ports, path-traversal node/vmid, ReDoS pattern) is rejected or neutralized, (c) errors do not leak raw stderr/paths. Adopt node:test (built-in, no new dep) as the runner.

#### `oauth-completely-untested` — OAuth authentication/authorization layer has no tests despite carrying multiple critical auth-bypass defects

- **Category:** test-coverage | **Launch-blocking:** yes
- **Location:** `src/runtime/oauth.ts:1`
- **Impact:** The auth layer is where the highest-severity security defects live (per the runtime-server map: /mcp OAuth bypass, JWT rejection, mcp_ backdoor). None would be caught by the current suite. Shipping an unauthenticated-by-mistake server to a public audience is a launch-level risk.
- **Fix:** Add oauth.test.js exercising: JWT format acceptance, skip-path behavior for the actual mounted /mcp path, dev-token rejection when NODE_ENV=production, introspection success/failure via a stubbed fetch, and audience mismatch rejection. These are pure-function/middleware tests requiring no live infra.

#### `no-test-framework-or-coverage` — No test framework, test runner, or coverage tooling — pass/fail is bare process exit codes

- **Category:** test-coverage | **Launch-blocking:** no
- **Location:** `package.json:16`
- **Impact:** Enterprise reviewers expect a coverage number and a real runner. Without one, coverage gaps (plugins, oauth, marketplace, crypto) are invisible and unmeasurable, and there is no per-test isolation, retry, or timeout policy. Ad-hoc PASS strings are easy to leave stale.
- **Fix:** Adopt the built-in `node:test` runner + `node --experimental-test-coverage` (or c8) — zero new production deps. Convert the existing scripts to `node --test testing/`. Add a coverage threshold gate. This also fixes the double-build (see separate finding).

### P2-medium

#### `engines-node-23-eol-nonlts` — engines node>=23 floors on an EOL non-LTS line while the image runs Node 24

- **Status:** **RESOLVED**. `engines.node` is now `"^22.15.0 || >=24"`. The plain `">=22"` it passed through in the meantime was still wrong in a way the original finding did not anticipate: eslint 10.8.0 and the whole `@eslint/*` family require `^20.19.0 || ^22.13.0 || >=24`, so a contributor on Node 22.0–22.12 satisfied the declared engine and got EBADENGINE anyway — a hard failure under `engine-strict`. The `^22.13.0` that replaced it was then too LOW for the runtime it gates: the systemd unit `scripts/install_ubuntu.sh` writes runs `node --use-system-ca`, and that flag only reached the 22.x line in **22.15.0**. A host on 22.13.0 or 22.14.x satisfied the declared range, passed the installer preflight, built cleanly, and then failed at `ExecStart` with `bad option: --use-system-ca`, restart-looping under `Restart=on-failure` with nothing pointing back at the version. `apt` installs whatever `nodejs` the distro ships with no pinning, so the window was reachable. The flag was kept rather than dropped because `docker/Dockerfile` runs with it too — removing it from the unit alone would leave bare-metal installs quietly NOT trusting the system CA store while the container does, and a silent divergence in TLS trust is worse than a version floor. The installer preflight reads the range out of `package.json` rather than restating it, so it moved with this. Note `better-sqlite3@12.8.0` separately caps at `25.x`, which `>=24` does not express; that is a dependency-side constraint and is not encoded here.
- **Category:** build-release | **Launch-blocking:** no
- **Location:** `package.json:72`
- **Impact:** Contributors on Node 22 LTS are told (by the engines field / npm EBADENGINE warning) they're unsupported, while the real supported runtime is 24. Confusing and slightly unprofessional for a launch; not build-breaking.
- **Fix:** Set the floor to a supported LTS you actually test against — `">=20"` or `">=22"` if the code runs there, or `">=24"` to match Docker — and add a `.nvmrc`/engines note. Pick one intended runtime and align Dockerfile, engines, and docs.

#### `handler-as-never-cast-all-plugins` — 'as never' casts across all 10 plugins and core loader defeat SDK handler type checking

- **Category:** code-quality | **Launch-blocking:** no
- **Location:** `plugins/src/snmp/src/index.ts:219`
- **Impact:** `as never` is the most aggressive TS escape hatch — it silences ALL type checking on the handler/config argument. A handler with a wrong signature or return shape compiles clean across every plugin. This is a systemic type hole hiding the real SDK typing mismatch rather than resolving it, undermining the 'TypeScript-first' enterprise claim. The uniformity shows a copy-pasted workaround, not an isolated pragmatic cast.
- **Fix:** Resolve the underlying SDK type friction once: define a properly typed tool-registration helper (or correct the ToolDefinition handler type to match the SDK's ToolCallback) so plugins register without casts. If a cast is truly unavoidable at the SDK boundary, narrow it to `as ToolCallback` in a single shared wrapper, not `as never` repeated 9+ times.

#### `dev-validation-script-in-runtime-build` — Dev validation script with console.log ships in src/ and compiles into runtime dist-ts/

- **Category:** code-quality | **Launch-blocking:** no
- **Location:** `src/validate-typed-plugin-manager.ts:132`
- **Impact:** A developer-only validation tool is bundled into the production compiled output that the Docker image runs from, mixing test tooling with runtime code. Enterprise builds keep dev harnesses out of the runtime artifact. Minor bloat plus a console.log-bearing module in the shipped tree.
- **Fix:** Move validate-typed-plugin-manager.ts under testing/ (or a scripts/ dir) excluded from tsconfig's include, or add a separate tsconfig for it, so it is not emitted into dist-ts/src/.

#### `duplicated-shared-ts-per-plugin` — Per-plugin shared.ts response helpers copy-pasted across 9 plugins with drift

- **Category:** code-quality | **Launch-blocking:** no
- **Location:** `plugins/src/nmap/src/shared.ts:1`
- **Impact:** Copy-paste of the same utility into every plugin with divergence means a bug fix or response-format change must be applied 9 times and behavior already differs between plugins (e.g. error-message handling). This is exactly the maintenance-cost/consistency smell an enterprise reviewer flags, and the per-plugin bundling requirement (each dist is independent) does not justify divergent source.
- **Fix:** Extract a single shared helper module (published as a workspace package or a copied-at-build-time source of truth) and generate/import it identically into each plugin, or at minimum make the 9 files byte-identical and lint-enforce it.

#### `tracked-temp-and-zip-cruft` — Tracked temp file and 10 committed plugin zip artifacts

- **Category:** code-quality | **Launch-blocking:** no
- **Location:** `tmp-amqp-drill-check.txt:1`
- **Impact:** Committed temp files and build-output zips in a public launch repo signal poor hygiene and create stale-artifact risk (the committed zip can diverge from current plugin source). A reviewer cloning the repo sees generated binaries tracked as source.
- **Fix:** git rm tmp-amqp-drill-check.txt; git rm the plugins/builtin/_.zip artifacts and add plugins/builtin/_.zip to .gitignore (build them in CI/Docker). This mirrors the repo's own extraction checklist which says to rebuild rather than commit these.

#### `update-registers-new-before-removing-old-duplicate-name-on-install` — update() hot-swap installs and activates the new version before deactivating the old, so a version that keeps its tool names collides with itself

- **Status:** **FIXED 2026-10-25.** It was confirmed on the live server first: updating prometheus 1.0.0 to 1.0.1 failed with `Tool prometheus_query is already registered` and left exactly the state described below. `update()` now installs without activating, withdraws the old version, then activates the new one. A failed update restores the old version and removes the new one. `testing/test_plugin_update_same_names.js` covers it; see CHANGELOG. Earlier status, kept for the record: **NARROWED** — PR #23 closed the stale-tool half, not the ordering half. Real unregistration now exists, so failure mode (2) is gone: once `deactivate(previous.id)` runs it genuinely removes the old version's tools from every live session. Failure mode (1) is untouched, because `update()` still calls `install(newSource, { autoActivate: true })` and only then `await deactivate(previous.id)` (`src/plugins/plugin-manager.ts:776-782`). The finding is retitled accordingly.
- **Category:** correctness | **Launch-blocking:** no
- **Location:** `src/plugins/plugin-manager.ts:776`
- **Impact:** The common case for an update is that the new version registers the SAME tool names as the old one, which is still live. Registering a duplicate name throws in the SDK, so the update aborts — and it aborts after `setPluginLifecycleState(previous.id, 'updating')` with no rollback, leaving the previous version pinned in 'updating' and the new row half-installed. Nothing in the codepath unwinds that; recovery is manual.
- **Fix:** Deactivate the previous version's live registrations BEFORE activating the new one (or install with `autoActivate: false`, deactivate the old, then activate). Wrap the whole sequence so a failure restores the previous version's lifecycle state instead of leaving it in 'updating'.

#### `http-session-map-unbounded` — HTTP session map has no idle timeout, cap, or eviction; clients that never DELETE accumulate forever

- **Category:** correctness | **Launch-blocking:** no
- **Location:** `src/transports/core/streamable-http-transport.ts:314`
- **Impact:** Long-running servers with churny HTTP clients accumulate StreamableHTTPServerTransport objects unboundedly -> memory growth and per-session emitLog fan-out cost (logging.ts:62-67 iterates all session ids on every log). No backpressure protects against a client repeatedly initializing to exhaust memory.
- **Fix:** Track last-activity per session, add a periodic sweep to close idle sessions past a TTL, and enforce a configurable max concurrent session cap (reject new initialize when exceeded).

#### `shutdown-reentrancy-double-stop` — shutdown() is not reentrancy-guarded; a second signal (or uncaughtException during teardown) re-runs stopServer concurrently

- **Category:** correctness | **Launch-blocking:** no
- **Location:** `src/server.ts:206`
- **Impact:** Two concurrent teardowns race over the same HTTP server (double server.close() -> 'Server is not running' ERR), AMQP transport (double close -> throw), and the transport-state singleton. During an uncaughtException storm this compounds (each rejection triggers another shutdown). Can turn a clean exit into an error exit or a hang.
- **Fix:** Add a module-level `let shuttingDown = false` guard at the top of shutdown() that returns early (or awaits a shared shutdown promise) on re-entry. Null managedTransports before awaiting teardown, or capture it into a local and clear immediately.

#### `server-singleton-reuse-start-stop-start` — createMcpServer singleton is never reset by stopServer, so start->stop->start reuses a stale McpServer with duplicate plugin bootstrap

- **Category:** correctness | **Launch-blocking:** no
- **Location:** `src/server.ts:150`
- **Impact:** A restart-without-process-exit (used by tests via getServerInstance/getManagedTransports exports at 251-257, and any embedding host) reconnects fresh transports to a McpServer that still holds all previously-registered tools/handlers; the SDK Protocol's single _transport is rebound. State from the prior lifecycle (registrations, per-session log levels never pruned) persists. Not hit in the CLI single-shot path but a real defect for the exported programmatic API.
- **Fix:** Reset serverInstance = null and serverInitialization = null in stopServer (guarded), or document that the server singleton is process-lifetime and restart requires a new process.

#### `partial-transport-state-on-no-transports-throw` — When no transports start, managed state (and possibly a background AMQP recovery loop) is left installed before startServer throws

- **Category:** correctness | **Launch-blocking:** no
- **Location:** `src/server.ts:179`
- **Impact:** On a total transport-start failure the process throws but does not exit immediately (only exitCode set); meanwhile the AMQP adapter's unref'd recovery timer and the transport-state singleton remain live. The published transport-state singleton points at half-constructed transports. Combined with unref'd timers the process may exit, but any lingering non-unref'd work (e.g. an in-flight connect) leaves partial state and confusing logs.
- **Fix:** In startServer, on the 'no transports' path call stopServer()/clearManagedTransports() and the AMQP adapter's stop() before throwing, so background recovery is cancelled and the singleton is cleared.

#### `global-log-level-mutable-by-any-client` — logging/setLevel from any client unconditionally mutates the GLOBAL default level, affecting all sessions

- **Category:** correctness | **Launch-blocking:** no
- **Location:** `src/runtime/logging.ts:98`
- **Impact:** Any connected MCP client issuing logging/setLevel changes the process-wide defaultLevel, which gates stdio and AMQP log emission and the fallback level for every HTTP session without its own override (emitLog 70-73, getSessionLevel 46-48). One client can silence or flood logging for the whole server and all other clients.
- **Fix:** Only apply the level to the caller's validated session; require a real session id resolved from the transport, and do not mutate defaultLevel from a per-client request (or restrict it to an admin scope).

#### `node-fetch-unused-legacy` — node-fetch@2 declared as production dependency but imported nowhere; legacy CJS v2 line

- **Category:** dependency-supply-chain | **Launch-blocking:** no
- **Location:** `package.json:88`
- **Impact:** Dead production dependency enlarging the install/attack surface with an unmaintained legacy package and its old transitive tree, for no runtime benefit (Node >=23 has global fetch). Ships to anyone consuming the package.
- **Fix:** Remove node-fetch from dependencies; rely on global fetch (Node >=18). Regenerate the lockfile.

#### `mcp-types-unused-prod-dep` — mcp-types declared as production dependency but unused; it is the sole prod path that drags typescript into the tree

- **Category:** dependency-supply-chain | **Launch-blocking:** no
- **Location:** `package.json:86`
- **Impact:** An unused production dependency that additionally couples the project's compiler resolution to a third-party package (see typescript-undeclared finding). Removing it would eliminate one accidental typescript source and shrink the production tree, but must be coordinated with declaring typescript explicitly first so the build doesn't lose its only compiler.
- **Fix:** Confirm mcp-types is genuinely unused (the project uses @modelcontextprotocol/sdk + zod for types) and remove it. Ensure typescript is declared in devDependencies BEFORE removal so `npx tsc` still resolves.

#### `prebuild-install-tar-fs-deprecated-native` — Native-addon supply chain (better-sqlite3) relies on deprecated prebuild-install + tar-fs; consumers need a C toolchain on cache miss

- **Category:** dependency-supply-chain | **Launch-blocking:** no
- **Location:** `package-lock.json:1567`
- **Impact:** On any platform/Node combo without a matching prebuilt binary, `npm install` falls back to compiling from C++ source (the Dockerfile already forces `npm_config_build_from_source=true`), requiring python + a C toolchain on the consumer machine. A deprecated, unmaintained install-script dependency (prebuild-install) in the critical install path is a latent supply-chain and reliability risk; tar-fs has a history of path-traversal CVEs.
- **Fix:** Document the native-build prerequisites for consumers; pin engines to the tested LTS majors (e.g. `>=20 <25`) so prebuilt better-sqlite3 binaries exist; run `npm audit` in CI to catch tar-fs/prebuild-install advisories; consider tracking better-sqlite3 updates that drop prebuild-install.

#### `no-audit-or-provenance-gate` — No dependency audit / provenance gate anywhere in build, test, or deploy paths

- **Category:** dependency-supply-chain | **Launch-blocking:** no
- **Location:** `package.json:6`
- **Impact:** Known-vulnerable or malicious transitive updates (this project pulls everything through caret ranges and transitive wildcards like @types/node `*`) reach builds and the published image with no automated gate. For a public enterprise launch this is a missing baseline control.
- **Fix:** Add a CI workflow running `npm ci` + `npm audit --audit-level=high` (or `npm audit signatures` for provenance) on PRs; fail the build on high/critical advisories; consider `--ignore-scripts` with an allowlist for the two known native packages.

#### `keycloak-realm-realorg-redirect` — Real external ServiceNow org URL leaked in realm redirect URIs

- **Category:** docker-deploy | **Launch-blocking:** yes
- **Location:** `docker/keycloak-realm.json:35`
- **Impact:** Publishing exposes a third party's ServiceNow tenant hostname (a temporary demo instance) that has no place in a public lab realm. It is an accidental information disclosure. `webOrigins: ["*"]` (line 37-39) additionally makes the client CORS-open to any origin.
- **Fix:** Strip redirectUris down to the lab-local values (localhost:3000, localhost:6270) and remove `oauth.pstmn.io` and the ServiceNow entry before publishing. Replace `webOrigins: ["*"]` with the explicit lab origins.
- **Status:** **RESOLVED.** The realm's only redirect URI is `http://localhost:6270/*` and its only web origin is `http://localhost:6270`. The ServiceNow hostname was removed from history as well as from the tree before publication.

#### `buildtime-mib-download-unpinned` — MIB files downloaded at build from unpinned git master with silent empty-file fallback

- **Category:** docker-deploy | **Launch-blocking:** no
- **Location:** `docker/Dockerfile:58`
- **Impact:** Image builds are network-dependent and non-deterministic: a librenms master change alters MIB contents, an outage silently produces empty MIB files (SNMP features degrade with no error), and the single hardcoded apk mirror is a build-time single point of failure. Not reproducible and fragile for a published image.
- **Fix:** Vendor the required MIBs into the repo and COPY them, or pin to a specific librenms commit SHA and fail the build (remove the `touch` fallback) if download fails. Remove the single-mirror sed rewrite or make it override-able.

#### `runtime-image-ships-src-docs` — Runtime image ships TypeScript sources, full plugin sources, and internal docs tree

- **Category:** docker-deploy | **Launch-blocking:** no
- **Location:** `docker/Dockerfile:81`
- **Impact:** The published image is bloated with source and internal documentation that has no runtime need. `src/` is shipped as a workaround for the known schema.sql-not-copied defect, and docs/ ships internal roadmap content into a public image. Larger attack surface and information leak in the distributed artifact.
- **Fix:** Copy only the single schema JSON needed (not all of docs/); add a build step to emit schema.sql/schema JSON into dist-ts (fixing the root plugin-db defect) so `src/` need not be shipped. Exclude planning docs from the image.

#### `docker-copies-only-package-json-no-lockfile` — Docker builder copies package.json only and runs npm install (no lockfile) -> non-reproducible images

- **Category:** docker-deploy | **Launch-blocking:** no
- **Location:** `docker/Dockerfile:5`
- **Impact:** Image builds are not reproducible: two builds of the same commit can pull different transitive versions (including a different tsc), so 'works on my build' is unreliable. Undesirable for an enterprise release advertising a pinned `:alpha` image.
- **Fix:** COPY package-lock.json alongside package.json and use `npm ci` (with `--omit=dev` handled after the build step, since tsc is needed at build time). This pins the exact tree the lockfile describes.

#### `log-level-not-honored` — LOG_LEVEL is documented as a functional core runtime var but the logger ignores it entirely

- **Category:** docs-accuracy | **Launch-blocking:** no
- **Location:** `docs/ENVIRONMENT_VARIABLES.md:29`
- **Impact:** Operators setting LOG_LEVEL to reduce noise (e.g. in production) see no effect; debug output is always emitted. Documentation overstates a control that does not exist.
- **Fix:** Either implement level filtering in src/utils/logger.ts keyed off LOG_LEVEL, or annotate ENVIRONMENT_VARIABLES.md:29 that LOG_LEVEL currently seeds only the MCP notification level (src/runtime/logging.ts) and does not gate stderr console output.

#### `env-doc-contradicts-committed-env-example` — ENVIRONMENT_VARIABLES.md tells readers integration values are deployment-local, but the committed .env.example hardcodes real-looking Proxmox/Zabbix credentials

- **Category:** docs-accuracy | **Launch-blocking:** no
- **Location:** `docs/ENVIRONMENT_VARIABLES.md:197`
- **Impact:** A public reader following the documentation's own guidance would be surprised the shipped example commits concrete host IPs and passwords, weakening trust in both the docs and the repo's security posture.
- **Fix:** Replace the concrete values in .env.example (lines 132-134, 146-149) with placeholders (`<zabbix-password>`, `<proxmox-host>`, `<proxmox-password>`) so the example file matches the documented deployment-local principle.

#### `security-md-broken-refs-false-claims` — SECURITY.md contains broken file references and a false 'placeholder' claim

- **Category:** licensing | **Launch-blocking:** no
- **Location:** `SECURITY.md:6`
- **Impact:** Publishing a security policy that points at non-existent files and misstates the credential default misleads readers and undermines trust in the project's security posture at launch.
- **Fix:** Rewrite/replace SECURITY.md so every referenced path exists in this repo; correct or remove the ZABBIX_PASSWORD 'placeholder' claim.

#### `notice-dangling-svg-attribution` — NOTICE attributes Font Awesome to a file that does not exist in the repo

- **Category:** licensing | **Launch-blocking:** no
- **Location:** `NOTICE:13`
- **Impact:** The only concrete third-party attribution in NOTICE points at an asset that was left behind in the legacy repo. Either the Font Awesome dependency is obsolete (attribution is misleading clutter) or an attributed asset is actually missing. A NOTICE file with a dangling third-party attribution is a legal-hygiene defect for a public MPL release.
- **Fix:** Confirm whether any Font Awesome asset ships in 3.0. If not, delete the Font Awesome block (NOTICE:8-13). If it does, restore the asset and fix the path.

#### `no-copyright-ownership-notice` — No copyright ownership statement anywhere in the repository

- **Category:** licensing | **Launch-blocking:** no
- **Location:** `NOTICE:1`
- **Impact:** MPL-2.0 governs copyright licensing but does not itself assert who holds copyright. Without any ownership notice, downstream users and contributors cannot identify the rights-holder, weakening the license's enforceability and the CLA/contribution story at launch.
- **Fix:** Add an explicit 'Copyright (c) 2026 VibeForge Systems' line to NOTICE (and optionally README's license section), naming the same legal entity as package.json author.

#### `missing-oss-governance-metadata` — Missing CONTRIBUTING, CODE_OF_CONDUCT, CHANGELOG, and .github/ templates

- **Category:** licensing | **Launch-blocking:** no
- **Location:** `package.json:1`
- **Impact:** An 'enterprise quality' public OSS launch is expected to include a contribution guide (which also establishes the inbound license / DCO terms for contributions under MPL-2.0), a code of conduct, and issue/PR templates. Their absence weakens the governance and legal-contribution story and is immediately visible on the GitHub repo landing page.
- **Fix:** Add CONTRIBUTING.md (stating contributions are accepted under MPL-2.0 / inbound=outbound or a DCO), CODE_OF_CONDUCT.md, an initial CHANGELOG.md, and .github/ issue + PR templates before the public announcement.

#### `notice-dangling-svg-ref` — NOTICE attributes Font Awesome to a docs SVG that does not exist in the repo

- **Category:** licensing | **Launch-blocking:** no
- **Location:** `NOTICE:13`
- **Impact:** The legal NOTICE file asserts a third-party attribution for an asset the repo does not ship, misrepresenting the project's actual dependency/attribution surface in a file that ships with the MPL-2.0 distribution.
- **Fix:** Remove the Font Awesome block from NOTICE (NOTICE:8-13) unless an actual Font Awesome asset is added, in which case fix the file reference. Verify no other NOTICE attributions reference removed legacy assets.

#### `proxmox-path-injection-no-encode` — Proxmox node/vmid interpolated into API path without encodeURIComponent

- **Category:** security | **Launch-blocking:** no
- **Location:** `plugins/src/proxmox/src/index.ts:74`
- **Impact:** A caller can traverse the Proxmox API namespace (e.g. node='../access/users') or inject query parameters, reaching endpoints beyond the intended node/VM scope on the authenticated Proxmox connection.
- **Fix:** encodeURIComponent(node) and encodeURIComponent(vmid) before interpolation, and validate against a strict charset (Proxmox node names / numeric vmid).

#### `proxmox-tls-disable-via-notes` — Proxmox TLS verification silently disabled by free-text notes field

- **Category:** security | **Launch-blocking:** no
- **Location:** `plugins/src/proxmox/src/client.ts:133`
- **Impact:** An operator (or an attacker who can write a credential's notes via mcp_od_credentials_add) can disable TLS certificate verification for Proxmox, exposing the admin password and session ticket to man-in-the-middle interception.
- **Fix:** Remove the notes-based override; if opt-out is needed, gate it behind an explicit, clearly-named boolean credential field plus a server-side env allowlist, and log a loud warning when verification is disabled.

#### `snmp-secrets-on-cmdline` — SNMP v3 auth/priv keys and community strings passed as process arguments

- **Category:** security | **Launch-blocking:** no
- **Location:** `plugins/src/snmp/src/tools.ts:213`
- **Impact:** Plaintext SNMP credentials are visible to any local user via ps / /proc/<pid>/cmdline while the child runs, leaking auth and privacy keys. Values beginning with '-' are also an argument-injection vector into the snmp binary's own flag parser.
- **Fix:** Pass SNMP credentials via a config file or stdin (net-snmp supports -C / config files) rather than argv, or use the net-snmp native library instead of shelling out. Validate host/oid/keys to reject leading '-'.

#### `sdk-test-broken-missing-module` — test:sdk is broken — Test 6 requires ../tools/credentials_manager which does not exist in this repo

- **Category:** test-coverage | **Launch-blocking:** no
- **Location:** `testing/test_sdk_server.js:276`
- **Impact:** The one test that boots the real server end-to-end (stdio protocol, tool-count >=50, resource registry) is dead-on-arrival and excluded from `npm test` anyway (only in test:sdk), so its useful assertions never run in any gating path.
- **Fix:** Delete or rewrite testHhCredentialManager to use plugins/src/credentials via captureTypedPlugin, and wire test:sdk into a CI job (it needs node_modules but no external infra for tests 1/2/5/6/7).
- **Status:** **RESOLVED**, but not as prescribed, and the correction is the useful part. Measured on main before touching anything: the file had never exited 0 in the life of the repository — `git log -S` puts the `../tools/credentials_manager` require in the first commit (5cfcfe9), and `tools/` has never existed here. Six of its seven tests were then checked against what exists TODAY rather than what existed when the finding was written: test 1 (server module loads) and test 2 (`activeTools >= 50`) and test 3 (resource/prompt counts are numbers) are all subsumed by `test_conformance_harness.js`, which compares the registry to the WIRE — a hardcoded floor of 50 and a `typeof x === 'number'` cannot fail in any way that suite would not already have failed. Test 5 (eight named plugins register at least one tool) is subsumed by `test_manifest_capability_truth.js`, which checks every DISCOVERED plugin's registered names against its manifest, and by `test_plugin_tool_handlers.js` for schema behaviour. Test 4 is the dead require. Test 7 called `resolve()` on connection error AND on timeout — it could only fail if some unrelated process happened to be serving :3000 non-200, so it was worse than absent. So "wire test:sdk into CI" would have gated four assertions that cannot fail and one that fails for the wrong reasons. What was NOT covered anywhere is test 6: booting `dist-ts/src/main.js` as a PROCESS and completing an MCP handshake on its stdout. That is now `testing/test_stdio_boot_handshake.js`, in `test:policy:contract`, with the handshake assertions given teeth (id-matched initialize response, protocol version checked against the SDK's own `SUPPORTED_PROTOCOL_VERSIONS`, `tools/list` served by the child) plus the invariant the old file never looked at — see the entry below. `npm run test:sdk` is deleted; a script that has never run is a trap for whoever tries it next.

#### `smoke-tests-excluded-from-npm-test` — Server-boot and live-broker tests (test_sdk_server, test_amqp_broker_smoke) are orphaned from npm test; no end-to-end protocol test gates releases

- **Category:** test-coverage | **Launch-blocking:** no
- **Location:** `package.json:17`
- **Impact:** No gating test ever drives the actual MCP protocol handshake against the real server. The transport smoke tests use mock servers (test_transport_manager.js:34 `mockServer={async connect(){}}`) or a bare McpServer with no plugins, so `tools/list`, `initialize`, and real request routing are never verified in CI. A protocol regression ships undetected.
- **Fix:** Fix and add test_sdk_server to `npm test`. Provide a compose-gated integration job that starts RabbitMQ and runs test_amqp_broker_smoke.js. Add a real stdio/HTTP initialize+tools/list assertion to the default suite.
- **Status:** **NARROWED.** Closed: "no gating test ever drives the actual MCP protocol handshake against the real server". Two things now do, and deliberately at different levels. `test_conformance_harness.js` drives a real SDK client against the real plugin set over InMemoryTransport, in-process, and is the better test of what the server SERVES. `test_stdio_boot_handshake.js` spawns `node dist-ts/src/main.js` in stdio mode and does `initialize` + `notifications/initialized` + `tools/list` over a real pipe, which is what an stdio MCP host actually gets and the only place the entrypoint, the stdio framing and the plugin bootstrap are exercised together. It also asserts something neither the finding nor the old file considered: **fd 1 carries newline-delimited JSON-RPC and nothing else**. That invariant is stated in comments in `src/transports/core/streamable-http-transport.ts` and honoured by `src/utils/logger.ts` writing to stderr, and until now was enforced by nobody — one `console.log` on the boot path breaks every stdio client and no test would have noticed. Proven by injecting it: switching `logger.ts` to `process.stdout.write`, rebuilding and re-running fails with `FAIL stdout carries JSON-RPC and nothing else`. Both suites are in `test:policy`, so both gate. STILL OPEN, and this entry stays open for it: `test_amqp_broker_smoke.js` is still reachable from no script and needs the compose-gated job the fix describes.

#### `flaky-timing-recovery-test` — AMQP health-recovery test asserts on wall-clock-timed recovery state transitions — inherently flaky under CI load

- **Category:** test-coverage | **Launch-blocking:** no
- **Location:** `testing/test_amqp_health_recovery.js:126`
- **Impact:** Timing-coupled assertions produce intermittent red builds, which erode trust in the suite and encourage retry-until-green. Not a product bug but a test-quality/enterprise-CI reliability issue.
- **Fix:** Make the recovery scheduler injectable (fake timers / a clock seam) and assert on state after deterministic event pumps rather than sleeps, mirroring the setTimeout-override pattern already used in test_amqp_transport.js:155-158.

#### `integrity-crypto-signing-untested` — Plugin integrity, signature verification, marketplace, and credential crypto have no unit tests

- **Category:** test-coverage | **Launch-blocking:** no
- **Location:** `src/plugins/integrity/signature-verifier.ts:1`
- **Impact:** The trust/integrity machinery that gates remote plugin installation — and the crypto protecting stored credentials — is unverified. A break in hash comparison, signature verification, or decrypt (e.g. the credentials AES-CBC malleability / rotateKey path) would not be caught. High-consequence, security-relevant code paths.
- **Fix:** Add unit tests: (1) computeDistHash determinism + tamper detection, (2) verifySignature success with an in-test Ed25519 keypair and failure on tampered hash, (3) local-import rejects a zip with `../` traversal entries, (4) credentials encrypt→decrypt round-trip and rejection of malformed ciphertext.

### P3-low

#### `tests-couple-to-private-internals` — AMQP transport tests reach into private methods and test-only seams, coupling the suite to implementation details

- **Category:** code-quality | **Launch-blocking:** no
- **Location:** `testing/test_amqp_transport.js:161`
- **Impact:** Tests break on internal refactors even when public behavior is unchanged, and validate private control flow rather than observable contracts — reduces refactor safety and signals the absence of a public test API.
- **Fix:** Drive reconnect via public events (emit connection 'error'/'close' through the mock, as the mock already supports at test_amqp_transport.js:21-26) instead of calling private methods; document the _connectFn/_transportFactory seams as an explicit test-support interface.

#### `internal-migration-docs-in-src` — Internal migration notes shipped inside src/ (and into the Docker image)

- **Category:** code-quality | **Launch-blocking:** no
- **Location:** `src/MIGRATION_NOTES.md:1`
- **Impact:** Internal migration commentary embedded in the source tree reads as work-in-progress in a public repo and is redundantly shipped in the runtime image. Low severity but contributes to the 'mid-migration internal repo' impression at launch.
- **Fix:** Move migration/internal notes to docs/ (or delete if superseded) and keep src/ limited to source code.

#### `install-copy-no-rollback-orphan-row` — install() inserts the DB row before copying files; a copy failure orphans an 'installed' plugin with a bundle blob but no extraction

- **Category:** correctness | **Launch-blocking:** no
- **Location:** `src/plugins/plugin-manager.ts:328`
- **Impact:** A failed copy leaves a committed plugin row in state 'installed' (or 'active' if autoActivate) with a valid bundle_blob but no plugin_extractions record. Subsequent activate -> resolvePluginRoot (plugin-manager.ts:138-148) finds no current extraction and (for non-builtin) throws 'No plugin root available', wedging the plugin: it cannot activate and a re-install fails the duplicate check (plugin-manager.ts:314-316).
- **Fix:** Wrap the insert+copy+saveExtractionRecord in a compensating transaction: on copy/extraction failure, delete the plugin row (and audit) so the install is atomic, or perform the copy before the DB insert.

#### `session-levels-never-pruned` — Per-session log-level map is never pruned on session close, growing unbounded over server lifetime

- **Category:** correctness | **Launch-blocking:** no
- **Location:** `src/runtime/logging.ts:24`
- **Impact:** Every distinct session id that ever calls logging/setLevel leaves a permanent Map entry. Slow unbounded memory growth on long-lived servers with high session churn; also emitLog's per-session iteration keys off the live sessions map so stale entries are dead weight rather than incorrect, but memory grows without bound.
- **Fix:** Delete the sessionLevels entry when a session closes (wire a cleanup callback from the HTTP transport onclose, or sweep entries not present in managed.http.sessions).

#### `logger-ignores-log-level` — Console logger ignores LOG_LEVEL entirely; debug lines are always emitted to stderr

- **Category:** correctness | **Launch-blocking:** no
- **Location:** `src/utils/logger.ts:10`
- **Impact:** Setting LOG_LEVEL=warn/error does not suppress debug/info stderr output — the operator-facing knob documented in ENVIRONMENT_VARIABLES.md has no effect on the internal logger. Noisy logs in production; no way to quiet the server's own diagnostic output. (Separate from the runtime MCP log-notification level in logging.ts.)
- **Fix:** Have createLogger read an effective minimum level (from LOG_LEVEL/config) and drop messages below it, mapping the 4-level ladder appropriately.

#### `amqp-notification-backpressure-ignored` — AMQP publish backpressure and connected-state race can drop or lose outbound notifications silently

- **Category:** correctness | **Launch-blocking:** no
- **Location:** `src/transports/amqp/amqp-server-transport.ts:128`
- **Impact:** Under load or during reconnect windows, list_changed / log notifications published to AMQP are silently dropped (publish returns false with no drain handling, or send throws and is swallowed). Clients relying on AMQP notifications miss capability-change and log events with no error surfaced to the caller.
- **Fix:** Honor the publish() return value (await 'drain' or track and report backpressure), and surface persistent send failures rather than swallowing them as debug warnings.

#### `no-resource-limits` — No memory/CPU limits on any compose service

- **Category:** docker-deploy | **Launch-blocking:** no
- **Location:** `docker/compose.yml:2`
- **Impact:** The AMQP transport retries up to 50 times and the server plus zabbix/postgres/keycloak stack can consume unbounded host memory/CPU; a runaway plugin (e.g. the snmp 254-way fan-out noted elsewhere) has no cgroup cap. Not a launch blocker but below enterprise-quality expectations.
- **Fix:** Add `deploy.resources.limits` (memory + cpus) to at least the mcp-server service and the heavier lab services.

#### `healthcheck-hardcoded-port` — Healthcheck port hardcoded to 6270 while HTTP_PORT is configurable

- **Category:** docker-deploy | **Launch-blocking:** no
- **Location:** `docker/Dockerfile:98`
- **Impact:** Overriding HTTP_PORT makes the container permanently unhealthy (healthcheck hits the wrong port), which under `restart: unless-stopped` and orchestrators can cause restart loops. The deploy scripts already work around a related transport issue by force-injecting http mode.
- **Fix:** Reference the env var in the healthcheck, e.g. `wget ... http://localhost:${HTTP_PORT}/health` via a shell-form CMD-SHELL, so the check tracks the configured port.

#### `snmp-agents-runtime-apk` — Lab SNMP agents apk-install net-snmp at container start (non-deterministic runtime install)

- **Category:** docker-deploy | **Launch-blocking:** no
- **Location:** `docker/compose.yml:109`
- **Impact:** These lab services require network egress at every start and pull whatever net-snmp/alpine is current, so behavior drifts over time and fails offline. Minor because they are lab-only under the snmp profile, but it is non-reproducible and uses `:latest`.
- **Fix:** Pin `alpine:3.x`, and prefer a prebuilt image with net-snmp baked in (or a Dockerfile) instead of runtime apk add.

#### `readme-repo-layout-omissions` — README Repo Layout omits tracked realities (NOTICE, SECURITY.md, .env.example, package-lock.json, committed dist-ts/)

- **Category:** docs-accuracy | **Launch-blocking:** no
- **Location:** `README.md:46`
- **Impact:** Minor accuracy gap; a reader comparing the documented layout to the actual clone finds undocumented top-level files, including the committed build output the repo's own checklist says to drop.
- **Fix:** Update README.md:46-59 to reflect the actual top-level tree (or explicitly note it is abbreviated). Resolve the committed dist-ts/ separately per the known finding.

#### `no-per-file-mpl-headers` — No MPL-2.0 Exhibit A header on any source file

- **Category:** licensing | **Launch-blocking:** no
- **Location:** `src/server.ts:1`
- **Impact:** MPL-2.0 is a file-level copyleft license; Exhibit A explicitly recommends attaching the notice to each source file so the license travels with individual files when copied out of the repo. Absent headers, a file extracted from the repo carries no license indication — a real risk for a plugin platform whose files are meant to be redistributed. LICENSE:154 permits the fallback of a directory LICENSE file, so this is polish rather than blocking.

<!-- REUSE-IgnoreStart -->

- **Fix:** Add a one-line SPDX header ('// SPDX-License-Identifier: MPL-2.0') or the Exhibit A notice to each TS source file (a codemod can do this), at minimum to the distributable plugin sources under plugins/src/.

<!-- REUSE-IgnoreEnd -->

- **Status:** **RESOLVED** by `REUSE.toml`, which declares MPL-2.0 for every file in one place (`reuse lint` is clean), with the license texts in `LICENSES/`. Per-file headers remain optional polish: MPL-2.0 §Exhibit A allows the notice to sit in a top-level file.

#### `plugin-manifest-license-inconsistent` — 7 of 10 plugin manifests omit the license field

- **Category:** licensing | **Launch-blocking:** no
- **Location:** `plugins/src/nmap/mcp-plugin.json:1`
- **Impact:** Plugins are packaged and redistributed as standalone artifacts (each ships its own dist/ and can be installed from a URL/marketplace). Inconsistent/absent license metadata on distributable units means most built-in plugins ship with no declared license, ambiguous for downstream consumers.
- **Fix:** Add '"license": "MPL-2.0"' to all 10 mcp-plugin.json manifests for consistency with the repo license.

#### `error-message-leakage` — Raw error messages (stderr, paths, hostnames) returned verbatim to MCP clients

- **Category:** security | **Launch-blocking:** no
- **Location:** `plugins/src/net-utils/src/tools.ts:49`
- **Impact:** Command stderr, absolute filesystem paths, internal hostnames, and container/project details leak to callers, aiding reconnaissance. Low severity on its own but compounds the injection/SSRF surface.
- **Fix:** Return a generic error to the client and log the detailed error server-side; strip paths/hostnames from any message surfaced to callers.

#### `jwt-format-regex-rejects-dots` — Token format validation rejects all JWTs, forcing reliance on the dev backdoor

- **Category:** security | **Launch-blocking:** no
- **Location:** `src/runtime/oauth.ts:74`
- **Impact:** With a real OAuth provider (e.g. the bundled Keycloak) issuing JWT access tokens, every legitimate token is rejected. Operators are pushed toward the mcp_ dev-token path (a P0 backdoor) to get anything working, worsening the security posture. Primarily a correctness defect with security consequences.
- **Fix:** Allow '.' in the token format regex (and '~','+','/' if opaque tokens may use them), or drop the pre-introspection format gate entirely and let introspection decide validity.

#### `hardcoded-ports-collision` — Every network test binds a distinct hardcoded port with no fallback — parallelization and shared-CI collisions cause failures

- **Category:** test-coverage | **Launch-blocking:** no
- **Location:** `testing/test_health_func.js:14`
- **Impact:** Blocks safe test parallelization and causes spurious failures on shared runners — a friction point for the enterprise CI story, though low severity because the current serial chain masks it.
- **Fix:** Bind to port 0 and read the assigned port from the listening server, or centralize port config in an env-overridable helper.

---

## Refuted (false positives, do not action)

- `amqp-enabled-default-no-broker` (P2-medium, refuted 5/6): AMQP_ENABLED defaults true against a broker that only exists under a profile, with no depends_on
- `readme-quickstart-typecheck-breaks` (P1-high, refuted 2/3): README Quick Start's first command (npm install && npm run typecheck) fails on a clean clone because typescript is undeclared
- `lockfile-manifest-out-of-sync` (P0-blocker, refuted 6/6): package-lock.json is out of sync with package.json (express recorded as peer-only; @types/node & typescript undeclared)
- `activate-alreadyactive-loads-but-cap-scan-only-on-active` (P2-medium, refuted 4/6): activate() on an already-active plugin re-runs the full loader without lifecycle audit or list-changed, and can double-register
- `docker-strips-plugin-dist` (P0-blocker, refuted 3/3): Docker image ships no plugin dist/ (.dockerignore strips it, builder never rebuilds it) -> container crashes at boot
