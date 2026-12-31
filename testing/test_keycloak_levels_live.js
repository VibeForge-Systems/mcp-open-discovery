'use strict';

// THE PERMISSION LEVELS ON A REAL KEYCLOAK: an upgrade of a realm that has connections, and every
// kind of account through the real server.
//
// By hand, because it needs Docker, the Keycloak image and two minutes:
//
//   npm run build && node testing/test_keycloak_levels_live.js
//
// KEYCLOAK_IMAGE names another release: keycloak/keycloak:26.3.2 is the last one this project shipped that
// answers a client about any token of the realm.
//
// The realm starts as a release without the levels left it: that release's realm file and its
// scripts/keycloak-realm.js, taken from git at BEFORE. A person signs in through an app that
// registered itself, as MCP clients do, with the login page, the consent page and PKCE. Then this
// tree's script upgrades the realm, and the same connection carries on.
//
//   1. a connection made before the upgrade keeps look and use on a server that has the levels, and a
//      refusal for manage names the command to run. On Keycloak 26.6.2 and later that connection is
//      refused until provision has run;
//   2. provision gives mcp-admin to the seeded user alone, adds mcp:admin to the clients that have
//      mcp:tools, and changes nothing the second time;
//   3. that connection has manage after its next refresh, in the same MCP session, and loses it at the
//      refresh after the role is taken away. A later provision does not give it back;
//   4. an app that registers afterwards works for an account with each role, whether it names no scopes
//      or every one the server advertises, and the consent page says what mcp:tools covers. An app that
//      names scopes without mcp:admin has no manage until provision runs again, or, from Keycloak 26.8,
//      has it as a default scope of the realm;
//   5. why the script does it this way: a scope that needs consent ends existing connections, a
//      request for mcp:admin fails on a realm that lacks it, and a role inside mcp-admin would hand
//      mcp:admin to its holders.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { REPO, httpClient, startRealServer } = require('./helpers/real_server.js');

const IMAGE = process.env.KEYCLOAK_IMAGE || 'keycloak/keycloak:26.8.4-2';
/** The last commit on main before the permission levels. */
const BEFORE = process.env.LEVELS_BEFORE_REF || 'a86cc5c';
const REALM = 'mcp-open-discovery';
const AUDIENCE = 'https://mcp.example';
const REDIRECT = 'https://app.example/callback';
const ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');
const PASSWORD = crypto.randomBytes(12).toString('hex');
const CLIENT_SECRET = crypto.randomBytes(16).toString('hex');
const SCOPES = 'mcp:read mcp:tools mcp:resources';

const LOOK = ['mcp_od_memory_stats', {}];
const USE = ['mcp_od_memory_set', { key: 'ci:host:live', value: { ok: true } }];
const MANAGE = ['mcp_od_registry_revoke_signing_key', { key_id: 'nobody', reason: 'a test' }];

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.stack}`);
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-keycloak-'));
const container = `mcpod-levels-${process.pid}`;
let keycloak;

const git = (file) => execFileSync('git', ['show', `${BEFORE}:${file}`], { cwd: REPO, encoding: 'utf8' });
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

async function startKeycloak() {
  fs.chmodSync(dir, 0o755);
  fs.writeFileSync(path.join(dir, 'realm.json'), git('docker/keycloak-realm.json'));
  docker(
    'run',
    '-d',
    '--rm',
    '--name',
    container,
    '-p',
    '127.0.0.1:0:8080',
    '-v',
    `${dir}/realm.json:/opt/keycloak/data/import/${REALM}-realm.json:ro`,
    ...Object.entries({
      KC_BOOTSTRAP_ADMIN_USERNAME: 'admin',
      KC_BOOTSTRAP_ADMIN_PASSWORD: ADMIN_PASSWORD,
      MCP_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
      MCP_REALM_USER_PASSWORD: PASSWORD,
    }).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
    IMAGE,
    'start-dev',
    '--import-realm',
  );
  keycloak = `http://${docker('port', container, '8080/tcp').split('\n')[0]}`;
  for (let waited = 0; waited < 120; waited += 1) {
    const up = await fetch(`${keycloak}/realms/${REALM}`).catch(() => null);
    if (up?.ok) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error('Keycloak did not start');
}

async function form(url, fields) {
  const response = await fetch(url, { method: 'POST', body: new URLSearchParams(fields) });
  return { status: response.status, data: await response.json() };
}

/** Whether this Keycloak is the given release or a later one, by what it says of itself. */
async function isAtLeast(...release) {
  const { systemInfo } = await admin('GET', '/../../serverinfo');
  const own = systemInfo.version.split('.').map((part) => Number.parseInt(part, 10));
  assert.ok(own.length >= 3 && own.every(Number.isInteger), systemInfo.version);
  const first = own.findIndex((part, at) => part !== release[at]);
  return first === -1 || first >= release.length || own[first] > release[first];
}

async function admin(method, at, body) {
  const { data } = await form(`${keycloak}/realms/master/protocol/openid-connect/token`, {
    grant_type: 'password',
    client_id: 'admin-cli',
    username: 'admin',
    password: ADMIN_PASSWORD,
  });
  const response = await fetch(`${keycloak}/admin/realms/${REALM}${at}`, {
    method,
    headers: { Authorization: `Bearer ${data.access_token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${at}: HTTP ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

function realmScript(script, ...args) {
  const { status, stderr } = spawnSync(process.execPath, [script, ...args, '--keycloak-url', keycloak], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, KEYCLOAK_ADMIN_PASSWORD: ADMIN_PASSWORD, OAUTH_CLIENT_SECRET: CLIENT_SECRET },
  });
  return { status, text: stderr };
}
const provision = (...args) => realmScript(path.join(REPO, 'scripts/keycloak-realm.js'), 'provision', ...args);
const SETUP = ['--audience', AUDIENCE, '--dcr-trusted-hosts', 'app.example'];

/** Everything provision writes to, for comparing two runs. */
async function realmState() {
  const roles = await admin('GET', '/roles');
  const users = await admin('GET', '/users');
  const clients = await admin('GET', '/clients');
  const state = {
    realm: await admin('GET', ''),
    scopes: await admin('GET', '/client-scopes'),
    defaults: await admin('GET', '/default-default-client-scopes'),
    components: await admin('GET', '/components'),
    roles,
    clients,
    holders: {},
    gates: {},
  };
  for (const { id, username } of users) {
    state.holders[username] = await admin('GET', `/users/${id}/role-mappings/realm`);
  }
  for (const { id, name } of state.scopes)
    state.gates[name] = await admin('GET', `/client-scopes/${id}/scope-mappings/realm`);
  return state;
}

async function register(scope) {
  const response = await fetch(`${keycloak}/realms/${REALM}/clients-registrations/openid-connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'an app',
      redirect_uris: [REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_method: 'none',
      ...(scope ? { scope } : {}),
    }),
  });
  assert.equal(response.status, 201, await response.clone().text());
  return (await response.json()).client_id;
}

const unescape = (html) => html.replaceAll('&amp;', '&');

/** Sign in the way a browser does. Returns the tokens and the text of the consent page. */
async function signIn(clientId, username, scope = SCOPES) {
  const jar = new Map();
  const visit = async (url, body) => {
    const response = await fetch(url, {
      redirect: 'manual',
      headers: { Cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; ') },
      ...(body ? { method: 'POST', body: new URLSearchParams(body) } : {}),
    });
    for (const line of response.headers.getSetCookie()) {
      const [, name, value] = line.match(/^([^=]+)=([^;]*)/);
      jar.set(name, value);
    }
    return response;
  };
  const verifier = crypto.randomBytes(32).toString('base64url');
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  });
  let response = await visit(`${keycloak}/realms/${REALM}/protocol/openid-connect/auth?${query}`);
  let consent = '';
  for (let step = 0; step < 8; step += 1) {
    const location = response.headers.get('location');
    if (location?.startsWith(REDIRECT)) {
      const answer = new URL(location).searchParams;
      if (answer.get('error')) return { error: answer.get('error'), consent };
      const { status, data } = await form(`${keycloak}/realms/${REALM}/protocol/openid-connect/token`, {
        grant_type: 'authorization_code',
        client_id: clientId,
        code: answer.get('code'),
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      });
      assert.equal(status, 200, JSON.stringify(data));
      return { clientId, consent, access: data.access_token, refresh: data.refresh_token };
    }
    if (location) {
      response = await visit(new URL(location, keycloak));
      continue;
    }
    const html = await response.text();
    const action = html.match(/<form[^>]*action="([^"]+)"/)?.[1];
    assert.ok(
      action,
      `no form on the page (HTTP ${response.status}): ${html.replace(/<[^>]+>|\s+/g, ' ').slice(0, 400)}`,
    );
    if (html.includes('name="password"')) {
      response = await visit(new URL(unescape(action), keycloak), { username, password: PASSWORD });
    } else if (html.includes('name="email"')) {
      // The seeded user has no e-mail address, and Keycloak asks for one at the first sign-in.
      const profile = { username, email: `${username}@app.example`, firstName: 'A', lastName: 'B' };
      response = await visit(new URL(unescape(action), keycloak), profile);
    } else {
      consent = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
      // The hidden field was named `code` and is `session_code` in later releases.
      const hidden = [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)];
      const fields = Object.fromEntries(hidden.map(([, name, value]) => [name, unescape(value)]));
      response = await visit(new URL(unescape(action), keycloak), { ...fields, accept: 'Yes' });
    }
  }
  throw new Error('the sign-in did not end');
}

/** Refresh a connection, as an app does when its access token runs out. */
async function refresh(connection) {
  const { status, data } = await form(`${keycloak}/realms/${REALM}/protocol/openid-connect/token`, {
    grant_type: 'refresh_token',
    client_id: connection.clientId,
    refresh_token: connection.refresh,
  });
  if (status !== 200) return { error: `${data.error}: ${data.error_description}` };
  Object.assign(connection, { access: data.access_token, refresh: data.refresh_token });
  return {};
}

const scopesOf = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).scope.split(' ');
const levels = (token) =>
  scopesOf(token)
    .filter((scope) => scope.startsWith('mcp:'))
    .sort();

async function main() {
  const before = path.join(dir, 'before.js');
  fs.writeFileSync(before, git('scripts/keycloak-realm.js'));
  await startKeycloak();
  console.log(`  Keycloak ${IMAGE} is up, with the realm file of ${BEFORE}`);
  // From this release a client may ask only about tokens whose audience names it.
  const checksAudience = await isAtLeast(26, 6, 2);
  // From this one a client that names scopes when it registers has the realm's default ones as well.
  const addsDefaults = await isAtLeast(26, 8, 0);
  const oauth = {
    TRANSPORT_MODE: 'http',
    OAUTH_ENABLED: 'true',
    OAUTH_AUTHORIZATION_SERVER: `${keycloak}/realms/${REALM}`,
    OAUTH_INTROSPECTION_ENDPOINT: `${keycloak}/realms/${REALM}/protocol/openid-connect/token/introspect`,
    OAUTH_CLIENT_ID: REALM,
    OAUTH_CLIENT_SECRET: CLIENT_SECRET,
    OAUTH_AUDIENCE: AUDIENCE,
    OAUTH_RESOURCE_SERVER_URI: AUDIENCE,
    OAUTH_REQUIRE_HTTPS: 'false',
  };
  const server = await startRealServer(oauth);
  const advertising = await startRealServer({ ...oauth, OAUTH_SUPPORTED_SCOPES: `${SCOPES} mcp:admin` });
  const session = async (connection, at = server) => {
    const client = httpClient(at.port, () => ({ Authorization: `Bearer ${connection.access}` }));
    const opened = await client.open();
    assert.equal(opened.status, 200, JSON.stringify(opened.message));
    return client;
  };
  /** Which of the three classes of tool a client may call, as the server answers. */
  const may = async (client) => {
    const allowed = [];
    for (const [level, [tool, args]] of Object.entries({ look: LOOK, use: USE, manage: MANAGE })) {
      const result = await client.call(tool, args);
      assert.ok(result, `${tool} was not answered`);
      if (result.structuredContent?.code !== 'insufficient_scope') allowed.push(level);
    }
    return allowed;
  };

  try {
    assert.equal(realmScript(before, 'provision', ...SETUP).status, 0);
    const old = await register();
    const oldNamed = await register(SCOPES);
    const connection = await signIn(old, 'mcpuser');
    const connectionNamed = await signIn(oldNamed, 'mcpuser');
    let client;

    await check(
      'before the realm is provisioned again: look and use stay, and the refusal names the command',
      async () => {
        assert.deepEqual(levels(connection.access), ['mcp:read', 'mcp:resources', 'mcp:tools']);
        if (checksAudience) {
          const refused = httpClient(server.port, () => ({ Authorization: `Bearer ${connection.access}` }));
          assert.equal((await refused.open()).status, 401, 'this Keycloak calls every token of that realm invalid');
          return;
        }
        client = await session(connection);
        assert.deepEqual(await may(client), ['look', 'use']);
        const refused = await client.call(...MANAGE);
        assert.match(refused.content[0].text, /node scripts\/keycloak-realm\.js provision/);
        assert.match(refused.content[0].text, /mcp:admin/);
        console.log(`     ${refused.content[0].text}`);
      },
    );

    await check('a client that asks for mcp:admin cannot sign in to a realm that lacks it', async () => {
      assert.equal((await signIn(old, 'mcpuser', `${SCOPES} mcp:admin`)).error, 'invalid_scope');
    });

    await check('verify says the realm lacks the manage level, and still exits 0', async () => {
      const result = realmScript(path.join(REPO, 'scripts/keycloak-realm.js'), 'verify');
      assert.equal(result.status, 0, result.text);
      assert.match(result.text, /does not issue mcp:admin yet/);
      assert.match(result.text, /tokens do not name the server's own client/);
    });

    await admin('POST', '/users', {
      username: 'plain',
      enabled: true,
      email: 'plain@app.example',
      firstName: 'P',
      lastName: 'L',
      credentials: [{ type: 'password', value: PASSWORD }],
    });
    await admin('POST', '/users', {
      username: 'viewer',
      enabled: true,
      email: 'viewer@app.example',
      firstName: 'V',
      lastName: 'R',
      credentials: [{ type: 'password', value: PASSWORD }],
    });
    await admin('POST', '/users', {
      username: 'outsider',
      enabled: true,
      email: 'o@app.example',
      firstName: 'O',
      lastName: 'R',
      credentials: [{ type: 'password', value: PASSWORD }],
    });

    let first;
    await check('provision gives mcp-admin to the seeded user alone', async () => {
      const result = provision(...SETUP, '--grant-user', 'plain', '--grant-viewer', 'viewer');
      assert.equal(result.status, 0, result.text);
      console.log(result.text.trimEnd());
      first = await realmState();
      const holders = Object.keys(first.holders).filter((name) =>
        first.holders[name].some((role) => role.name === 'mcp-admin'),
      );
      assert.deepEqual(holders, ['mcpuser']);
      for (const { clientId, defaultClientScopes, optionalClientScopes } of first.clients) {
        const usesTools = [...defaultClientScopes, ...optionalClientScopes].includes('mcp:tools');
        assert.equal(defaultClientScopes.includes('mcp:admin'), usesTools, clientId);
      }
    });

    await check('a second run changes nothing', async () => {
      assert.equal(provision(...SETUP).status, 0);
      assert.deepEqual(await realmState(), first);
    });

    await check(
      'a connection made before the upgrade has manage after its next refresh, in the same session',
      async () => {
        if (client) assert.deepEqual(await may(client), ['look', 'use'], 'not before the refresh');
        assert.deepEqual(await refresh(connection), {});
        client ??= await session(connection);
        assert.deepEqual(levels(connection.access), ['mcp:admin', 'mcp:read', 'mcp:resources', 'mcp:tools']);
        assert.deepEqual(await may(client), ['look', 'use', 'manage']);
        assert.deepEqual(await refresh(connection), {}, 'and a second refresh keeps it');
        assert.deepEqual(await may(client), ['look', 'use', 'manage']);
        assert.deepEqual(await refresh(connectionNamed), {}, 'an app that registered with scopes, too');
        assert.ok(levels(connectionNamed.access).includes('mcp:admin'));
      },
    );

    await check('verify reports who may do what', async () => {
      const result = realmScript(
        path.join(REPO, 'scripts/keycloak-realm.js'),
        'verify',
        '--mcp-url',
        `http://127.0.0.1:${server.port}/mcp`,
      );
      assert.equal(result.status, 0, result.text);
      console.log(result.text.trimEnd());
      assert.match(result.text, /manage, use and look \(mcp-admin\): mcpuser$/m);
      assert.match(result.text, /: plain, mcp-open-discovery \(service account\)$/m);
      assert.match(result.text, /may look \(mcp-viewer\): viewer$/m);
      assert.match(result.text, /users without access: outsider/);
      assert.doesNotMatch(result.text, /tokens do not name/);
      const { aud } = JSON.parse(Buffer.from(connection.access.split('.')[1], 'base64url'));
      assert.deepEqual([aud].flat().sort(), [AUDIENCE, REALM].sort(), 'the server and the client that checks');
    });

    for (const [username, expected] of Object.entries({
      mcpuser: ['look', 'use', 'manage'],
      plain: ['look', 'use'],
      viewer: ['look'],
    })) {
      for (const names of [false, true]) {
        const label = names ? 'every scope the server advertises' : 'no scopes';
        await check(`an app that registers with ${label}: ${username} may ${expected}`, async () => {
          const metadata = await fetch(`http://127.0.0.1:${advertising.port}/.well-known/oauth-protected-resource`);
          const advertised = (await metadata.json()).scopes_supported.join(' ');
          assert.match(advertised, /mcp:admin/);
          const signed = await signIn(await register(names ? advertised : undefined), username, advertised);
          assert.ok(!signed.error, signed.error);
          assert.deepEqual(await may(await session(signed, advertising)), expected);
          assert.deepEqual(await refresh(signed), {});
          assert.deepEqual(await may(await session(signed, advertising)), expected);
          if (username !== 'viewer') assert.match(signed.consent, /this also covers managing its plugins/);
          assert.doesNotMatch(signed.consent, /mcp:admin/);
          console.log(`     asked for "${advertised}", got "${levels(signed.access).join(' ')}"`);
        });
      }
    }

    await check(
      'an app that asks for the default scopes only: manage by default scope, or after provision',
      async () => {
        const inherits = await signIn(await register(), 'mcpuser');
        assert.deepEqual(await may(await session(inherits)), ['look', 'use', 'manage']);
        const names = await signIn(await register(SCOPES), 'mcpuser');
        const its = await session(names);
        if (addsDefaults) {
          assert.deepEqual(await may(its), ['look', 'use', 'manage']);
          return;
        }
        assert.deepEqual(await may(its), ['look', 'use']);
        assert.match((await its.call(...MANAGE)).content[0].text, /its app registered without the scope/);
        const found = realmScript(path.join(REPO, 'scripts/keycloak-realm.js'), 'verify');
        assert.ok(found.text.includes(names.clientId), 'verify names the app');
        assert.equal(provision(...SETUP).status, 0);
        assert.deepEqual(await refresh(names), {});
        assert.deepEqual(await may(its), ['look', 'use', 'manage']);
      },
    );

    await check(
      'manage is gone at the refresh after the role is taken away, and provision does not give it back',
      async () => {
        const { id } = (await admin('GET', '/users?username=mcpuser&exact=true'))[0];
        const role = await admin('GET', '/roles/mcp-admin');
        await admin('DELETE', `/users/${id}/role-mappings/realm`, [role]);
        assert.deepEqual(await refresh(connection), {});
        assert.deepEqual(await may(client), ['look', 'use']);
        assert.equal(provision(...SETUP).status, 0);
        assert.deepEqual(await refresh(connection), {});
        assert.deepEqual(await may(client), ['look', 'use']);
        assert.equal(provision('--grant-admin', 'mcpuser').status, 0);
        assert.deepEqual(await refresh(connection), {});
        assert.deepEqual(await may(client), ['look', 'use', 'manage']);
      },
    );

    await check('a role inside mcp-admin would be issued mcp:admin, and provision refuses that', async () => {
      const adminRole = await admin('GET', '/roles/mcp-admin');
      const access = await admin('GET', '/roles/mcp-access');
      const signed = await signIn(await register(), 'plain');
      await admin('POST', `/roles-by-id/${adminRole.id}/composites`, [access]);
      assert.deepEqual(await refresh(signed), {});
      assert.ok(levels(signed.access).includes('mcp:admin'), 'what Keycloak does with it');
      const refused = provision(...SETUP);
      assert.equal(refused.status, 1);
      assert.match(refused.text, /mcp-admin contains mcp-access/);
      await admin('DELETE', `/roles-by-id/${adminRole.id}/composites`, [access]);
    });

    await check('a scope that needs consent would end existing connections', async () => {
      const scope = (await admin('GET', '/client-scopes')).find(({ name }) => name === 'mcp:admin');
      await admin('PUT', `/client-scopes/${scope.id}`, {
        ...scope,
        attributes: { ...scope.attributes, 'display.on.consent.screen': 'true' },
      });
      const { error } = await refresh(connectionNamed);
      assert.match(String(error), /consent/);
      assert.equal(provision(...SETUP).status, 0, 'provision takes it off the consent screen again');
      const again = (await admin('GET', '/client-scopes')).find(({ name }) => name === 'mcp:admin');
      assert.equal(again.attributes['display.on.consent.screen'], 'false');
    });
  } finally {
    await server.stop();
    await advertising.stop();
  }
}

main()
  .catch((error) => {
    failures += 1;
    console.error(error);
  })
  .finally(() => {
    spawnSync('docker', ['rm', '-f', container]);
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(failures ? `FAIL test_keycloak_levels_live (${failures})` : 'PASS test_keycloak_levels_live');
    process.exit(failures ? 1 : 0);
  });
