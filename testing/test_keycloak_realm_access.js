'use strict';

// Who can get a token that /mcp accepts, when MCP clients register themselves.
//
// scripts/keycloak-realm.js maps the mcp: client scopes to a realm role, and Keycloak issues such a
// scope only to a user or service account that holds the role. The installer runs `provision`, then
// `verify`, which registers a client the way a stranger would and tries to use it.
//
// Keycloak is a stub here that models the rules the script relies on. testing/test_keycloak_levels_live.js
// checks them against a real Keycloak, by hand. What is asserted, by running the script as the installer does:
//   1. on a realm as earlier installers left it, verify reports the opening and exits 1;
//   2. provision closes it, for clients registered before as well, and verify then exits 0;
//   3. the server's own client and the seeded user keep access, and others are named;
//   4. a second run does not give back access that was taken away;
//   5. registration is opened only after the gate: a run that fails first leaves it as it was;
//   6. a role that everyone holds is refused;
//   7. verify says "could not tell" when a refusal would prove nothing, and registers on a host the
//      realm trusts, whichever that is;
//   8. secrets are not taken from the command line, and the check leaves no client behind;
//   9. the installer runs both, and acts on what verify says;
//  10. access tokens name the user, through one mapper however often provision runs;
//  11. three roles carry the three permission levels, the first run gives mcp-admin to one user, and a
//      run that has nothing to do writes nothing;
//  12. mcp:admin reaches clients that exist without a consent they never gave;
//  13. tokens name the server's own client as well, which Keycloak 26.6.2 and later ask for, and verify
//      says so when they do not.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { listenEphemeral } = require('./helpers/ephemeral');

const REPO = path.join(__dirname, '..');
const SCRIPT = path.join(REPO, 'scripts', 'keycloak-realm.js');
const REALM = 'mcp-open-discovery';
const MCP = ['mcp:read', 'mcp:tools', 'mcp:resources'];
const EVERY = [...MCP, 'profile', 'email', 'roles', 'web-origins', 'acr'];

/** A realm as docker/keycloak-realm.json and the earlier installer left it: open to anyone. */
function openRealm() {
  const role = (name) => ({ id: `role-${name}`, name });
  return {
    roles: [role('default-roles')],
    composites: {}, // by role name
    scopes: EVERY.map((name) => ({
      id: `scope-${name}`,
      name,
      attributes: { 'include.in.token.scope': 'true', 'display.on.consent.screen': 'true' },
      roles: [],
      mappers: [],
    })),
    defaults: [...MCP, 'profile'],
    users: [
      { id: 'u1', username: 'mcpuser', roles: ['default-roles'] },
      { id: 'u2', username: 'someone', roles: ['default-roles'] },
      { id: 'sa-own', username: 'service-account-own', roles: ['default-roles'], serviceAccount: true },
      { id: 'sa-old', username: 'service-account-old', roles: ['default-roles'], serviceAccount: true },
    ],
    clients: [
      { id: 'c-own', clientId: REALM, secret: 'own-secret', serviceAccountsEnabled: true, account: 'sa-own' },
      { id: 'c-old', clientId: 'registered-before', secret: 'old', serviceAccountsEnabled: true, account: 'sa-old' },
    ].map((client) => ({ ...client, defaultClientScopes: [...EVERY], optionalClientScopes: [] })),
    policies: [
      { id: 'p1', subType: 'anonymous', providerId: 'trusted-hosts', config: { 'trusted-hosts': ['old.example'] } },
      { id: 'p2', subType: 'anonymous', providerId: 'allowed-client-templates', config: {} },
      { id: 'p3', subType: 'authenticated', providerId: 'allowed-client-templates', config: {} },
    ],
    fail: null, // (method, path) => boolean
    full: false, // the Max Clients policy refuses every registration
    mcp: 'oauth', // or 'open' (no token needed) or 'closed' (refuses every token)
    writes: [],
  };
}

/** A role and everything inside it. */
const expand = (realm, name) => [name, ...(realm.composites[name] ?? []).flatMap((inner) => expand(realm, inner))];

function scopesFor(realm, client) {
  const account = realm.users.find((user) => user.id === client.account);
  const held = account.roles.flatMap((role) => expand(realm, role));
  return realm.scopes
    .filter((scope) => client.defaultClientScopes.includes(scope.name))
    .filter(
      (scope) =>
        !scope.roles.length || scope.roles.flatMap((role) => expand(realm, role)).some((role) => held.includes(role)),
    )
    .map((scope) => scope.name);
}

function handle(realm, method, url, headers, body) {
  const json = () => JSON.parse(body);
  if (url.pathname === '/mcp') {
    const token = headers.authorization?.split(' ')[1];
    if (!token) return realm.mcp === 'open' ? [400] : [401];
    const { scope } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    return [realm.mcp !== 'closed' && scope.split(' ').includes('mcp:read') ? 400 : 401];
  }
  if (url.pathname === '/realms/master/protocol/openid-connect/token') {
    return new URLSearchParams(body).get('password') === 'admin-secret' ? [200, { access_token: 'admin' }] : [401];
  }
  if (url.pathname === `/realms/${REALM}/protocol/openid-connect/token`) {
    const form = new URLSearchParams(body);
    const client = realm.clients.find((entry) => entry.clientId === form.get('client_id'));
    if (!client || client.secret !== form.get('client_secret')) return [401, {}];
    const claims = Buffer.from(JSON.stringify({ scope: scopesFor(realm, client).join(' ') })).toString('base64url');
    return [200, { access_token: `x.${claims}.x` }];
  }
  if (url.pathname === `/realms/${REALM}/clients-registrations/openid-connect`) {
    const trusted = realm.policies.find((policy) => policy.id === 'p1').config['trusted-hosts'];
    if (realm.full || !trusted.includes(new URL(json().redirect_uris[0]).hostname)) return [403, {}];
    const n = realm.clients.length;
    realm.users.push({ id: `sa-${n}`, username: `sa-${n}`, roles: ['default-roles'], serviceAccount: true });
    const client = {
      id: `c-${n}`,
      clientId: `new-${n}`,
      secret: 's',
      serviceAccountsEnabled: true,
      account: `sa-${n}`,
      defaultClientScopes: [...realm.defaults],
      optionalClientScopes: [],
    };
    realm.clients.push(client);
    return [201, { client_id: client.clientId, client_secret: 's' }];
  }

  const base = `/admin/realms/${REALM}`;
  assert.ok(url.pathname.startsWith(base), `unexpected request ${method} ${url.pathname}`);
  assert.equal(headers.authorization, 'Bearer admin');
  const at = decodeURIComponent(url.pathname.slice(base.length));
  if (method !== 'GET') realm.writes.push(`${method} ${at}`);
  if (realm.fail?.(method, at)) return [500];
  const named = (name) => realm.roles.find((role) => role.name === name);
  const page = (list) => list.slice(Number(url.searchParams.get('first') ?? 0));
  let match;
  if (at === '') return [200, { id: 'realm-id', defaultRole: named('default-roles') }];
  if (at === '/roles') {
    realm.roles.push({ id: `role-${json().name}`, name: json().name });
    return [201];
  }
  if ((match = at.match(/^\/roles\/(.+)$/))) return named(match[1]) ? [200, named(match[1])] : [404];
  if ((match = at.match(/^\/roles-by-id\/role-(.+)\/composites$/))) {
    return [200, (realm.composites[match[1]] ?? []).map(named)];
  }
  if (at === '/client-scopes') {
    if (method === 'GET') return [200, realm.scopes.map(({ id, name, attributes }) => ({ id, name, attributes }))];
    realm.scopes.push({ ...json(), id: `scope-${json().name}`, roles: [], mappers: [] });
    return [201];
  }
  if ((match = at.match(/^\/client-scopes\/([^/]+)$/))) {
    const scope = realm.scopes.find((entry) => entry.id === match[1]);
    if (method === 'PUT') scope.attributes = json().attributes;
    return method === 'PUT' ? [204] : [200, { id: scope.id, name: scope.name, attributes: scope.attributes }];
  }
  if ((match = at.match(/^\/clients\/([^/]+)\/(default|optional)-client-scopes\/scope-(.+)$/))) {
    const client = realm.clients.find((entry) => entry.id === match[1]);
    const list = `${match[2]}ClientScopes`;
    client[list] = client[list].filter((name) => name !== match[3]);
    if (method === 'PUT') client[list].push(match[3]);
    return [204];
  }
  if ((match = at.match(/^\/client-scopes\/([^/]+)\/scope-mappings\/realm$/))) {
    const scope = realm.scopes.find((entry) => entry.id === match[1]);
    if (method === 'POST') scope.roles.push(...json().map((role) => role.name));
    return method === 'POST' ? [204] : [200, scope.roles.map(named)];
  }
  if ((match = at.match(/^\/client-scopes\/([^/]+)\/protocol-mappers\/models(?:\/(.+))?$/))) {
    const scope = realm.scopes.find((entry) => entry.id === match[1]);
    if (method === 'POST') scope.mappers.push({ ...json(), id: `m${realm.writes.length}` });
    if (method === 'DELETE') scope.mappers = scope.mappers.filter((mapper) => mapper.id !== match[2]);
    return method === 'GET' ? [200, scope.mappers] : [204];
  }
  if (at === '/default-default-client-scopes') return [200, realm.defaults.map((name) => ({ name }))];
  if ((match = at.match(/^\/default-default-client-scopes\/scope-(.+)$/))) {
    if (realm.defaults.includes(match[1])) return [409];
    realm.defaults.push(match[1]);
    return [204];
  }
  if (at === '/components') return [200, realm.policies];
  if ((match = at.match(/^\/components\/(.+)$/))) {
    if (method === 'DELETE') realm.policies = realm.policies.filter((policy) => policy.id !== match[1]);
    else
      Object.assign(
        realm.policies.find((policy) => policy.id === match[1]),
        json(),
      );
    return [204];
  }
  if (at === '/users') {
    const username = url.searchParams.get('username');
    const people = realm.users.filter((user) => !user.serviceAccount);
    return [200, username ? people.filter((user) => user.username === username) : page(people)];
  }
  if ((match = at.match(/^\/users\/([^/]+)\/role-mappings\/realm(\/composite)?$/))) {
    const user = realm.users.find((entry) => entry.id === match[1]);
    if (method === 'POST') user.roles.push(...json().map((role) => role.name));
    return method === 'POST' ? [204] : [200, user.roles.map(named)];
  }
  if (at === '/clients') {
    const clientId = url.searchParams.get('clientId');
    return [200, clientId ? realm.clients.filter((client) => client.clientId === clientId) : page(realm.clients)];
  }
  if ((match = at.match(/^\/clients\/([^/]+)(\/service-account-user)?$/))) {
    const client = realm.clients.find((entry) => entry.id === match[1]);
    if (method === 'DELETE') realm.clients = realm.clients.filter((entry) => entry !== client);
    return method === 'DELETE' ? [204] : [200, realm.users.find((user) => user.id === client.account)];
  }
  throw new Error(`the stub does not know ${method} ${at}`);
}

let realm;
let base;
const problems = [];

function run(command, extra = [], env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, command, '--keycloak-url', base, ...extra], {
      env: {
        PATH: process.env.PATH,
        KEYCLOAK_ADMIN_PASSWORD: 'admin-secret',
        OAUTH_CLIENT_SECRET: 'own-secret',
        ...env,
      },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}
const provision = (...extra) =>
  run('provision', ['--audience', 'https://mcp.example', '--dcr-trusted-hosts', 'claude.ai', ...extra]);
const verify = (...extra) => run('verify', ['--mcp-url', `${base}/mcp`, ...extra]);
const trustedHosts = () => realm.policies.find((policy) => policy.id === 'p1').config['trusted-hosts'];
const rolesOf = (username) => realm.users.find((user) => user.username === username).roles;

let failures = 0;
async function check(label, fn) {
  realm = openRealm();
  try {
    await fn();
    assert.deepEqual(problems.splice(0), []);
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.stack}`);
  }
}

async function main() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try {
        const [status, data] = handle(realm, req.method, new URL(req.url, 'http://stub'), req.headers, body);
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(data ? JSON.stringify(data) : undefined);
      } catch (error) {
        problems.push(error.message);
        res.writeHead(500).end();
      }
    });
  });
  base = `http://127.0.0.1:${await listenEphemeral(server)}`;

  await check('verify finds the opening earlier installs have', async () => {
    const { code, err } = await verify();
    assert.equal(code, 1, err);
    assert.match(err, /ANYONE WHO CAN REACH KEYCLOAK/);
    assert.equal((await run('verify')).code, 1, 'without --mcp-url the token alone shows it');
  });

  await check('provision closes it, for clients registered before as well', async () => {
    const { code, out, err } = await provision();
    assert.equal(code, 0, err);
    assert.equal(out, 'audience=https://mcp.example\n');
    assert.equal((await verify()).code, 0);
    assert.equal((await run('verify')).code, 0);
    const before = realm.clients.find((client) => client.clientId === 'registered-before');
    assert.deepEqual(scopesFor(realm, before), ['profile', 'email', 'roles', 'web-origins', 'acr']);
    assert.deepEqual(trustedHosts(), ['claude.ai']);
    assert.deepEqual(
      realm.policies.map((policy) => policy.id),
      ['p1', 'p3'],
      'only the anonymous Allowed Client Scopes policy goes',
    );
  });

  await check('a realm keeps the hosts it trusts, and one that trusts none gets the default', async () => {
    const byDefault = () => run('provision', ['--dcr-default-hosts', 'claude.ai']);
    realm.policies[0].config['trusted-hosts'] = ['claude.ai', 'claude.com', 'localhost'];
    const { code, err } = await byDefault();
    assert.equal(code, 0, err);
    assert.deepEqual(trustedHosts(), ['claude.ai', 'claude.com', 'localhost']);
    assert.match(err, /redirect URIs on: claude\.ai, claude\.com, localhost/);
    const { config } = realm.policies.find((policy) => policy.id === 'p1');
    assert.deepEqual(config['host-sending-registration-request-must-match'], ['false'], 'the rest is still set');
    assert.deepEqual(config['client-uris-must-match'], ['true']);

    for (const none of [[], [''], undefined]) {
      config['trusted-hosts'] = none;
      assert.equal((await byDefault()).code, 0);
      assert.deepEqual(trustedHosts(), ['claude.ai']);
    }
    // Named outright, the list is replaced, whatever the default says.
    config['trusted-hosts'] = ['localhost'];
    assert.equal((await provision('--dcr-default-hosts', 'other.example')).code, 0);
    assert.deepEqual(trustedHosts(), ['claude.ai']);
    // With neither, the policies are left alone.
    realm = openRealm();
    assert.equal((await run('provision', [])).code, 0);
    assert.deepEqual(trustedHosts(), ['old.example']);
    assert.equal(realm.policies.length, 3);
    assert.equal((await run('provision', ['--dcr-default-hosts', ' , '])).code, 64);
  });

  await check('the seeded user and the own client keep access, and everyone shut out is named', async () => {
    const { err } = await provision();
    assert.ok(rolesOf('mcpuser').includes('mcp-access'));
    assert.ok(rolesOf('service-account-own').includes('mcp-access'));
    assert.match(err, /users without access: someone/);
    assert.match(err, /registered-before/);
    assert.equal((await provision('--grant-user', 'someone', '--grant-client', 'registered-before')).code, 0);
    assert.ok(rolesOf('someone').includes('mcp-access'));
    assert.ok(rolesOf('service-account-old').includes('mcp-access'));
    assert.equal((await provision('--grant-user', 'nobody')).code, 1);
  });

  await check('a second run does not give back access that was taken away', async () => {
    await provision();
    const user = realm.users.find((entry) => entry.username === 'mcpuser');
    user.roles = ['default-roles'];
    assert.equal((await provision()).code, 0);
    assert.deepEqual(user.roles, ['default-roles']);
  });

  const holders = (role) => realm.users.filter((user) => user.roles.includes(role)).map((user) => user.username);
  const scope = (name) => realm.scopes.find((entry) => entry.name === name);

  await check('three roles carry the levels, and the seeded user alone may manage', async () => {
    const { code, err } = await provision('--grant-viewer', 'someone');
    assert.equal(code, 0, err);
    assert.deepEqual(scope('mcp:read').roles.sort(), ['mcp-access', 'mcp-admin', 'mcp-viewer']);
    assert.deepEqual(scope('mcp:tools').roles.sort(), ['mcp-access', 'mcp-admin']);
    assert.deepEqual(scope('mcp:resources').roles.sort(), ['mcp-access', 'mcp-admin']);
    assert.deepEqual(scope('mcp:admin').roles, ['mcp-admin']);
    assert.deepEqual(holders('mcp-admin'), ['mcpuser']);
    assert.deepEqual(holders('mcp-viewer'), ['someone']);
    assert.match(err, /OAUTH_SUPPORTED_SCOPES=mcp:read mcp:tools mcp:resources mcp:admin/);
  });

  await check('the first run gives mcp-admin to the user it is told to, and to nobody else', async () => {
    assert.equal((await provision('--grant-admin', 'someone')).code, 0);
    assert.deepEqual(holders('mcp-admin'), ['someone']);
    assert.ok(rolesOf('mcpuser').includes('mcp-access'));
    assert.equal((await provision()).code, 0);
    assert.deepEqual(holders('mcp-admin'), ['someone']);
    assert.equal((await provision('--grant-admin-client', 'registered-before')).code, 0);
    assert.deepEqual(holders('mcp-admin'), ['someone', 'service-account-old']);
  });

  await check('a seeded user who is disabled or gone does not get mcp-admin, and the run says so', async () => {
    realm.users[0].enabled = false;
    const disabled = await provision();
    assert.equal(disabled.code, 0, disabled.err);
    assert.match(disabled.err, /'mcpuser' is disabled, so nobody may manage yet/);
    assert.deepEqual(holders('mcp-admin'), []);
    realm = openRealm();
    realm.users.shift();
    assert.match((await provision()).err, /no user 'mcpuser', so nobody may manage yet/);
  });

  await check(
    'a realm that has the mcp-access gate gets the levels, and mcp-access is given to nobody again',
    async () => {
      realm.roles.push({ id: 'role-mcp-access', name: 'mcp-access' });
      for (const name of MCP) scope(name).roles = ['mcp-access'];
      assert.equal((await provision()).code, 0);
      assert.deepEqual(holders('mcp-access'), []);
      assert.deepEqual(holders('mcp-admin'), ['mcpuser']);
    },
  );

  await check('a second run writes nothing, and does not give mcp-admin back', async () => {
    await provision();
    realm.writes = [];
    assert.equal((await provision()).code, 0);
    assert.deepEqual(realm.writes, []);
    realm.users[0].roles = ['default-roles'];
    assert.equal((await provision()).code, 0);
    assert.deepEqual(holders('mcp-admin'), []);
  });

  await check('a run that fails before the manage gate can be finished by the next one', async () => {
    realm.fail = (method, at) => method === 'POST' && at === '/client-scopes';
    assert.equal((await provision()).code, 1);
    realm.fail = null;
    realm.users[0].roles = ['default-roles'];
    assert.equal((await provision()).code, 0);
    assert.deepEqual(holders('mcp-admin'), ['mcpuser']);
  });

  await check('every client with mcp:tools gets mcp:admin by default, once it needs no consent', async () => {
    realm.scopes.push({ id: 'scope-mcp:admin', name: 'mcp:admin', attributes: {}, roles: [], mappers: [] });
    const [own, before] = realm.clients;
    before.defaultClientScopes = ['mcp:read'];
    before.optionalClientScopes = ['mcp:tools', 'mcp:admin'];
    const other = { id: 'c-other', clientId: 'other', defaultClientScopes: ['profile'], optionalClientScopes: [] };
    realm.clients.push(other);
    assert.equal((await provision()).code, 0);
    assert.equal(scope('mcp:admin').attributes['display.on.consent.screen'], 'false');
    assert.ok(own.defaultClientScopes.includes('mcp:admin'));
    assert.deepEqual(before.defaultClientScopes, ['mcp:read', 'mcp:admin']);
    assert.deepEqual(before.optionalClientScopes, ['mcp:tools']);
    assert.deepEqual(other.defaultClientScopes, ['profile']);
    assert.ok(realm.defaults.includes('mcp:admin'), 'clients that register later inherit it');
    const consent = realm.writes.indexOf('PUT /client-scopes/scope-mcp:admin');
    const added = realm.writes.findIndex((write) => write.startsWith('PUT /clients/'));
    assert.ok(consent >= 0 && consent < added, 'off the consent screen before any client has it');
  });

  await check('the consent text of mcp:tools covers management, and an own text is kept', async () => {
    const file = JSON.parse(fs.readFileSync(path.join(REPO, 'docker', 'keycloak-realm.json'), 'utf8'));
    const seeded = file.clientScopes.find((entry) => entry.name === 'mcp:tools').attributes['consent.screen.text'];
    assert.match(seeded, /also covers managing/);
    await provision();
    assert.equal(scope('mcp:tools').attributes['consent.screen.text'], seeded, 'the script and the realm file agree');
    scope('mcp:tools').attributes['consent.screen.text'] = 'ours';
    await provision();
    assert.equal(scope('mcp:tools').attributes['consent.screen.text'], 'ours');
  });

  await check('a role inside mcp-admin is refused before anything is gated', async () => {
    realm.roles.push({ id: 'role-mcp-admin', name: 'mcp-admin' }, { id: 'role-staff', name: 'staff' });
    realm.composites = { 'mcp-admin': ['staff'], staff: ['mcp-access'] };
    const { code, err } = await provision();
    assert.equal(code, 1);
    assert.match(err, /mcp-admin contains mcp-access/);
    assert.deepEqual(scope('mcp:read').roles, []);
    realm.composites = { 'mcp-admin': ['staff'] };
    assert.equal((await provision()).code, 1);
    realm.composites = { 'default-roles': ['staff'], staff: ['mcp-viewer'] };
    assert.match((await provision()).err, /mcp-viewer is part of/);
  });

  await check('verify reports the levels, and they do not change its exit code', async () => {
    realm.roles.push({ id: 'role-mcp-access', name: 'mcp-access' });
    for (const name of MCP) scope(name).roles = ['mcp-access'];
    const older = await run('verify');
    assert.equal(older.code, 0, older.err);
    assert.match(older.err, /does not issue mcp:admin yet/);
    await provision('--grant-viewer', 'someone');
    realm.clients[1].defaultClientScopes = ['mcp:tools'];
    const now = await run('verify');
    assert.equal(now.code, 0, now.err);
    assert.match(now.err, /\(mcp-admin\): mcpuser$/m);
    assert.match(now.err, /\(mcp-viewer\): someone$/m);
    assert.match(now.err, /never issued mcp:admin: registered-before$/m);
    realm.fail = (method, at) => at.endsWith('/composite');
    const unread = await run('verify');
    assert.equal(unread.code, 0, 'the answer to the question it asks stands');
    assert.match(unread.err, /could not read all of the realm/);
  });

  await check('an mcp:admin scope that anyone gets is an opening too', async () => {
    await provision();
    scope('mcp:admin').roles = [];
    const { code, err } = await run('verify');
    assert.equal(code, 1);
    assert.match(err, /got a token with mcp:admin/);
  });

  await check('registration is opened only after the gate', async () => {
    realm.defaults = ['profile'];
    realm.fail = (method, at) => method === 'POST' && at.includes('scope-mcp:resources/scope-mappings');
    const { code } = await provision();
    assert.equal(code, 1);
    assert.deepEqual(realm.defaults, ['profile']);
    assert.deepEqual(trustedHosts(), ['old.example']);
    assert.equal(realm.policies.length, 3);
  });

  await check('access tokens name the user, through one mapper on mcp:read', async () => {
    const subjects = () =>
      realm.scopes.flatMap((scope) =>
        scope.mappers.filter((mapper) => mapper.protocolMapper === 'oidc-sub-mapper').map((mapper) => [scope, mapper]),
      );
    assert.equal((await run('provision')).code, 0, 'a run without options adds it too');
    assert.equal((await provision()).code, 0);
    assert.equal(subjects().length, 1);
    const [[scope, mapper]] = subjects();
    assert.equal(scope.name, 'mcp:read');
    assert.deepEqual(mapper.config, { 'access.token.claim': 'true', 'introspection.token.claim': 'true' });
    assert.ok(
      scope.mappers.some((other) => other.name === 'mcp-audience'),
      'the audience mapper stays beside it',
    );
  });

  await check('tokens name the client that has to check them, and verify says so when they do not', async () => {
    const read = realm.scopes.find((scope) => scope.name === 'mcp:read');
    const mappers = () => read.mappers;
    const clientsNamed = () => mappers().flatMap((mapper) => mapper.config['included.client.audience'] ?? []);
    await provision();
    read.mappers = mappers().filter((mapper) => mapper.name !== 'mcp-introspection');
    const before = await verify();
    assert.match(before.err, /tokens do not name the server's own client 'mcp-open-discovery'/);
    assert.equal(before.code, 0, 'the exit code is about outsiders, and none gets in');
    assert.equal((await run('provision')).code, 0, 'a run without options adds it too');
    assert.deepEqual(clientsNamed(), ['mcp-open-discovery']);
    assert.doesNotMatch((await verify()).err, /tokens do not name/);
    const writes = realm.writes.length;
    assert.equal((await run('provision')).code, 0);
    assert.equal(realm.writes.length, writes, 'a second run writes nothing');
    assert.equal((await provision('--client-id', 'another')).code, 0);
    assert.deepEqual(clientsNamed(), ['another'], 'one mapper, and it follows --client-id');
    const names = mappers().flatMap((mapper) => mapper.config['included.custom.audience'] ?? []);
    assert.deepEqual(names, ['https://mcp.example'], 'the public URL stays an audience of its own');
    for (const mapper of mappers()) assert.equal(mapper.config['access.token.claim'], 'true');
  });

  await check('a subject mapper an operator added is left alone', async () => {
    const own = { id: 'own', name: 'their-sub', protocolMapper: 'oidc-sub-mapper', config: {} };
    realm.scopes.find((scope) => scope.name === 'mcp:read').mappers.push(own);
    assert.equal((await run('provision')).code, 0);
    const { mappers } = realm.scopes.find((scope) => scope.name === 'mcp:read');
    assert.deepEqual(
      mappers.filter((mapper) => mapper.protocolMapper === 'oidc-sub-mapper'),
      [own],
    );
  });

  await check('the gate stands even when the subject mapper cannot be added', async () => {
    realm.fail = (method, at) => method === 'POST' && at.includes('protocol-mappers');
    assert.equal((await run('provision')).code, 1);
    realm.fail = null;
    assert.equal((await run('verify')).code, 0);
  });

  await check('a role that everyone holds is refused', async () => {
    realm.roles.push({ id: 'role-mcp-access', name: 'mcp-access' });
    realm.composites['default-roles'] = ['mcp-access'];
    const composite = await provision();
    assert.equal(composite.code, 1);
    assert.match(composite.err, /every user/);
    realm.composites = {};
    realm.scopes[0].roles = ['default-roles'];
    assert.equal((await provision()).code, 1);
  });

  await check('verify cannot tell when a refusal would prove nothing', async () => {
    await provision();
    realm.mcp = 'closed';
    assert.equal((await verify()).code, 2, 'a server that refuses everybody');
    realm.mcp = 'open';
    assert.equal((await verify()).code, 2, 'a server that asks for no token');
    assert.equal((await run('verify', [], { KEYCLOAK_ADMIN_PASSWORD: 'wrong' })).code, 2);
  });

  await check('verify does not take a refused registration for a gate that works', async () => {
    const other = await run('verify', ['--dcr-trusted-hosts', 'elsewhere.example']);
    assert.equal(other.code, 2, 'the realm does not trust that host, and is open');
    assert.match(other.err, /could not be tried/);
    realm.full = true;
    assert.equal((await verify()).code, 2, 'a stranger could register once there is room');
    realm.full = false;
    realm.policies[0].config['trusted-hosts'] = [];
    const closed = await verify();
    assert.equal(closed.code, 0, 'nobody can register at all');
    assert.match(closed.err, /trusts no host/);
  });

  await check('the check leaves no client behind, and secrets come from the environment only', async () => {
    const before = realm.clients.length;
    assert.equal((await verify()).code, 1);
    await provision();
    assert.equal((await verify()).code, 0);
    assert.equal(realm.clients.length, before);
    assert.equal((await run('provision', [], { KEYCLOAK_ADMIN_PASSWORD: '' })).code, 64);
    assert.equal((await run('provision', ['--admin-password', 'x'])).code, 64);
  });

  await check('the installer provisions with the script, and stops the server when verify finds an opening', () => {
    const installer = fs.readFileSync(path.join(REPO, 'scripts', 'install_ubuntu.sh'), 'utf8');
    const provisioned = installer.indexOf('node "$realm_script" provision');
    const verified = installer.indexOf('node "$realm_script" verify');
    assert.ok(provisioned > 0 && verified > installer.indexOf('systemctl restart "$SERVICE_NAME"'));
    assert.match(installer.slice(verified), /access_status" -eq 1 \]\]; then[^]*?disable --now[^]*?die /);
    assert.doesNotMatch(installer, /default-default-client-scopes|clientregistration\.policy/);
  });

  server.close();
  if (failures) {
    console.error(`FAIL test_keycloak_realm_access (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_keycloak_realm_access');
}

main();
