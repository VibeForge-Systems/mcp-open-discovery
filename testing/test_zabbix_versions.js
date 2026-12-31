'use strict';

// The zabbix tools against the differences between Zabbix versions. The stand-in is as strict as Zabbix
// 7.0 and later are for alert.get and problem.get: a parameter that the method does not document is an
// error, where older versions ignore it and answer as if it had not been sent. What it allows was
// checked by hand against real servers: 6.0, 6.4, 7.0, 7.2 and 8.0.

const assert = require('node:assert/strict');
const { runChecks } = require('./helpers/fake_programs');
const { startHttp } = require('./helpers/http_fixture');
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

const HOST = 'synthetic-host';
const COMMON = ['output', 'filter', 'search', 'limit', 'sortfield', 'sortorder'];
/** The parameters each method documents in Zabbix 8.0, as far as a tool could want them. */
const ALLOWED = {
  'alert.get': ['actionids', 'eventids', 'hostids', 'selectHosts', 'selectUsers'],
  'event.get': [
    ...['source', 'object', 'hostids', 'time_from', 'time_till', 'acknowledged'],
    ...['selectHosts', 'selectRelatedObject'],
  ],
  'host.get': [
    ...['groupids', 'templateids', 'selectHostGroups', 'selectParentTemplates', 'selectInterfaces'],
    ...['selectTags', 'selectInventory'],
  ],
  'hostgroup.get': [],
  'item.get': ['hostids'],
  'problem.get': ['hostids', 'severities', 'acknowledged', 'time_from', 'selectAcknowledges'],
  'template.get': [],
  'trigger.get': ['triggerids', 'hostids', 'expandExpression', 'templated', 'selectHosts', 'selectItems'],
};
/** The columns the tools filter on. A list of ids is a parameter of the method, never a column. */
const COLUMNS = ['host', 'name', 'inventory_mode', 'status', 'priority', 'value'];

const HOSTS = [{ hostid: '1', host: HOST, name: HOST, extra: 'x' }];
const ANSWERS = {
  'alert.get': [{ alertid: '1', hosts: HOSTS, users: [] }],
  'event.get': [],
  'host.get': [
    {
      ...{ hostid: '1', host: HOST, name: HOST, status: '0', inventory_mode: '0' },
      ...{ parentTemplates: [{ name: 'T' }], interfaces: [], tags: [] },
    },
  ],
  'hostgroup.get': [{ groupid: '1', name: 'G' }],
  'item.get': [{ itemid: '1' }],
  'problem.get': ['7', '7', '8'].map((objectid, index) => ({ eventid: `${index}`, objectid, acknowledges: [] })),
  'template.get': [{ templateid: '1' }],
  'trigger.get': ({ triggerids = ['7'] }) =>
    triggerids.map((triggerid) => ({ triggerid, status: '0', value: '1', hosts: HOSTS, items: [] })),
};

function refusal(method, params) {
  const unknown = Object.keys(params).find((key) => ![...COMMON, ...ALLOWED[method]].includes(key));
  const column = Object.keys(params.filter ?? {}).find((key) => !COLUMNS.includes(key));
  return unknown ?? (column && `filter/${column}`);
}

async function withServer({ version = '8.0.1', answers = {} }, fn) {
  const calls = [];
  const server = await startHttp((res, hit) => {
    const { method, params } = JSON.parse(hit.body);
    const reply = (body) => res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }));
    if (method === 'apiinfo.version') return reply({ result: version });
    if (method === 'user.login') return reply({ result: 'session-1' });
    calls.push({ method, params });
    const refused = version.startsWith('6.') ? undefined : refusal(method, params);
    if (refused) return reply({ error: { code: -32602, data: `Invalid parameter: unexpected "${refused}".` } });
    const answer = answers[method] ?? ANSWERS[method];
    let result = typeof answer === 'function' ? answer(params) : answer;
    if (method === 'host.get') {
      // As the real servers do: 6.0 knows the old name, 7.2 and later the new one, and neither says so.
      const asked = version.startsWith('6.0')
        ? params.selectGroups && 'groups'
        : params.selectHostGroups && 'hostgroups';
      result = result.map((host) => (asked ? { [asked]: [{ name: 'G' }], ...host } : host));
    }
    return reply({ result });
  });
  const plugin = await captureTypedPlugin('zabbix');
  const call = (tool, args = {}) =>
    plugin.findTool(`mcp_od_zabbix_${tool}`).handler({
      ...{ baseUrl: server.url, username: 'synthetic-user', password: 'synthetic-password-not-a-secret' },
      ...{ response_format: 'json', ...args },
    });
  const itemsOf = async (tool, args) => {
    const response = await call(tool, args);
    assert.notEqual(response.isError, true, `${tool} ${JSON.stringify(args)}: ${response.content[0].text}`);
    return response.structuredContent.items;
  };
  try {
    await fn({ call, calls, itemsOf });
  } finally {
    await server.close();
  }
}

runChecks('test_zabbix_versions', [
  [
    'no tool sends a parameter that Zabbix does not have, whatever the options',
    () =>
      withServer({}, async ({ itemsOf }) => {
        const everyKind = ['trigger', 'discovery', 'autoregistration', 'internal'].map((eventType) => ({ eventType }));
        for (const [tool, options] of Object.entries({
          host_discover: [{}, { groupFilter: 'G', templateFilter: 'T' }],
          get_metrics: [{ hostName: HOST, itemFilter: 'cpu' }],
          get_alerts: [{}, { hostFilter: HOST, actionIds: ['3'], eventIds: ['4'] }],
          get_inventory: [{}, { hostFilter: HOST, inventoryMode: 'manual' }],
          get_problems: [{}, { hostFilter: HOST, severityFilter: 'high', acknowledged: true, recent: true }],
          get_events: [...everyKind, { hostFilter: HOST, timeFrom: '6h', timeTill: 'now', acknowledged: true }],
          get_triggers: [
            {},
            { hostFilter: HOST, statusFilter: 'enabled', severityFilter: 'high', activeOnly: true, templated: true },
          ],
        })) {
          for (const args of options) {
            await itemsOf(tool, args);
          }
        }
      }),
  ],
  [
    'a host comes with its groups and its templates on every version',
    async () => {
      for (const version of ['6.0.44', '6.2.0', '6.4.21', '7.0.9', '7.2.0', '8.0.1']) {
        await withServer({ version }, async ({ itemsOf }) => {
          const [host] = await itemsOf('host_discover');
          assert.deepEqual([host.groups, host.templates], [['G'], ['T']], version);
        });
      }
    },
  ],
  [
    'a list that was asked for and did not come is an error, not an empty list',
    async () => {
      const [host] = ANSWERS['host.get'];
      const [alert] = ANSWERS['alert.get'];
      for (const [tool, method, record, list] of [
        ['host_discover', 'host.get', host, 'parentTemplates'],
        ['host_discover', 'host.get', { ...host, hostgroups: undefined }, 'hostgroups'],
        ['get_alerts', 'alert.get', alert, 'hosts'],
        ['get_problems', 'trigger.get', { triggerid: '7' }, 'hosts'],
        ['get_triggers', 'trigger.get', { triggerid: '7', status: '0', value: '0', hosts: [] }, 'items'],
        ['get_events', 'event.get', { eventid: '1', clock: '1', value: '1' }, 'hosts'],
      ]) {
        const answers = { [method]: [{ ...record, [list]: undefined }] };
        await withServer({ answers }, async ({ call }) => {
          const response = await call(tool);
          assert.equal(response.isError, true, tool);
          assert.match(response.content[0].text, new RegExp(`${method} with a record that has no ${list}$`));
        });
      }
    },
  ],
  [
    'a problem names the hosts of its trigger, and each trigger is asked for once',
    () =>
      withServer({}, async ({ itemsOf, calls }) => {
        const problems = await itemsOf('get_problems');
        assert.equal(problems.length, 3);
        for (const problem of problems) {
          assert.deepEqual(problem.hosts, [{ hostId: '1', hostname: HOST, displayName: HOST }]);
        }
        const [, asked] = calls;
        assert.deepEqual([asked.method, asked.params.triggerids], ['trigger.get', ['7', '8']]);
        calls.length = 0;
        await withServer({ answers: { 'problem.get': [] } }, async ({ itemsOf: none, calls: sent }) => {
          assert.deepEqual(await none('get_problems'), []);
          assert.equal(sent.length, 1, 'with no problem there is no trigger to ask for');
        });
      }),
  ],
  [
    'alerts are narrowed by the ids that were given',
    () =>
      withServer({}, async ({ itemsOf, calls }) => {
        await itemsOf('get_alerts', { actionIds: ['3'], eventIds: ['4', '5'] });
        const [{ params }] = calls;
        assert.deepEqual([params.actionids, params.eventids, params.filter], [['3'], ['4', '5'], undefined]);
      }),
  ],
  [
    'each kind of event is asked for by its own objects, and only for what those have',
    () =>
      withServer({}, async ({ call, itemsOf, calls }) => {
        for (const [eventType, source, objects, hosts] of [
          [undefined, 0, [0], true],
          ['trigger', 0, [0], true],
          ['discovery', 1, [1, 2], false],
          ['autoregistration', 2, [3], false],
          ['internal', 3, [0, 4, 5], true],
        ]) {
          calls.length = 0;
          await itemsOf('get_events', { eventType });
          assert.deepEqual(
            calls.map(({ params }) => [params.source, params.object, Boolean(params.selectHosts)]),
            objects.map((object) => [source, object, hosts]),
          );
          assert.equal(Boolean(calls[0].params.selectRelatedObject), eventType !== 'autoregistration', eventType);
          calls.length = 0;
          const narrowed = await call('get_events', { eventType, hostFilter: HOST });
          assert.equal(narrowed.isError === true, !hosts, eventType);
          if (!hosts) {
            assert.match(narrowed.content[0].text, /hostFilter cannot be used/);
            assert.equal(calls.length, 0);
          }
        }
      }),
  ],
  [
    'events about several objects are one list: newest first, within the limit, in the words of their source',
    async () => {
      const event = (eventid, clock, value) => ({ eventid, clock, value, hosts: [] });
      const byObject = {
        0: [event('9', '300', '1'), event('2', '100', '0')],
        1: [event('5', '200', '2')],
        2: [event('6', '200', '3'), event('10', '200', '1')],
        3: [event('1', '1', '0')],
        4: [event('4', '400', '1')],
        5: [event('3', '100', '0')],
      };
      await withServer({ answers: { 'event.get': ({ object }) => byObject[object] } }, async ({ call, itemsOf }) => {
        const seen = async (eventType, limit) =>
          (await itemsOf('get_events', { eventType, limit })).map((item) => [
            item.eventId,
            item.objectType,
            item.value,
          ]);
        assert.deepEqual(await seen('trigger'), [
          ['9', 'Trigger', 'PROBLEM'],
          ['2', 'Trigger', 'OK'],
        ]);
        assert.deepEqual(await seen('discovery'), [
          ['10', 'Discovered service', 'DOWN'],
          ['6', 'Discovered service', 'LOST'],
          ['5', 'Discovered host', 'DISCOVERED'],
        ]);
        assert.deepEqual(await seen('autoregistration'), [['1', 'Auto-registered host', null]]);
        assert.deepEqual(await seen('internal', 2), [
          ['4', 'Item', 'UNKNOWN'],
          ['9', 'Trigger', 'UNKNOWN'],
        ]);
        const { query } = (await call('get_events', { eventType: 'internal', limit: 2 })).structuredContent;
        assert.deepEqual([query.eventType, query.limitReached], ['internal', true]);
      });
    },
  ],
]);
