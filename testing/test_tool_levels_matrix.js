'use strict';

// WHO MAY CALL WHAT, asked of the whole server over every transport it has.
//
// Each caller below calls a look tool, a use tool and a manage tool, and what it was allowed is
// compared with its level. Then, over HTTP with tokens:
//
//   - every tool the server lists above the caller's level is called and refused;
//   - a refusal is a tool error with the code insufficient_scope, never an HTTP challenge;
//   - the level is that of the token of this request, whatever the session was opened with;
//   - everyone sees every tool, and look is enough for prompts and resources;
//   - the audit log and the server log name the caller, the tool and the level, not the arguments;
//   - a tool that runs in the sandbox child, or that the host registers itself, is checked as well.
//
// The servers are processes with the built-in plugins and a store of their own
// (testing/helpers/real_server.js). The authorization server is a local RFC 7662 stub that reads the
// scopes out of the token, and the broker is made of IPC messages. No request leaves this host.

const assert = require('node:assert/strict');
const { startHttp } = require('./helpers/http_fixture.js');
const { amqpClient, httpClient, startRealServer, stdioClient } = require('./helpers/real_server.js');
const { expectCompletion } = require('./helpers/suite-completion');

const done = expectCompletion('test_tool_levels_matrix');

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

const SCOPE = { look: 'mcp:read', use: 'mcp:tools', manage: 'mcp:admin' };
const ORDER = ['look', 'use', 'manage'];
const SECRET = 'correct-horse-battery-staple';

let serial = 0;
/** A token whose name the stub reads: its scopes, for one person using one app. */
const token = (...scopes) => {
  serial += 1;
  return `token.${scopes.map((scope) => scope.replace('mcp:', '')).join('-')}.${String(serial).padStart(12, '0')}`;
};
const introspect = (response, { body }) => {
  const [, scopes] = new URLSearchParams(body).get('token').split('.');
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(
    JSON.stringify({
      active: true,
      sub: 'person-7',
      client_id: 'app',
      aud: 'https://mcp.example',
      iss: 'https://sign-in.example',
      exp: Math.floor(Date.now() / 1000) + 600,
      scope: scopes
        .split('-')
        .map((scope) => `mcp:${scope}`)
        .join(' '),
    }),
  );
};

/** One call of each class with an effect that shows it ran, or the refusal. */
async function allowed(client, url) {
  const calls = {
    look: ['mcp_od_memory_stats', {}, /Memory Statistics/],
    use: ['mcp_od_net_wget', { url: `${url}/fetched` }, /"pets"/],
    manage: [
      'mcp_od_credentials_add',
      { id: `c${(serial += 1)}`, type: 'password', username: 'u', password: SECRET },
      /added|stored|saved/i,
    ],
  };
  const may = [];
  for (const [level, [tool, args, effect]] of Object.entries(calls)) {
    const result = await client.call(tool, args);
    if (result.structuredContent?.code === 'insufficient_scope') {
      assertRefusal(result, tool, level);
      continue;
    }
    assert.match(result.content[0].text, effect, `${tool} neither ran nor was refused for its level`);
    may.push(level);
  }
  return may;
}

function assertRefusal(result, tool, level) {
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 'insufficient_scope');
  assert.equal(result.structuredContent.required_level, level, tool);
  assert.equal(result.structuredContent.required_scope, SCOPE[level]);
  const { text } = result.content[0];
  assert.ok(text.startsWith(`${tool} needs the permission "${level}" (${SCOPE[level]})`), text);
}

/** Arguments that pass the tool's schema, so that the call gets as far as the check. */
function argumentsFor({ properties = {}, required = [] }) {
  const sample = (name, schema) => {
    if (schema.enum) return schema.enum[0];
    if (/plugin_?id/i.test(name)) return 'nothing@1.0.0';
    if (name === 'vmid') return '100';
    if (schema.format === 'uri') return 'http://127.0.0.1:9/';
    return { integer: 9, number: 9, boolean: false, array: ['1.3.6.1'], object: { a: 1 } }[schema.type] ?? 'nothing';
  };
  return Object.fromEntries(required.map((name) => [name, sample(name, properties[name])]));
}

async function main() {
  const authorization = await startHttp(introspect);
  const upstream = await startHttp((response, { url }) => {
    const spec = {
      openapi: '3.0.0',
      info: { title: 'Pets', version: '1' },
      paths: { '/pets': { get: { operationId: 'listPets', responses: { 200: { description: 'ok' } } } } },
    };
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(url === '/spec.json' ? spec : { pets: [] }));
  });

  const oauth = {
    OAUTH_ENABLED: 'true',
    OAUTH_INTROSPECTION_ENDPOINT: `${authorization.url}/introspect`,
    OAUTH_CLIENT_ID: 'server',
    OAUTH_CLIENT_SECRET: 'server-secret',
    OAUTH_AUDIENCE: 'https://mcp.example',
    OAUTH_AUTHORIZATION_SERVER: 'https://sign-in.example',
    OAUTH_RESOURCE_SERVER_URI: 'https://mcp.example',
    OAUTH_REQUIRE_HTTPS: 'false',
  };
  const both = { TRANSPORT_MODE: 'http,amqp', FAKE_BROKER: '1', AMQP_URL: 'amqp://mcp:test@127.0.0.1:1' };
  const [secured, open, narrow, exposed, off] = await Promise.all([
    startRealServer({
      ...both,
      ...oauth,
      MCP_CREDS_ALLOW_REVEAL: 'true',
      OPENAPI_BRIDGE_CONFIG: JSON.stringify({
        specs: [{ apiId: 'pets', url: `${upstream.url}/spec.json`, baseUrl: upstream.url, allowPrivateHosts: true }],
      }),
    }),
    startRealServer({ ...both, AMQP_MAX_LEVEL: 'manage' }),
    startRealServer({ ...both, AMQP_MAX_LEVEL: 'look', HTTP_UNAUTHENTICATED_LEVEL: 'look' }),
    startRealServer({ TRANSPORT_MODE: 'http', HTTP_HOST: '0.0.0.0', HTTP_ALLOW_UNAUTHENTICATED: 'true' }),
    startRealServer({ ...both, ...oauth, MCP_TOOL_LEVELS: 'off' }),
  ]);
  const raised = await startRealServer({
    TRANSPORT_MODE: 'http',
    HTTP_HOST: '0.0.0.0',
    HTTP_ALLOW_UNAUTHENTICATED: 'true',
    HTTP_UNAUTHENTICATED_LEVEL: 'Manage',
  });
  const stdio = stdioClient({ MCP_TOOL_LEVELS: 'on', AMQP_MAX_LEVEL: 'look', HTTP_UNAUTHENTICATED_LEVEL: 'look' });
  const bearer = (...scopes) => {
    const value = token(...scopes);
    return () => ({ Authorization: `Bearer ${value}` });
  };
  const forwarded = () => ({ 'X-Forwarded-For': '192.0.2.10' });

  try {
    const callers = [
      ['stdio, whatever the other transports are set to', stdio, 'manage'],
      ['HTTP, a token with mcp:read', httpClient(secured.port, bearer('mcp:read')), 'look'],
      ['HTTP, a token with mcp:read and mcp:tools', httpClient(secured.port, bearer('mcp:read', 'mcp:tools')), 'use'],
      [
        'HTTP, a token with mcp:read and mcp:admin',
        httpClient(secured.port, bearer('mcp:read', 'mcp:admin')),
        'manage',
      ],
      ['AMQP by default', amqpClient(secured), 'use'],
      ['AMQP with AMQP_MAX_LEVEL=manage', amqpClient(open), 'manage'],
      ['AMQP with AMQP_MAX_LEVEL=look', amqpClient(narrow), 'look'],
      ['HTTP without OAuth, a loopback bind, a caller on this host', httpClient(open.port), 'manage'],
      ['HTTP without OAuth, a loopback bind, through a proxy', httpClient(open.port, forwarded), 'use'],
      ['HTTP without OAuth, a wider bind, a caller on this host', httpClient(exposed.port), 'use'],
      ['HTTP without OAuth, HTTP_UNAUTHENTICATED_LEVEL=look, a loopback bind', httpClient(narrow.port), 'look'],
      ['HTTP without OAuth, HTTP_UNAUTHENTICATED_LEVEL=manage, a wider bind', httpClient(raised.port), 'manage'],
      ['HTTP, MCP_TOOL_LEVELS=off, a token with mcp:read', httpClient(off.port, bearer('mcp:read')), 'manage'],
      ['AMQP, MCP_TOOL_LEVELS=off', amqpClient(off), 'manage'],
    ];
    for (const [label, client, level] of callers) {
      await check(`${label}: ${level}`, async () => {
        await client.open();
        assert.deepEqual(await allowed(client, upstream.url), ORDER.slice(0, ORDER.indexOf(level) + 1));
      });
    }

    await check('a stateless request, without a session, is checked too', async () => {
      const client = httpClient(open.port, forwarded);
      assertRefusal(await client.call('mcp_od_memory_clear'), 'mcp_od_memory_clear', 'manage');
    });

    await check('a refusal names the setting of the transport it came through', async () => {
      const text = async (client) => (await client.call('mcp_od_memory_clear')).content[0].text;
      const byToken = await text(httpClient(secured.port, bearer('mcp:read')));
      assert.match(byToken, /mcp-admin/);
      assert.match(byToken, /provision --grant-admin NAME/);
      assert.match(byToken, /mcp:admin/);
      assert.match(await text(httpClient(open.port, forwarded)), /HTTP_UNAUTHENTICATED_LEVEL/);
      const amqp = amqpClient(secured);
      await amqp.open();
      assert.match(await text(amqp), /AMQP_MAX_LEVEL/);
    });

    const look = httpClient(secured.port, bearer('mcp:read'));
    const use = httpClient(secured.port, bearer('mcp:read', 'mcp:tools'));
    const manage = httpClient(secured.port, bearer('mcp:read', 'mcp:tools', 'mcp:admin'));
    await Promise.all([look.open(), use.open(), manage.open()]);
    const toolsOf = async (client) => (await client.rpc('tools/list')).message.result.tools;
    const tools = await toolsOf(manage);

    await check('everyone sees every tool, and look is enough for prompts and resources', async () => {
      const names = (list) => list.map((tool) => tool.name).sort();
      assert.ok(tools.length > 80, `${tools.length} tools`);
      assert.deepEqual(names(await toolsOf(look)), names(tools));
      const { prompts } = (await look.rpc('prompts/list')).message.result;
      const prompt = prompts.find(({ arguments: args }) => !args?.some((argument) => argument.required)) ?? prompts[0];
      const args = Object.fromEntries((prompt.arguments ?? []).map(({ name }) => [name, 'x']));
      const got = await look.rpc('prompts/get', { name: prompt.name, arguments: args });
      assert.ok(got.message.result?.messages?.length, JSON.stringify(got.message));
      assert.ok(Array.isArray((await look.rpc('resources/list')).message.result?.resources));
    });

    await check('every tool above the level of a look or a use token is refused, and says so', async () => {
      const count = { use: 0, manage: 0 };
      const refused = async (client, held, tool) => {
        const result = await client.call(tool.name, argumentsFor(tool.inputSchema));
        const needed = result.structuredContent?.required_level;
        if (result.structuredContent?.code !== 'insufficient_scope') return null;
        assert.ok(ORDER.indexOf(needed) > ORDER.indexOf(held), tool.name);
        assertRefusal(result, tool.name, needed);
        return needed;
      };
      const {
        requiredLevelsOf,
        requiredLevelOfHostTool,
        HOST_TOOL_LEVELS,
        BUILTIN_TOOL_LEVELS,
      } = require('../dist-ts/src/tool-levels/table.js');
      const levelOf = (name) => {
        if (HOST_TOOL_LEVELS[name]) return requiredLevelOfHostTool(name, {});
        const plugin =
          Object.keys(BUILTIN_TOOL_LEVELS).find((key) => BUILTIN_TOOL_LEVELS[key][name]) ?? 'openapi-bridge';
        return requiredLevelsOf({ manifest: { name: plugin }, isBuiltin: true, toolNames: [] }, () => {})(name, {});
      };
      for (const tool of tools) {
        const level = levelOf(tool.name);
        if (level === 'look') continue;
        count[level] += 1;
        assert.equal(await refused(look, 'look', tool), level, `${tool.name} for a look token`);
        if (level === 'manage') assert.equal(await refused(use, 'use', tool), level, `${tool.name} for a use token`);
      }
      console.log(`     ${count.use} use tools and ${count.manage} manage tools`);
      assert.ok(count.use > 40 && count.manage > 15);
    });

    await check(
      'a look token gets no stored secret: the list and the entry are masked, reveal is refused',
      async () => {
        await manage.call('mcp_od_credentials_add', { id: 'kept', type: 'password', username: 'u', password: SECRET });
        assertRefusal(
          await look.call('mcp_od_credentials_reveal', { id: 'kept' }),
          'mcp_od_credentials_reveal',
          'manage',
        );
        for (const [tool, args] of [
          ['mcp_od_credentials_list', {}],
          ['mcp_od_credentials_get', { id: 'kept' }],
          ['mcp_od_credentials_get', { id: 'kept', reveal: true }],
        ]) {
          const result = JSON.stringify(await look.call(tool, args));
          assert.match(result, /kept/);
          assert.ok(!result.includes(SECRET), `${tool} showed the secret`);
        }
        assert.ok(JSON.stringify(await manage.call('mcp_od_credentials_reveal', { id: 'kept' })).includes(SECRET));
      },
    );

    await check('a tool in the sandbox child is refused before it is sent there', async () => {
      const name = tools.find((tool) => /listPets/i.test(tool.name))?.name;
      assert.ok(name, 'openapi-bridge registered its operation');
      const calls = () => upstream.hits.filter(({ url }) => url === '/pets').length;
      assertRefusal(await look.call(name), name, 'use');
      assert.equal(calls(), 0);
      await use.call(name);
      assert.equal(calls(), 1);
    });

    await check('a refusal is HTTP 200 without a challenge; the front door keeps its 401 and 403', async () => {
      const params = { name: 'mcp_od_memory_clear', arguments: {} };
      const refused = await look.rpc('tools/call', params);
      assert.equal(refused.status, 200);
      assert.equal(refused.headers['www-authenticate'], undefined);
      assert.equal(refused.message.error, undefined);
      const nobody = await httpClient(secured.port).rpc('tools/call', params);
      assert.equal(nobody.status, 401);
      assert.ok(nobody.headers['www-authenticate']);
      const withoutRead = await httpClient(secured.port, bearer('mcp:admin')).rpc('tools/call', params);
      assert.equal(withoutRead.status, 403);
    });

    await check('one session, three tokens: each call has the level of its own', async () => {
      let headers = bearer('mcp:read');
      const client = httpClient(secured.port, () => headers());
      await client.open();
      const session = client.session();
      assert.deepEqual(await allowed(client, upstream.url), ['look']);
      headers = bearer('mcp:read', 'mcp:tools', 'mcp:admin');
      assert.deepEqual(await allowed(client, upstream.url), ['look', 'use', 'manage']);
      headers = bearer('mcp:read', 'mcp:tools');
      assert.deepEqual(await allowed(client, upstream.url), ['look', 'use']);
      assert.equal(client.session(), session);
    });

    await check("calls of two callers at the same time do not take each other's level", async () => {
      const calls = Array.from({ length: 40 }, (_unused, index) =>
        (index % 2 ? manage : look).call('mcp_od_registry_revoke_signing_key', { key_id: 'nobody', reason: 'a test' }),
      );
      const codes = (await Promise.all(calls)).map((result) => result.structuredContent?.code === 'insufficient_scope');
      assert.deepEqual(
        codes,
        codes.map((_unused, index) => index % 2 === 0),
      );
    });

    await check('the audit log and the server log say who, what and which level, and not the arguments', async () => {
      const marker = 'argument-that-must-not-be-kept';
      const refused = await look.call('mcp_od_credentials_add', { id: marker, type: 'password', password: marker });
      assertRefusal(refused, 'mcp_od_credentials_add', 'manage');
      const audit = JSON.stringify(await look.call('mcp_od_registry_audit_log', { response_format: 'json' }));
      assert.match(audit, /tool_call_refused/);
      assert.match(audit, /oauth:person-7/);
      assert.match(audit, /mcp_od_credentials_add/);
      assert.match(audit, /mcp:admin/);
      assert.ok(!audit.includes(marker));
      const line = secured
        .log()
        .split('\n')
        .findLast((entry) => /Refused a tool call/.test(entry));
      assert.match(line, /mcp_od_credentials_add/);
      assert.match(line, /oauth:person-7/);
      assert.ok(!secured.log().includes(marker));
    });

    await check('a refused call changes nothing', async () => {
      await use.call('mcp_od_memory_set', { key: 'ci:host:kept', value: { kept: true } });
      assertRefusal(await use.call('mcp_od_memory_clear'), 'mcp_od_memory_clear', 'manage');
      assertRefusal(
        await look.call('mcp_od_memory_set', { key: 'ci:host:kept', value: { kept: false } }),
        'mcp_od_memory_set',
        'use',
      );
      const kept = JSON.stringify(await look.call('mcp_od_memory_get', { key: 'ci:host:kept' }));
      assert.match(kept, /true/);
      assert.doesNotMatch(kept, /false/);
    });

    await check('the log at start says what each transport allows, and when the levels are off', async () => {
      assert.match(secured.log(), /Tool permission levels.*"http":"by the scopes of the token".*"amqp":"use"/);
      assert.match(narrow.log(), /Tool permission levels.*"http":"look".*"amqp":"look"/);
      assert.match(off.log(), /MCP_TOOL_LEVELS is off/);
    });

    for (const [name, value] of [
      ['MCP_TOOL_LEVELS', 'sometimes'],
      ['AMQP_MAX_LEVEL', 'admin'],
      ['HTTP_UNAUTHENTICATED_LEVEL', 'all'],
      ['HTTP_UNAUTHENTICATED_LEVEL', 'mcp:admin'],
    ]) {
      await check(`${name}=${value} stops the start, and names the setting`, async () => {
        const error = await startRealServer({ TRANSPORT_MODE: 'http', [name]: value }).then(
          (server) => server.stop().then(() => null),
          (reason) => reason,
        );
        assert.ok(error, 'the server started');
        assert.match(error.message, /Refusing to start/);
        assert.ok(error.message.includes(name), error.message);
      });
    }
  } finally {
    await Promise.all([secured, open, narrow, exposed, off, raised, stdio].map((server) => server.stop()));
    await authorization.close();
    await upstream.close();
  }
  console.log(failures ? `FAIL test_tool_levels_matrix (${failures})` : 'PASS test_tool_levels_matrix');
  done();
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
