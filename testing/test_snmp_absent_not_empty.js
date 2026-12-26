'use strict';

// ABSENT IS NOT NEGATIVE - snmp service_discovery / network_topology.
//
// mcp_od_snmp_service_discovery returned `tcpPorts: []` and `udpPorts: []` on every successful call
// for every host, and mcp_od_snmp_network_topology returned `links: []` for every network range.
// Neither was ever assigned: the plugin's entire OID inventory is the system group, ifTable and
// hrSWRunTable - no TCP-MIB, no UDP-MIB, no LLDP, no CDP, no bridge FDB. An empty array is a
// POSITIVE claim ("the set was enumerated and is empty"), so those literals manufactured a definite
// finding out of data that was never requested. This server feeds a CMDB, where "host has no
// listening ports" and "network has no links" are indistinguishable from real findings and
// therefore undetectable downstream.
//
// The fix does not implement the missing walks and does not make the tools throw - the caller asked
// about a host/range and that part answers correctly. It stops claiming what was never measured:
// the fields are omitted from the payload and named in an explicit `notCollected` map, because a
// silently missing key can be read by an ingest as "collected and empty" - the same lie by another
// route.
//
// These tests drive the REGISTERED handlers through the typed-plugin harness (dist-ts), not the
// exported functions. The process boundary is stubbed with synthetic SNMP output: no snmpwalk,
// snmpget, docker or network call of any kind is made, and every address is RFC 5737
// documentation space.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const childProcess = require('node:child_process');

// ---------------------------------------------------------------------------------------------
// Synthetic SNMP fixtures. Documentation-only addresses (RFC 5737 TEST-NET-3), invented names, and
// a locally-administered MAC (02: prefix is never a vendor assignment). Nothing here is real.
// ---------------------------------------------------------------------------------------------
const SERVICE_HOST = '203.0.113.10';
const TOPOLOGY_RANGE = '203.0.113.0/30'; // -> .1 and .2 probed
const LIVE_DEVICE = '203.0.113.1';
const DEAD_DEVICE = '203.0.113.2';

const HR_SW_RUN_TABLE = '1.3.6.1.2.1.25.4.2.1';
const IF_TABLE = '1.3.6.1.2.1.2.2.1';

const HR_SW_RUN_OUTPUT = [
  '.1.3.6.1.2.1.25.4.2.1.2.101 = STRING: "synthetic-agent"',
  '.1.3.6.1.2.1.25.4.2.1.4.101 = STRING: /opt/synthetic/agent',
  '.1.3.6.1.2.1.25.4.2.1.5.101 = STRING: --config /etc/synthetic/agent.conf',
  '.1.3.6.1.2.1.25.4.2.1.7.101 = INTEGER: 1',
].join('\n');

const IF_TABLE_OUTPUT = [
  '.1.3.6.1.2.1.2.2.1.2.1 = STRING: synthetic-if0',
  '.1.3.6.1.2.1.2.2.1.6.1 = STRING: 02:00:00:00:00:01',
].join('\n');

const SYSTEM_GROUP = {
  '1.3.6.1.2.1.1.1.0': '.1.3.6.1.2.1.1.1.0 = STRING: Synthetic Test Device (fixture)',
  '1.3.6.1.2.1.1.5.0': '.1.3.6.1.2.1.1.5.0 = STRING: synthetic-node-a',
  '1.3.6.1.2.1.1.6.0': '.1.3.6.1.2.1.1.6.0 = STRING: Fixture Lab',
};

// ---------------------------------------------------------------------------------------------
// Process boundary stub.
// ---------------------------------------------------------------------------------------------
const realSpawn = childProcess.spawn;
const realSpawnSync = childProcess.spawnSync;

// Every spawn the plugin attempts, recorded so the test can prove no unexpected binary was invoked.
const spawnLog = [];
// Set by each scenario: (command, oids, target) -> { stdout } | { failWith }
let responder = null;

function parseTarget(args) {
  // The agent address follows the end-of-options marker as udp:<host>:<port>, then the OIDs with a
  // leading dot. The fixtures are keyed without either prefix.
  const index = args.indexOf('--') + 1;
  if (index === 0) {
    return { target: null, oids: [] };
  }
  return { target: args[index].replace(/^udp:/, ''), oids: args.slice(index + 1).map((oid) => oid.replace(/^\./, '')) };
}

function installStubs() {
  childProcess.spawnSync = function stubSpawnSync(command) {
    throw new Error(`${command} was run synchronously, which blocks every other session`);
  };

  childProcess.spawn = function stubSpawn(command, args) {
    // The lookup for the program and for a compose container. Exit 0 with no output means "program
    // present, no container", which keeps the plugin on the direct-command path.
    if (command === 'which' || command === 'docker') {
      const probe = new EventEmitter();
      probe.stdout = new EventEmitter();
      probe.stderr = new EventEmitter();
      setImmediate(() => probe.emit('close', 0));
      return probe;
    }
    const { target, oids } = parseTarget(args || []);
    spawnLog.push({ command, target, oids });

    assert.ok(responder, 'a scenario must install a responder before the plugin spawns anything');
    const reply = responder(command, oids, target);
    assert.ok(reply, `unstubbed SNMP call: ${command} ${target} ${oids.join(' ')}`);

    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();

    // Emit after the caller has attached its listeners.
    setImmediate(() => {
      if (reply.failWith) {
        child.stderr.emit('data', Buffer.from(reply.failWith));
        child.emit('close', 1);
        return;
      }
      child.stdout.emit('data', Buffer.from(reply.stdout));
      child.emit('close', 0);
    });

    return child;
  };
}

function restoreStubs() {
  childProcess.spawn = realSpawn;
  childProcess.spawnSync = realSpawnSync;
}

// ---------------------------------------------------------------------------------------------
// Assertion helpers.
// ---------------------------------------------------------------------------------------------
function assertNotCollected(payload, field, label) {
  assert.ok(
    !Object.prototype.hasOwnProperty.call(payload, field),
    `${label}: '${field}' must NOT appear in the payload - an empty array there claims the set was ` +
      'enumerated and found empty, which the tool never did',
  );
  assert.ok(
    payload.notCollected && typeof payload.notCollected === 'object',
    `${label}: the payload must carry a notCollected map - a silently missing key can be read ` +
      'downstream as "collected and empty"',
  );
  const reason = payload.notCollected[field];
  assert.equal(typeof reason, 'string', `${label}: notCollected.${field} must state a reason`);
  assert.match(
    reason,
    /not retrieved/i,
    `${label}: notCollected.${field} must say the data was never retrieved, not that it is empty`,
  );
  assert.match(
    reason,
    /unknown, not absent/i,
    `${label}: notCollected.${field} must distinguish UNKNOWN from ABSENT explicitly`,
  );
}

async function callTool(plugin, name, input) {
  const tool = plugin.findTool(name);
  assert.ok(tool, `${name} must be registered`);
  // Parse through the tool's own zod schema so the handler sees exactly what the SDK would pass.
  const args = tool.inputSchema.parse(input);
  return { tool, response: await tool.handler(args) };
}

function structured(response, label) {
  assert.ok(response, `${label}: handler must return a response`);
  assert.ok(!response.isError, `${label}: handler must not error - ${JSON.stringify(response.content)}`);
  assert.ok(response.structuredContent, `${label}: json format must carry structuredContent`);
  return response.structuredContent;
}

// ---------------------------------------------------------------------------------------------
// Scenarios.
// ---------------------------------------------------------------------------------------------
async function testServiceDiscoveryPortsNotCollected(plugin) {
  responder = (command, oids) => {
    if (command === 'snmpwalk' && oids[0] === HR_SW_RUN_TABLE) {
      return { stdout: HR_SW_RUN_OUTPUT };
    }
    return null;
  };

  const { response } = await callTool(plugin, 'mcp_od_snmp_service_discovery', {
    host: SERVICE_HOST,
    response_format: 'json',
  });
  const payload = structured(response, 'service_discovery');

  // The half that IS measured must still work - the fix must not punish working output.
  assert.equal(payload.ip, SERVICE_HOST);
  assert.equal(payload.services.length, 1, 'the hrSWRunTable process must still be reported');
  assert.equal(payload.services[0].name, 'synthetic-agent');
  assert.equal(payload.services[0].statusText, 'running');

  // The half that is NOT measured must not be claimed.
  assertNotCollected(payload, 'tcpPorts', 'service_discovery');
  assertNotCollected(payload, 'udpPorts', 'service_discovery');
  assert.match(
    payload.notCollected.tcpPorts,
    /1\.3\.6\.1\.2\.1\.6/,
    'service_discovery: the tcpPorts reason must name the TCP-MIB nobody walks, so a reader knows what is missing',
  );
  assert.match(
    payload.notCollected.udpPorts,
    /1\.3\.6\.1\.2\.1\.7/,
    'service_discovery: the udpPorts reason must name the UDP-MIB nobody walks',
  );

  // The rendered text is what a non-structured client sees; the claim must be gone from there too.
  const text = response.content.map((part) => part.text).join('\n');
  assert.doesNotMatch(
    text,
    /"tcpPorts"\s*:\s*\[\s*\]/,
    'service_discovery: rendered text must not show an empty tcpPorts array',
  );
  assert.doesNotMatch(
    text,
    /"udpPorts"\s*:\s*\[\s*\]/,
    'service_discovery: rendered text must not show an empty udpPorts array',
  );

  console.log('  ok service_discovery: services reported, tcpPorts/udpPorts declared not collected');
}

async function testServiceDiscoveryWalkFailure(plugin) {
  // The walk itself fails. `services: []` beside processError would report "this host runs nothing"
  // - a definite finding built from a request that errored, and a consumer reading only `services`
  // would never see processError at all.
  responder = (command, oids) => {
    if (command === 'snmpwalk' && oids[0] === HR_SW_RUN_TABLE) {
      return { failWith: 'Timeout: No Response from target' };
    }
    return null;
  };

  const { response } = await callTool(plugin, 'mcp_od_snmp_service_discovery', {
    host: SERVICE_HOST,
    response_format: 'json',
  });
  const payload = structured(response, 'service_discovery/failed-walk');

  assert.ok(payload.processError, 'the walk failure must still be surfaced');
  assertNotCollected(payload, 'services', 'service_discovery/failed-walk');
  assert.match(
    payload.notCollected.services,
    /25\.4\.2\.1/,
    'the services reason must name the hrSWRunTable walk that failed',
  );

  console.log('  ok service_discovery: a failed walk reports services as not collected, not as none running');
}

async function testTopologyLinksNotCollected(plugin) {
  responder = (command, oids, target) => {
    const ip = String(target).split(':')[0];
    if (ip === DEAD_DEVICE) {
      return { failWith: 'Timeout: No Response from target' };
    }
    if (command === 'snmpget') {
      const lines = oids.map((oid) => SYSTEM_GROUP[oid]).filter(Boolean);
      return lines.length ? { stdout: lines.join('\n') } : null;
    }
    if (command === 'snmpwalk' && oids[0] === IF_TABLE) {
      return { stdout: IF_TABLE_OUTPUT };
    }
    return null;
  };

  const { response } = await callTool(plugin, 'mcp_od_snmp_network_topology', {
    networkRange: TOPOLOGY_RANGE,
    response_format: 'json',
  });
  const payload = structured(response, 'network_topology');

  // The half that IS measured must still work.
  assert.equal(payload.networkRange, TOPOLOGY_RANGE);
  assert.equal(payload.nodes.length, 1, 'the reachable device must still be reported as a node');
  assert.equal(payload.nodes[0].ip, LIVE_DEVICE);
  assert.equal(payload.nodes[0].name, 'synthetic-node-a');
  assert.equal(payload.nodes[0].interfaces.length, 1);

  // The half that is NOT measured must not be claimed.
  assertNotCollected(payload, 'links', 'network_topology');
  assert.match(
    payload.notCollected.links,
    /1\.0\.8802\.1\.1\.2|9\.9\.23/,
    'network_topology: the links reason must name the neighbour-discovery MIBs nobody walks',
  );

  const text = response.content.map((part) => part.text).join('\n');
  assert.doesNotMatch(
    text,
    /"links"\s*:\s*\[\s*\]/,
    'network_topology: rendered text must not show an empty links array',
  );

  console.log('  ok network_topology: nodes reported, links declared not collected');
}

function testDescriptionsMatchBehaviour(plugin) {
  // The description is the wire contract. If the payload stops carrying ports/links but the schema
  // still advertises them, the tool goes on lying one layer up.
  const service = plugin.findTool('mcp_od_snmp_service_discovery');
  assert.notEqual(
    service.description,
    'Discovers running services and listening ports via SNMP.',
    'service_discovery must stop advertising listening-port discovery it never attempts',
  );
  assert.match(service.description, /not collected/i, 'service_discovery must say the ports are not collected');

  const topology = plugin.findTool('mcp_od_snmp_network_topology');
  assert.notEqual(
    topology.description,
    'Maps network topology using CDP/LLDP and other protocols via SNMP.',
    'network_topology must stop advertising CDP/LLDP adjacency discovery it never attempts',
  );
  assert.match(topology.description, /not collected/i, 'network_topology must say the links are not collected');

  console.log('  ok descriptions no longer advertise ports/adjacencies the tools never walk');
}

async function main() {
  installStubs();
  try {
    // Required after the stubs so the plugin module resolves the patched child_process.
    const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');
    const plugin = await captureTypedPlugin('snmp');

    await testServiceDiscoveryPortsNotCollected(plugin);
    await testServiceDiscoveryWalkFailure(plugin);
    await testTopologyLinksNotCollected(plugin);
    testDescriptionsMatchBehaviour(plugin);

    // Nothing may reach a real network binary: every spawn went through the stub, and the only
    // commands attempted are the read-only SNMP ones against documentation addresses.
    assert.ok(spawnLog.length > 0, 'the handlers must actually have driven the SNMP command path');
    for (const call of spawnLog) {
      assert.ok(['snmpget', 'snmpwalk'].includes(call.command), `unexpected command spawned: ${call.command}`);
      assert.match(String(call.target), /^203\.0\.113\./, `unexpected target: ${call.target}`);
    }
  } finally {
    restoreStubs();
  }

  console.log('PASS test_snmp_absent_not_empty');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
