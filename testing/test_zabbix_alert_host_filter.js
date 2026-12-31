'use strict';

// Regression tests for mcp_od_zabbix_get_alerts and its hostFilter argument.
//
// THE DEFECT THESE GUARD: hostFilter was advertised in AlertsInputShape and never read by the
// handler. A caller asking "alerts for host X" got the 100 most recent alerts for the ENTIRE
// estate, rendered as `Retrieved N alerts from Zabbix:` with no warning and no isError. This
// server feeds a CMDB, so a wrong-but-confident answer is undetectable downstream — strictly
// worse than an error. The same block dropped `actionIds: []` / `eventIds: []` on a `.length`
// guard, so an explicitly empty ID list also widened to the whole estate.
//
// The fix has TWO halves and both are asserted here, because either alone is a trap:
//   1. hostFilter must actually SCOPE the alert.get request (it was never implemented).
//   2. A hostFilter that resolves to no host must FAIL, naming the offending value — not fall
//      back to the estate, not return empty-with-an-explanation.
// Asserting only (2) would pass against a handler that resolves nothing and always throws;
// asserting only (1) would pass against a handler that silently drops an unresolvable filter.
//
// NO NETWORK. globalThis.fetch is stubbed (plugins/src/zabbix/src/client.ts posts through it) and
// every call passes an explicit synthetic baseUrl/username/password so nothing can fall through
// to ZABBIX_BASE_URL or a real host. Every hostname, group and ID below is invented: this
// repository is public.

const assert = require('node:assert/strict');
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

const TOOL = 'mcp_od_zabbix_get_alerts';

// Synthetic fixtures. Field names are the real Zabbix ones; every value is made up.
const KNOWN_HOST = 'synthetic-app-node-01';
const KNOWN_HOST_ID = '99001';
const UNKNOWN_HOST = 'synthetic-host-that-does-not-exist';
const HOST_GET_RESULT = [{ hostid: KNOWN_HOST_ID, host: KNOWN_HOST, name: KNOWN_HOST }];
const ALERT_GET_RESULT = [
  {
    alertid: '80001',
    actionid: '4001',
    eventid: '70001',
    clock: '1700000000',
    sendto: 'oncall@example.invalid',
    subject: 'PROBLEM: synthetic subject',
    message: 'synthetic message body',
    status: '1',
    alerttype: '0',
    hosts: [{ host: KNOWN_HOST, name: KNOWN_HOST }],
    users: [{ userid: '5', name: 'synthetic-user' }],
  },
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

function jsonRpcOk(result) {
  return Response.json({ jsonrpc: '2.0', result, id: 1 });
}

// getZabbixClient caches clients in a module-level Map keyed by baseUrl:username:password, and a
// cached client keeps its session ID. Varying the baseUrl per case guarantees a fresh client so
// one case's authentication cannot mask another's request sequence.
let caseCounter = 0;
function syntheticCredentials() {
  caseCounter += 1;
  return {
    baseUrl: `http://zabbix.invalid/synthetic-case-${caseCounter}`,
    username: 'synthetic-user',
    password: 'synthetic-password',
  };
}

// Records every JSON-RPC method the handler issues, so a test can assert that alert.get was
// never reached — "it errored" and "it errored before querying" are different guarantees, and
// only the second one proves the estate was not read.
function stubZabbix(resultsByMethod) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const payload = JSON.parse(init.body);
    calls.push({ url: String(url), method: payload.method, params: payload.params });
    if (payload.method === 'apiinfo.version') {
      return jsonRpcOk('6.4.21');
    }
    if (payload.method === 'user.login') {
      return jsonRpcOk('synthetic-session-id');
    }
    if (!Object.prototype.hasOwnProperty.call(resultsByMethod, payload.method)) {
      throw new Error(`test stub: unexpected Zabbix method ${payload.method}`);
    }
    return jsonRpcOk(resultsByMethod[payload.method]);
  };
  return {
    calls,
    callsTo(method) {
      return calls.filter((call) => call.method === method);
    },
    restore() {
      globalThis.fetch = original;
    },
  };
}

async function invoke(handler, args, resultsByMethod) {
  const stub = stubZabbix(resultsByMethod);
  try {
    const response = await handler({ ...syntheticCredentials(), ...args });
    return { response, stub };
  } finally {
    stub.restore();
  }
}

function textOf(response) {
  return response?.content?.[0]?.text ?? '';
}

async function main() {
  const plugin = await captureTypedPlugin('zabbix');
  const tool = plugin.findTool(TOOL);
  assert.ok(tool, `${TOOL} must be registered`);
  const handler = tool.handler;

  await check('hostFilter is advertised in the input schema', () => {
    const parsed = tool.inputSchema.safeParse({ hostFilter: KNOWN_HOST });
    assert.ok(parsed.success, 'schema must accept hostFilter');
    assert.equal(parsed.data.hostFilter, KNOWN_HOST);
  });

  await check('a hostFilter naming a host that EXISTS scopes the alert.get query to it', async () => {
    const { response, stub } = await invoke(
      handler,
      { hostFilter: KNOWN_HOST, response_format: 'json' },
      { 'host.get': HOST_GET_RESULT, 'alert.get': ALERT_GET_RESULT },
    );

    assert.notEqual(response.isError, true, `must succeed, got: ${textOf(response)}`);

    const hostCalls = stub.callsTo('host.get');
    assert.equal(hostCalls.length, 1, 'hostFilter must be resolved via host.get');
    assert.equal(hostCalls[0].params.filter.name, KNOWN_HOST, 'host.get must look up the supplied hostFilter');

    const alertCalls = stub.callsTo('alert.get');
    assert.equal(alertCalls.length, 1, 'alert.get must be called once');
    // THE CORE ASSERTION. Without scoping the tool answers a different question than the one
    // asked and reports success. hostids is alert.get's host-scoping parameter (the same
    // top-level parameter this plugin already uses on problem.get/event.get/trigger.get).
    assert.deepEqual(
      alertCalls[0].params.hostids,
      [KNOWN_HOST_ID],
      'alert.get must be scoped to the resolved host IDs, not left estate-wide',
    );
  });

  await check('a hostFilter naming a host that does NOT exist fails, naming the value', async () => {
    const { response, stub } = await invoke(
      handler,
      { hostFilter: UNKNOWN_HOST, response_format: 'json' },
      { 'host.get': [], 'alert.get': ALERT_GET_RESULT },
    );

    assert.equal(
      response.isError,
      true,
      'an unresolvable hostFilter must be an error, not a silent estate-wide answer',
    );
    assert.ok(
      textOf(response).includes(UNKNOWN_HOST),
      `the error must name the value that did not match, got: ${textOf(response)}`,
    );
    // Erroring after fetching the estate would still leak the wrong answer into logs and cost a
    // pointless query; the filter must fail closed before alert.get is reached.
    assert.equal(
      stub.callsTo('alert.get').length,
      0,
      'alert.get must not run once the filter is known to be unresolvable',
    );
  });

  await check('an unresolvable hostFilter does not enumerate the estate in the error', async () => {
    const { response, stub } = await invoke(
      handler,
      { hostFilter: UNKNOWN_HOST, response_format: 'json' },
      { 'host.get': [], 'alert.get': ALERT_GET_RESULT },
    );
    // Naming valid values is only allowed "where cheap"; for a hostname the only source is
    // another estate-wide host.get, and this tool's errors land in CMDB logs. One lookup only.
    assert.equal(
      stub.callsTo('host.get').length,
      1,
      'must not issue a second, unbounded host.get to build a suggestion list',
    );
    assert.ok(textOf(response).length < 500, 'the error must stay readable, not dump the estate');
  });

  await check('omitting hostFilter still returns the estate-wide result (unchanged behaviour)', async () => {
    const { response, stub } = await invoke(handler, { response_format: 'json' }, { 'alert.get': ALERT_GET_RESULT });

    assert.notEqual(response.isError, true, `must succeed, got: ${textOf(response)}`);
    assert.equal(stub.callsTo('host.get').length, 0, 'no host lookup when no hostFilter was supplied');

    const alertCalls = stub.callsTo('alert.get');
    assert.equal(alertCalls.length, 1);
    assert.equal('hostids' in alertCalls[0].params, false, 'an absent hostFilter must not invent a host scope');
    // A list result's structuredContent is { items: [...] }: MCP requires an object there
    // (testing/test_structured_content_is_object.js).
    assert.equal(response.structuredContent.items.length, 1, 'the alert must still be returned');
    assert.equal(response.structuredContent.items[0].alertId, '80001');
  });

  await check('an empty actionIds array fails instead of widening to every alert', async () => {
    const { response, stub } = await invoke(
      handler,
      { actionIds: [], response_format: 'json' },
      { 'alert.get': ALERT_GET_RESULT },
    );

    assert.equal(response.isError, true, 'actionIds: [] must not be silently dropped');
    assert.match(textOf(response), /actionIds/, 'the error must name the argument that could not be applied');
    assert.equal(stub.callsTo('alert.get').length, 0, 'no estate-wide query behind an empty filter');
  });

  await check('an empty eventIds array fails instead of widening to every alert', async () => {
    const { response, stub } = await invoke(
      handler,
      { eventIds: [], response_format: 'json' },
      { 'alert.get': ALERT_GET_RESULT },
    );

    assert.equal(response.isError, true, 'eventIds: [] must not be silently dropped');
    assert.match(textOf(response), /eventIds/, 'the error must name the argument that could not be applied');
    assert.equal(stub.callsTo('alert.get').length, 0, 'no estate-wide query behind an empty filter');
  });

  await check('a populated actionIds still reaches the request', async () => {
    const { response, stub } = await invoke(
      handler,
      { actionIds: ['4001'], response_format: 'json' },
      { 'alert.get': ALERT_GET_RESULT },
    );

    assert.notEqual(response.isError, true, `must succeed, got: ${textOf(response)}`);
    const alertCalls = stub.callsTo('alert.get');
    assert.equal(alertCalls.length, 1);
    // Deliberately asserts only that the ID reaches the request, not WHERE it sits. Whether
    // actionids belongs at the top level or under `filter` is a separate, unverified question
    // that cannot be settled without a live Zabbix; pinning the position here would cement one
    // answer. This assertion survives either resolution.
    assert.ok(
      JSON.stringify(alertCalls[0].params).includes('4001'),
      'a supplied actionIds must be carried into the alert.get request',
    );
  });

  await check('hostFilter and actionIds compose rather than one silencing the other', async () => {
    const { response, stub } = await invoke(
      handler,
      { hostFilter: KNOWN_HOST, actionIds: ['4001'], response_format: 'json' },
      { 'host.get': HOST_GET_RESULT, 'alert.get': ALERT_GET_RESULT },
    );

    assert.notEqual(response.isError, true, `must succeed, got: ${textOf(response)}`);
    const params = stub.callsTo('alert.get')[0].params;
    assert.deepEqual(params.hostids, [KNOWN_HOST_ID], 'host scope must survive alongside actionIds');
    assert.ok(JSON.stringify(params).includes('4001'), 'actionIds must survive alongside hostFilter');
  });

  if (failures > 0) {
    console.error(`FAIL test_zabbix_alert_host_filter (${failures} assertion(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_zabbix_alert_host_filter');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
