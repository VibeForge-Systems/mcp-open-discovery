'use strict';

// Who can get a token that /mcp accepts, when MCP clients register themselves.
//
// scripts/keycloak-realm.js maps the mcp: client scopes to a realm role, and Keycloak issues such a
// scope only to a user or service account that holds the role. The installer runs `provision`, then
// `verify`, which registers a client the way a stranger would and tries to use it.
//
// Keycloak is a stub here that models the rules the script relies on; they were checked against
// Keycloak 26.3.2 by hand. What is asserted, by running the script as the installer does:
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
//  10. access tokens name the user, through one mapper however often provision runs.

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

/** A realm as docker/keycloak-realm.json and the earlier installer left it: open to anyone. */
function openRealm() {
  const role = (name) => ({ id: `role-${name}`, name });
  return {
    roles: [role('default-roles')],
    defaultComposites: [],
    scopes: [...MCP, 'profile', 'email', 'roles', 'web-origins', 'acr'].map((name) => ({
      id: `scope-${name}`,
      name,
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
    ],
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

function scopesFor(realm, client) {
  const account = realm.users.find((user) => user.id === client.account);
  return realm.scopes
    .filter((scope) => realm.defaults.includes(scope.name))
    .filter((scope) => !scope.roles.length || scope.roles.some((role) => account.roles.includes(role)))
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
  if (at.startsWith('/roles-by-id/')) return [200, realm.defaultComposites.map(named)];
  if (at === '/client-scopes') return [200, realm.scopes.map(({ id, name }) => ({ id, name }))];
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

  await check('a subject mapper an operator added is left alone', async () => {
    const own = { id: 'own', name: 'their-sub', protocolMapper: 'oidc-sub-mapper', config: {} };
    realm.scopes.find((scope) => scope.name === 'mcp:read').mappers.push(own);
    assert.equal((await run('provision')).code, 0);
    assert.deepEqual(realm.scopes.find((scope) => scope.name === 'mcp:read').mappers, [own]);
  });

  await check('the gate stands even when the subject mapper cannot be added', async () => {
    realm.fail = (method, at) => method === 'POST' && at.includes('protocol-mappers');
    assert.equal((await run('provision')).code, 1);
    realm.fail = null;
    assert.equal((await run('verify')).code, 0);
  });

  await check('a role that everyone holds is refused', async () => {
    realm.roles.push({ id: 'role-mcp-access', name: 'mcp-access' });
    realm.defaultComposites = ['mcp-access'];
    const composite = await provision();
    assert.equal(composite.code, 1);
    assert.match(composite.err, /every user/);
    realm.defaultComposites = [];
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
