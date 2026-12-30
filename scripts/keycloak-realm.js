'use strict';

// Provision the Keycloak realm for MCP clients, and check who can get into /mcp through it.
//
//   node scripts/keycloak-realm.js provision [options]
//   node scripts/keycloak-realm.js verify    [options]
//
// scripts/install_ubuntu.sh runs both. Run them by hand on a host installed earlier, or under
// Docker Compose alone (docs/KEYCLOAK_PRODUCTION.md). Both are safe to repeat.
//
// ACCESS IS A ROLE. MCP clients register themselves, so a client existing in the realm says nothing
// about who runs it. Keycloak issues a client scope that has a role mapped to it only to a user, or
// a service account, that holds the role. Every mcp: scope is mapped to ACCESS_ROLE here, and so is
// the audience, whose mapper hangs off mcp:read. A client nobody approved can still register and
// send a person to the login page; what its token can do depends on that person's role, and its own
// service account has none.
//
// THE ORDER IS THE POINT: the role and its grants, then the gate on the scopes, and only then the
// settings that let clients register. A run that fails part-way leaves registration as it was.
//
// Secrets come from the environment, never from the command line, which other accounts can read.

const ACCESS_ROLE = 'mcp-access';
const MCP_SCOPES = ['mcp:read', 'mcp:tools', 'mcp:resources'];
const DEFAULT_SCOPES = [...MCP_SCOPES, 'profile', 'email', 'roles', 'web-origins', 'acr'];
const AUDIENCE_MAPPER = 'mcp-audience';
const SUBJECT_MAPPER = 'mcp-subject';
const CHECK_CLIENT_NAME = 'mcp-registration-check';
const REQUEST_TIMEOUT_MS = 30_000;
const PAGE = 100;

const EXIT = { ok: 0, failed: 1, inconclusive: 2, usage: 64 };

const USAGE = `Usage:
  node scripts/keycloak-realm.js provision [options]
  node scripts/keycloak-realm.js verify [options]

Options for both:
  --keycloak-url URL     Keycloak's address (default: http://127.0.0.1:8081)
  --realm NAME           (default: mcp-open-discovery)
  --client-id ID         The MCP server's own client (default: mcp-open-discovery)
  --dcr-trusted-hosts H,H
                         Hosts whose redirect URIs may register clients. Without it, provision
                         leaves the registration policies alone, and verify tries a host the realm
                         trusts already.

provision:
  --audience URL         The server's public URL, for the audience mapper. Without it the mapper is
                         left as it is.
  --grant-user NAME      Give this realm user access. Repeatable.
  --grant-client ID      Give this client's service account access. Repeatable.

verify:
  --mcp-url URL          Also present the tokens to this /mcp endpoint.

Environment:
  KEYCLOAK_ADMIN_PASSWORD  required
  KEYCLOAK_ADMIN_USER      (default: admin)
  OAUTH_CLIENT_SECRET      verify: the secret of --client-id, needed with --mcp-url

verify exits 0 when an outsider gets no access, 1 when one does, and 2 when it could not tell.`;

const say = (mark, text) => process.stderr.write(`    ${mark} ${text}\n`);
const ok = (text) => say('✓', text);
const warn = (text) => say('!', text);

class UsageError extends Error {}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== 'provision' && command !== 'verify') {
    throw new UsageError('name a command: provision or verify');
  }
  const options = {
    command,
    keycloakUrl: 'http://127.0.0.1:8081',
    realm: 'mcp-open-discovery',
    clientId: 'mcp-open-discovery',
    audience: null,
    trustedHosts: null,
    mcpUrl: null,
    grantUsers: [],
    grantClients: [],
  };
  const set = {
    '--keycloak-url': (value) => (options.keycloakUrl = value.replace(/\/+$/, '')),
    '--realm': (value) => (options.realm = value),
    '--client-id': (value) => (options.clientId = value),
    '--dcr-trusted-hosts': (value) => {
      options.trustedHosts = value
        .split(',')
        .map((host) => host.trim())
        .filter(Boolean);
      if (!options.trustedHosts.length) throw new UsageError('--dcr-trusted-hosts names no host');
    },
    '--audience': (value) => (options.audience = value),
    '--grant-user': (value) => options.grantUsers.push(value),
    '--grant-client': (value) => options.grantClients.push(value),
    '--mcp-url': (value) => (options.mcpUrl = value),
  };
  for (let index = 0; index < rest.length; index += 2) {
    const apply = set[rest[index]];
    if (!apply) throw new UsageError(`unknown option: ${rest[index]}`);
    if (!rest[index + 1]) throw new UsageError(`${rest[index]} needs a value`);
    apply(rest[index + 1]);
  }
  return options;
}

function request(url, init = {}) {
  // Redirects are not followed: these requests carry the admin token, a password or a client secret.
  return fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...init });
}

/** The realm's Admin REST API. A call that does not succeed throws, naming the call. */
async function connect(options) {
  const password = process.env.KEYCLOAK_ADMIN_PASSWORD;
  if (!password) throw new UsageError('KEYCLOAK_ADMIN_PASSWORD is not set');
  const signIn = async () => {
    const response = await request(`${options.keycloakUrl}/realms/master/protocol/openid-connect/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: 'admin-cli',
        username: process.env.KEYCLOAK_ADMIN_USER || 'admin',
        password,
      }),
    });
    if (!response.ok) throw new Error(`the Keycloak admin could not sign in (HTTP ${response.status})`);
    return (await response.json()).access_token;
  };
  let token = await signIn();
  const base = `${options.keycloakUrl}/admin/realms/${encodeURIComponent(options.realm)}`;

  const call = async (method, path, body, { allow = [] } = {}) => {
    const send = () =>
      request(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    let response = await send();
    if (response.status === 401) {
      // The admin token lives for a minute by default, and a large realm takes longer to read.
      token = await signIn();
      response = await send();
    }
    if (!response.ok && !allow.includes(response.status)) {
      throw new Error(`${method} ${path.split('?')[0]} returned HTTP ${response.status}`);
    }
    const text = await response.text();
    return { status: response.status, data: response.ok && text ? JSON.parse(text) : null };
  };
  const get = async (path) => (await call('GET', path)).data;
  const pages = async (path) => {
    const all = [];
    for (let first = 0; ; first += PAGE) {
      const page = await get(`${path}${path.includes('?') ? '&' : '?'}first=${first}&max=${PAGE}`);
      all.push(...page);
      if (page.length < PAGE) return all;
    }
  };
  return { call, get, pages };
}

const hasAccess = async (api, userId) =>
  (await api.get(`/users/${userId}/role-mappings/realm/composite`)).some((role) => role.name === ACCESS_ROLE);

async function findClient(api, clientId) {
  return (await api.get(`/clients?clientId=${encodeURIComponent(clientId)}`)).find(
    (client) => client.clientId === clientId,
  );
}

async function grantUser(api, role, username) {
  const user = (await api.get(`/users?username=${encodeURIComponent(username)}&exact=true`))[0];
  if (!user) return false;
  await api.call('POST', `/users/${user.id}/role-mappings/realm`, [role]);
  ok(`user '${username}' has the ${ACCESS_ROLE} role`);
  return true;
}

async function grantClient(api, role, clientId) {
  const client = await findClient(api, clientId);
  if (!client?.serviceAccountsEnabled) return false;
  const account = await api.get(`/clients/${client.id}/service-account-user`);
  await api.call('POST', `/users/${account.id}/role-mappings/realm`, [role]);
  ok(`the service account of client '${clientId}' has the ${ACCESS_ROLE} role`);
  return true;
}

async function accessRole(api) {
  let found = await api.call('GET', `/roles/${ACCESS_ROLE}`, undefined, { allow: [404] });
  if (found.status === 404) {
    await api.call('POST', '/roles', {
      name: ACCESS_ROLE,
      description: 'May use MCP Open Discovery. The mcp: client scopes are issued only to holders of this role.',
    });
    found = await api.call('GET', `/roles/${ACCESS_ROLE}`);
  }
  return found.data;
}

/** Everyone holds the realm's default role, service accounts included, so the gate must not open to it. */
async function assertNotGivenToEveryone(api) {
  const defaultRole = (await api.get('')).defaultRole;
  const included = await api.get(`/roles-by-id/${defaultRole.id}/composites`);
  if (included.some((role) => role.name === ACCESS_ROLE)) {
    throw new Error(
      `the role ${ACCESS_ROLE} is part of '${defaultRole.name}', which every user and every client's service ` +
        'account holds. Remove it from the default roles, then run this again',
    );
  }
  return defaultRole;
}

async function gateScopes(api, role, scopes, defaultRole) {
  for (const name of MCP_SCOPES) {
    const path = `/client-scopes/${scopes.get(name).id}/scope-mappings/realm`;
    const mapped = await api.get(path);
    if (mapped.some((other) => other.id === defaultRole.id)) {
      throw new Error(
        `the scope ${name} is mapped to '${defaultRole.name}', which everyone holds. Remove that mapping`,
      );
    }
    if (!mapped.some((other) => other.name === ACCESS_ROLE)) await api.call('POST', path, [role]);
    const now = await api.get(path);
    if (!now.some((other) => other.name === ACCESS_ROLE)) throw new Error(`the role gate on ${name} did not hold`);
    const others = now.filter((other) => other.name !== ACCESS_ROLE).map((other) => other.name);
    if (others.length) warn(`${name} is also issued to holders of: ${others.join(', ')}`);
  }
  ok(`${MCP_SCOPES.join(', ')} are issued only to holders of the ${ACCESS_ROLE} role`);
}

async function setAudience(api, scopeId, audience) {
  const path = `/client-scopes/${scopeId}/protocol-mappers/models`;
  for (const mapper of await api.get(path)) {
    if (mapper.name === AUDIENCE_MAPPER) await api.call('DELETE', `${path}/${mapper.id}`);
  }
  await api.call('POST', path, {
    name: AUDIENCE_MAPPER,
    protocol: 'openid-connect',
    protocolMapper: 'oidc-audience-mapper',
    config: {
      'included.custom.audience': audience,
      'access.token.claim': 'true',
      'id.token.claim': 'false',
      'introspection.token.claim': 'true',
    },
  });
  // Read back: OAUTH_AUDIENCE set for an audience Keycloak does not emit refuses every token.
  const stored = (await api.get(path)).find((mapper) => mapper.name === AUDIENCE_MAPPER);
  if (stored?.config?.['included.custom.audience'] !== audience) throw new Error('the audience mapper did not hold');
  ok(`audience mapper emits aud=${audience}`);
}

/**
 * Have access tokens name the user. Keycloak puts `sub` in a signed-in user's access token only
 * through a mapper, and no scope of this realm carries one. Without it the audit trail can name the
 * client a change came through and not the person. On mcp:read, like the audience, so every token
 * /mcp accepts has it, whichever client it was issued to and whenever that client registered.
 */
async function setSubject(api, scopeId) {
  const path = `/client-scopes/${scopeId}/protocol-mappers/models`;
  const present = async () => (await api.get(path)).some((mapper) => mapper.protocolMapper === 'oidc-sub-mapper');
  if (!(await present())) {
    await api.call('POST', path, {
      name: SUBJECT_MAPPER,
      protocol: 'openid-connect',
      protocolMapper: 'oidc-sub-mapper',
      config: { 'access.token.claim': 'true', 'introspection.token.claim': 'true' },
    });
    if (!(await present())) throw new Error('the subject mapper did not hold');
  }
  ok('access tokens name the user (sub), and so does the audit trail');
}

/** The policies Keycloak applies to a registration that comes without credentials. */
async function anonymousPolicies(api) {
  const realm = await api.get('');
  const type = 'org.keycloak.services.clientregistration.policy.ClientRegistrationPolicy';
  const policies = await api.get(`/components?parent=${encodeURIComponent(realm.id)}&type=${type}`);
  return policies.filter((policy) => policy.subType === 'anonymous');
}

/**
 * Let MCP clients register themselves, when their redirect URIs are on a trusted host. The sending
 * host is not matched, because clients register from cloud addresses nobody can list. The Allowed
 * Client Scopes policy goes, because it refuses every registration that names a scope, which MCP
 * clients do. Neither policy decides access: the role does.
 */
async function openRegistration(api, trustedHosts) {
  const policies = await anonymousPolicies(api);
  const trusted = policies.find((policy) => policy.providerId === 'trusted-hosts');
  if (!trusted) throw new Error('the realm has no Trusted Hosts registration policy; restore it first');
  trusted.config = {
    ...trusted.config,
    'trusted-hosts': trustedHosts,
    'host-sending-registration-request-must-match': ['false'],
    'client-uris-must-match': ['true'],
  };
  await api.call('PUT', `/components/${trusted.id}`, trusted);
  ok(`clients may register with redirect URIs on: ${trustedHosts.join(', ')}`);
  for (const policy of policies.filter((entry) => entry.providerId === 'allowed-client-templates')) {
    await api.call('DELETE', `/components/${policy.id}`);
  }
}

/** Name everyone the gate shuts out, so that a person or a service that should get in is not left guessing. */
async function reportWithoutAccess(api) {
  const users = [];
  for (const user of await api.pages('/users')) {
    if (!user.serviceAccountClientId && !(await hasAccess(api, user.id))) users.push(user.username);
  }
  const clients = [];
  for (const client of await api.pages('/clients')) {
    if (!client.serviceAccountsEnabled) continue;
    const account = await api.get(`/clients/${client.id}/service-account-user`);
    if (!(await hasAccess(api, account.id))) clients.push(client);
  }
  if (users.length) {
    warn(`users without access: ${users.join(', ')}`);
    warn('  give one access with: provision --grant-user NAME');
  }
  if (clients.length) {
    warn('clients whose own service account has no access:');
    for (const client of clients) warn(`  ${client.clientId}${client.name ? ` (${client.name})` : ''}`);
    warn('  give one access with: provision --grant-client ID, or delete it if nobody recognises it');
  }
  if (!users.length && !clients.length) ok('every user and every service account in the realm has access');
}

async function provision(options) {
  const api = await connect(options);
  const scopes = new Map((await api.get('/client-scopes')).map((scope) => [scope.name, scope]));
  const missing = MCP_SCOPES.filter((name) => !scopes.has(name));
  if (missing.length) throw new Error(`the realm has no client scope ${missing.join(', ')}`);

  const role = await accessRole(api);
  const defaultRole = await assertNotGivenToEveryone(api);

  // The seeded user and the server's own client get access once, when the gate is first put up. A
  // later run must not hand back access an operator has since taken away.
  let gated = true;
  for (const name of MCP_SCOPES) {
    const mapped = await api.get(`/client-scopes/${scopes.get(name).id}/scope-mappings/realm`);
    gated &&= mapped.some((other) => other.name === ACCESS_ROLE);
  }
  if (!gated) {
    await grantUser(api, role, 'mcpuser');
    await grantClient(api, role, options.clientId);
  }
  for (const username of options.grantUsers) {
    if (!(await grantUser(api, role, username))) throw new Error(`the realm has no user '${username}'`);
  }
  for (const clientId of options.grantClients) {
    if (!(await grantClient(api, role, clientId))) {
      throw new Error(`the realm has no client '${clientId}' with a service account`);
    }
  }

  await gateScopes(api, role, scopes, defaultRole);
  if (options.audience) await setAudience(api, scopes.get('mcp:read').id, options.audience);

  // A client that registers itself inherits the realm's default client scopes. Without the mcp:
  // ones its authorization request is refused with invalid_scope, and without the standard ones its
  // tokens lack the claims those provide.
  const inherited = new Set((await api.get('/default-default-client-scopes')).map((scope) => scope.name));
  for (const name of DEFAULT_SCOPES) {
    if (scopes.has(name) && !inherited.has(name))
      await api.call('PUT', `/default-default-client-scopes/${scopes.get(name).id}`);
  }
  ok('clients that register inherit the mcp: scopes');
  if (options.trustedHosts) await openRegistration(api, options.trustedHosts);
  await setSubject(api, scopes.get('mcp:read').id);

  await reportWithoutAccess(api);
  // The one line on stdout, for the installer: which audience was read back.
  if (options.audience) process.stdout.write(`audience=${options.audience}\n`);
  return EXIT.ok;
}

/** The claims of an access token, read without checking the signature: Keycloak just handed it over. */
function claimsOf(token) {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
}

async function clientCredentialsToken(options, clientId, secret, scope) {
  const response = await request(
    `${options.keycloakUrl}/realms/${encodeURIComponent(options.realm)}/protocol/openid-connect/token`,
    {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: secret,
        ...(scope ? { scope } : {}),
      }),
    },
  );
  if (response.status >= 500) throw new Error(`the token endpoint returned HTTP ${response.status}`);
  return response.ok ? (await response.json()).access_token : null;
}

/** What /mcp says to a GET without a session: 401 or 403 is a refusal, 400 means the token got in. */
async function presentToMcp(options, token) {
  const response = await request(options.mcpUrl, {
    headers: {
      Accept: 'text/event-stream',
      // The server refuses plain HTTP in production, and believes a proxy on this host.
      'X-Forwarded-Proto': 'https',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  await response.body?.cancel();
  return response.status;
}

async function verify(options) {
  const api = await connect(options);
  // A redirect URI on a host the realm does not trust is refused before the gate is reached, and that
  // refusal says nothing about what a client on a trusted host gets. So ask the realm.
  const policy = (await anonymousPolicies(api)).find((entry) => entry.providerId === 'trusted-hosts');
  const trusted = (policy?.config?.['trusted-hosts'] ?? []).filter(Boolean);
  const [host] = options.trustedHosts ?? [...trusted, 'claude.ai'];

  if (options.mcpUrl) {
    // Without these two, a refusal below would prove nothing: a server that refuses everybody, or
    // nobody, looks the same as one whose gate works.
    const secret = process.env.OAUTH_CLIENT_SECRET;
    if (!secret) throw new UsageError('--mcp-url needs OAUTH_CLIENT_SECRET');
    const bare = await presentToMcp(options, null);
    if (bare !== 401) {
      warn(`${options.mcpUrl} answers a request without a token with HTTP ${bare}, not 401. Is OAuth on?`);
      return EXIT.inconclusive;
    }
    const own = await clientCredentialsToken(options, options.clientId, secret);
    const status = own ? await presentToMcp(options, own) : 'no token';
    if (status !== 400) {
      warn(`the server's own client is not accepted at ${options.mcpUrl} (${status}), so a refusal proves nothing`);
      return EXIT.inconclusive;
    }
  }

  // Both ways a client can ask: inheriting the realm's default scopes, and naming the scope.
  let registered = 0;
  for (const scope of [null, MCP_SCOPES.join(' ')]) {
    const response = await request(
      `${options.keycloakUrl}/realms/${encodeURIComponent(options.realm)}/clients-registrations/openid-connect`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: CHECK_CLIENT_NAME,
          redirect_uris: [`https://${host.replace(/^\*\./, '')}/${CHECK_CLIENT_NAME}`],
          grant_types: ['client_credentials', 'authorization_code'],
          ...(scope ? { scope } : {}),
        }),
      },
    );
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      continue;
    }
    if (!response.ok) throw new Error(`client registration returned HTTP ${response.status}`);
    const outsider = await response.json();
    registered += 1;
    try {
      const token = await clientCredentialsToken(options, outsider.client_id, outsider.client_secret, scope);
      if (!token) continue;
      const granted = String(claimsOf(token).scope ?? '').split(' ');
      const leaked = MCP_SCOPES.filter((name) => granted.includes(name));
      const status = options.mcpUrl ? await presentToMcp(options, token) : null;
      if (leaked.length || (status !== null && status !== 401 && status !== 403)) {
        warn('ANYONE WHO CAN REACH KEYCLOAK CAN USE THIS SERVER.');
        warn(
          `A client registered without credentials got a token with ${leaked.join(' ') || 'no mcp: scope'}` +
            (status === null ? '.' : `, and /mcp answered it with HTTP ${status}.`),
        );
        warn('Run: node scripts/keycloak-realm.js provision');
        return EXIT.failed;
      }
    } finally {
      const left = await findClient(api, outsider.client_id);
      if (left) await api.call('DELETE', `/clients/${left.id}`);
    }
  }
  if (!registered) {
    if (policy && !trusted.length) {
      ok('the realm trusts no host, so nobody can register a client without credentials');
      return EXIT.ok;
    }
    warn(`the realm refused to register a client with a redirect URI on ${host}, so its access could not be tried`);
    return EXIT.inconclusive;
  }
  ok(`a client registered without credentials gets no access${options.mcpUrl ? ' to /mcp' : ''}`);
  return EXIT.ok;
}

async function main(argv) {
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(`${USAGE}\n`);
    return EXIT.ok;
  }
  let options;
  try {
    options = parseArgs(argv);
    return await (options.command === 'provision' ? provision(options) : verify(options));
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`error: ${error.message}\n\n${USAGE}\n`);
      return EXIT.usage;
    }
    // fetch() reports a refused connection as "fetch failed", with the reason in the cause.
    const reason = error.cause?.code ?? error.cause?.message;
    process.stderr.write(`error: ${error.message}${reason ? ` (${reason})` : ''}\n`);
    return options?.command === 'verify' ? EXIT.inconclusive : EXIT.failed;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
