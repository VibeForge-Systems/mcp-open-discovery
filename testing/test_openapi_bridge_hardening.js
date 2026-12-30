'use strict';

// openapi-bridge turns a document that someone else writes into tools that carry the operator's
// credential. What the document says may decide which tools there are, never where the credential goes,
// which path a call reaches, or whether the server starts. Against real servers on loopback, except
// where an address only has to be refused. Every secret is an obvious fake.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runChecks } = require('./helpers/fake_programs');
const { endless, stall, startHttp, withShortDeadlines } = require('./helpers/http_fixture');
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

const DIST = path.resolve(__dirname, '..', 'dist-ts', 'plugins', 'src', 'openapi-bridge', 'src');
const { dispatchOperation } = require(path.join(DIST, 'http-dispatcher.js'));
const { loadSpec } = require(path.join(DIST, 'spec-loader.js'));

const TOKEN = 'synthetic-token-not-a-secret-0000';
process.env.OD_TEST_TOKEN = TOKEN;
process.env.OD_TEST_EMPTY = '';
delete process.env.OD_TEST_UNSET;
const BEARER = { type: 'bearer', tokenEnvVar: 'OD_TEST_TOKEN' };
const API_KEY = { type: 'apikey', headerName: 'X-Api-Key', keyEnvVar: 'OD_TEST_TOKEN' };
const BASE = 'https://api.example.invalid/v1';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-openapi-hardening-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
let files = 0;
function specFile(document) {
  const file = path.join(dir, `${(files += 1)}.json`);
  fs.writeFileSync(file, typeof document === 'string' ? document : JSON.stringify(document));
  return file;
}
const document = (paths, more = {}) => ({ openapi: '3.0.0', servers: [{ url: BASE }], paths, ...more });
const op = (operationId, more = {}) => ({ operationId, ...more });
const SMALL = document({ '/pets': { get: op('listPets') } });
const load = (doc, more = {}) => loadSpec({ apiId: 'pets', file: specFile(doc), ...more });

const petOperation = (parameters = [{ name: 'petId', location: 'path', required: true, schema: {} }]) => ({
  apiId: 'pets',
  method: 'GET',
  path: '/pets/{petId}',
  parameters,
});
const textOf = (response) => response.content[0].text;

async function against(respond, fn) {
  const server = await startHttp(respond);
  try {
    await fn(server);
  } finally {
    await server.close();
  }
}

/** Activates the plugin with a configuration, and returns its tools and what it logged. */
async function activate(specs) {
  const realError = console.error;
  const logged = [];
  console.error = (...parts) => logged.push(parts.map((part) => require('node:util').inspect(part)).join(' '));
  process.env.OPENAPI_BRIDGE_CONFIG = JSON.stringify({ specs });
  try {
    const plugin = await captureTypedPlugin('openapi-bridge');
    const call = async (name, args = { response_format: 'json' }) => plugin.findTool(name).handler(args);
    const names = plugin.tools.map((tool) => tool.name).filter((name) => !name.startsWith('openapi_bridge_'));
    return { names, call, plugin, logged: logged.join('\n') };
  } finally {
    console.error = realError;
    delete process.env.OPENAPI_BRIDGE_CONFIG;
  }
}

runChecks('test_openapi_bridge_hardening', [
  [
    'a credential needs a configured baseUrl, and goes there whatever the document names',
    async () => {
      await assert.rejects(load(SMALL, { upstreamAuth: BEARER }), /upstreamAuth needs baseUrl/);
      const loaded = await load(SMALL, { upstreamAuth: BEARER, baseUrl: 'https://mine.example.invalid/api/' });
      assert.equal(loaded.baseUrl, 'https://mine.example.invalid/api');
    },
  ],
  [
    'http with a credential is refused, except to this host or when allowed',
    async () => {
      const plain = { upstreamAuth: BEARER, baseUrl: 'http://api.example.invalid' };
      await assert.rejects(load(SMALL, plain), /baseUrl uses http/);
      await load(SMALL, { ...plain, allowHttp: true });
      await load(SMALL, { upstreamAuth: BEARER, baseUrl: 'http://127.0.0.1:8080' });
      await assert.rejects(
        loadSpec({ apiId: 'x', url: 'http://spec.example.invalid/a.json', specAuth: BEARER }),
        /url uses http/,
      );
      await assert.rejects(
        loadSpec({ apiId: 'x', url: 'http://spec.example.invalid/a.json', baseUrl: BASE, upstreamAuth: BEARER }),
        /url uses http/,
      );
    },
  ],
  [
    'a base address that cannot be used is refused, not called',
    async () => {
      for (const [url, reason] of [
        ['https://{region}.example.invalid', /variables/],
        ['https://user:pw@api.example.invalid', /user name or password/],
        ['https://api.example.invalid/?key=1', /query/],
        ['ftp://api.example.invalid', /http or https/],
        ['/v1', /not a valid absolute URL/],
      ]) {
        await assert.rejects(load({ ...SMALL, servers: [{ url }] }), reason, url);
      }
      await assert.rejects(load({ paths: {} }), /names no server; set baseUrl/);
    },
  ],
  [
    'a path key that is not a plain path gets no tool',
    async () => {
      const bad = [
        '.attacker.invalid/x',
        '@attacker.invalid/x',
        '/a/../../x',
        '/a/%2e%2e/x',
        '/a\\b',
        '/a?b=1',
        '/a#b',
      ];
      const paths = Object.fromEntries(bad.map((key, index) => [key, { get: op(`bad${index}`) }]));
      const loaded = await load(document({ ...paths, '//double': { get: op('double') }, '/ok': { get: op('ok') } }));
      assert.deepEqual(
        loaded.operations.map(({ operationId }) => operationId),
        ['double', 'ok'],
      );
      assert.equal(loaded.skipped.length, bad.length);
    },
  ],
  [
    'the dispatcher itself refuses to leave the base address or the path',
    async () => {
      for (const template of ['.attacker.invalid/x', '@attacker.invalid/', '/../x']) {
        const response = await dispatchOperation({ ...petOperation([]), path: template }, {}, { apiId: 'p' }, BASE);
        assert.match(textOf(response), /leave the operation's own path/, template);
      }
    },
  ],
  [
    'a path parameter cannot change which path is called',
    () =>
      against(
        (res) => res.end('{}'),
        async ({ url, hits }) => {
          const call = (petId, spec = {}) => dispatchOperation(petOperation(), { petId }, { apiId: 'p', ...spec }, url);
          for (const value of [
            '.',
            '..',
            '../x',
            'a/b',
            'a\\b',
            '%2e%2e',
            '%252e%252e',
            '..%2fx',
            'a%2Fb',
            '..;x',
            '',
          ]) {
            assert.equal((await call(value)).isError, true, `${JSON.stringify(value)} must be refused`);
          }
          assert.equal((await call(undefined)).isError, true);
          for (const value of ['..', 'a/../b', 'a%2f..%2fb']) {
            const response = await call(value, { allowSlashInPathParams: true });
            assert.match(textOf(response), /path segment/, value);
          }
          assert.equal(hits.length, 0, 'nothing may be sent for a refused value');

          await call('v1.2..3');
          await call('100%');
          await call('a%25252525b');
          await call('a?b#c&{petId}$&');
          await call('group/project', { allowSlashInPathParams: true });
          assert.deepEqual(
            hits.map((hit) => hit.url),
            [
              '/pets/v1.2..3',
              '/pets/100%25',
              '/pets/a%2525252525b',
              '/pets/a%3Fb%23c%26%7BpetId%7D%24%26',
              '/pets/group%2Fproject',
            ],
          );
        },
      ),
  ],
  [
    'arguments are read from the call only, never from an object prototype',
    () =>
      against(
        (res) => res.end('{}'),
        async ({ url, hits }) => {
          const parameters = ['constructor', 'toString'].map((name) => ({ name, location: 'query', schema: {} }));
          await dispatchOperation({ ...petOperation(parameters), path: '/pets' }, {}, { apiId: 'p' }, url);
          assert.equal(hits[0].url, '/pets');
        },
      ),
  ],
  [
    'a redirect is reported and not followed, so the key and the body stay',
    () =>
      against(
        (res) => res.end('{}'),
        (other) =>
          against(
            (res) => res.writeHead(307, { Location: `${other.url}/x?token=abc` }).end(),
            async ({ url, hits }) => {
              const response = await dispatchOperation(
                { ...petOperation([]), method: 'POST', path: '/pets' },
                { _body: { a: 1 } },
                { apiId: 'p', upstreamAuth: API_KEY },
                url,
              );
              assert.equal(hits[0].headers['x-api-key'], TOKEN);
              assert.equal(other.hits.length, 0);
              assert.equal(response.isError, undefined);
              assert.equal(response.structuredContent.status, 307);
              assert.match(textOf(response), /redirect to http:\/\/127\.0\.0\.1:\d+\/x, which is not followed/);
            },
          ),
      ),
  ],
  [
    'a call ends at its deadline although the headers came, at its size limit, and when cancelled',
    async () => {
      const call = (url, signal) =>
        dispatchOperation({ ...petOperation([]), path: '/' }, {}, { apiId: 'p', requestTimeout: 300 }, url, signal);
      await against(stall, async ({ url }) => {
        assert.match(textOf(await call(url)), /no complete answer within 0.3 seconds/);
        assert.match(textOf(await call(url, AbortSignal.abort())), /cancelled/);
      });
      await against(endless, async ({ url }) => {
        const big = await dispatchOperation({ ...petOperation([]), path: '/' }, {}, { apiId: 'p' }, url);
        assert.match(textOf(big), /larger than 8 MiB/);
      });
    },
  ],
  [
    'a missing credential fails the spec and the call, and is never sent empty',
    async () => {
      const cases = [
        [{ type: 'bearer', tokenEnvVar: 'OD_TEST_UNSET' }, /OD_TEST_UNSET is not set/],
        [{ type: 'apikey', headerName: 'X-Key', keyEnvVar: 'OD_TEST_EMPTY' }, /OD_TEST_EMPTY is empty/],
        [{ type: 'basic', usernameEnvVar: 'OD_TEST_EMPTY', passwordEnvVar: 'OD_TEST_EMPTY' }, /both empty/],
        [{ type: 'basic', usernameEnvVar: 'OD_TEST_TOKEN', passwordEnvVar: 'OD_TEST_UNSET' }, /OD_TEST_UNSET/],
        [{ type: 'bearer' }, /configuration is not valid/],
        [{ type: 'oauth2' }, /configuration is not valid/],
      ];
      for (const [upstreamAuth, reason] of cases) {
        await assert.rejects(load(SMALL, { baseUrl: BASE, upstreamAuth }), reason);
      }
      await load(SMALL, {
        baseUrl: BASE,
        upstreamAuth: { type: 'basic', usernameEnvVar: 'OD_TEST_TOKEN', passwordEnvVar: 'OD_TEST_EMPTY' },
      });
      await against(
        (res) => res.end('{}'),
        async ({ url, hits }) => {
          const response = await dispatchOperation(
            petOperation([]),
            {},
            { apiId: 'p', upstreamAuth: cases[0][0] },
            url,
          );
          assert.match(textOf(response), /OD_TEST_UNSET is not set/);
          assert.equal(hits.length, 0);
        },
      );
    },
  ],
  [
    'a credential that a header cannot carry is not quoted in the error',
    async () => {
      process.env.OD_TEST_BROKEN = `${TOKEN}\nx`;
      const auth = { type: 'bearer', tokenEnvVar: 'OD_TEST_BROKEN' };
      const response = await dispatchOperation(petOperation([]), {}, { apiId: 'p', upstreamAuth: auth }, BASE);
      assert.match(textOf(response), /OD_TEST_BROKEN holds characters/);
      assert.ok(!textOf(response).includes(TOKEN));
    },
  ],
  [
    'an operation cannot set the headers that the bridge or the connection owns',
    async () => {
      const names = [
        'Host',
        'authorization',
        'Cookie',
        'Content-Length',
        'Transfer-Encoding',
        'x-api-KEY',
        'X_Api_Key',
        'Proxy-Authorization',
        'X-HTTP-Method-Override',
        'X-Trace',
      ];
      const parameters = names.map((name) => ({ name, in: 'header', schema: { type: 'string' } }));
      const loaded = await load(document({ '/pets': { get: op('a', { parameters }) } }), {
        upstreamAuth: API_KEY,
        baseUrl: BASE,
      });
      assert.deepEqual(
        loaded.operations[0].parameters.map(({ name }) => name),
        ['X-Trace'],
      );
      await against(
        (res) => res.end('{}'),
        async ({ url, hits }) => {
          const all = names.map((name) => ({ name, location: 'header', schema: {} }));
          const args = Object.fromEntries(names.map((name) => [name, 'from-the-caller']));
          await dispatchOperation(petOperation(all), args, { apiId: 'p', upstreamAuth: API_KEY }, url);
          assert.equal(hits[0].headers['x-api-key'], TOKEN);
          assert.equal(hits[0].headers['x-trace'], 'from-the-caller');
          assert.equal(hits[0].headers.authorization, undefined);
          assert.equal(hits[0].headers.cookie, undefined);
        },
      );
    },
  ],
  [
    'a parameter named like the body or a prototype gets no tool, and one named constructor works',
    async () => {
      const withParam = (name) => ({ get: op(name, { parameters: [{ name, in: 'query', schema: {} }] }) });
      const { names, plugin } = await activate([
        {
          apiId: 'p',
          file: specFile(
            document({ '/a': withParam('_body'), '/b': withParam('__proto__'), '/c': withParam('constructor') }),
          ),
        },
      ]);
      assert.deepEqual(names, ['p_constructor']);
      assert.deepEqual(plugin.findTool('p_constructor').inputSchema.parse({ constructor: 'x' }).constructor, 'x');
    },
  ],
  [
    'fetching a spec: status, redirect, size, deadline, its own credential and its digest',
    async () => {
      const text = JSON.stringify(SMALL);
      const answers = {
        '/ok': (res) => res.end(text),
        '/gone': (res) => res.writeHead(404).end(text),
        '/moved': (res) => res.writeHead(302, { Location: '/ok?token=abc' }).end(),
        '/endless': endless,
        '/stall': stall,
      };
      await against(
        (res, hit) => answers[hit.url](res),
        async ({ url, hits }) => {
          const from = (where, more = {}) => loadSpec({ apiId: 'p', url: url + where, ...more });
          await assert.rejects(from('/gone'), /HTTP 404/);
          await assert.rejects(from('/moved'), (error) => {
            assert.match(error.message, /HTTP 302, a redirect to http:\S+\/ok; set url/);
            return true;
          });
          await assert.rejects(from('/endless'), /larger than 16 MiB/);
          const asked = await withShortDeadlines(200, () => assert.rejects(from('/stall'), /no complete answer/));
          assert.ok(asked[0] > 0 && asked[0] <= 20_000, `a deadline of ${asked[0]} ms`);

          const sha256 = crypto.createHash('sha256').update(text).digest('hex');
          hits.length = 0;
          await from('/ok', { specAuth: BEARER, sha256 });
          assert.equal(hits[0].headers.authorization, `Bearer ${TOKEN}`);
          await assert.rejects(from('/ok', { sha256: 'a'.repeat(64) }), /configured sha256/);
        },
      );
    },
  ],
  [
    'a document whose references expand without end, or too deep, fails quickly',
    async () => {
      const schemas = { L0: { type: 'string' } };
      for (let level = 1; level <= 30; level += 1) {
        const ref = { $ref: `#/components/schemas/L${level - 1}` };
        schemas[`L${level}`] = { type: 'object', properties: { a: ref, b: ref } };
      }
      const body = (schema) => ({ requestBody: { content: { 'application/json': { schema } } } });
      const wide = document(
        { '/a': { post: op('a', body({ $ref: '#/components/schemas/L30' })) } },
        { components: { schemas } },
      );
      const started = Date.now();
      await assert.rejects(load(wide), /expand to more than 250000 values/);

      const deep = '{"items":'.repeat(50_000) + '{}' + '}'.repeat(50_000);
      const text = JSON.stringify(document({ '/a': { post: op('a', body('DEEP')) } })).replace('"DEEP"', deep);
      await assert.rejects(load(text), /nested more than 100 levels/);
      assert.ok(Date.now() - started < 10_000);

      // Left out by the operator, so not expanded.
      const loaded = await load({ ...wide, paths: { ...wide.paths, ...SMALL.paths } }, { include: ['listPets'] });
      assert.equal(loaded.operations.length, 1);
    },
  ],
  [
    'a document with too many operations fails, and include brings it under the limit',
    async () => {
      const many = document(
        Object.fromEntries(Array.from({ length: 2001 }, (_, index) => [`/p${index}`, { get: op(`o${index}`) }])),
      );
      await assert.rejects(load(many), /more than 2000 operations/);
      assert.equal((await load(many, { include: ['o5'] })).operations.length, 1);
    },
  ],
  [
    'a reference reaches only what the document itself holds',
    () =>
      assert.rejects(
        load(document({ '/a': { get: op('a', { parameters: [{ $ref: '#/paths/constructor' }] }) } })),
        /unresolved local \$ref/,
      ),
  ],
  [
    'long names that collide at the length cap stay unique, in one spec and across specs',
    async () => {
      const long = 'x'.repeat(100);
      const paths = Object.fromEntries(['a', 'b', 'c'].map((key) => [`/${key}`, { get: op(long + key) }]));
      const file = specFile(document(paths));
      const { names } = await activate([
        { apiId: 'one', file },
        { apiId: 'one', file },
      ]);
      assert.equal(names.length, 6);
      assert.equal(new Set(names).size, 6);
      assert.ok(names.every((name) => name.length <= 64));
      assert.ok(names.includes(`one_${'x'.repeat(58)}_1`), names.join());
    },
  ],
  [
    'the search for a free name ends, and an operation that gets none is skipped with the reason',
    () => {
      const { freeName, registerSpecTools } = require(path.join(DIST, 'tool-factory.js'));
      let asked = 0;
      const everything = {
        has: () => {
          asked += 1;
          if (asked > 5000) throw new Error('the search does not end');
          return true;
        },
      };
      assert.equal(freeName('pets_list', 64, everything, new Map()), null);
      assert.ok(asked <= 1001, `${asked} names were tried`);

      const taken = (count) => new Set(['pets_list', ...Array.from({ length: count }, (_, i) => `pets_list_${i + 1}`)]);
      assert.equal(freeName('pets_list', 64, taken(999), new Map()), 'pets_list_1000');
      // The next search goes on from there, so many operations of one name are not many searches.
      const next = new Map([['pets_list', 1000]]);
      assert.equal(freeName('pets_list', 64, taken(1000), next), 'pets_list_1001');
      assert.equal(next.get('pets_list'), 1002);

      const operation = { operationId: 'list', method: 'GET', path: '/pets', parameters: [] };
      const parsed = { operations: [operation], skipped: [] };
      const spec = { apiId: 'pets', file: 'x' };
      assert.deepEqual(registerSpecTools({ registerTool() {} }, parsed, spec, taken(1000)), []);
      assert.equal(parsed.skipped[0].operation, 'GET /pets');
      assert.match(parsed.skipped[0].reason, /no name like pets_list is free/);
    },
  ],
  [
    'a name that belongs to the server is not given out',
    async () => {
      const file = specFile(document({ '/a': { get: op('od_net_ping') }, '/b': { get: op('other') } }));
      const { names, call } = await activate([{ apiId: 'mcp', file }]);
      assert.deepEqual(names, ['mcp_other']);
      const { structuredContent } = await call('openapi_bridge_status');
      assert.match(structuredContent.specs[0].skippedOperations[0].reason, /reserved/);
      const bridge = await activate([
        { apiId: 'openapi_bridge', file: specFile(document({ '/a': { get: op('status') } })) },
      ]);
      assert.equal(bridge.plugin.tools.length, 2);
    },
  ],
  [
    'references, names and descriptions cannot make a small document expensive',
    async () => {
      const count = 20_000;
      const at = (index) => ({ $ref: `#/components/parameters/p${index}` });
      const chain = Object.fromEntries(Array.from({ length: count }, (_, index) => [`p${index}`, at(index + 1)]));
      chain[`p${count}`] = { name: 'c', in: 'cookie' };
      const big = 'x'.repeat(200_000);
      const shared = (parameter, operations = 2000) =>
        document(
          Object.fromEntries(
            Array.from({ length: operations }, (_, index) => [
              `/p${index}`,
              { get: op(`o${index}`, { parameters: [at(0)] }) },
            ]),
          ),
          { components: { parameters: { p0: { name: 'q', in: 'query', schema: {}, ...parameter } } } },
        );
      const cookies = document(
        { '/a': { get: op('a', { parameters: Array.from({ length: count }, () => at(0)) }) } },
        { components: { parameters: chain } },
      );
      const started = Date.now();
      await assert.rejects(load(cookies), /nested more than 100 levels/);
      await assert.rejects(load(shared({ name: big })), /expand to more than/);
      await assert.rejects(load(shared({ schema: { properties: { [big]: {} } } })), /expand to more than/);
      const slashes = `https://a.example.invalid${'/'.repeat(200_000)}x`;
      await assert.rejects(load({ ...SMALL, servers: [{ url: slashes }] }), /longer than 2048 characters/);
      const { operations } = await load(shared({ description: big, schema: { description: big } }, 1000));
      assert.ok(
        operations.every(({ parameters: [p] }) => p.description.length < 5000 && p.schema.description.length < 5000),
      );
      assert.ok(Date.now() - started < 5_000, `${Date.now() - started} ms`);
    },
  ],
  [
    'an operation that was left out cannot be reached through another one',
    () =>
      against(
        (res) => res.end('{}'),
        async ({ url, hits }) => {
          const parameters = [{ name: 'id', in: 'path', schema: {} }];
          const paths = {
            '/users/admin': { get: op('admin'), post: op('makeAdmin') },
            '/users/{id}': { get: op('user', { parameters }) },
            '/{any}/{thing}': { get: op('anything') },
            '/files/{id}': { get: op('file', { parameters }) },
            '/files/{name}.key': { get: op('key') },
            '/files/a/b': { get: op('nested') },
          };
          const { operations } = await load(document(paths), { include: ['user', 'file'] });
          const [user, file] = operations;
          const call = (operation, id) =>
            dispatchOperation(operation, { id }, { apiId: 'p', allowSlashInPathParams: true }, url);
          for (const [operation, id] of [
            [user, 'admin'],
            [user, 'Admin'],
            [user, '%61dmin'],
            [user, 'admin/'],
            [file, 'server.key'],
            [file, 'a/b'],
          ]) {
            assert.match(textOf(await call(operation, id)), /address another operation/, id);
          }
          assert.equal(hits.length, 0);
          await call(user, 'administrator');
          await call(file, 'key');
          assert.deepEqual(
            hits.map((hit) => hit.url),
            ['/users/administrator', '/files/key'],
          );
          // Only what was left out is refused.
          const all = await load(document(paths));
          await call(
            all.operations.find(({ operationId }) => operationId === 'user'),
            'admin',
          );
          assert.equal(hits.at(-1).url, '/users/admin');
        },
      ),
  ],
  [
    'cancelling a tool call reaches the request',
    () =>
      against(stall, async ({ url }) => {
        const file = specFile(document({ '/a': { get: op('a') } }));
        const { plugin } = await activate([{ apiId: 'p', file, baseUrl: url }]);
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 200);
        assert.match(textOf(await plugin.findTool('p_a').handler({}, { signal: controller.signal })), /cancelled/);
      }),
  ],
  [
    'every spec has a tool prefix',
    async () => {
      for (const toolPrefix of ['', '_', '--']) {
        await assert.rejects(load(SMALL, { toolPrefix }), /need a prefix/);
      }
      await assert.rejects(load(SMALL, { apiId: '*' }), /need a prefix/);
      await load(SMALL, { apiId: '*', toolPrefix: 'pets' });
    },
  ],
  [
    'one spec that fails leaves the others working, and the status says why',
    async () => {
      const { names, call, logged } = await activate([
        { apiId: 'bad', file: specFile('not json') },
        { apiId: 'good', file: specFile(SMALL) },
      ]);
      assert.deepEqual(names, ['good_listpets']);
      const { structuredContent } = await call('openapi_bridge_status');
      assert.deepEqual(
        structuredContent.failedSpecs.map(({ apiId }) => apiId),
        ['bad'],
      );
      assert.equal(structuredContent.specs[0].baseUrl, BASE);
      assert.match(textOf(await call('openapi_bridge_status', { response_format: 'markdown' })), /bad.*not loaded/);
      assert.match(logged, /failed to load spec bad/);
    },
  ],
  [
    'the query of a spec address is neither shown nor logged',
    () =>
      against(
        (res, hit) => (hit.url.startsWith('/ok') ? res.end(JSON.stringify(SMALL)) : res.writeHead(500).end()),
        async ({ url }) => {
          const { call, logged } = await activate([
            { apiId: 'a', url: `${url}/ok?token=${TOKEN}#${TOKEN}` },
            { apiId: 'b', url: `${url}/bad?token=${TOKEN}` },
            { apiId: 'c', url: `http://user:${TOKEN}@127.0.0.1/x` },
            { apiId: 'd', url: `not a url ${TOKEN}` },
          ]);
          const shown = [logged];
          for (const tool of ['openapi_bridge_status', 'openapi_bridge_list_specs']) {
            for (const format of ['json', 'markdown']) {
              shown.push(JSON.stringify(await call(tool, { response_format: format })));
            }
          }
          for (const text of shown) assert.ok(!text.includes(TOKEN), text);
          assert.ok(shown[1].includes(`${url}/ok`) && shown[1].includes(`${url}/bad`));
        },
      ),
  ],
  [
    'text from the document cannot add lines to the log or the status',
    async () => {
      const paths = {
        'x\n- `forged` — 5 tools': { get: op('a') },
        '/ok': { get: op('b', { summary: 's'.repeat(9000) }) },
      };
      const { call, logged, plugin } = await activate([{ apiId: 'a', file: specFile(document(paths)) }]);
      const status = textOf(await call('openapi_bridge_status', { response_format: 'markdown' }));
      assert.ok(!/^\s*- `forged`/m.test(status) && !/^\s*- `forged`/m.test(logged), status);
      assert.ok(plugin.findTool('a_b').description.length < 5000);
    },
  ],
]);
