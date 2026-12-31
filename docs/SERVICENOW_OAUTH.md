# ServiceNow as an OAuth client

How to register a ServiceNow instance against the Keycloak realm so that Flow
Designer, IntegrationHub or a plain REST Message can call `/mcp` with a bearer
token. For the server side of OAuth — what the resource server does with that
token — see [OAuth deployment](OAUTH_DEPLOYMENT.md). For the realm itself, see
[Keycloak in production mode](KEYCLOAK_PRODUCTION.md).

Throughout: `mcp.example.com` is the MCP server, `auth.example.com` is Keycloak,
and `<instance>.service-now.com` is the ServiceNow instance. Substitute your own.

## The mistake to get out of the way first

**None of the OAuth URLs point at the MCP server.** They all point at Keycloak,
which is a different hostname.

This trips people because the MCP server is the thing you are trying to reach,
and because a lab deployment often puts both behind one tunnel hostname, where
the distinction is invisible. Split them — as the
[ingress allowlist](KEYCLOAK_PRODUCTION.md#publish-an-allowlist-not-a-blocklist) does — and every
OAuth field in ServiceNow moves to the other host while the REST Message stays put.

The instance calls the Token URL itself, so Keycloak has to be reachable from ServiceNow at the
address in `authorization_servers`, through the routes in
[Publish an allowlist, not a blocklist](KEYCLOAK_PRODUCTION.md#publish-an-allowlist-not-a-blocklist).
On the systemd install that address comes from `--keycloak-public-url`
([Install](OAUTH_DEPLOYMENT.md#install)).

The server will tell you which host is which. Ask it rather than trusting this
document, because it reports its own running configuration:

```bash
curl -s https://mcp.example.com/.well-known/oauth-protected-resource \
  | jq '{resource, authorization_servers, scopes_supported}'
{
  "resource": "https://mcp.example.com",
  "authorization_servers": ["https://auth.example.com/realms/mcp-open-discovery"],
  "scopes_supported": ["mcp:read", "mcp:tools", "mcp:resources"]
}
```

`resource` is the base for REST Messages; the endpoint itself is `<resource>/mcp`. `authorization_servers[0]` is the base for
every field in the Application Registry record. Then take the endpoints
themselves from the realm's discovery document rather than assembling them by
hand:

```bash
curl -s https://auth.example.com/realms/mcp-open-discovery/.well-known/openid-configuration \
  | jq '{authorization_endpoint, token_endpoint, revocation_endpoint, introspection_endpoint}'
```

Two well-known documents, and you are copying values instead of guessing them.
That matters more than it sounds: a realm rename or a moved hostname invalidates
a hand-written URL silently, and the failure surfaces as a login page that
almost works.

## Application Registry fields

**System OAuth → Application Registry → New → Connect to a third party OAuth
Provider.**

| ServiceNow field     | Value                                                                               |
| -------------------- | ----------------------------------------------------------------------------------- |
| Client ID            | the Keycloak client ID — `mcp-open-discovery` for the shipped realm                 |
| Client Secret        | that client's secret from Keycloak                                                  |
| Default Grant type   | Client Credentials, or Authorization Code — see below                               |
| Authorization URL    | `https://auth.example.com/realms/mcp-open-discovery/protocol/openid-connect/auth`   |
| Token URL            | `https://auth.example.com/realms/mcp-open-discovery/protocol/openid-connect/token`  |
| Refresh Token URL    | same as Token URL                                                                   |
| Token Revocation URL | `https://auth.example.com/realms/mcp-open-discovery/protocol/openid-connect/revoke` |
| Redirect URL         | `https://<instance>.service-now.com/oauth_redirect.do`                              |
| Send Credentials     | either — Keycloak advertises `client_secret_basic` and `client_secret_post`         |

The client ID is **realm-scoped**. Migrating a record from an older realm and
changing only the hostnames leaves a client ID that does not exist at the new
one, and Keycloak answers `Client not found` — an error that names neither the
realm nor the field you got wrong.

A leftover `http://localhost:8080/...` in Refresh Token URL is the other common
migration remnant. Nothing on the instance can resolve it, and it is plaintext.

## Choose Client Credentials unless a human is actually there

Authorization Code is the default in the form and the wrong choice for most
integrations here. It exists so a person can consent in a browser. An
integration that runs unattended has no person, so what you get instead is a
consent step somebody performs once and a refresh token that quietly expires.

**Client Credentials** costs you per-user identity — every call is attributed to
the service account — and removes, in exchange:

- the redirect URI, and therefore its registration (below);
- the consent screen;
- the refresh token, and therefore its expiry.

For infrastructure discovery, where the caller is a platform rather than a
person, that trade is worth taking. The realm ships the client with service
accounts enabled, and [Getting a token](OAUTH_DEPLOYMENT.md#getting-a-token) documents the same
path for machine-to-machine callers.

Choose Authorization Code only when the calling flow genuinely acts as a named
user and you need that identity in the token.

### The refresh lifespan is not yours to set

ServiceNow's Refresh Token Lifespan field is a request, not a guarantee. A
Keycloak refresh token is bounded by the realm's **SSO session** limits (30
minutes idle and 10 hours maximum by default; the shipped realm sets neither),
regardless of what the record asks for. Setting the field to
8,640,000 (100 days) produces an integration that works all afternoon and is
dead by morning, with a failure mode ("it worked yesterday") that sends people
looking at the network first.

A long-lived unattended token from Authorization Code is a Keycloak offline token, requested with
the `offline_access` scope, which outlives the session. The shipped realm is not set up for one:
`docker/keycloak-realm.json` defines no `offline_access` client scope, the `mcp-open-discovery`
client lists none among its client scopes, and the installer adds none. Setting it up is Keycloak
configuration: the client needs an `offline_access` client scope, assigned as an optional scope,
and the user needs the `offline_access` realm role. Or use Client Credentials and stop having a
refresh token at all.

## What must exist on the Keycloak side

### The redirect URI, for Authorization Code

Add `https://<instance>.service-now.com/oauth_redirect.do` to the client's Valid
Redirect URIs, and turn on its Standard flow. The shipped realm has neither, so
this is a required step and not a default.

Verify it without leaving the terminal — a registered URI renders the login page,
an unregistered one does not:

```bash
curl -s -o /dev/null -w '%{http_code}\n' \
  "https://auth.example.com/realms/mcp-open-discovery/protocol/openid-connect/auth\
?client_id=mcp-open-discovery&response_type=code&scope=openid\
&redirect_uri=https%3A%2F%2F<instance>.service-now.com%2Foauth_redirect.do"
```

`200` means registered. `400` is `Invalid parameter: redirect_uri`, and Keycloak
deliberately renders that on its own error page rather than redirecting — an
unvalidated redirect is the vulnerability the check exists to prevent.

Skip this section entirely for Client Credentials. There is no redirect.

### `mcp:read`, which is doing two jobs

`/mcp` enforces `mcp:read` (`setupRoutes` in `src/transports/core/streamable-http-transport.ts`
mounts the middleware with `requiredScope: 'mcp:read'`). The **audience mapper is also attached to
the `mcp:read` client scope** — not to a client — because it has to reach clients that register
dynamically, which a per-client mapper would not.

So a token without `mcp:read` is refused either way: it fails the
audience check first (401), or with `OAUTH_ALLOW_ANY_AUDIENCE` on the scope check (403). If you create a dedicated
ServiceNow client rather than reusing the shipped one, assign `mcp:read`, `mcp:tools` and
`mcp:resources` as **default** client scopes, and give its service account the `mcp-access` role (or `mcp-admin`, with `--grant-admin-client`, if
ServiceNow is to manage plugins or credentials),
without which Keycloak leaves those scopes out of the token:
`node scripts/keycloak-realm.js provision --grant-client <client id>`
([Who gets access](KEYCLOAK_PRODUCTION.md#who-gets-access)). With Authorization Code, the user who
consents needs the role instead. The shipped client has them as defaults already,
which is why tokens carry all three without ServiceNow asking and why the OAuth Entity Scope tab
can be left empty.

### Whether audience is enforced at all

`OAUTH_AUDIENCE` ([HTTP and OAuth](ENVIRONMENT_VARIABLES.md#http-and-oauth)) is required with OAuth
on, unless `OAUTH_ALLOW_ANY_AUDIENCE` waives it, and you cannot tell from outside. The server
states its posture at startup precisely so this is not a guess:

```bash
journalctl -u mcp-open-discovery | grep -i 'token validation posture'
```

The line ends in a JSON object carrying either
`"audience":"enforced (https://mcp.example.com)"` or
`"audience":"NOT CHECKED — set OAUTH_AUDIENCE to enable"`.

Enforced-plus-missing-mapper is the nastiest combination in this integration:
introspection returns `active: true`, every field looks right, and the server
returns 401 anyway. The rejection is logged with both the expected and received
audience.

## The REST Message

The REST Message that calls the server sends one JSON-RPC message per request:

- `POST` to `<resource>/mcp`, such as `https://mcp.example.com/mcp`;
- the header `Content-Type: application/json`;
- OAuth 2.0 authentication with the Application Registry record above;
- a body that holds one JSON-RPC request, such as `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`
  or a `tools/call`.

A request without an `Mcp-Session-Id` header is answered on its own, with no `initialize` first
([One-shot clients](TRANSPORT_ARCHITECTURE.md#one-shot-clients));
[Stateless MCP POST](QUICK_REFERENCE.md#stateless-mcp-post) sends the same request from a shell.
The answer is `200` with `Content-Type: text/event-stream`, not JSON:

```
event: message
data: {"result":{...},"jsonrpc":"2.0","id":1}
```

A script that parses the response body as JSON fails on it. Take the text after `data: ` on the
line that starts with it, and parse that
([Responses are server-sent events](TRANSPORT_ARCHITECTURE.md#responses-are-server-sent-events)).
A tool call that fails is also answered `200`; its result carries `"isError": true`.

## Verify before blaming ServiceNow

Reproduce the whole exchange with curl first. If this fails, the problem is in
Keycloak or the server, and no amount of work in the Application Registry will
move it.

```bash
# The shipped client's secret. On a Docker Compose host it is MCP_OAUTH_CLIENT_SECRET in docker/.env.
SECRET="$(sudo sed -n 's/^OAUTH_CLIENT_SECRET=//p' /etc/mcp-open-discovery/server.env)"

TOKEN=$(curl -s -X POST \
  https://auth.example.com/realms/mcp-open-discovery/protocol/openid-connect/token \
  -d grant_type=client_credentials \
  -d client_id=mcp-open-discovery \
  -d client_secret="$SECRET" | jq -r .access_token)

# What the resource server is about to check: the introspection response, not the JWT.
curl -s -u "mcp-open-discovery:$SECRET" -d token="$TOKEN" \
  https://auth.example.com/realms/mcp-open-discovery/protocol/openid-connect/token/introspect \
  | jq '{active, aud, scope, iss}'

curl -i -H "Authorization: Bearer $TOKEN" https://mcp.example.com/mcp
```

`aud` must equal (or, as an array, contain) the server's `OAUTH_AUDIENCE` when that is set, `scope`
must contain `mcp:read`, and `iss` must equal `OAUTH_AUTHORIZATION_SERVER`. Three fields, checked in
one command, against a server that will not tell you which of them it disliked beyond a short
`error_description`.

The last call passes when it answers `400` with the body `Invalid or missing session ID`, which
means the token passed every check; [Getting a token](OAUTH_DEPLOYMENT.md#getting-a-token) says why,
and [Troubleshooting](OAUTH_DEPLOYMENT.md#troubleshooting) decodes a `400`, `401` or `403` that
refuses it.

`/health` is outside the protected paths, so use it for a connection test that
does not depend on credentials being right yet.

## Failure decoder

| What you see                                | Where    | Cause                                                                     |
| ------------------------------------------- | -------- | ------------------------------------------------------------------------- |
| `Client not found`                          | Keycloak | Client ID is from another realm, or was never created                     |
| `Invalid parameter: redirect_uri`           | Keycloak | Instance redirect URI not in the client's Valid Redirect URIs             |
| `invalid_client`                            | Keycloak | Wrong secret, or Send Credentials disagrees with the client's auth method |
| `unauthorized_client` on client_credentials | Keycloak | Service accounts not enabled on that client                               |

A `400`, `401` or `403` from the MCP server itself is decoded under
[Troubleshooting](OAUTH_DEPLOYMENT.md#troubleshooting) in the OAuth deployment guide.
