'use strict';

// The Proxmox tools put two caller-supplied values into Proxmox API paths: `node` and `vmid`. This
// suite pins that each one is checked against the format the Proxmox VE API itself declares for
// it, and that a tool only ever requests the one endpoint it exists to read.
//
//   node  pve-node: letters, digits and hyphens, with neither the first nor the last character a
//         hyphen (pve-common, PVE::JSONSchema::pve_verify_node_name). At most 63 characters: a
//         node name is the host's name, and a DNS label is at most 63.
//   vmid  pve-vmid: an integer from 100 to 999999999 (the pve-vmid standard option), written in
//         decimal digits with no leading zero (pve_verify_vmid). These tools take it as a string.
//
// What is checked, at each layer a value passes through:
//   1. Every tool's input schema refuses a value outside the format and accepts one inside it.
//   2. Every handler, called DIRECTLY so the schema is not in the way, refuses the same values with
//      an isError result and makes no HTTP request at all, not even the ticket login.
//   3. A real MCP client calling through the SDK gets an isError result naming the field.
//   4. proxmoxApiRequest refuses an endpoint that is not a canonical /api2/json path, before it
//      reads a credential or opens a connection.
//   5. The path builder encodes every segment it is given.
//   6. Valid values still reach exactly the endpoint each tool documents, in both auth modes.
//
// No network. node:https.request is replaced by a recorder before the plugin loads, and the
// credential host is under .invalid. Built output is read from dist-ts (npm run build:ts).

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const PLUGIN_DIST = path.join(REPO, 'dist-ts', 'plugins', 'src', 'proxmox', 'src');

// creds-crypto reads DATA_DIR when it loads, so both are set before anything requires the plugin.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-proxmox-paths-'));
process.env.DATA_DIR = dataDir;
process.env.MCP_CREDS_KEY = crypto.randomBytes(32).toString('base64');

// --- HTTP recorder ------------------------------------------------------------------------------

const TICKET_PATH = '/api2/json/access/ticket';
const HOST = 'pve.invalid';

const requests = [];
const realRequest = https.request;
https.request = function recordRequest(options, onResponse) {
  const record = {
    method: options.method,
    hostname: options.hostname,
    port: String(options.port),
    path: options.path,
  };
  requests.push(record);
  const request = new EventEmitter();
  request.write = () => true;
  request.end = () => {
    setImmediate(() => {
      const response = new EventEmitter();
      response.statusCode = 200;
      onResponse(response);
      const body =
        record.path === TICKET_PATH
          ? { data: { ticket: 'PVE:test', CSRFPreventionToken: 'csrf' } }
          : // One node, guest or configuration is an object, and everything else a list.
            { data: /\/(status|config|current)$/.test(record.path) ? { status: 'running' } : [] };
      response.emit('data', Buffer.from(JSON.stringify(body)));
      response.emit('end');
    });
  };
  return request;
};

function describeRequests(list) {
  return list.length === 0 ? 'none' : list.map((r) => `${r.method} ${r.hostname}:${r.port}${r.path}`).join(', ');
}

// --- Credentials: one token, one ticket ----------------------------------------------------------

const { encryptWith, getCredsKey } = require(path.join(PLUGIN_DIST, 'creds-crypto.js'));
const encrypt = (text) => encryptWith(text, getCredsKey());
fs.writeFileSync(
  path.join(dataDir, 'mcp_creds_store.json'),
  JSON.stringify({
    'proxmox-token': {
      type: 'apiKey',
      username: 'auditor@pve!readonly',
      apiKey: encrypt('token-secret'),
      url: `https://${HOST}:8006`,
    },
    'proxmox-ticket': {
      type: 'password',
      username: 'auditor',
      password: encrypt('password'),
      realm: 'pve',
      url: `https://${HOST}:8006`,
    },
  }),
);

const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');
const client = require(path.join(PLUGIN_DIST, 'client.js'));

// --- The tools and the endpoint each one reads, for node pve1 and vmid 610 -----------------------

const GOOD_NODE = 'pve1';
const GOOD_VMID = '610';

// [tool, extra arguments, endpoint]
const NODE_CALLS = [
  ['mcp_od_proxmox_get_node_details', {}, '/api2/json/nodes/pve1/status'],
  ['mcp_od_proxmox_list_vms', {}, '/api2/json/nodes/pve1/qemu'],
  ['mcp_od_proxmox_list_containers', {}, '/api2/json/nodes/pve1/lxc'],
  ['mcp_od_proxmox_list_storage', {}, '/api2/json/nodes/pve1/storage'],
  ['mcp_od_proxmox_list_networks', {}, '/api2/json/nodes/pve1/network'],
  ['mcp_od_proxmox_get_metrics', {}, '/api2/json/nodes/pve1/status'],
  ['mcp_od_proxmox_get_vm_details', { vmid: GOOD_VMID }, '/api2/json/nodes/pve1/qemu/610/config'],
  ['mcp_od_proxmox_get_container_details', { vmid: GOOD_VMID }, '/api2/json/nodes/pve1/lxc/610/config'],
  ['mcp_od_proxmox_get_metrics', { vmid: GOOD_VMID }, '/api2/json/nodes/pve1/qemu/610/status/current'],
];

const VMID_CALLS = NODE_CALLS.filter(([, extra]) => 'vmid' in extra);

const NO_ARGUMENT_CALLS = [
  ['mcp_od_proxmox_list_nodes', '/api2/json/nodes'],
  ['mcp_od_proxmox_cluster_resources', '/api2/json/cluster/resources'],
];

// Values that are not Proxmox node names: path separators, dot segments, percent-encoded dots and
// separators, query and fragment delimiters, whitespace, and the edges of the grammar itself.
const BAD_NODES = [
  '../../access/users',
  'pve1/../..',
  '%2e%2e',
  '%2E%2E/%2e%2e/access/users',
  '..',
  '.',
  'pve1/status',
  'pve1?x=1',
  'pve1#x',
  'pve1\\..\\..',
  'pve1%2F..%2F..',
  ' pve1',
  'pve1\n',
  '',
  '-pve1',
  'pve1-',
  'pve1.example.com',
  'pve_1',
  'a'.repeat(64),
];

const GOOD_NODES = ['pve1', 'node-a', 'PVE-01', 'a', '7', 'a'.repeat(63)];

const BAD_VMIDS = [
  '100/../../nodes',
  '../../../access/users',
  '%2e%2e',
  '610/..',
  '610?x=1',
  '610#x',
  '99',
  '0',
  '1000000000',
  '0610',
  '1e3',
  '610.0',
  ' 610',
  '610 ',
  '-610',
  '',
  '610\n',
  '0x262',
];

const GOOD_VMIDS = ['100', '610', '999999999'];

// --- Harness --------------------------------------------------------------------------------------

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

function show(value) {
  return JSON.stringify(value);
}

function resultText(result) {
  return (result?.content ?? []).map((part) => part.text ?? '').join('\n');
}

/** Run fn and return the requests it made. */
async function recording(fn) {
  // Every call here starts without a ticket, so a login that should not happen would show.
  client.clearTicketCache();
  const start = requests.length;
  const value = await fn();
  return { value, made: requests.slice(start) };
}

// --- 1. Input schemas -----------------------------------------------------------------------------

async function testSchemas(plugin) {
  for (const [name, extra] of NODE_CALLS) {
    const tool = plugin.findTool(name);
    await check(`${name} ${show(extra)}: the schema refuses every value that is not a node name`, () => {
      for (const node of BAD_NODES) {
        const parsed = tool.inputSchema.safeParse({ node, ...extra });
        assert.equal(parsed.success, false, `node ${show(node)} was accepted`);
      }
    });
    await check(`${name} ${show(extra)}: the schema accepts valid node names`, () => {
      for (const node of GOOD_NODES) {
        const parsed = tool.inputSchema.safeParse({ node, ...extra });
        assert.ok(parsed.success, `node ${show(node)} was refused: ${show(parsed.error?.issues)}`);
      }
    });
  }

  for (const [name, extra] of VMID_CALLS) {
    const tool = plugin.findTool(name);
    await check(`${name}: the schema refuses every value that is not a VMID`, () => {
      for (const vmid of BAD_VMIDS) {
        const parsed = tool.inputSchema.safeParse({ ...extra, node: GOOD_NODE, vmid });
        assert.equal(parsed.success, false, `vmid ${show(vmid)} was accepted`);
      }
    });
    await check(`${name}: the schema accepts VMIDs across the Proxmox range`, () => {
      for (const vmid of GOOD_VMIDS) {
        const parsed = tool.inputSchema.safeParse({ ...extra, node: GOOD_NODE, vmid });
        assert.ok(parsed.success, `vmid ${show(vmid)} was refused: ${show(parsed.error?.issues)}`);
      }
    });
  }

  await check('get_metrics: vmid stays optional', () => {
    const parsed = plugin.findTool('mcp_od_proxmox_get_metrics').inputSchema.safeParse({ node: GOOD_NODE });
    assert.ok(parsed.success, show(parsed.error?.issues));
  });
}

// --- 2. Handlers, called directly -----------------------------------------------------------------

async function expectRefusedWithoutRequest(tool, args, field, credsId) {
  const { value: result, made } = await recording(() =>
    tool.handler({ creds_id: credsId, response_format: 'json', ...args }),
  );
  assert.equal(made.length, 0, `${field} ${show(args[field])} led to requests: ${describeRequests(made)}`);
  assert.equal(result?.isError, true, `${field} ${show(args[field])} did not return an isError result`);
  assert.match(resultText(result), new RegExp(`\\b${field}\\b`), `the error must name ${field}`);
}

async function testHandlersRefuseWithoutRequesting(plugin) {
  for (const [name, extra] of NODE_CALLS) {
    const tool = plugin.findTool(name);
    await check(
      `${name} ${show(extra)}: a value that is not a node name is refused, and nothing is requested`,
      async () => {
        for (const node of [...BAD_NODES, ['pve1', '..'], { toString: () => '../..' }, null, 7]) {
          await expectRefusedWithoutRequest(tool, { ...extra, node }, 'node', 'proxmox-token');
        }
      },
    );
    await check(`${name} ${show(extra)}: with ticket auth, not even the login is sent`, async () => {
      for (const node of BAD_NODES.slice(0, 5)) {
        await expectRefusedWithoutRequest(tool, { ...extra, node }, 'node', 'proxmox-ticket');
      }
    });
  }

  for (const [name, extra] of VMID_CALLS) {
    const tool = plugin.findTool(name);
    await check(`${name}: a value that is not a VMID is refused, and nothing is requested`, async () => {
      for (const vmid of [...BAD_VMIDS, ['610', '..'], 610.5, null]) {
        await expectRefusedWithoutRequest(tool, { ...extra, node: GOOD_NODE, vmid }, 'vmid', 'proxmox-token');
      }
    });
    await check(`${name}: with ticket auth, not even the login is sent`, async () => {
      for (const vmid of BAD_VMIDS.slice(0, 5)) {
        await expectRefusedWithoutRequest(tool, { ...extra, node: GOOD_NODE, vmid }, 'vmid', 'proxmox-ticket');
      }
    });
  }
}

// --- 3. Through a real MCP client -----------------------------------------------------------------

async function testThroughTheSdk() {
  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  const { createPlugin } = require(path.join(PLUGIN_DIST, 'index.js'));

  const server = new McpServer({ name: 'proxmox-path-segments', version: '1.0.0' }, { capabilities: { tools: {} } });
  await createPlugin(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: 'proxmox-path-segments-client', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);

  try {
    const cases = [
      ['mcp_od_proxmox_get_node_details', { node: '../../access/users' }, 'node'],
      ['mcp_od_proxmox_list_vms', { node: '%2e%2e' }, 'node'],
      ['mcp_od_proxmox_list_storage', { node: 'pve1/../..' }, 'node'],
      ['mcp_od_proxmox_get_vm_details', { node: GOOD_NODE, vmid: '100/../../nodes' }, 'vmid'],
      ['mcp_od_proxmox_get_metrics', { node: GOOD_NODE, vmid: '%2e%2e' }, 'vmid'],
    ];
    for (const [name, args, field] of cases) {
      await check(`over MCP, ${name} ${show(args)} is an isError result naming ${field}`, async () => {
        const { value: result, made } = await recording(() =>
          mcp.callTool({ name, arguments: { creds_id: 'proxmox-token', ...args } }),
        );
        assert.equal(made.length, 0, `requests were made: ${describeRequests(made)}`);
        assert.equal(result.isError, true, `expected isError, got ${show(result).slice(0, 300)}`);
        assert.match(resultText(result), new RegExp(`\\b${field}\\b`));
      });
    }

    await check('over MCP, a valid call still succeeds and reads only its own endpoint', async () => {
      const { value: result, made } = await recording(() =>
        mcp.callTool({
          name: 'mcp_od_proxmox_get_vm_details',
          arguments: { creds_id: 'proxmox-token', node: GOOD_NODE, vmid: GOOD_VMID },
        }),
      );
      assert.notEqual(result.isError, true, resultText(result));
      assert.deepEqual(
        made.map((r) => r.path),
        ['/api2/json/nodes/pve1/qemu/610/config'],
      );
    });
  } finally {
    await mcp.close();
    await server.close();
  }
}

// --- 4. The request choke point -------------------------------------------------------------------

const BAD_ENDPOINTS = [
  '/api2/json/nodes/../../access/users',
  '/api2/json/nodes/%2e%2e/%2e%2e/access/users',
  '/api2/json/nodes/pve1/./status',
  '/api2/json/nodes//status',
  '/api2/json/nodes/pve1/status?x=1',
  '/api2/json/nodes/pve1/status#x',
  '/api2/json/nodes/pve1%2F..%2F..',
  '/api2/json/nodes/pve1\\..\\..',
  '/api2/json/nodes/pve1\n/status',
  '/nodes',
  '/api2/json',
  '/api2/json/',
  '/api2/jsonx/nodes',
  'api2/json/nodes',
  '//other.invalid/api2/json/nodes',
  'https://other.invalid/api2/json/nodes',
];

async function testRequestChokePoint() {
  for (const credsId of ['proxmox-token', 'proxmox-ticket']) {
    await check(`proxmoxApiRequest (${credsId}) refuses every endpoint that is not a canonical API path`, async () => {
      for (const endpoint of BAD_ENDPOINTS) {
        const { value: outcome, made } = await recording(() =>
          client.proxmoxApiRequest(endpoint, credsId).then(
            () => null,
            (error) => error,
          ),
        );
        assert.equal(made.length, 0, `${show(endpoint)} led to requests: ${describeRequests(made)}`);
        assert.ok(outcome instanceof Error, `${show(endpoint)} was not refused`);
        assert.match(outcome.message, /not a Proxmox API path/, `${show(endpoint)}: ${outcome.message}`);
      }
    });
  }

  await check('proxmoxApiRequest still requests a canonical path, on the credential host only', async () => {
    const { made } = await recording(() => client.proxmoxApiRequest('/api2/json/nodes/pve1/status', 'proxmox-token'));
    assert.deepEqual(made, [{ method: 'GET', hostname: HOST, port: '8006', path: '/api2/json/nodes/pve1/status' }]);
  });
}

// --- 5. The path builder --------------------------------------------------------------------------

async function testPathBuilder() {
  await check('the path builder encodes every segment it is given', () => {
    const paths = require(path.join(PLUGIN_DIST, 'paths.js'));
    assert.equal(paths.apiPath('nodes'), '/api2/json/nodes');
    assert.equal(paths.apiPath('cluster', 'resources'), '/api2/json/cluster/resources');
    assert.equal(paths.apiPath('x y', 'a/b', '?', '#', '%'), '/api2/json/x%20y/a%2Fb/%3F/%23/%25');
    assert.equal(paths.nodeApiPath('pve1', 'status'), '/api2/json/nodes/pve1/status');
    assert.equal(paths.guestApiPath('pve1', 'lxc', '610', 'config'), '/api2/json/nodes/pve1/lxc/610/config');
    assert.throws(() => paths.nodeApiPath('../x', 'status'), /\bnode\b/);
    assert.throws(() => paths.guestApiPath('pve1', 'qemu', '0610', 'config'), /\bvmid\b/);
  });

  await check('a refusal quotes the offending value, bounded', () => {
    const paths = require(path.join(PLUGIN_DIST, 'paths.js'));
    assert.throws(
      () => paths.nodeApiPath('x'.repeat(100000), 'status'),
      (error) => error.message.length < 400,
      'a huge value must not be echoed whole',
    );
  });
}

// --- 6. Valid calls are unchanged -----------------------------------------------------------------

async function testValidCallsReachTheirEndpoint(plugin) {
  const calls = [
    ...NO_ARGUMENT_CALLS.map(([name, endpoint]) => [name, {}, endpoint]),
    ...NODE_CALLS.map(([name, extra, endpoint]) => [name, { node: GOOD_NODE, ...extra }, endpoint]),
  ];
  for (const [name, args, endpoint] of calls) {
    await check(`${name} ${show(args)} requests ${endpoint} and nothing else (token)`, async () => {
      const { value: result, made } = await recording(() =>
        plugin.findTool(name).handler({ creds_id: 'proxmox-token', response_format: 'json', ...args }),
      );
      assert.notEqual(result?.isError, true, resultText(result));
      assert.deepEqual(made, [{ method: 'GET', hostname: HOST, port: '8006', path: endpoint }]);
    });
    await check(`${name} ${show(args)} logs in, then requests ${endpoint} (ticket)`, async () => {
      const { value: result, made } = await recording(() =>
        plugin.findTool(name).handler({ creds_id: 'proxmox-ticket', response_format: 'json', ...args }),
      );
      assert.notEqual(result?.isError, true, resultText(result));
      assert.deepEqual(
        made.map((r) => `${r.method} ${r.path}`),
        [`POST ${TICKET_PATH}`, `GET ${endpoint}`],
      );
    });
  }

  await check('node names at the edges of the grammar reach their endpoint', async () => {
    for (const node of GOOD_NODES) {
      const { made } = await recording(() =>
        plugin.findTool('mcp_od_proxmox_get_node_details').handler({ creds_id: 'proxmox-token', node }),
      );
      assert.deepEqual(
        made.map((r) => r.path),
        [`/api2/json/nodes/${node}/status`],
      );
    }
  });

  await check('VMIDs at the edges of the range reach their endpoint', async () => {
    for (const vmid of GOOD_VMIDS) {
      const { made } = await recording(() =>
        plugin.findTool('mcp_od_proxmox_get_vm_details').handler({ creds_id: 'proxmox-token', node: GOOD_NODE, vmid }),
      );
      assert.deepEqual(
        made.map((r) => r.path),
        [`/api2/json/nodes/pve1/qemu/${vmid}/config`],
      );
    }
  });
}

async function main() {
  try {
    const plugin = await captureTypedPlugin('proxmox');
    await testSchemas(plugin);
    await testHandlersRefuseWithoutRequesting(plugin);
    await testThroughTheSdk();
    await testRequestChokePoint();
    await testPathBuilder();
    await testValidCallsReachTheirEndpoint(plugin);
  } finally {
    https.request = realRequest;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`FAIL test_proxmox_path_segments (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_proxmox_path_segments');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
