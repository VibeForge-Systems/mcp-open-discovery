'use strict';

// A filter the caller supplied must never be silently dropped.
//
// mcp_od_zabbix_host_discover used to resolve groupFilter to a group id and, when the lookup
// matched nothing, simply carry on with an empty filter. Zabbix reads an empty filter as "no
// filtering", so a caller who asked "which hosts are in group X" received the first 100 hosts in
// the estate, stamped `Successfully discovered 100 hosts from Zabbix`. templateFilter was worse:
// declared in the input schema and never read at all, so ANY value returned the whole estate and
// reported success. This server feeds a CMDB, where a wrong-but-confident answer is undetectable
// downstream — there is no error flag, no warning, and the host list looks entirely plausible.
//
// These tests drive the REAL registered handler from the built plugin. The only seam Zabbix can be
// faked at is global.fetch (client.ts builds its own fetch-based client with no injection point),
// so fetch is stubbed and dispatches on the JSON-RPC method. NOTHING here touches a network: every
// stub is local and an unexpected method is a test failure, not a request.
//
// FIXTURES ARE SYNTHETIC. This repository is public; no real host, group, template or URL appears
// below. The `.invalid` TLD is reserved by RFC 2606 and can never resolve, so even a stub that
// leaked would fail closed.

const assert = require('node:assert/strict');
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

const SESSION = 'synthetic-session-id';
const CREDENTIALS = { username: 'synthetic-user', password: 'synthetic-password' };

// Synthetic estate: what an unfiltered host.get would return. If a filter is dropped, THIS is what
// comes back, which is the whole point — it looks like a perfectly good answer.
const ESTATE = [
  { hostid: '2001', host: 'synthetic-host-alpha', name: 'Synthetic Host Alpha', status: '0', available: '1' },
  { hostid: '2002', host: 'synthetic-host-beta', name: 'Synthetic Host Beta', status: '0', available: '1' },
  { hostid: '2003', host: 'synthetic-host-gamma', name: 'Synthetic Host Gamma', status: '0', available: '0' },
].map((host) => ({ ...host, hostgroups: [], parentTemplates: [], interfaces: [], tags: [] }));
const IN_GROUP = [ESTATE[0]];
const ALL_GROUPS = [
  { groupid: '1001', name: 'Synthetic Group One' },
  { groupid: '1002', name: 'Synthetic Group Two' },
];

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

/**
 * Replaces global.fetch with a local JSON-RPC responder. `handlers` maps a Zabbix method to a
 * function of (params) returning the `result` payload; returning HTTP_FAILURE simulates a
 * non-200. user.login is answered automatically so each case starts unauthenticated.
 */
const HTTP_FAILURE = Symbol('http failure');

function stubZabbix(handlers) {
  const calls = [];
  const previous = global.fetch;
  global.fetch = async (url, init) => {
    const payload = JSON.parse(init.body);
    calls.push({ url: String(url), method: payload.method, params: payload.params });
    if (payload.method === 'apiinfo.version') {
      return jsonResponse(payload.id, '6.4.21');
    }
    if (payload.method === 'user.login') {
      return jsonResponse(payload.id, SESSION);
    }
    const handler = handlers[payload.method];
    if (!handler) {
      throw new Error(`unexpected Zabbix call in test: ${payload.method}`);
    }
    const result = handler(payload.params ?? {});
    if (result === HTTP_FAILURE) {
      return Response.json({}, { status: 503 });
    }
    return jsonResponse(payload.id, result);
  };
  return {
    calls,
    callsTo: (method) => calls.filter((call) => call.method === method),
    restore: () => {
      global.fetch = previous;
    },
  };
}

function jsonResponse(id, result) {
  return Response.json({ jsonrpc: '2.0', id, result });
}

// getZabbixClient memoises clients by `baseUrl:username:password`, so every case needs its own
// synthetic baseUrl — a shared one would reuse a cached session and skip the login leg.
let caseCounter = 0;
function nextBaseUrl() {
  caseCounter += 1;
  return `http://zabbix-fixture.invalid/case-${caseCounter}`;
}

async function hostDiscover(handlers, args) {
  const plugin = await captureTypedPlugin('zabbix');
  const tool = plugin.findTool('mcp_od_zabbix_host_discover');
  assert.ok(tool, 'mcp_od_zabbix_host_discover must be registered');
  const zabbix = stubZabbix(handlers);
  try {
    const response = await tool.handler({
      ...CREDENTIALS,
      baseUrl: nextBaseUrl(),
      response_format: 'json',
      ...args,
    });
    return { response, zabbix };
  } finally {
    zabbix.restore();
  }
}

function textOf(response) {
  return response.content.map((entry) => entry.text).join('\n');
}

// --- groupFilter --------------------------------------------------------------------------------

async function testUnresolvableGroupFails() {
  await check('an unknown group FAILS instead of returning the whole estate', async () => {
    const { response, zabbix } = await hostDiscover(
      {
        'hostgroup.get': (params) => (params.filter ? [] : ALL_GROUPS),
        'host.get': () => ESTATE,
      },
      { groupFilter: 'Synthetic Group Missing' },
    );

    assert.equal(response.isError, true, 'the response must be flagged as an error');
    const text = textOf(response);
    assert.match(text, /Synthetic Group Missing/, 'the error must name the value that did not match');
    assert.match(text, /not found/i);
    assert.doesNotMatch(text, /Successfully discovered/, 'a miss must never be reported as success');
    // The estate must not leak into the answer in any form.
    for (const host of ESTATE) {
      assert.ok(!text.includes(host.host), `no host from the estate may appear: ${host.host}`);
    }
    assert.equal(zabbix.callsTo('host.get').length, 0, 'an unresolvable filter must not query hosts at all');
  });

  await check('the error names the groups that DO exist', async () => {
    const { response } = await hostDiscover(
      {
        'hostgroup.get': (params) => (params.filter ? [] : ALL_GROUPS),
        'host.get': () => ESTATE,
      },
      { groupFilter: 'synthetic group one' },
    );

    const text = textOf(response);
    assert.match(text, /Synthetic Group One/, 'a case mismatch is the likeliest cause, so show the real names');
    assert.match(text, /Synthetic Group Two/);
    assert.equal(response.structuredContent.error, text, 'the structured error must carry the same message');
  });

  await check('a failing suggestion lookup still yields the not-found error', async () => {
    // The enumeration is a convenience. If it breaks, the caller must still learn that their group
    // did not resolve — a diagnostic must never be able to replace the diagnosis.
    let seen = 0;
    const { response } = await hostDiscover(
      {
        'hostgroup.get': () => {
          seen += 1;
          return seen === 1 ? [] : HTTP_FAILURE;
        },
        'host.get': () => ESTATE,
      },
      { groupFilter: 'Synthetic Group Missing' },
    );

    assert.equal(response.isError, true);
    const text = textOf(response);
    assert.match(text, /Synthetic Group Missing/, 'the not-found error must survive');
    assert.doesNotMatch(text, /503/, 'the suggestion failure must not become the reported error');
  });

  await check('a resolved group is applied as a top-level groupids restriction', async () => {
    const { response, zabbix } = await hostDiscover(
      {
        'hostgroup.get': () => [ALL_GROUPS[0]],
        'host.get': () => IN_GROUP,
      },
      { groupFilter: 'Synthetic Group One' },
    );

    assert.notEqual(response.isError, true, 'a group that resolves must succeed');
    const [hostCall] = zabbix.callsTo('host.get');
    assert.ok(hostCall, 'hosts must actually be queried');
    assert.equal(hostCall.params.groupids, '1001', 'the resolved group id must reach host.get');
    // groupids used to be nested inside `filter`, which Zabbix applies only to columns of the host
    // object; it is not one, so the restriction was dropped and the estate came back anyway.
    assert.ok(
      !hostCall.params.filter || hostCall.params.filter.groupids === undefined,
      'groupids belongs at the top level of host.get, not inside filter',
    );
    // A list result's structuredContent is { items: [...] }: MCP requires an object there
    // (testing/test_structured_content_is_object.js).
    assert.equal(response.structuredContent.items.length, 1);
  });
}

// --- templateFilter -----------------------------------------------------------------------------

async function testTemplateFilterIsWiredUp() {
  await check('an unknown template FAILS instead of returning the whole estate', async () => {
    const { response, zabbix } = await hostDiscover(
      {
        'template.get': () => [],
        'host.get': () => ESTATE,
      },
      { templateFilter: 'Synthetic Template Missing' },
    );

    assert.equal(response.isError, true, 'the response must be flagged as an error');
    const text = textOf(response);
    assert.match(text, /Synthetic Template Missing/, 'the error must name the value that did not match');
    assert.doesNotMatch(text, /Successfully discovered/);
    assert.equal(zabbix.callsTo('host.get').length, 0, 'an unresolvable filter must not query hosts at all');
  });

  await check('a resolved template is applied as a top-level templateids restriction', async () => {
    // The original handler never read templateFilter at all: it was declared in the input schema
    // and dropped on the floor, so even a template that exists returned every host and said so.
    const { response, zabbix } = await hostDiscover(
      {
        'template.get': (params) => {
          assert.equal(params.filter.host, 'Synthetic Template One', 'templates match on their technical name');
          return [{ templateid: '3001', host: 'Synthetic Template One' }];
        },
        'host.get': () => IN_GROUP,
      },
      { templateFilter: 'Synthetic Template One' },
    );

    assert.notEqual(response.isError, true, 'a template that resolves must succeed');
    const [hostCall] = zabbix.callsTo('host.get');
    assert.ok(hostCall, 'hosts must actually be queried');
    assert.equal(hostCall.params.templateids, '3001', 'the resolved template id must reach host.get');
    assert.equal(response.structuredContent.items.length, 1);
  });

  await check('both filters resolve and are applied together', async () => {
    const { response, zabbix } = await hostDiscover(
      {
        'hostgroup.get': () => [ALL_GROUPS[0]],
        'template.get': () => [{ templateid: '3001', host: 'Synthetic Template One' }],
        'host.get': () => IN_GROUP,
      },
      { groupFilter: 'Synthetic Group One', templateFilter: 'Synthetic Template One' },
    );

    assert.notEqual(response.isError, true);
    const [hostCall] = zabbix.callsTo('host.get');
    assert.equal(hostCall.params.groupids, '1001');
    assert.equal(hostCall.params.templateids, '3001');
  });
}

// --- the absent-filter case, which must stay legitimate -----------------------------------------

async function testUnfilteredDiscoveryStillWorks() {
  await check('discovery with NO filters is not an error', async () => {
    // Only a filter the caller SUPPLIED and that did not resolve may fail. An unfiltered
    // discovery is a valid request and must keep returning the estate.
    const { response, zabbix } = await hostDiscover({ 'host.get': () => ESTATE }, {});

    assert.notEqual(response.isError, true, 'an absent filter must never be an error');
    assert.equal(response.structuredContent.items.length, ESTATE.length);
    const [hostCall] = zabbix.callsTo('host.get');
    assert.equal(hostCall.params.groupids, undefined);
    assert.equal(hostCall.params.templateids, undefined);
    assert.equal(zabbix.callsTo('hostgroup.get').length, 0, 'no group lookup should happen without a groupFilter');
    assert.equal(zabbix.callsTo('template.get').length, 0, 'no template lookup should happen without a templateFilter');
  });

  await check('an empty-string filter is treated as absent, not as a miss', async () => {
    const { response } = await hostDiscover({ 'host.get': () => ESTATE }, { groupFilter: '', templateFilter: '' });
    assert.notEqual(response.isError, true);
    assert.equal(response.structuredContent.items.length, ESTATE.length);
  });
}

async function main() {
  await testUnresolvableGroupFails();
  await testTemplateFilterIsWiredUp();
  await testUnfilteredDiscoveryStillWorks();

  if (failures > 0) {
    console.error(`FAIL test_zabbix_filter_resolution (${failures} assertion(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_zabbix_filter_resolution');
}

main().catch((error) => {
  console.error(`FAIL test_zabbix_filter_resolution: ${error.stack || error.message}`);
  process.exit(1);
});
