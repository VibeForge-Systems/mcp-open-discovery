'use strict';

// The Zabbix client's limits, its session handling and cache, and the tools' answers to a filter or a
// time they cannot use. Against a real JSON-RPC server on loopback. Every credential is a fake.

const assert = require('node:assert/strict');
const path = require('node:path');
const { runChecks } = require('./helpers/fake_programs');
const { endless, stall, startHttp, withShortDeadlines } = require('./helpers/http_fixture');
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

const client = require(path.resolve(__dirname, '..', 'dist-ts', 'plugins', 'src', 'zabbix', 'src', 'client.js'));

const LOGIN = { username: 'synthetic-user', password: 'synthetic-password-not-a-secret' };
const TOOLS = [
  'host_discover',
  'get_metrics',
  'get_alerts',
  'get_inventory',
  'get_problems',
  'get_events',
  'get_triggers',
];
const KNOWN = 'synthetic-host';
/** What host.get adds to a host that has none of what was asked for. */
const EMPTY_LISTS = { hostgroups: [], parentTemplates: [], interfaces: [], tags: [] };

/** A Zabbix whose methods answer from `methods`; a function gets the params and the whole payload. */
async function withZabbix(methods, fn) {
  const calls = [];
  const all = {
    'apiinfo.version': '6.4.21',
    'user.login': 'session-1',
    'host.get': ({ filter }) =>
      filter && Object.values(filter)[0] === KNOWN ? [{ hostid: '1', host: KNOWN, name: KNOWN }] : [],
    ...methods,
  };
  const server = await startHttp((res, hit) => {
    const payload = JSON.parse(hit.body);
    calls.push({ ...payload, sentHeader: hit.headers.authorization });
    const answer = all[payload.method] ?? [];
    const result = typeof answer === 'function' ? answer(payload.params, payload, res) : answer;
    if (result !== undefined) {
      res.end(JSON.stringify(result.error ? { id: 1, ...result } : { id: 1, result }));
    }
  });
  const plugin = await captureTypedPlugin('zabbix');
  const call = (tool, args = {}, extra) =>
    plugin
      .findTool(`mcp_od_zabbix_${tool}`)
      .handler({ baseUrl: server.url, ...LOGIN, response_format: 'json', ...args }, extra);
  try {
    await fn({ call, calls, plugin, url: server.url, asked: (method) => calls.filter((c) => c.method === method) });
  } finally {
    await server.close();
  }
}
const SLOW_LOGIN = {
  'user.login': (_params, _payload, res) =>
    void setTimeout(() => res.end(JSON.stringify({ id: 1, result: 'session-1' })), 300),
  'problem.get': (_params, _payload, res) => stall(res),
};
const textOf = (response) => response.content[0].text;

runChecks('test_zabbix_limits_and_input', [
  [
    'a server that stops answering ends the call at one deadline for all its requests',
    () =>
      withZabbix(SLOW_LOGIN, async ({ call }) => {
        const asked = await withShortDeadlines(1000, async () => {
          const response = await call('get_problems');
          assert.match(textOf(response), /problem\.get failed: no complete answer within 45 seconds/);
        });
        assert.equal(asked.length, 3, 'the version, the login and the query');
        assert.ok(asked[0] <= 45_000 && asked[2] <= asked[0] - 250, `deadlines of ${asked.join(', ')} ms`);
      }),
  ],
  [
    'an answer over the size limit is refused',
    () =>
      withZabbix({ 'problem.get': (_params, _payload, res) => endless(res) }, async ({ call }) => {
        assert.match(textOf(await call('get_problems')), /larger than 16 MiB/);
      }),
  ],
  [
    'cancelling the call ends the request',
    () =>
      withZabbix({ 'problem.get': (_params, _payload, res) => stall(res) }, async ({ call }) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 200);
        assert.match(textOf(await call('get_problems', {}, { signal: controller.signal })), /cancelled/);
      }),
  ],
  [
    'every tool takes a whole limit from 1 to 10000',
    async () => {
      const plugin = await captureTypedPlugin('zabbix');
      for (const tool of TOOLS) {
        const accepts = (limit) =>
          plugin.findTool(`mcp_od_zabbix_${tool}`).inputSchema.safeParse({ hostName: 'x', limit }).success;
        assert.deepEqual([undefined, 1, 10_000].map(accepts), [true, true, true], tool);
        assert.deepEqual([0, -1, 1.5, 10_001, Infinity].map(accepts), [false, false, false, false, false], tool);
      }
    },
  ],
  [
    'an unknown host filter is an error in every tool that resolves one, and the query is not run',
    () =>
      withZabbix({}, async ({ call, asked }) => {
        for (const kind of ['alert', 'problem', 'event', 'trigger']) {
          const response = await call(`get_${kind}s`, { hostFilter: 'no-such-host' });
          assert.equal(response.isError, true, kind);
          assert.match(textOf(response), /no-such-host/);
          assert.equal(asked(`${kind}.get`).length, 0, kind);
          assert.notEqual((await call(`get_${kind}s`, { hostFilter: KNOWN })).isError, true);
          assert.deepEqual(asked(`${kind}.get`)[0].params.hostids, ['1']);
        }
      }),
  ],
  [
    'a time that cannot be read is an error, and nothing is sent',
    () =>
      withZabbix({}, async ({ call, calls }) => {
        for (const args of [
          { timeFrom: 'yesterday' },
          { timeFrom: '  ' },
          { timeTill: 'last week 1' },
          { timeFrom: '2026-02-30' },
          { timeFrom: '5 h' },
          { timeFrom: '2026-13-01T00:00:00Z' },
          { timeFrom: '1h', timeTill: '2h' },
        ]) {
          const response = await call('get_events', args);
          assert.equal(response.isError, true, JSON.stringify(args));
          assert.match(textOf(response), /timeFrom|timeTill/);
        }
        assert.equal(calls.length, 0);
      }),
  ],
  [
    'the times that are documented are read',
    () => {
      const now = Math.floor(Date.now() / 1000);
      const near = (value, expected) => assert.ok(Math.abs(client.parseTime(value, 't') - expected) <= 2, value);
      near('now', now);
      near('6h', now - 6 * 3600);
      near('3m', now - 90 * 86400);
      assert.equal(client.parseTime('1700000000', 't'), 1_700_000_000);
      assert.equal(client.parseTime('2026-01-31', 't'), Date.UTC(2026, 0, 31) / 1000);
      assert.equal(client.parseTime('2026-01-31T08:00:00+02:00', 't'), Date.UTC(2026, 0, 31, 6) / 1000);
      assert.equal(client.parseTime('', 't'), undefined);
    },
  ],
  [
    'a result says which hosts, window and limit it is for, and whether the limit was reached',
    () =>
      withZabbix(
        { 'event.get': ['1', '2'].map((eventid) => ({ eventid, value: '0', clock: '1', hosts: [] })) },
        async ({ call }) => {
          const args = { hostFilter: KNOWN, timeFrom: '2026-01-01', timeTill: '2026-01-02', limit: 2 };
          const { structuredContent, content } = await call('get_events', args);
          assert.equal(structuredContent.items.length, 2);
          assert.deepEqual(structuredContent.query, {
            hosts: KNOWN,
            eventType: 'trigger',
            acknowledged: 'all',
            timeFrom: '2026-01-01T00:00:00.000Z',
            timeTill: '2026-01-02T00:00:00.000Z',
            limit: 2,
            limitReached: true,
          });
          assert.equal(JSON.parse(content[0].text).length, 2, 'the json text stays a list');
          const markdown = textOf(await call('get_events', { ...args, response_format: 'markdown' }));
          assert.ok(markdown.includes('"timeFrom":"2026-01-01T00:00:00.000Z"') && /limit was reached/.test(markdown));
          assert.equal((await call('get_problems')).structuredContent.query.hosts, 'all');
        },
      ),
  ],
  [
    'get_metrics refuses a time window, which it cannot apply',
    () =>
      withZabbix({}, async ({ call, calls }) => {
        const response = await call('get_metrics', { hostName: KNOWN, timeFrom: '1d' });
        assert.match(textOf(response), /timeFrom and timeTill are not supported/);
        assert.equal(calls.length, 0);
      }),
  ],
  [
    'an answer of another shape is a clear error',
    async () => {
      for (const answer of [{ a: 1 }, 'text', [1], [null]]) {
        await withZabbix({ 'problem.get': () => answer }, async ({ call }) => {
          assert.match(textOf(await call('get_problems')), /something other than a list of objects/);
        });
      }
      await withZabbix({ 'problem.get': (_p, _q, res) => void res.end('<html>') }, async ({ call }) => {
        assert.match(textOf(await call('get_problems')), /something other than a JSON-RPC response/);
      });
    },
  ],
  [
    'a record without its id or state is an error, not a host or trigger with made-up facts',
    async () => {
      const cases = [
        ['host_discover', 'host.get', { foo: 1 }],
        ['host_discover', 'host.get', { hostid: '1', host: 'h' }],
        ['get_inventory', 'host.get', { hostid: '1', host: 'h' }],
        ['get_triggers', 'trigger.get', { triggerid: '1', status: '0' }],
        ['get_events', 'event.get', {}],
        ['get_problems', 'problem.get', {}],
        ['get_alerts', 'alert.get', {}],
      ];
      for (const [tool, method, record] of cases) {
        await withZabbix({ [method]: () => [record] }, async ({ call }) => {
          assert.match(textOf(await call(tool)), /a record that has no \w+/, tool);
        });
      }
    },
  ],
  [
    'what Zabbix does not know is reported as unknown',
    () =>
      withZabbix(
        {
          'host.get': () =>
            ['0', '1', '2', undefined].map((available) => ({
              ...EMPTY_LISTS,
              hostid: '1',
              host: 'h',
              status: '0',
              available,
            })),
          'problem.get': () =>
            ['soon', '0', '1700000000'].map((clock) => ({ eventid: '1', objectid: '9', clock, acknowledges: [] })),
        },
        async ({ call }) => {
          const hosts = (await call('host_discover')).structuredContent.items;
          assert.deepEqual(
            hosts.map(({ availability }) => availability),
            ['unknown', 'available', 'unavailable', 'unknown'],
          );
          const problems = (await call('get_problems')).structuredContent.items;
          assert.deepEqual(
            problems.map(({ timestamp }) => timestamp),
            [null, null, '2023-11-14T22:13:20.000Z'],
          );
          assert.equal(problems[0].severity, 'Unknown');
        },
      ),
  ],
  [
    'nested records carry known fields only, and long text is cut and says so',
    () =>
      withZabbix(
        {
          'alert.get': (_params, _payload, res) =>
            void res.end(
              `{"result":[{"alertid":"1","message":"${'m'.repeat(20_000)}","hosts":[{"host":"h","name":"n","x":"extra","__proto__":{"y":1}}],"users":[{"userid":"5","passwd":"extra"}]}]}`,
            ),
        },
        async ({ call }) => {
          const [alert] = (await call('get_alerts')).structuredContent.items;
          assert.deepEqual(alert.hosts, [{ host: 'h', name: 'n' }]);
          assert.ok(!JSON.stringify(alert).includes('extra'));
          assert.match(alert.message, /… \[3616 more characters\]$/);
        },
      ),
  ],
  [
    'an expired session is renewed once, whichever part of the error names it',
    async () => {
      const expired = { code: -32602, message: 'Invalid params.', data: 'Session terminated, re-login, please.' };
      let logins = 0;
      const methods = {
        'user.login': () => `session-${(logins += 1)}`,
        'problem.get': (_params, payload) => (payload.auth === 'session-1' && logins ? { error: expired } : []),
      };
      await withZabbix(methods, async ({ call }) => {
        // The first call logs in itself, so its failure is not an expired session.
        assert.match(textOf(await call('get_problems')), /Session terminated/);
        assert.notEqual((await call('get_problems')).isError, true);
        assert.equal(logins, 2);
      });
      const other = { code: -32602, message: 'Invalid params.', data: 'Invalid parameter "/1/limit".' };
      logins = 0;
      await withZabbix({ ...methods, 'problem.get': { error: other } }, async ({ call }) => {
        await call('get_problems');
        assert.match(textOf(await call('get_problems')), /Invalid parameter "\/1\/limit"/);
        assert.equal(logins, 1, 'an ordinary error does not log in again');
      });
    },
  ],
  [
    'the session goes where the version of the server takes it, and nowhere else',
    async () => {
      const session = 'session-1';
      for (const [version, inHeader] of [
        ['6.0.44', false],
        ['6.4.21', false],
        ['7.0.9', false],
        ['7.2.0', true],
        ['7.4.1', true],
        ['8.0.1', true],
        ['8.2.0rc1', true],
        ['10.0.0', true],
        [[], false],
      ]) {
        await withZabbix({ 'apiinfo.version': version }, async ({ call, calls }) => {
          assert.notEqual((await call('get_problems')).isError, true, String(version));
          const [asked, login, query] = calls;
          assert.deepEqual(
            [asked.method, login.method, query.method],
            ['apiinfo.version', 'user.login', 'problem.get'],
          );
          for (const early of [asked, login]) {
            assert.deepEqual([early.auth, early.sentHeader], [undefined, undefined], 'no session before the login');
          }
          const expected = inHeader ? [undefined, `Bearer ${session}`] : [session, undefined];
          assert.deepEqual([query.auth, query.sentHeader], expected, String(version));
        });
      }
    },
  ],
  [
    'a server that is upgraded while its client is kept is asked for its version again',
    async () => {
      let version = '7.0.9';
      const gone = {
        code: -32600,
        message: 'Invalid request.',
        data: 'Invalid parameter "/": unexpected parameter "auth".',
      };
      const methods = {
        'apiinfo.version': () => version,
        'user.login': () => `session-for-${version}`,
        'problem.get': (_params, payload) => (version === '8.0.1' && payload.auth ? { error: gone } : []),
      };
      await withZabbix(methods, async ({ call, asked }) => {
        await call('get_problems');
        version = '8.0.1';
        assert.notEqual((await call('get_problems')).isError, true);
        assert.equal(asked('problem.get').at(-1).sentHeader, 'Bearer session-for-8.0.1');
      });
    },
  ],
  [
    'the client cache is bounded, expires, and never mixes two logins',
    () => {
      const realNow = Date.now;
      try {
        const get = (password) => client.getZabbixClient({ baseUrl: 'https://z.example', username: 'u', password });
        const first = get('p-first');
        for (let index = 0; index < 100; index += 1) {
          get(`p${index}`);
          assert.equal(get('p-first'), first, 'a client in use is kept');
        }
        assert.ok(client.keptClientCount() <= 32);
        assert.notEqual(get('p99'), first);
        const other = client.getZabbixClient({ baseUrl: 'https://z.example', username: 'v', password: 'p-first' });
        assert.notEqual(other, first);
        const later = realNow() + 31 * 60_000;
        Date.now = () => later;
        assert.notEqual(get('p-first'), first);
        assert.equal(client.keptClientCount(), 1);
      } finally {
        Date.now = realNow;
      }
    },
  ],
  [
    'the endpoint is built from the parsed base URL, and a query or fragment is refused',
    () =>
      withZabbix({}, async ({ call, url }) => {
        process.env.ZABBIX_BASE_URL = `${url}/zabbix`;
        process.env.ZABBIX_USERNAME = LOGIN.username;
        process.env.ZABBIX_PASSWORD = LOGIN.password;
        try {
          for (const suffix of ['?', '#', '?x=/', '#/', '/?', '%20', '/x/..//y', '//x']) {
            const { baseUrl } = (() => {
              try {
                return client.resolveZabbixConfig({ baseUrl: `${url}/zabbix${suffix}` });
              } catch {
                return {};
              }
            })();
            assert.ok(baseUrl === undefined || client.normalisedBaseUrl(baseUrl, 'x') === `${url}/zabbix`, suffix);
          }
          const seen = [];
          const realFetch = globalThis.fetch;
          globalThis.fetch = (target, init) => {
            seen.push(String(target));
            return realFetch(target, init);
          };
          try {
            for (const spelling of ['///', ' ', '\t', '/a/..', '#', '?']) {
              await call('get_problems', {
                baseUrl: `${url}/zabbix${spelling}`,
                username: undefined,
                password: undefined,
              });
            }
          } finally {
            globalThis.fetch = realFetch;
          }
          assert.ok(seen.length > 0);
          assert.deepEqual([...new Set(seen)], [`${url}/zabbix/api_jsonrpc.php`]);
        } finally {
          for (const name of ['ZABBIX_BASE_URL', 'ZABBIX_USERNAME', 'ZABBIX_PASSWORD']) delete process.env[name];
        }
      }),
  ],
]);
