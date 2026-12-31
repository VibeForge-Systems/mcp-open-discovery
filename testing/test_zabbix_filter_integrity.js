'use strict';

// A filter the caller supplied must never be silently DROPPED.
//
// mcp_od_zabbix_get_problems resolved `hostFilter` to host IDs with host.get and then applied
// them under `if (hosts.length)` with no else. When the filter matched nothing, `options.hostids`
// was never set and problem.get ran with NO host restriction — so "problems on host X" came back
// as EVERY active problem in the estate, capped only by `limit`, rendered as
// `Active problems (N problems):` with resultType 'complete' and no isError. The payload said
// nothing about the filter having been requested and discarded. This server feeds a CMDB, so that
// wrong-but-confident answer is undetectable downstream; the fix is to FAIL, naming the value.
//
// WHAT THIS SUITE INSISTS ON, because weaker versions of it would pass against the old code:
//   1. It drives the REAL registered handler — the zabbix plugin's own createPlugin() against a
//      real McpServer, called through a real Client over InMemoryTransport. No reimplementation,
//      and the zod schema (including the response_format default) is in the path.
//   2. It asserts isError === true AND that the offending value appears in the message. Asserting
//      "zero problems returned" would also pass against the old estate-wide behaviour whenever the
//      fixture happens to hold no problems.
//   3. It asserts problem.get was NEVER CALLED on the unresolvable path. That is the real defect —
//      not the shape of the reply but the fact that a different question got asked upstream.
//   4. It runs against BOTH built bundles: dist-ts/plugins/... (what the test harness loads) and
//      plugins/src/zabbix/dist (what the runtime loads). Either one can be stale; a fix that
//      reached only one of them is not a fix. Run `npm run build` first.
//
// NO NETWORK. globalThis.fetch is replaced with a synthetic Zabbix JSON-RPC endpoint that also
// records every method called. Every host name, group name and identifier below is invented —
// this repository is public.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

const REPO = path.resolve(__dirname, '..');

// The two places a built copy of this plugin lives. Both are loaded and both must behave.
const BUNDLES = [
  ['dist-ts (harness path)', path.join(REPO, 'dist-ts', 'plugins', 'src', 'zabbix', 'src', 'index.js')],
  ['plugins dist (runtime path)', path.join(REPO, 'plugins', 'src', 'zabbix', 'dist', 'index.js')],
];

// --- Synthetic estate --------------------------------------------------------------------------
// Two hosts, one of which the caller will ask about by a name that does not exist.
const KNOWN_HOST = 'synthetic-host-alpha';
const GHOST_HOST = 'synthetic-host-nonexistent';
const HOSTS = {
  [KNOWN_HOST]: { hostid: '90001', host: 'synthetic-host-alpha', name: KNOWN_HOST },
  'synthetic-host-beta': { hostid: '90002', host: 'synthetic-host-beta', name: 'synthetic-host-beta' },
};

// Problems on BOTH hosts, so an unrestricted problem.get is loudly distinguishable from a
// restricted one: the estate-wide answer carries synthetic-host-beta's problem too.
const PROBLEMS = [
  {
    eventid: '70001',
    objectid: '80001',
    clock: '1750000000',
    name: 'Synthetic: agent unreachable',
    severity: '4',
    acknowledged: '0',
    hosts: [HOSTS[KNOWN_HOST]],
    acknowledges: [],
  },
  {
    eventid: '70002',
    objectid: '80002',
    clock: '1750000100',
    name: 'Synthetic: disk space low',
    severity: '2',
    acknowledged: '0',
    hosts: [HOSTS['synthetic-host-beta']],
    acknowledges: [],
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

/**
 * A stand-in Zabbix server. Answers the login and host.get/problem.get from the fixtures above and
 * records the calls, so a test can assert on what the tool ASKED as well as what it returned.
 */
function installFetchStub() {
  const calls = [];
  const original = globalThis.fetch;

  globalThis.fetch = async (_url, init) => {
    const payload = JSON.parse(init.body);
    calls.push({ method: payload.method, params: payload.params });

    const reply = (result) => Response.json({ jsonrpc: '2.0', id: payload.id, result });

    switch (payload.method) {
      case 'apiinfo.version':
        return reply('6.4.21');
      case 'user.login':
        return reply('synthetic-session-id');
      case 'host.get': {
        // Zabbix `filter` is an EXACT match; the tool filters on the visible `name`.
        const wanted = payload.params?.filter?.name;
        const host = typeof wanted === 'string' ? HOSTS[wanted] : undefined;
        return reply(host ? [{ hostid: host.hostid }] : []);
      }
      case 'problem.get': {
        const hostids = payload.params?.hostids;
        if (!Array.isArray(hostids)) {
          return reply(PROBLEMS); // unrestricted: the whole estate
        }
        const wanted = new Set(hostids.map(String));
        return reply(PROBLEMS.filter((p) => p.hosts.some((h) => wanted.has(String(h.hostid)))));
      }
      default:
        return reply([]);
    }
  };

  return {
    calls,
    methods: () => calls.map((c) => c.method),
    restore() {
      globalThis.fetch = original;
    },
  };
}

/** Registers the plugin's real tools on a real server and returns a connected real client. */
async function connectPlugin(entry) {
  const plugin = require(entry);
  assert.equal(typeof plugin.createPlugin, 'function', `${entry} must export createPlugin()`);

  const server = new McpServer({ name: 'zabbix-filter-probe', version: '1.0.0' }, { capabilities: { tools: {} } });
  await plugin.createPlugin(server);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'zabbix-filter-client', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  return {
    server,
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

// Credentials are passed as arguments so no ZABBIX_* env var is read and no real endpoint is
// named. A per-case baseUrl keeps the client cache (keyed on baseUrl:username:password) from
// carrying a session between cases.
function credentials(caseId) {
  return {
    baseUrl: `http://zabbix.invalid/${caseId}`,
    username: 'synthetic-user',
    password: 'synthetic-password',
  };
}

async function runBundle(label, entry) {
  const stub = installFetchStub();
  const { client, close } = await connectPlugin(entry);

  try {
    // --- 1. The defect: an unresolvable hostFilter must FAIL -----------------------------------
    const before = stub.calls.length;
    const unresolved = await client.callTool({
      name: 'mcp_od_zabbix_get_problems',
      arguments: { ...credentials('unresolved'), hostFilter: GHOST_HOST },
    });
    // apiinfo.version and user.login are bookkeeping — the client authenticates lazily on its first
    // request. What the tool ASKED about the estate is everything after that.
    const asked = stub
      .methods()
      .slice(before)
      .filter((m) => m !== 'apiinfo.version' && m !== 'user.login');

    await check(`${label}: unresolvable hostFilter returns isError`, () => {
      assert.equal(
        unresolved.isError,
        true,
        `a hostFilter that resolved to no host must fail, not be dropped — got: ` +
          `${unresolved.content[0].text.slice(0, 60).replace(/\n/g, ' ')}`,
      );
    });

    await check(`${label}: the error names the value that did not match`, () => {
      const text = unresolved.content[0].text;
      assert.match(
        text,
        new RegExp(GHOST_HOST),
        'the caller cannot act on an error that does not name the offending value',
      );
      // buildErrorResponse attaches structuredContent regardless of response_format, so a
      // structured consumer sees the failure too and cannot mistake it for an empty estate.
      assert.equal(unresolved.structuredContent?.error, text, 'the error must also reach structured consumers');
    });

    await check(`${label}: problem.get is never reached with the filter dropped`, () => {
      // The heart of it. Even a caller that ignores isError must not be able to receive an
      // estate-wide answer to a host-scoped question.
      assert.deepEqual(asked, ['host.get'], `only the host lookup may run; got ${JSON.stringify(asked)}`);
    });

    await check(`${label}: no other host's problems leak into the failure`, () => {
      const text = unresolved.content[0].text;
      assert.doesNotMatch(
        text,
        /synthetic-host-beta/,
        'an unrelated host appearing in the reply means the estate was queried anyway',
      );
      assert.doesNotMatch(text, /Active problems/, 'a dropped filter must not be reported as a successful listing');
    });

    // --- 2. The happy path must still work, and must still be restricted ------------------------
    // These calls use the default markdown format on purpose: this tool's success payload is an
    // ARRAY, and the SDK's CallToolResult schema requires structuredContent to be a record, so a
    // real client rejects the json rendering before a test could look at it. That is a separate,
    // pre-existing wire problem; asserting on the markdown keeps this suite about the filter.
    const resolvedBefore = stub.calls.length;
    const resolved = await client.callTool({
      name: 'mcp_od_zabbix_get_problems',
      arguments: { ...credentials('resolved'), hostFilter: KNOWN_HOST },
    });
    const resolvedCalls = stub.calls.slice(resolvedBefore);

    await check(`${label}: a hostFilter that resolves still returns that host's problems`, () => {
      assert.notEqual(resolved.isError, true, `unexpected error: ${resolved.content[0].text}`);
      const text = resolved.content[0].text;
      assert.match(text, /Active problems \(1 problems\)/, `got: ${text.slice(0, 80)}`);
      assert.match(text, /"eventId": "70001"/);
      assert.doesNotMatch(text, /70002/, "the other host's problem must not appear");
    });

    await check(`${label}: the resolved filter is actually applied to problem.get`, () => {
      const problemCall = resolvedCalls.find((c) => c.method === 'problem.get');
      assert.ok(problemCall, 'problem.get must run on the happy path');
      assert.deepEqual(problemCall.params.hostids, ['90001'], 'the resolved host IDs must restrict the query');
    });

    // --- 3. No filter at all is a different question, and stays legal ---------------------------
    const unfilteredBefore = stub.calls.length;
    const unfiltered = await client.callTool({
      name: 'mcp_od_zabbix_get_problems',
      arguments: { ...credentials('unfiltered') },
    });
    const unfilteredCalls = stub.calls.slice(unfilteredBefore);

    await check(`${label}: omitting hostFilter still returns the whole estate`, () => {
      // Asking about everything is a legitimate question. The fix must reject an UNRESOLVABLE
      // filter, not the absence of one — otherwise it would break every unfiltered caller.
      assert.notEqual(unfiltered.isError, true, `unexpected error: ${unfiltered.content[0].text}`);
      assert.match(unfiltered.content[0].text, /Active problems \(2 problems\)/);
      const problemCall = unfilteredCalls.find((c) => c.method === 'problem.get');
      assert.ok(
        problemCall && !('hostids' in problemCall.params),
        'with no filter supplied there is nothing to restrict',
      );
    });

    // --- 4. An empty-string hostFilter is "no filter", per the existing guard --------------------
    const emptyBefore = stub.calls.length;
    const empty = await client.callTool({
      name: 'mcp_od_zabbix_get_problems',
      arguments: { ...credentials('empty'), hostFilter: '' },
    });

    await check(`${label}: an empty hostFilter is treated as absent, not as unresolvable`, () => {
      assert.notEqual(empty.isError, true, `unexpected error: ${empty.content[0].text}`);
      const calls = stub.calls.slice(emptyBefore);
      assert.ok(
        !calls.some((c) => c.method === 'host.get'),
        'an empty string was never a filter and must not trigger a lookup',
      );
    });
  } finally {
    await close();
    stub.restore();
  }
}

async function main() {
  for (const [label, entry] of BUNDLES) {
    if (!fs.existsSync(entry)) {
      failures += 1;
      console.error(`  FAIL ${label}: build output missing at ${entry}. Run: npm run build`);
      continue;
    }
    await runBundle(label, entry);
  }

  if (failures > 0) {
    console.error(`FAIL test_zabbix_filter_integrity (${failures} assertion(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_zabbix_filter_integrity');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
