# ADR: Give plugins credentials through a host broker, never through the model

- **Status:** Proposed. The decision belongs to the maintainer. Nothing here is built.
- **Date:** 2026-12-16 (proposed)
- **Deciders:** maintainer
- **Related:**
  - [ADR-installed-plugin-containment.md](ADR-installed-plugin-containment.md): its open
    questions 4 (how a cell trusts an internal CA) and 5 (how an installed plugin in a cell
    receives its configuration) are the two this record answers for credentials.
  - [SECURITY_MODEL.md](../SECURITY_MODEL.md#credentials-and-data-at-rest): the store, the key and
    what the encryption does not protect.
  - [PLUGIN_SANDBOX_DESIGN.md](../PLUGIN_SANDBOX_DESIGN.md), §7 decision A: host services stay in
    the host.
  - `plugins/src/credentials/src/store.ts`, `plugins/scripts/creds-crypto-canonical.ts`,
    `plugins/src/proxmox/src/client.ts`, `plugins/src/openapi-bridge/src/types.ts`,
    `src/plugins/plugin-loader.ts` (`hostServicesFor`), `src/sandbox/child-host.ts`,
    `src/sandbox/supervisor.ts`, `src/sandbox/grants.ts`

## The question

A plugin that calls an authenticated API needs a secret at request time. Today every route by
which it gets one either puts the secret in front of the model or gives the plugin the key to the
whole store. Should the server give plugins a way to use a stored credential that does neither?
If so: what does a plugin hold, what does the host check before a secret leaves the store, who
decides which plugin may use which credential, and how does it work once installed plugins run in
cells?

## What exists today

Four routes, each in use:

| Route                       | Who uses it                                                                                                                           | Where the secret goes                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A reveal through the model  | any client, where the operator turned on `MCP_CREDS_ALLOW_REVEAL`: `mcp_od_credentials_reveal`, then the value passed to another tool | Into the model's context and the client's transcript. `getCredential` audits it as `get-reveal` with the caller, and fails closed if the audit line cannot be written.                                                                                                                                                                                                                               |
| A secret as a tool argument | `mcp_od_zabbix_*` (`username`, `password`), `mcp_od_credentials_add` and `_update`, and marketplace packages that take a token        | Into the model's context on every call. `describeErrorResult` (`src/plugins/plugin-loader.ts`) never logs arguments for exactly this reason.                                                                                                                                                                                                                                                         |
| The store read directly     | `proxmox` (`client.ts` vendors `creds-crypto` and reads `CREDS_STORE_PATH` with `fs`)                                                 | Into the plugin, which holds the master key and can decrypt every credential. It is why `proxmox` and `credentials` list `DATA_DIR` and `MCP_CREDS_KEY` in `SHARED_TIER_PLUGIN_ENV_READS`, and one reason the shared tier refuses them.                                                                                                                                                              |
| The host environment        | `zabbix` (`ZABBIX_*`), `openapi-bridge` (`upstreamAuth` names an env var), the marketplace package `prometheus` (`PROMETHEUS_*`)      | Into the process environment, in plaintext in the compose file or unit, readable by every plugin in the process. It never reaches the model, and `openapi-bridge` and `prometheus` send it only to their configured upstream. Rotating it means restarting the server, and under the containment ADR an installed plugin's cell gets no plugin-specific variable, so this route stops working there. |

Two further facts shape the decision:

- **Installed plugins receive no host services.** `hostServicesFor` hands the plugin manager and
  plugin database only to a bundle running from its own built-in directory, and `child-host.ts`
  passes nothing at all. A third-party plugin has no host API to ask for a credential.
- **No per-target CA exists.** The global `fetch` takes no CA option. Trusting a private CA means
  `NODE_EXTRA_CA_CERTS` for the whole process, which `SANDBOX_ENV_WITHHELD` withholds from a cell,
  or importing `https` (`proxmox` does, with `rejectUnauthorized` from `verify_ssl`).

## Options

| Option                                                         | Verdict                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Keep the four routes                                        | The status quo. Two of them put secrets in the model's context, one hands out the master key, and one does not survive containment.                                                                                                                                  |
| B. Let installed plugins read the store, as `proxmox` does     | Rejected. Every consumer holds every secret, and a cell has no read grant under `DATA_DIR` and no `MCP_CREDS_KEY`, so it cannot work once plugins are contained.                                                                                                     |
| C. A resolver that returns the secret to the plugin            | Rejected as the primary interface. The plugin holds the token, it crosses into the cell, and sending it only to the right host is left to the plugin's own code.                                                                                                     |
| D. A host broker that performs the request with the credential | Proposed. See [the proposed decision](#proposed-decision).                                                                                                                                                                                                           |
| E. Grants declared in the manifest                             | Rejected, for the reason the containment ADR rejects its option E: `mcp-plugin.json` is outside the signature ([What a signature covers](../SECURITY_MODEL.md#what-a-signature-covers)), so a bundle could grant itself any credential by editing one unsigned file. |
| F. Per-plugin environment variables as the supported route     | Interim only. It keeps secrets away from the model, but they sit in plaintext in deployment config, every in-process plugin can read them, rotation needs a restart, and a cell does not receive them.                                                               |
| G. An egress proxy that injects credentials by destination     | Deferred. It is the strongest form, because it would bind a credential to a destination for any client library, but it needs a network namespace per cell (the containment ADR's option F), which the shipped image and unit do not provide.                         |

## Proposed decision

### The broker

A host module, `src/credentials/broker.ts`, reads the store through the canonical crypto
(`plugins/scripts/creds-crypto-canonical.ts`) and performs HTTP requests on a plugin's behalf with
a credential applied. A plugin names a credential and describes a request. It never receives the
secret, and it can use only credentials an operator has granted to it.

The plugin-facing interface, passed as `credentials` on `createPlugin`'s second argument:

```ts
interface CredentialBroker {
  /** The credentials granted to this plugin, without secrets. */
  list(): Promise<Array<{ id: string; type: CredentialType; url: string; username?: string; notes?: string }>>;

  /** One HTTP request to the credential's own origin, with the credential applied by the host. */
  fetch(id: string, request: BrokeredRequest): Promise<BrokeredResponse>;
}

interface BrokeredRequest {
  url: string; // must be on the credential's origin, under its path
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>; // authorization, proxy-authorization and cookie are refused
  body?: string;
  timeoutMs?: number; // clamped by the host
  maxResponseBytes?: number; // clamped by the host
  signal?: AbortSignal; // host tier only; a cell cancels through MCP cancellation
}

interface BrokeredResponse {
  status: number;
  headers: Record<string, string>; // set-cookie removed
  body: string; // UTF-8; bodyBase64 instead for a non-text content type
  bodyBase64?: string;
  truncated: false; // an answer over the cap is an error, never a partial body
}
```

`fetch` returns a plain, serialisable shape rather than a `Response`, so that one contract holds in
the server process and across a cell boundary.

### What the broker checks on every call, in order

1. **The grant.** The credential exists and names the calling plugin (see [Grants](#grants)). A
   credential that does not exist and one that is not granted give the plugin the same answer,
   `CRED_UNAVAILABLE`, so a plugin cannot enumerate ids. The audit line records which it was.
2. **The origin.** The request URL's scheme, host and port equal those of the credential's `url`,
   and its path starts with the credential's path. The comparison is on the parsed URL after
   normalisation. A URL with userinfo is refused.
3. **The scheme.** `https` unless the credential's own `url` is `http`. The broker never upgrades or
   downgrades, so an operator who stored an `http` URL chose plaintext for that credential, and
   `list()` shows the URL as stored.
4. **The headers.** `authorization`, `proxy-authorization` and `cookie` from the plugin are refused,
   not overwritten, so a plugin cannot take over the credential's authorization header.
5. **The credential is applied** by type. `apiKey` and `oauthToken` become `Authorization: Bearer`,
   or the header and scheme named by the new `auth_header` and `auth_scheme` fields. `password`
   becomes Basic with `username`. `sshKey` is refused with `CRED_TYPE_UNSUPPORTED`. So is
   `certificate`, because mTLS needs a private key the store has no field for.
6. **TLS.** A per-credential agent built from the new `ca_certificate` field when it is set: a
   cluster's or appliance's own CA, without process-wide trust. `verify_ssl: false` is honoured only
   when `MCP_CREDS_BROKER_ALLOW_INSECURE_TLS` is on, and each such use is logged.
7. **Redirects are not followed.** A 3xx is returned to the plugin as it is, so a credential never
   follows a redirect to another origin.
8. **Bounds.** The timeout and the response size are clamped by the host, which protects the server's
   memory and, for a cell, the supervisor's channel. An answer over the cap is
   `CRED_RESPONSE_TOO_LARGE`, never a truncated body.
9. **The audit line** is written before the request is sent, as `broker-use` with the credential id,
   the plugin id, the first 12 hex digits of its verified `dist.hash`, the method and the origin, and
   the caller's actor when the transport supplies one. The query string is not logged. Like a reveal,
   a use whose audit line cannot be written is refused.

### Grants

A grant is a new plaintext field on the credential record, written by the operator:

```json
"grants": [{ "plugin": "kubernetes-readonly", "mode": "exact", "distHash": "mcpod-dist-v2:edd63d7f…", "grantedAt": "2026-12-16T…" }]
```

- **Granting is an operator action.** A model that could grant a credential to a plugin could be
  talked into granting `proxmox`'s root token to anything installed. A host script,
  `scripts/credential-grant.js`, grants and revokes. The tools
  `mcp_od_credentials_grant` and `mcp_od_credentials_revoke_grant` are listed and refuse to act
  unless `MCP_ALLOW_RUNTIME_CREDENTIAL_GRANTS` is on, mirroring `MCP_ALLOW_RUNTIME_TRUST_ANCHOR`.
- **First-party plugins** loaded from their built-in directory may use any credential without a
  grant, as `proxmox` reads any credential today. That keeps the change additive for built-ins.

### How a grant binds to a plugin

A grant has to name the plugin in a way the plugin cannot copy. The two candidates are the exact
code (`dist.hash`) and the plugin's name together with the key that signed it. The record settles
on the exact code now and on signed names later, once a signature covers the name.

**Exact, the default and the only mode for now.** The grant names the `dist.hash` the install
verified, and matches only that code. The name plus signer alternative is rejected for now, for two
reasons that together leave it binding almost nothing:

- **The name is not signed.** A signature covers the `dist.hash` string and nothing else, so `name`
  can be rewritten on a signed bundle without invalidating it
  ([What a signature covers](../SECURITY_MODEL.md#what-a-signature-covers),
  `testing/test_signature_covers_dist_hash_only.js`).
- **The signer does not narrow it.** The marketplace signs every release it approves with the one
  key its deployment is configured with, so "signed by the marketplace's key" holds for every
  package in the catalogue.

Name plus signer therefore means any approved bundle that calls itself the granted plugin. The
install and update tools are reachable by any caller that can call tools
([When an install needs a signature](../SECURITY_MODEL.md#when-an-install-needs-a-signature)),
a model talked into it by a prompt injection included. Such a caller could install a harmless
approved bundle renamed to `kubernetes-readonly`, and that bundle would inherit every grant made to
the name. Under exact binding it inherits nothing.

In the host tier a malicious bundle does not need a grant, because it can read the store
([Who is asking](#who-is-asking)). The binding matters where the broker is a boundary, in a plugin
cell. In the host tier it still keeps an honest plugin's new version from quietly inheriting access
nobody approved for it.

**The cost is a grant per version**, which is mostly the cost wanted: a new version is new code, and
the question of whether it should use a credential deserves asking again. The broker keeps a
credential on its own origin, but a new version can still leak what the credential lets it read.
Three provisions keep that cost bounded:

- **Carrying grants forward.** `update()` does not move grants. After an update,
  `scripts/credential-grant.js --carry-forward <plugin>` re-binds each of the plugin's exact grants
  from the hash it held to the hash of the version now installed and verified. It writes one
  `grant-carry-forward` audit line per credential, with both hash prefixes. The runtime tool form is
  gated by `MCP_ALLOW_RUNTIME_CREDENTIAL_GRANTS`, like granting.
- **A diagnosable gap.** Until grants are carried forward, the new version's broker calls get
  `CRED_UNAVAILABLE`, the same answer as any missing grant. The audit line records the reason,
  `not-granted: hash changed`, so an operator can tell a stale grant from a missing one.
- **Hash migrations.** The `distHash` value keeps its format prefix (`mcpod-dist-v2:`). A change of
  format re-hashes every bundle without changing a byte, as the marketplace's v1-to-v2 cutover did
  for every stored release, and would orphan every grant. A format migration therefore ships a
  re-bind step that maps each grant's old hash to the new hash of the same verified bytes, and
  audits each mapping.

**Follow updates, later and opt-in per credential.** Binding to a name becomes sound once the
signature covers it. That needs a signature format over `name`, `version` and `dist.hash`, so a
change in two places: the marketplace's signing run and `verifySignature`
(`src/plugins/integrity/signature-verifier.ts`). The marketplace already lets a package name belong
to exactly one package family, whose authors alone publish releases under it. With the name signed,
`plugin` plus `signerKeyId` then means an approved release of the package those authors own, which
is the identity a grant that follows updates should have.

- A grant in `"mode": "follow"` names the plugin and the signer's key id, and matches only a bundle
  whose signature covers its name. A bundle signed in the current format never matches one.
- The operator chooses per credential: follow for low-value tokens, exact for anything whose misuse
  is expensive, such as a hypervisor root token.
- Follow mode trusts the signer's moderation and its key. A missed review or a compromised key
  reaches every follow-mode credential granted to that name at once, which exact mode does not.
  A signer that does not enforce name ownership, such as an operator's own key used ad hoc, should
  not be named in a follow grant, and because the grant names the key, that choice is the operator's.

### Who is asking

The broker must know which plugin calls it, and a plugin must not be able to say which plugin it
is. Identity comes from the host's own loading, differently per tier:

| Tier                   | How the plugin is identified                                                                                                                                                                  | What that is worth                                                                                                                                                                                                                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Host (today)           | `loadAndRegisterPlugin` hands each plugin its own broker object, bound to its plugin id and verified hash, on `createPlugin`'s second argument.                                               | **Advisory.** In-process code can construct a broker for another id or read the store directly, as [SECURITY_MODEL.md](../SECURITY_MODEL.md#credentials-and-data-at-rest) already says of the key. It stops the model and honest plugins from mishandling secrets, and nothing more. |
| Plugin cell (proposed) | The cell key. The child forwards each call to the host, and the host attributes it to the cell's single plugin, whatever the request claims.                                                  | **Enforced**, to the extent the cell is. The cell has no read grant under `DATA_DIR` and no `MCP_CREDS_KEY`, so the broker is the only way to a stored secret.                                                                                                                       |
| Shared cell            | Co-tenants are not isolated from each other ([PLUGIN_SANDBOX_DESIGN.md §9](../PLUGIN_SANDBOX_DESIGN.md#9-what-is-explicitly-not-protected)), so a request's claimed plugin cannot be trusted. | First-party only. A grant to an installed plugin is never honoured from the shared cell.                                                                                                                                                                                             |

### Across the cell boundary

The supervisor's client gains request handlers for two child-to-host methods,
`od/credentials/list` and `od/credentials/fetch`, defined beside `SANDBOX_ACTIVATE_METHOD` in
`src/sandbox/protocol.ts` with zod schemas. The child's broker is a stub that sends them. The host
handles them with the same broker, attributing each to the cell's plugin. A tool call's MCP
cancellation cancels the brokered request.

This is the first host service to cross into a cell, and
[decision A](../PLUGIN_SANDBOX_DESIGN.md#7-host-services-stay-in-the-host-decision-a) keeps host services in the host because proxying install or activate would let a contained plugin
install an uncontained one. The broker is not such a service. It exposes no plugin manager,
database or store handle, it can reach only granted credentials, and each credential can reach
only its own origin.

### The manifest declaration

A new `permissions.credentials` flag tells a reviewer that the plugin uses brokered credentials.
Like the others it is read only in the refusing direction: a plugin that does not declare it gets
no broker, and declaring it grants nothing. Two consequences:

- `mcp-plugin.schema.v2.json` sets `additionalProperties: false` on `permissions`, so any validator
  built from it, the marketplace's included, refuses the flag until the schema is revised. This server
  does not check `permissions` against the schema at install (`manifest-identity.ts` mirrors only
  the name and version patterns), so a server without this change ignores the flag and offers no
  broker. A plugin must therefore handle `credentials` being absent.
- The marketplace's declared-reach row needs a fourth key, worded neutrally like the others.

### Getting a secret in without the model

The broker keeps secrets from leaving through the model. `mcp_od_credentials_add` and `_update` still
take them in through it. Two routes avoid that:

- **The host script** `scripts/credential-add.js`, which reads the secret from standard input and
  never from `argv`, which other processes can see.
- **URL-mode elicitation.** The MCP specification (2026-07-28) forbids requesting passwords, API
  keys or tokens through form-mode elicitation and requires URL mode, in which the user enters the
  secret on a page the server serves and nothing but the URL passes through the client.
  `mcp_od_credentials_add` called without a secret would answer with a URL-mode elicitation to a
  short-lived, single-use page on the HTTP transport. That page must authenticate the user as the
  transport does. Client support for URL mode varies and has not been surveyed.

A new flag, `MCP_CREDS_ALLOW_INLINE_SECRETS`, defaulting on until both routes exist, lets an operator
refuse secret-bearing arguments to `add` and `update`.

### Retiring reveal

With the broker and an ingest route in place, a reveal has no use the model should have. An
operator who needs a stored value reads it on the host.

Part of this shipped ahead of the broker, on 2026-12-26. Reveal left `mcp_od_credentials_get` for its
own tool, `mcp_od_credentials_reveal`, which is registered only with `MCP_CREDS_ALLOW_REVEAL` on, and
the flag is off by default. The project had few enough users that a period with the flag defaulting on
was not worth its risk. What is left:

1. The broker ships. `zabbix` gains a `creds_id` argument beside `username` and `password`.
   `openapi-bridge` gains `upstreamAuth: { type: 'credential', credentialId }`.
2. `mcp_od_credentials_reveal` and its flag are removed in `credentials` 2.0.0. Removing a tool is a
   major change.

On versioning: the marketplace repository holds a `credentials@1.0.0` manifest that lists five
tools, and this repository's source registers six (`mcp_od_credentials_update` was added) under the
same `1.0.0`. A version that names two different tool sets cannot carry this deprecation, so the
next change to `credentials` should bump its version.

### Consumers

| Consumer                                      | Today                                 | With the broker                                                                                                                            |
| --------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `proxmox`                                     | reads the store, holds the master key | `broker.fetch` with its `creds_id`. It no longer needs `DATA_DIR` or `MCP_CREDS_KEY`; whether it can then route is a separate measurement. |
| `zabbix`                                      | arguments or `ZABBIX_*`               | `creds_id`; the arguments deprecated with reveal                                                                                           |
| `openapi-bridge`                              | `upstreamAuth` names an env var       | `upstreamAuth: { type: 'credential' }` beside the env form                                                                                 |
| marketplace `prometheus`                      | `PROMETHEUS_*`                        | `creds_id`, keeping the env form for servers without the broker                                                                            |
| marketplace `kubernetes-readonly` (in design) | `K8S_*`, `NODE_EXTRA_CA_CERTS`        | one credential per cluster, with `ca_certificate`; the cluster argument becomes a credential id                                            |

### What this gives up

- **In the host tier it is not a boundary.** It keeps secrets away from the model and out of honest
  plugins. Against malicious in-process code it does nothing the store's encryption does not already
  fail to do.
- **Responses are the plugin's.** The broker protects the credential, not what the credential can
  read. A plugin can still leak response data, so the target's own authorization (RBAC, API scopes)
  remains the control.
- **The network stays open** ([Network is not enforced](../SECURITY_MODEL.md#network-is-not-enforced)).
  A plugin can still reach any host, but not with a stored secret.
- **Only request and response.** No streaming, watches or long polls in this version, and no mTLS or
  non-HTTP protocols, so SSH, SNMP and AMQP consumers keep their current routes.
- **One more holder of the key.** The broker and the `credentials` plugin both decrypt.
  [Open question 2](#open-questions) proposes moving the store into the host so that only one does.
- **The marketplace Builder cannot exercise it.** The Builder's browser preview has no host, so it
  needs a broker stub that answers from fixtures. That is marketplace work.

## Status by stage

| Stage                                                                                                 | Status    | Depends on                           |
| ----------------------------------------------------------------------------------------------------- | --------- | ------------------------------------ |
| 1. The broker in the host tier, exact grants with carry-forward, `scripts/credential-grant.js`, audit | Not built | nothing                              |
| 2. `ca_certificate`, `auth_header` and `auth_scheme` on records, and in `add`/`update`                | Not built | nothing                              |
| 3. First consumers: `openapi-bridge`, `zabbix`, `proxmox`                                             | Not built | 1, 2                                 |
| 4. `permissions.credentials` in the schema, and the marketplace's row and Builder stub                | Not built | 1                                    |
| 5. `scripts/credential-add.js` and `MCP_CREDS_ALLOW_INLINE_SECRETS`                                   | Not built | nothing                              |
| 6. Crossing into cells: `od/credentials/*` on the supervisor                                          | Not built | containment ADR stage 3              |
| 7. URL-mode elicitation for `add`                                                                     | Not built | client support for URL mode          |
| 8. Reveal: flag, default off (built), removed in `credentials` 2.0.0                                  | Partly    | 3, and 5 or 7                        |
| 9. A signature over `name`, `version` and `dist.hash`, and follow-mode grants                         | Not built | 1, and the marketplace's signing run |

### Note: the containment flip must not outrun the broker

Added 2026-12-17. Installed plugins that take their credentials from the host environment today:

- marketplace `prometheus` (`PROMETHEUS_*`);
- marketplace `servicenow-csm-customer-info` (`SERVICENOW_INSTANCE`, `SERVICENOW_USER`,
  `SERVICENOW_PASS`);
- marketplace `kubernetes-readonly`, in design (`K8S_*`).

A cell receives no plugin-specific variable
([containment ADR, Environment](ADR-installed-plugin-containment.md#environment)). So the containment
ADR's stage 6, the flip to `contain`, breaks every one of these plugins on the server's next start.
One of two things has to happen first:

1. **Stages 1 and 6 here land before the flip,** and these plugins move to `creds_id`, each keeping
   its environment form for servers without the broker, as the [Consumers](#consumers) table says.
2. **The flip ships with an interim allowlist of environment names per installed plugin,** granted by
   the operator. This is option F kept as a stopgap only: off by default, audited, and removed once
   stage 6 is built.

Either way, before the flip, an operator should be able to see which installed plugins read a
credential from the environment: in `mcp_od_store_security_report`, in the upgrade notes, or both.
Then the break is found before an upgrade, not from failed tool calls after it.

## Open questions

1. **The signed-identity format.** [How a grant binds](#how-a-grant-binds-to-a-plugin) settles the
   binding: exact by default, follow only once a signature covers the name. What remains is whether
   stage 9 is wanted. It changes the signature format in both repositories together, and a server
   that verifies only the current format must keep accepting the current signatures while it is
   rolled out.
2. **Where the store lives.** If the broker sits in `src/` and the store stays in the `credentials`
   plugin, two components hold the key. Moving `store.ts` into the host and making `credentials` a
   thin tool layer over it leaves one. Is that refactor in scope for stage 1?
3. **Rate and concurrency limits** per credential, so that one plugin cannot exhaust a target's API
   quota through the host's identity.
4. **Caller identity.** `broker-use` can name the plugin. It can name the human or client only where
   the transport authenticates one, as on HTTP with OAuth, and not on stdio.
5. **`verify_ssl: false`.** Should the broker honour it at all once `ca_certificate` exists, or only
   with the flag, as proposed?
6. **A credential removed mid-request.** The broker reads the record once per call, so a request in
   flight completes with the old secret. Is that acceptable, or should removal cancel requests in
   flight?
