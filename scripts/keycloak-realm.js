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
// a service account, that holds the role. Every mcp: scope is mapped to the roles below, and so is
// the audiences, whose mappers hang off mcp:read. A client nobody approved can still register and
// send a person to the login page; what its token can do depends on that person's role, and its own
// service account has none.
//
// THREE ROLES, ONE PER PERMISSION LEVEL (docs/SECURITY_MODEL.md, "Who can call tools"): mcp-viewer
// looks, mcp-access uses, mcp-admin manages. Each is mapped to every scope its holders get, and none
// contains another. Keycloak looks inside a role that is mapped to a scope, so if mcp-admin contained
// mcp-access, everybody with mcp-access would be issued mcp:admin.
//
// mcp:admin IS A DEFAULT CLIENT SCOPE THAT IS NOT ON THE CONSENT SCREEN, because of the connections
// that exist already. Keycloak refuses to refresh a connection once its client has a default scope
// the person never consented to, and an optional scope is not added to a connection at all. This way
// the next refresh carries it, for an account that may manage. The consent text of mcp:tools says so.
//
// THE ORDER IS THE POINT: the role and its grants, then the gate on the scopes, and only then the
// settings that let clients register. A run that fails part-way leaves registration as it was.
//
// Secrets come from the environment, never from the command line, which other accounts can read.

const VIEWER_ROLE = 'mcp-viewer';
const ACCESS_ROLE = 'mcp-access';
const ADMIN_ROLE = 'mcp-admin';
const ROLES = {
  [VIEWER_ROLE]: 'May look at what MCP Open Discovery has stored. Gives the client scope mcp:read.',
  [ACCESS_ROLE]: 'May use MCP Open Discovery: look, scan, and save results. Gives mcp:read and mcp:tools.',
  [ADMIN_ROLE]:
    'May manage MCP Open Discovery: its plugins, signing keys and stored credentials. Gives every mcp: scope.',
};
const MCP_SCOPES = ['mcp:read', 'mcp:tools', 'mcp:resources'];
const ADMIN_SCOPE = 'mcp:admin';
/** Who is issued each scope. */
const SCOPE_ROLES = {
  'mcp:read': [VIEWER_ROLE, ACCESS_ROLE, ADMIN_ROLE],
  'mcp:tools': [ACCESS_ROLE, ADMIN_ROLE],
  'mcp:resources': [ACCESS_ROLE, ADMIN_ROLE],
  [ADMIN_SCOPE]: [ADMIN_ROLE],
};
const ON_CONSENT_SCREEN = 'display.on.consent.screen';
const CONSENT_TEXT = 'consent.screen.text';
/** Kept equal to docker/keycloak-realm.json by testing/test_keycloak_realm_access.js. */
const TOOLS_CONSENT_TEXT =
  'Use tools: scan the network, query systems and save results. If your account may manage this server, ' +
  'this also covers managing its plugins and stored credentials.';
const SEEDED_USER = 'mcpuser';
const DEFAULT_SCOPES = [...MCP_SCOPES, 'profile', 'email', 'roles', 'web-origins', 'acr'];
const AUDIENCE_MAPPER = 'mcp-audience';
const OWN_AUDIENCE_MAPPER = 'mcp-introspection';
const CLIENT_AUDIENCE = 'included.client.audience';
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
  --dcr-default-hosts H,H
                         The same, for a realm that names no trusted host yet. One that does keeps
                         its own.
  --audience URL         The server's public URL, for the audience mapper. Without it the mapper is
                         left as it is.
  --grant-viewer NAME    Let this realm user look, and nothing more. Repeatable.
  --grant-user NAME      Let this realm user look and use. Repeatable.
  --grant-admin NAME     Let this realm user look, use and manage. Repeatable. On the first run that
                         sets up the manage level it goes to the users named here, or to mcpuser when
                         none is. Later runs give it to nobody who is not named.
  --grant-client ID      Let this client's service account look and use. Repeatable.
  --grant-admin-client ID
                         Let this client's service account manage as well. Repeatable.

verify:
  --mcp-url URL          Also present the tokens to this /mcp endpoint.

Environment:
  KEYCLOAK_ADMIN_PASSWORD  required
  KEYCLOAK_ADMIN_USER      (default: admin)
  OAUTH_CLIENT_SECRET      verify: the secret of --client-id, needed with --mcp-url

verify exits 0 when an outsider gets no access, 1 when one does, and 2 when it could not tell. It also
reports who holds which permission level, which does not change the exit code.`;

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
    defaultHosts: null,
    mcpUrl: null,
    grantUsers: [],
    grantClients: [],
  };
  const hosts = (flag, value) => {
    const list = value
      .split(',')
      .map((host) => host.trim())
      .filter(Boolean);
    if (!list.length) throw new UsageError(`${flag} names no host`);
    return list;
  };
  const set = {
    '--keycloak-url': (value) => (options.keycloakUrl = value.replace(/\/+$/, '')),
    '--realm': (value) => (options.realm = value),
    '--client-id': (value) => (options.clientId = value),
    '--dcr-trusted-hosts': (value) => (options.trustedHosts = hosts('--dcr-trusted-hosts', value)),
    '--dcr-default-hosts': (value) => (options.defaultHosts = hosts('--dcr-default-hosts', value)),
    '--audience': (value) => (options.audience = value),
    '--grant-viewer': (value) => options.grantUsers.push([VIEWER_ROLE, value]),
    '--grant-user': (value) => options.grantUsers.push([ACCESS_ROLE, value]),
    '--grant-admin': (value) => options.grantUsers.push([ADMIN_ROLE, value]),
    '--grant-client': (value) => options.grantClients.push([ACCESS_ROLE, value]),
    '--grant-admin-client': (value) => options.grantClients.push([ADMIN_ROLE, value]),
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

/** The realm roles an account has, through groups and other roles as well. */
const rolesOf = async (api, userId) =>
  (await api.get(`/users/${userId}/role-mappings/realm/composite`)).map((role) => role.name);

async function findClient(api, clientId) {
  return (await api.get(`/clients?clientId=${encodeURIComponent(clientId)}`)).find(
    (client) => client.clientId === clientId,
  );
}

async function grant(api, role, userId, who) {
  const held = await api.get(`/users/${userId}/role-mappings/realm`);
  if (!held.some((other) => other.name === role.name)) {
    await api.call('POST', `/users/${userId}/role-mappings/realm`, [role]);
  }
  ok(`${who} has the ${role.name} role`);
}

async function grantUser(api, role, username) {
  const user = (await api.get(`/users?username=${encodeURIComponent(username)}&exact=true`))[0];
  if (!user) return false;
  await grant(api, role, user.id, `user '${username}'`);
  return true;
}

async function grantClient(api, role, clientId) {
  const client = await findClient(api, clientId);
  if (!client?.serviceAccountsEnabled) return false;
  const account = await api.get(`/clients/${client.id}/service-account-user`);
  await grant(api, role, account.id, `the service account of client '${clientId}'`);
  return true;
}

async function ensureRole(api, name) {
  let found = await api.call('GET', `/roles/${name}`, undefined, { allow: [404] });
  if (found.status === 404) {
    await api.call('POST', '/roles', { name, description: ROLES[name] });
    found = await api.call('GET', `/roles/${name}`);
  }
  return found.data;
}

/** The names of every role inside this one, at any depth. */
async function rolesInside(api, role) {
  const names = new Set();
  const visited = new Set();
  const waiting = [role.id];
  while (waiting.length) {
    const id = waiting.pop();
    if (visited.has(id)) continue;
    visited.add(id);
    for (const inner of await api.get(`/roles-by-id/${id}/composites`)) {
      names.add(inner.name);
      waiting.push(inner.id);
    }
  }
  return names;
}

/** Everyone holds the realm's default role, service accounts included, so no gate may open to it. */
async function assertNotGivenToEveryone(api) {
  const defaultRole = (await api.get('')).defaultRole;
  const included = await rolesInside(api, defaultRole);
  for (const name of Object.keys(ROLES).filter((role) => included.has(role))) {
    throw new Error(
      `the role ${name} is part of '${defaultRole.name}', which every user and every client's service ` +
        'account holds. Remove it from the default roles, then run this again',
    );
  }
  return defaultRole;
}

/** A scope mapped to a role is issued to the holders of every role inside it. See the top of this file. */
async function assertContainsNoLevel(api, role) {
  const inside = [...(await rolesInside(api, role))];
  const levels = inside.filter((name) => name in ROLES);
  if (levels.length || (role.name === ADMIN_ROLE && inside.length)) {
    throw new Error(
      `the role ${role.name} contains ${(levels.length ? levels : inside).join(', ')}, and Keycloak would issue ` +
        `the scopes of ${role.name} to everybody who holds that. Give people both roles instead, remove it from ` +
        `${role.name}, then run this again`,
    );
  }
  if (inside.length) warn(`whoever holds ${inside.join(', ')} is issued the scopes of ${role.name}, which contains it`);
}

const mappedRoles = (api, scope) => api.get(`/client-scopes/${scope.id}/scope-mappings/realm`);

async function gateScopes(api, roles, scopes, defaultRole) {
  for (const [name, allowed] of Object.entries(SCOPE_ROLES)) {
    const scope = scopes.get(name);
    const mapped = await mappedRoles(api, scope);
    if (mapped.some((other) => other.id === defaultRole.id)) {
      throw new Error(
        `the scope ${name} is mapped to '${defaultRole.name}', which everyone holds. Remove that mapping`,
      );
    }
    const missing = allowed.filter((role) => !mapped.some((other) => other.name === role));
    if (missing.length) {
      await api.call(
        'POST',
        `/client-scopes/${scope.id}/scope-mappings/realm`,
        missing.map((role) => roles.get(role)),
      );
    }
    const now = (await mappedRoles(api, scope)).map((other) => other.name);
    if (!allowed.every((role) => now.includes(role))) throw new Error(`the role gate on ${name} did not hold`);
    const others = now.filter((role) => !allowed.includes(role));
    if (others.length) warn(`${name} is also issued to holders of: ${others.join(', ')}`);
    ok(`${name} is issued only to holders of ${allowed.join(', ')}`);
  }
}

/** Set attributes of a client scope that are not as they should be, and check that they held. */
async function setScopeAttributes(api, scope, wanted) {
  const differs = (now) => Object.entries(wanted).some(([name, value]) => now.attributes?.[name] !== value);
  const path = `/client-scopes/${scope.id}`;
  const current = await api.get(path);
  if (!differs(current)) return;
  await api.call('PUT', path, { ...current, attributes: { ...current.attributes, ...wanted } });
  if (differs(await api.get(path))) throw new Error(`the settings of the scope ${scope.name} did not hold`);
}

/** The scope that carries the manage level. It is not on the consent screen: see the top of this file. */
async function ensureAdminScope(api, scopes) {
  const attributes = { 'include.in.token.scope': 'true', [ON_CONSENT_SCREEN]: 'false' };
  if (!scopes.has(ADMIN_SCOPE)) {
    await api.call('POST', '/client-scopes', {
      name: ADMIN_SCOPE,
      description: 'Manage MCP Open Discovery: plugins, signing keys and stored credentials',
      protocol: 'openid-connect',
      attributes,
    });
    const created = (await api.get('/client-scopes')).find((scope) => scope.name === ADMIN_SCOPE);
    if (!created) throw new Error(`the scope ${ADMIN_SCOPE} was not created`);
    scopes.set(ADMIN_SCOPE, created);
  }
  await setScopeAttributes(api, scopes.get(ADMIN_SCOPE), attributes);
}

/** Clients that can be issued mcp:tools and do not have mcp:admin among their default scopes. */
async function clientsWithoutAdminScope(api) {
  return (await api.pages('/clients')).filter((client) => {
    const defaults = client.defaultClientScopes ?? [];
    const has = [...defaults, ...(client.optionalClientScopes ?? [])];
    return has.includes('mcp:tools') && !defaults.includes(ADMIN_SCOPE);
  });
}

/**
 * Give a client that exists one more default scope. Its connections go on refreshing only when the
 * person need not consent to it, so any other scope is refused here.
 */
async function addDefaultScope(api, client, scope) {
  if ((await api.get(`/client-scopes/${scope.id}`)).attributes?.[ON_CONSENT_SCREEN] !== 'false') {
    throw new Error(`${scope.name} needs consent, so adding it would end the connections of ${client.clientId}`);
  }
  if (client.optionalClientScopes?.includes(scope.name)) {
    await api.call('DELETE', `/clients/${client.id}/optional-client-scopes/${scope.id}`);
  }
  await api.call('PUT', `/clients/${client.id}/default-client-scopes/${scope.id}`);
}

/**
 * Have every access token with the scope name `audience` in its aud claim. `kind` is the setting that
 * says what it is: a client of the realm, or any other name.
 */
async function setAudience(api, scopeId, name, kind, audience) {
  const path = `/client-scopes/${scopeId}/protocol-mappers/models`;
  const config = {
    [kind]: audience,
    'access.token.claim': 'true',
    'id.token.claim': 'false',
    'introspection.token.claim': 'true',
  };
  const present = (await api.get(path)).filter((mapper) => mapper.name === name);
  if (present.length !== 1 || Object.entries(config).some(([key, value]) => present[0].config?.[key] !== value)) {
    for (const mapper of present) await api.call('DELETE', `${path}/${mapper.id}`);
    await api.call('POST', path, {
      name,
      protocol: 'openid-connect',
      protocolMapper: 'oidc-audience-mapper',
      config,
    });
  }
  // Read back: OAUTH_AUDIENCE set for an audience Keycloak does not emit refuses every token.
  const stored = (await api.get(path)).find((mapper) => mapper.name === name);
  if (stored?.config?.[kind] !== audience) throw new Error(`the audience mapper ${name} did not hold`);
}

/**
 * Whether tokens for the server name its own client. Keycloak 26.6.2 and later let a client ask about a
 * token only when they do, and tell it that any other token is not valid. The server asks about every
 * token, so without this it refuses everybody. Keycloak can be told to skip that check. This does not
 * do so, because the check keeps a client from asking about tokens that were not meant for it.
 */
async function reportOwnAudience(api, clientId) {
  const scope = (await api.get('/client-scopes')).find((entry) => entry.name === 'mcp:read');
  const mappers = scope ? await api.get(`/client-scopes/${scope.id}/protocol-mappers/models`) : [];
  if (mappers.some((mapper) => mapper.config?.[CLIENT_AUDIENCE] === clientId)) return;
  warn(`tokens do not name the server's own client '${clientId}', so Keycloak 26.6.2 and later refuse every one`);
  warn('  set it up once, before you upgrade Keycloak, with: node scripts/keycloak-realm.js provision');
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

const namedHosts = (policy) => (policy?.config?.['trusted-hosts'] ?? []).filter(Boolean);

/**
 * Let MCP clients register themselves, when their redirect URIs are on a trusted host. The sending
 * host is not matched, because clients register from cloud addresses nobody can list. The Allowed
 * Client Scopes policy goes, because it refuses every registration that names a scope, which MCP
 * clients do. Neither policy decides access: the role does. Without hosts to set, the realm keeps
 * the ones it names, and one that names none gets the default.
 */
async function openRegistration(api, { trustedHosts: chosen, defaultHosts }) {
  const policies = await anonymousPolicies(api);
  const trusted = policies.find((policy) => policy.providerId === 'trusted-hosts');
  if (!trusted) throw new Error('the realm has no Trusted Hosts registration policy; restore it first');
  const present = namedHosts(trusted);
  const trustedHosts = chosen ?? (present.length ? present : defaultHosts);
  const config = {
    'trusted-hosts': trustedHosts,
    'host-sending-registration-request-must-match': ['false'],
    'client-uris-must-match': ['true'],
  };
  const same = (left = [], right) => [...left].sort().join() === [...right].sort().join();
  if (!Object.entries(config).every(([key, value]) => same(trusted.config?.[key], value))) {
    await api.call('PUT', `/components/${trusted.id}`, { ...trusted, config: { ...trusted.config, ...config } });
  }
  ok(`clients may register with redirect URIs on: ${trustedHosts.join(', ')}`);
  for (const policy of policies.filter((entry) => entry.providerId === 'allowed-client-templates')) {
    await api.call('DELETE', `/components/${policy.id}`);
  }
}

/** Name who may do what, so that a person or a service that should get in is not left guessing. */
async function reportLevels(api) {
  const accounts = [];
  for (const user of await api.pages('/users')) {
    if (!user.serviceAccountClientId) accounts.push({ name: user.username, roles: await rolesOf(api, user.id) });
  }
  for (const client of await api.pages('/clients')) {
    if (!client.serviceAccountsEnabled) continue;
    const account = await api.get(`/clients/${client.id}/service-account-user`);
    accounts.push({ client, name: `${client.clientId} (service account)`, roles: await rolesOf(api, account.id) });
  }
  const levels = { [ADMIN_ROLE]: 'manage, use and look', [ACCESS_ROLE]: 'use and look', [VIEWER_ROLE]: 'look' };
  let rest = accounts;
  for (const [role, may] of Object.entries(levels)) {
    const holders = rest.filter((account) => account.roles.includes(role));
    rest = rest.filter((account) => !holders.includes(account));
    ok(`may ${may} (${role}): ${holders.map((account) => account.name).join(', ') || 'nobody'}`);
  }
  const users = rest.filter((account) => !account.client);
  const clients = rest.filter((account) => account.client).map((account) => account.client);
  if (users.length) {
    warn(`users without access: ${users.map((account) => account.name).join(', ')}`);
    warn('  give one access with: provision --grant-user NAME (or --grant-viewer, or --grant-admin)');
  }
  if (clients.length) {
    warn('clients whose own service account has no access:');
    for (const client of clients) warn(`  ${client.clientId}${client.name ? ` (${client.name})` : ''}`);
    warn('  give one access with: provision --grant-client ID, or delete it if nobody recognises it');
  }
  if (!rest.length) ok('every user and every service account in the realm has access');
}

/** Whether the realm issues the manage level the way provision sets it up. */
async function reportAdminScope(api) {
  const scope = (await api.get('/client-scopes')).find((entry) => entry.name === ADMIN_SCOPE);
  const mapped = scope ? (await mappedRoles(api, scope)).map((role) => role.name) : [];
  if (!mapped.includes(ADMIN_ROLE)) {
    warn(`the realm does not issue ${ADMIN_SCOPE} yet, so nobody who signs in can manage plugins or credentials`);
    warn('  set it up once with: node scripts/keycloak-realm.js provision');
    return;
  }
  const others = mapped.filter((role) => role !== ADMIN_ROLE);
  if (others.length) warn(`${ADMIN_SCOPE} is also issued to holders of: ${others.join(', ')}`);
  const role = await api.get(`/roles/${ADMIN_ROLE}`);
  const inside = [...(await rolesInside(api, role))];
  if (inside.length)
    warn(`${ADMIN_SCOPE} is also issued to holders of ${inside.join(', ')}, which ${ADMIN_ROLE} contains`);
  if ((await api.get(`/client-scopes/${scope.id}`)).attributes?.[ON_CONSENT_SCREEN] !== 'false') {
    warn(`${ADMIN_SCOPE} is on the consent screen, so connections made before it cannot refresh. Run provision`);
  }
  const without = await clientsWithoutAdminScope(api);
  if (without.length) {
    warn(`clients that are never issued ${ADMIN_SCOPE}: ${without.map((client) => client.clientId).join(', ')}`);
    warn('  add it to them with: node scripts/keycloak-realm.js provision');
  }
}

async function provision(options) {
  const api = await connect(options);
  const scopes = new Map((await api.get('/client-scopes')).map((scope) => [scope.name, scope]));
  const missing = MCP_SCOPES.filter((name) => !scopes.has(name));
  if (missing.length) throw new Error(`the realm has no client scope ${missing.join(', ')}`);

  const roles = new Map();
  for (const name of Object.keys(ROLES)) roles.set(name, await ensureRole(api, name));
  const defaultRole = await assertNotGivenToEveryone(api);
  for (const role of roles.values()) await assertContainsNoLevel(api, role);

  // The seeded user and the server's own client get access once, when the gate is first put up, and
  // the manage level goes out once, when its own gate is. A later run must not hand back what an
  // operator has since taken away. The gate and not the role is what says it was done: a run that
  // failed between the two has to be able to finish.
  const gatedBy = async (role, names) => {
    for (const name of names) {
      const scope = scopes.get(name);
      if (!scope || !(await mappedRoles(api, scope)).some((other) => other.name === role)) return false;
    }
    return true;
  };
  if (!(await gatedBy(ACCESS_ROLE, MCP_SCOPES))) {
    await grantUser(api, roles.get(ACCESS_ROLE), SEEDED_USER);
    await grantClient(api, roles.get(ACCESS_ROLE), options.clientId);
  }
  const setsUpManage = !(await gatedBy(ADMIN_ROLE, [ADMIN_SCOPE]));
  if (setsUpManage && !options.grantUsers.some(([role]) => role === ADMIN_ROLE)) {
    const [seeded] = await api.get(`/users?username=${SEEDED_USER}&exact=true`);
    if (!seeded || seeded.enabled === false) {
      const reason = seeded ? `the user '${SEEDED_USER}' is disabled` : `the realm has no user '${SEEDED_USER}'`;
      warn(`${reason}, so nobody may manage yet. Name an account with --grant-admin NAME`);
    } else {
      await grantUser(api, roles.get(ADMIN_ROLE), SEEDED_USER);
    }
  }
  for (const [role, username] of options.grantUsers) {
    if (!(await grantUser(api, roles.get(role), username))) throw new Error(`the realm has no user '${username}'`);
  }
  for (const [role, clientId] of options.grantClients) {
    if (!(await grantClient(api, roles.get(role), clientId))) {
      throw new Error(`the realm has no client '${clientId}' with a service account`);
    }
  }

  await ensureAdminScope(api, scopes);
  await gateScopes(api, roles, scopes, defaultRole);
  const read = scopes.get('mcp:read').id;
  await setAudience(api, read, OWN_AUDIENCE_MAPPER, CLIENT_AUDIENCE, options.clientId);
  ok(`the server's own client '${options.clientId}' may check the tokens that people present`);
  if (options.audience) {
    await setAudience(api, read, AUDIENCE_MAPPER, 'included.custom.audience', options.audience);
    ok(`audience mapper emits aud=${options.audience}`);
  }

  // A client that registers itself inherits the realm's default client scopes. Without the mcp:
  // ones its authorization request is refused with invalid_scope, and without the standard ones its
  // tokens lack the claims those provide.
  const inherited = new Set((await api.get('/default-default-client-scopes')).map((scope) => scope.name));
  for (const name of [...DEFAULT_SCOPES, ADMIN_SCOPE]) {
    if (scopes.has(name) && !inherited.has(name))
      await api.call('PUT', `/default-default-client-scopes/${scopes.get(name).id}`);
  }
  ok('clients that register inherit the mcp: scopes');
  const without = await clientsWithoutAdminScope(api);
  for (const client of without) await addDefaultScope(api, client, scopes.get(ADMIN_SCOPE));
  if (without.length) ok(`${ADMIN_SCOPE} added to the clients that had mcp:tools: ${without.length}`);
  // The consent screen does not list mcp:admin. A text an operator wrote is left as it is.
  const tools = await api.get(`/client-scopes/${scopes.get('mcp:tools').id}`);
  if (!tools.attributes?.[CONSENT_TEXT]) await setScopeAttributes(api, tools, { [CONSENT_TEXT]: TOOLS_CONSENT_TEXT });
  if (options.trustedHosts ?? options.defaultHosts) await openRegistration(api, options);
  await setSubject(api, scopes.get('mcp:read').id);

  await reportLevels(api);
  if (setsUpManage) {
    // An app that names scopes when it registers is given those, and not the realm's default ones.
    warn(`have the server advertise ${ADMIN_SCOPE}, so that apps which connect from now on register for it:`);
    warn(`  OAUTH_SUPPORTED_SCOPES=${[...MCP_SCOPES, ADMIN_SCOPE].join(' ')}, then restart it`);
  }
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
  const code = await verifyGate(options, api);
  try {
    await reportOwnAudience(api, options.clientId);
    await reportAdminScope(api);
    await reportLevels(api);
  } catch (error) {
    // The exit code answers one question, whether an outsider gets in, and that has been answered.
    warn(`could not read all of the realm's setup: ${error.message}`);
  }
  return code;
}

async function verifyGate(options, api) {
  // A redirect URI on a host the realm does not trust is refused before the gate is reached, and that
  // refusal says nothing about what a client on a trusted host gets. So ask the realm.
  const policy = (await anonymousPolicies(api)).find((entry) => entry.providerId === 'trusted-hosts');
  const trusted = namedHosts(policy);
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
  const issued = (await api.get('/client-scopes')).map((scope) => scope.name);
  const asked = [...MCP_SCOPES, ADMIN_SCOPE].filter((name) => issued.includes(name));
  let registered = 0;
  for (const scope of [null, asked.join(' ')]) {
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
      const leaked = asked.filter((name) => granted.includes(name));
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
