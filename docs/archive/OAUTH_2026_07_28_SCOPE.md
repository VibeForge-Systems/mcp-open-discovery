# OAuth 2026-07-28 spec upgrade — scope determination

> **Archived 2026-11-06.** Historical record, not maintained; it may not
> describe the current code. Its live content now lives in
> [OAUTH_DEPLOYMENT.md](../OAUTH_DEPLOYMENT.md#what-the-server-is-and-what-it-is-not)
> and
> [KEYCLOAK_PRODUCTION.md](../KEYCLOAK_PRODUCTION.md#mcp-client-onboarding-dynamic-client-registration).
> See the [archive index](README.md).

> **Point-in-time record.** Written 2026-08-23 against commit `88764bf`; every
> `file:line` citation refers to that revision, and some have since moved. It
> records a scoping decision for the MCP 2026-07-28 spec upgrade and is not kept
> current. For current behaviour see `docs/OAUTH_DEPLOYMENT.md`.

**Question answered here:** which of the four OAuth changes in the MCP 2026-07-28
revision are obligations on THIS codebase, and which fall on the connecting
client or the authorization server.

**Conclusion up front:** none of the four changes require a code change in this
repository. Three are obligations on the MCP _client_; the fourth (RFC 9207
`iss`) is an obligation on the _authorization server_, which in this deployment
is Keycloak, not this codebase. The residual work is one realm check the
maintainer can run in one command, plus this document.

---

## 1. What role does this server actually play?

**This codebase is an RFC 7662 resource server, and nothing else.** Evidence:

### It is a resource server

- Every bearer token presented to `/mcp` passes through the OAuth middleware
  built by `createOauthMiddlewareFactory`
  (`src/runtime/oauth.ts:288-426`), mounted on the MCP path at
  `src/transports/core/streamable-http-transport.ts:250-252`.
- Tokens are validated by **introspection** (RFC 7662): the token is POSTed to
  `OAUTH_INTROSPECTION_ENDPOINT` with HTTP Basic client authentication
  (`src/runtime/oauth.ts:199-235`, Basic header at `213-215`). There is no
  local JWT signature verification and no JWKS fetch — the introspection
  endpoint is the sole authority (also stated in
  `docs/OAUTH_DEPLOYMENT.md`, "What the server is, and what it is not").
- It serves **RFC 9728 protected resource metadata** at
  `/.well-known/oauth-protected-resource`
  (route: `src/transports/core/streamable-http-transport.ts:233-236`;
  payload: `src/runtime/oauth.ts:269-286`), advertising the authorization
  server, supported scopes, and the resource URI.
- It emits `WWW-Authenticate` challenges on 401/403
  (`src/runtime/oauth.ts:185-197`) and enforces per-endpoint scope
  (`src/runtime/oauth.ts:98-106`, `411-421`).
- Token **identity** checks are already in force on the request path:
  - issuer: `validateIssuer` (`src/runtime/oauth.ts:178-183`), enforced at
    `382-395`, on by default (`scripts/install_ubuntu.sh:957` renders
    `OAUTH_VALIDATE_ISSUER=true`).
  - audience: `validateAudience` (`src/runtime/oauth.ts:150-164`), enforced at
    `397-409`, opt-in via `OAUTH_AUDIENCE` because Keycloak only emits the
    resource URI in `aud` when the installer-provisioned audience mapper is
    verified by read-back (`scripts/install_ubuntu.sh:706-764`, gating at
    `950-956`).

### It is NOT an authorization server

- `/.well-known/oauth-authorization-server` is a **302 redirect** to the
  configured external AS
  (`src/transports/core/streamable-http-transport.ts:238-248`), or a 404 when
  none is configured.
- There is no `/authorize`, `/token`, or `/register` endpoint anywhere in
  `src/` (searched; the only HTTP routes are `/`, the health path, the two
  well-known paths, `/oauth-metadata`, and `/mcp` —
  `src/transports/core/streamable-http-transport.ts:206-290`).
- The actual AS is **Keycloak 26.3.2**, pinned in `docker/compose.yml:160`,
  realm `mcp-open-discovery-3` defined in `docker/keycloak-realm.json:2` and
  provisioned/updated by `scripts/install_ubuntu.sh:469-823`.

### It is NOT an OAuth client

- No code in `src/` initiates an authorization flow, redeems an authorization
  code, or performs Dynamic Client Registration against anyone (searched for
  `authorization_code`, `code_verifier`, `registration_endpoint`,
  `redirect_uri`, `application_type` — no hits in `src/`).
- The only OAuth credential this server holds is the introspection client
  (`OAUTH_CLIENT_ID` / `OAUTH_CLIENT_SECRET`, `src/config.ts:10-11`), used
  exclusively to authenticate its own RFC 7662 calls to a single statically
  configured AS. That is resource-server plumbing, not an OAuth client role in
  the authorization-flow sense.

The deployment as a whole does contain an AS (Keycloak, compose profile
`oauth`), so AS-side obligations are discharged by **Keycloak configuration**,
never by TypeScript in this repo.

---

## 2. The four changes, mapped to that role

| #   | Change                                                                                                                      |                                                   Obligation falls on | This repo's exposure                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Verdict                                                                                          |
| --- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 1   | RFC 9207 `iss` in authorization responses (SEP-2468)                                                                        | AS: SHOULD emit. MCP client: MUST validate before redeeming the code. | This server never issues authorization responses (no `/authorize` — see role determination) and never redeems codes. The AS is Keycloak 26.3.2.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | **Not this codebase.** One realm check for the maintainer (section 3).                           |
| 2   | `application_type` REQUIRED in DCR requests (SEP-837)                                                                       |                             Client: MUST specify it when registering. | This repo sends no DCR requests. The DCR endpoint clients register against is Keycloak's, governed by the trusted-hosts policy the installer configures (`scripts/install_ubuntu.sh:766-799`; default trusted host `claude.ai`, line `55`). The SEP places the MUST on the registering client; an AS that tolerates its absence is not this repo's defect to fix.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | **Applies to the connecting client.** Nothing to do here.                                        |
| 3   | Credential binding: persisted client credentials keyed by issuer, no reuse across ASes, re-register on AS change (SEP-2352) |          Client: governs how IT persists tokens/client registrations. | This server persists no client-side OAuth credentials. Its one AS-facing credential is bound to a single configured issuer by construction (`src/config.ts:8-11`). Notably, the RS-side analogue is already implemented: the introspection-verdict cache is keyed by **issuer + token**, precisely so a repointed AS invalidates all prior verdicts (`src/runtime/oauth.ts:19-35`, rationale in the comment at `20-26`). That keying is **not** pinned by any test: `TokenCache` is module-private (`src/runtime/oauth.ts:28`, never exported) and no suite in `testing/` asserts anything about the key — dropping the issuer from it passes the whole OAuth suite unchanged (section 5). Re-registration on AS change is discharged operationally: re-running the installer re-provisions the client and secret (`scripts/install_ubuntu.sh:529-538`). | **Applies to the connecting client.** The spirit of the rule is already exceeded on the RS side. |
| 4   | DCR deprecated in favour of Client ID Metadata Documents; DCR retained for backwards compatibility                          |                       Client (prefer CIMD) and AS (may support CIMD). | The registration surface is Keycloak's, and Keycloak 26.3.2 has no CIMD support (CIMD is still an IETF draft). The spec explicitly retains DCR for compatibility, and the clients this deployment onboards (DCR trusted host defaults to `claude.ai`) register via DCR today.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | **Not applicable now — DCR-retained is the correct posture.** Costed in section 4.               |

**Net obligations on this codebase: zero code changes.** The MCP 2026-07-28
resource-server requirements this repo does carry — protected resource
metadata, `WWW-Authenticate`, audience validation — were already implemented
before this task (citations in section 1).

---

## 3. Does the deployed Keycloak realm emit `iss`? What the repo can and cannot settle

What can be established without contacting the live host:

- The AS is pinned to `quay.io/keycloak/keycloak:26.3.2`
  (`docker/compose.yml:160`).
- RFC 9207 support in Keycloak is a **server-level capability, not a realm
  setting**: nothing in `docker/keycloak-realm.json` (or
  `docker/keycloak-master-realm.json`) can enable or disable it, so the
  committed realm export can neither confirm nor deny emission.
- Upstream Keycloak has emitted the `iss` authorization-response parameter and
  advertised `authorization_response_iss_parameter_supported: true` in OIDC
  discovery since well before the 26.x line. On that basis 26.3.2 is
  _expected_ to emit it — but that is release-notes knowledge, not something
  derivable from this repository.

**Could not verify from the repo alone:** the live discovery document. The
one-command check for the maintainer, against the loopback-published realm
(`KEYCLOAK_PORT=8081`, realm `mcp-open-discovery-3` —
`scripts/install_ubuntu.sh:49-50`):

```sh
curl -s http://127.0.0.1:8081/realms/mcp-open-discovery-3/.well-known/openid-configuration \
  | python3 -c 'import json,sys; print(json.load(sys.stdin).get("authorization_response_iss_parameter_supported"))'
```

`True` closes item 1 for this deployment entirely: the AS emits `iss`, and
validating it before code redemption is the client's MUST, not ours. (If the
realm is fronted by `KEYCLOAK_PUBLIC_URL`, the same path against that base URL
also confirms the advertised issuer matches `OAUTH_AUTHORIZATION_SERVER` —
`scripts/install_ubuntu.sh:885-889` derives both from the same realm base, and
`KC_HOSTNAME` at `docker/compose.yml:210` keeps the issuer aligned with the
public URL.)

Also not verifiable from the repo: whether Keycloak 26.3.2 accepts a DCR
request carrying `application_type` (item 2). It is standard OIDC registration
metadata so rejection would be surprising, and the SEP puts no obligation on
this repo either way; if a spec-current client ever fails to register, that is
the first thing to check in the Keycloak registration logs.

---

## 4. CIMD: worth adopting here?

**No — retain DCR. Revisit when Keycloak ships CIMD support or when the
clients this deployment onboards stop using DCR.**

Cost of adopting CIMD now:

- This repo is not the AS, so "adopting CIMD" cannot be a change to this
  codebase's OAuth layer. It would mean either (a) waiting on Keycloak, which
  has no CIMD support in the pinned 26.3.2, or (b) building a registration
  proxy in front of Keycloak that resolves `client_id` metadata URLs into
  Keycloak clients.
- Option (b) is a bespoke security-critical component: server-side fetches of
  client-supplied HTTPS URLs (a new SSRF surface on a discovery tool that
  already holds network credentials), metadata caching and rotation semantics,
  and ongoing maintenance — all to serve clients that register fine via DCR
  today through the trusted-hosts policy (`scripts/install_ubuntu.sh:766-799`).
- Benefit is approximately zero while the 2026-07-28 spec itself retains DCR
  for backwards compatibility and the deployment's real client population
  (DCR trusted host: `claude.ai`, `scripts/install_ubuntu.sh:55`) registers
  via DCR.

Trigger conditions for revisiting: Keycloak announces CIMD support, or a
client this deployment must onboard presents a URL `client_id` and no DCR.
At that point the work is Keycloak configuration plus possibly widening the
trusted-hosts policy — still not TypeScript in `src/`.

---

## 5. Residual work, sized

| Item                                                                    | Owner            | Size                                |
| ----------------------------------------------------------------------- | ---------------- | ----------------------------------- |
| Run the discovery-document check in section 3 against the running realm | Maintainer       | One command, ~1 minute              |
| This scope document                                                     | Done (this file) | —                                   |
| Code changes in `src/`                                                  | Nobody           | **None required**                   |
| New tests                                                               | Optional         | Small — one pre-existing gap, below |

If the section 3 check ever returns `False`/`None`, the fix is a Keycloak
upgrade or configuration question, tracked against the deployment — still not
a change to this repository's OAuth layer.

**On the "new tests" row.** The 2026-07-28 changes themselves pin nothing here:
they produce no behavioural change in `src/`, so they generate no test
obligation. Separately, though, the issuer-keyed introspection cache this
document leans on in section 2 has no regression test of its own. Mutating
`src/runtime/oauth.ts:34` to key on the bare token — the exact defect SEP-2352
is about — leaves `test_oauth_token_identity`, `test_oauth_enforcement`,
`test_oauth_scope_enforcement`, `test_oauth_jwt_and_proxy` and
`test_config_env_parsing` all passing, so nothing in the suite would notice the
property being removed. Closing that gap means exporting `TokenCache` (or a
key-building helper) from `src/runtime/oauth.ts` so a test can reach it, plus a
new file under `testing/` and its line in the relevant `testing/suites/*.txt`.
That is a pre-existing coverage gap, not an obligation created by these SEPs,
and it is out of scope for this documentation-only change.
